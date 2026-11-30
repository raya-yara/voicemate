// One spoken conversation: joins the room the web app's token named, listens, hands each finished
// utterance to the Conductor, and speaks the reply, with Sarvam or with OpenRouter's speech APIs
// (speech.ts). Loaded by the LiveKit agent runtime in a process of its own for every job; see main.ts.

import { defineAgent, log, voice, type JobContext, type JobProcess, type stt, type tts } from "@livekit/agents";
import * as openai from "@livekit/agents-plugin-openai";
import * as sarvam from "@livekit/agents-plugin-sarvam";
import * as silero from "@livekit/agents-plugin-silero";
import { RoomEvent } from "@livekit/rtc-node";
import { Conductor } from "./conductor.js";
import { languageOf } from "./phrases.js";
import { MAX_MESSAGE_BYTES, TOPIC_CONTROL, TOPIC_TURN, type VoiceMessage } from "./protocol.js";
import { HttpServerApi, Job } from "./server-api.js";
import { speechChoice, type SpeechChoice } from "./speech.js";

/** Where VoiceMate's own server is: the server container under Docker, this machine otherwise. */
const SERVER_URL = process.env.VOICEMATE_SERVER_URL?.trim() || "http://127.0.0.1:3001";
/** Time to let the goodbye be heard before leaving. */
const GOODBYE_MS = 6000;

interface Speech {
  stt: stt.STT;
  tts: tts.TTS;
  /** Tells text-to-speech which language comes next, where it needs telling. */
  setLanguage: (language: string) => void;
}

function speechFor(choice: SpeechChoice): Speech {
  if (choice.provider === "sarvam") {
    const speaking = new sarvam.TTS({ model: "bulbul:v3", targetLanguageCode: "en-IN", apiKey: choice.apiKey, ...(choice.voice ? { speaker: choice.voice } : {}) });
    return {
      // Detects the language of every utterance; codemix keeps English words in English letters.
      stt: new sarvam.STT({ model: "saaras:v3", languageCode: "unknown", mode: "codemix", apiKey: choice.apiKey }),
      tts: speaking,
      setLanguage: (language) => speaking.updateOptions({ targetLanguageCode: language }),
    };
  }
  const { apiKey, baseURL } = choice;
  return {
    // Whole utterances, cut by the VAD: OpenRouter's transcription takes no stream. No language is
    // given, so each utterance's is detected.
    stt: new openai.STT({ model: choice.hearing, baseURL, apiKey, useRealtime: false, detectLanguage: true }),
    // 24 kHz PCM, as OpenRouter returns it. The model reads the language from the text itself.
    tts: new openai.TTS({ model: choice.speaking, voice: choice.voice as openai.TTSOptions["voice"], baseURL, apiKey }),
    setLanguage: () => {},
  };
}

/** The agent itself never replies through an LLM: the Conductor runs VoiceMate's own chat turn. */
class VoiceMateAgent extends voice.Agent {
  readonly #conductor: Conductor;

  constructor(conductor: Conductor) {
    super({ instructions: "VoiceMate" });
    this.#conductor = conductor;
  }

  override async onUserTurnCompleted(_chatCtx: unknown, message: { textContent?: string }): Promise<void> {
    this.#conductor.heard(message.textContent ?? "");
    // Nothing for the framework to answer: the reply, if any, is already on its way.
    throw new voice.StopResponse();
  }
}

export default defineAgent({
  prewarm: async (proc: JobProcess) => {
    proc.userData.vad = await silero.VAD.load();
  },

  entry: async (ctx: JobContext) => {
    const logger = log();
    const parsed = (() => {
      try {
        return Job.safeParse(JSON.parse(ctx.job.metadata || "null"));
      } catch {
        return null;
      }
    })();
    if (!parsed?.success) {
      logger.warn("voice job without a valid conversation; leaving");
      ctx.shutdown("invalid dispatch");
      return;
    }
    const job = parsed.data;
    const choice = speechChoice(process.env);
    if (!choice) {
      logger.warn("voice job but no speech service is set up; leaving");
      ctx.shutdown("no speech service");
      return;
    }
    await ctx.connect();
    const room = ctx.room;

    const speech = speechFor(choice);
    const session = new voice.AgentSession({
      vad: ctx.proc.userData.vad as silero.VAD,
      stt: speech.stt,
      tts: speech.tts,
      // LiveKit's end-of-turn model doesn't know Tamil or Telugu; silence works for every language.
      turnHandling: { turnDetection: "vad", interruption: { mode: "vad" } },
    });

    const encoder = new TextEncoder();
    const relay = (message: VoiceMessage) => {
      let data = encoder.encode(JSON.stringify(message));
      if (data.length > MAX_MESSAGE_BYTES && message.type === "turn_event" && message.event.type === "tool") {
        data = encoder.encode(JSON.stringify({ ...message, event: { ...message.event, detail: undefined } }));
      }
      if (data.length > MAX_MESSAGE_BYTES) return;
      room.localParticipant?.publishData(data, { reliable: true, topic: TOPIC_TURN }).catch(() => {});
    };
    const conductor = new Conductor({
      api: new HttpServerApi(SERVER_URL, job),
      speaker: {
        say: (text) => session.say(text, { allowInterruptions: true, addToChatCtx: false }),
        setLanguage: speech.setLanguage,
      },
      relay,
    });

    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (event) => {
      if (event.isFinal && event.transcript.trim()) conductor.language = languageOf(event.language, event.transcript);
    });
    room.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
      if (topic !== TOPIC_CONTROL) return;
      try {
        if (JSON.parse(new TextDecoder().decode(payload))?.type === "interrupt") void session.interrupt();
      } catch {}
    });

    const limit = setTimeout(() => {
      conductor.timeUp();
      setTimeout(() => ctx.shutdown("time limit"), GOODBYE_MS).unref();
    }, job.maxMinutes * 60_000);
    ctx.addShutdownCallback(async () => {
      clearTimeout(limit);
      conductor.close();
    });

    await session.start({ agent: new VoiceMateAgent(conductor), room });
    logger.info({ minutes: job.maxMinutes, speech: choice.provider }, "voice session started");
  },
});
