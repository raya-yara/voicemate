// Talking to VoiceMate. The page joins a LiveKit room with the token the server gives it; the
// server's voice worker joins too, listens, runs the same chat turn a typed message would, and
// speaks the reply. Turn events come back over the room (apps/voice/src/protocol.ts), so a spoken
// turn lands in the transcript and the plan list exactly like a typed one.
//
// livekit-client is passed in rather than imported, so it loads only when someone starts talking
// and so this file can be tested without a browser.

import type * as LiveKit from "livekit-client";
import { NOTES, parseEvent, withPlan, type ChatEvent, type Plan } from "./chat";
import { clientHeader, type Browser } from "./chrome";
import type { Conversation, ConversationAction, Message } from "./conversations";
import type { Health } from "./health";
import type { VoiceStatus } from "./status";

export const TOPIC_TURN = "voicemate.turn";
export const TOPIC_CONTROL = "voicemate.control";

const LIVEKIT_SETTINGS = ["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"];

/** Can this server take a voice conversation? Says nothing about the voice worker, which may still be down. */
export const voiceReady = (health: Health): boolean =>
  health.state === "ready" ||
  (health.state === "incomplete" && !LIVEKIT_SETTINGS.some((name) => health.missing.includes(name) || health.invalid.includes(name)));

export type VoiceMessage =
  | { type: "turn_start"; text: string; language: string | null }
  | { type: "turn_event"; event: ChatEvent }
  | { type: "heard"; text: string }
  | { type: "said"; text: string };

const isText = (value: unknown): value is string => typeof value === "string";

/** One message from the voice worker, or null for anything unrecognised. */
export function parseVoiceMessage(data: Uint8Array | string): VoiceMessage | null {
  let m: any;
  try {
    m = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
  } catch {
    return null;
  }
  if (m?.type === "turn_start" && isText(m.text)) return { type: "turn_start", text: m.text, language: isText(m.language) ? m.language : null };
  if ((m?.type === "heard" || m?.type === "said") && isText(m.text)) return { type: m.type, text: m.text };
  if (m?.type === "turn_event") {
    const event = parseEvent(JSON.stringify(m.event));
    return event ? { type: "turn_event", event } : null;
  }
  return null;
}

type Owner = Pick<Conversation, "id" | "key">;

export interface Grant {
  serverUrl: string;
  token: string;
  maxMinutes: number;
}

/** A room to talk in, or why there isn't one. */
export async function requestVoice(c: Owner, browser: Browser): Promise<Grant | { error: string }> {
  try {
    const response = await fetch("/api/voice/token", {
      method: "POST",
      headers: { "content-type": "application/json", "x-voicemate-session": c.key, ...clientHeader() },
      body: JSON.stringify({ conversationId: c.id, browser }),
      signal: AbortSignal.timeout(10_000),
    });
    const body: any = await response.json().catch(() => null);
    if (response.ok && isText(body?.serverUrl) && isText(body?.token) && typeof body?.maxMinutes === "number") {
      return { serverUrl: body.serverUrl, token: body.token, maxMinutes: body.maxMinutes };
    }
    return { error: isText(body?.error?.message) ? body.error.message : "Voice couldn't start. Try again." };
  } catch {
    return { error: "The VoiceMate server can't be reached. Check that it's running, then try again." };
  }
}

/** Gives the server back its voice slot. */
export const endVoice = (c: Owner): Promise<unknown> =>
  fetch("/api/voice/end", {
    method: "POST",
    headers: { "content-type": "application/json", "x-voicemate-session": c.key },
    body: JSON.stringify({ conversationId: c.id }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});

/** As LiveKit Agents publishes it in the agent's lk.agent.state attribute. */
export type AgentState = "initializing" | "idle" | "listening" | "thinking" | "speaking";
const AGENT_STATES: AgentState[] = ["initializing", "idle", "listening", "thinking", "speaking"];

/** The one status shown while talking: the badge, the blob and the words under it all follow it. */
export function voiceStatus({ agent, turn, working }: { agent: AgentState | null; turn: boolean; working: boolean }): VoiceStatus {
  if (agent === "speaking") return "Speaking";
  if (turn) return working ? "Browser working" : "Thinking";
  return "Listening";
}

/** The reply being heard, shown in the transcript as it arrives. Same shape as a typed one's. */
export interface VoiceLive {
  conversationId: string;
  text: string;
}

export interface TurnView {
  live: VoiceLive | null;
  plans: Plan[];
  /** The browser is doing something for this turn. */
  working: boolean;
  /** The last thing either side said, for the words under the blob. */
  caption: { who: "you" | "voicemate"; text: string } | null;
}

/**
 * Turns the worker's messages into the conversation, as useChat does for a typed turn: the user's
 * words when the turn starts, the reply and any notice when it ends, plans as they change.
 */
export class TurnRecorder {
  readonly #id: string;
  readonly #dispatch: (action: ConversationAction) => void;
  readonly #show: (view: TurnView) => void;
  #view: TurnView = { live: null, plans: [], working: false, caption: null };

  constructor(conversationId: string, dispatch: (action: ConversationAction) => void, show: (view: TurnView) => void) {
    this.#id = conversationId;
    this.#dispatch = dispatch;
    this.#show = show;
  }

  get view(): TurnView {
    return this.#view;
  }

  get active(): boolean {
    return this.#view.live !== null;
  }

  take(message: VoiceMessage): void {
    switch (message.type) {
      case "turn_start":
        if (this.active) this.#end("cancelled", "");
        this.#dispatch({ type: "add", id: this.#id, messages: [{ role: "user", text: message.text }] });
        this.#set({ live: { conversationId: this.#id, text: "" }, plans: [], working: false, caption: { who: "you", text: message.text } });
        break;
      case "heard":
        this.#set({ caption: { who: "you", text: message.text } });
        break;
      case "said":
        this.#set({ caption: { who: "voicemate", text: message.text } });
        break;
      case "turn_event":
        this.#event(message.event);
        break;
    }
  }

  /** The call ended: whatever was being said stops here. */
  stop(): void {
    if (this.active) this.#end("cancelled", "");
  }

  #event(event: ChatEvent): void {
    const live = this.#view.live;
    if (!live) return;
    if (event.type === "text") {
      const text = live.text + event.delta;
      this.#set({ live: { ...live, text }, caption: { who: "voicemate", text: text.slice(-300).trim() } });
    } else if (event.type === "tool") {
      this.#set({ plans: withPlan(this.#view.plans, event.plan), working: event.plan.state === "running" || event.plan.state === "awaiting_approval" });
    } else if (event.type === "done") {
      this.#end(event.reason, "");
    } else if (event.type === "error") {
      this.#end("error", event.message);
    }
  }

  #end(outcome: keyof typeof NOTES | "error" | "stop", failure: string): void {
    const reply = this.#view.live?.text.trim() ?? "";
    let plans = this.#view.plans;
    if (outcome === "cancelled" || outcome === "error") {
      plans = plans.map((p) => (p.state === "running" || p.state === "awaiting_approval" ? { ...p, state: "cancelled" as const } : p));
    }
    const messages: Pick<Message, "role" | "text">[] = [];
    if (reply) messages.push({ role: "assistant", text: reply });
    const note = outcome === "error" ? failure : NOTES[outcome as keyof typeof NOTES];
    if (note) messages.push({ role: "notice", text: note });
    if (messages.length) this.#dispatch({ type: "add", id: this.#id, messages });
    this.#set({ live: null, plans, working: false });
  }

  #set(change: Partial<TurnView>): void {
    this.#view = { ...this.#view, ...change };
    this.#show(this.#view);
  }
}

/** The parts of livekit-client used here. */
export type LiveKitModule = Pick<typeof LiveKit, "Room" | "RoomEvent" | "Track" | "createAudioAnalyser">;

export interface VoiceHandlers {
  message: (message: VoiceMessage) => void;
  agentState: (state: AgentState) => void;
  /** The call is over: null when this page ended it, otherwise what to tell the user. */
  ended: (reason: string | null) => void;
}

/** How long to wait for the voice worker to join before saying it isn't coming. */
const AGENT_WAIT_MS = 15_000;

export const MIC_REFUSED = "VoiceMate can't use your microphone. Allow it for this site in your browser, then try again.";

/** One call: the room, the microphone, VoiceMate's voice, and the levels the blob follows. */
export class VoiceConnection {
  readonly #lk: LiveKitModule;
  readonly #handlers: VoiceHandlers;
  #room: LiveKit.Room | null = null;
  #input: { calculateVolume: () => number; cleanup: () => Promise<void> } | null = null;
  #output: { calculateVolume: () => number; cleanup: () => Promise<void> } | null = null;
  #players: HTMLMediaElement[] = [];
  #waiting: ReturnType<typeof setTimeout> | undefined;
  #over = false;

  constructor(lk: LiveKitModule, handlers: VoiceHandlers) {
    this.#lk = lk;
    this.#handlers = handlers;
  }

  /** Throws a message for the user if the call can't start. */
  async start({ serverUrl, token }: Grant): Promise<void> {
    const { Room, RoomEvent, Track, createAudioAnalyser } = this.#lk;
    const room = new Room();
    this.#room = room;
    room.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
      if (topic !== TOPIC_TURN) return;
      const message = parseVoiceMessage(payload);
      if (message) this.#handlers.message(message);
    });
    room.on(RoomEvent.ParticipantAttributesChanged, (changed, participant) => {
      const state = changed["lk.agent.state"];
      if (participant.isAgent && AGENT_STATES.includes(state as AgentState)) this.#handlers.agentState(state as AgentState);
    });
    room.on(RoomEvent.ParticipantConnected, (participant) => {
      if (participant.isAgent) clearTimeout(this.#waiting);
    });
    room.on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
      if (track.kind !== Track.Kind.Audio || !participant.isAgent) return;
      const player = track.attach();
      player.hidden = true;
      document.body.append(player);
      this.#players.push(player);
      void this.#output?.cleanup();
      this.#output = createAudioAnalyser(track as LiveKit.RemoteAudioTrack, { cloneTrack: true });
    });
    room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      if (participant.isAgent) this.#finish("VoiceMate has left the call.");
    });
    room.on(RoomEvent.Disconnected, () => this.#finish("The voice connection was lost."));

    try {
      await room.connect(serverUrl, token);
    } catch {
      this.#teardown();
      throw new Error("Couldn't connect to the voice service. Try again.");
    }
    try {
      await room.localParticipant.setMicrophoneEnabled(true, { echoCancellation: true, noiseSuppression: true, autoGainControl: true });
    } catch {
      this.#teardown();
      throw new Error(MIC_REFUSED);
    }
    void room.startAudio().catch(() => {});
    const mic = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
    if (mic) this.#input = createAudioAnalyser(mic as LiveKit.LocalAudioTrack, { cloneTrack: true });
    if (![...room.remoteParticipants.values()].some((p) => p.isAgent)) {
      this.#waiting = setTimeout(() => this.#finish("VoiceMate's voice isn't answering. The voice service may not be running."), AGENT_WAIT_MS);
    }
  }

  /** 0 to 1: how loud the user and VoiceMate are right now. */
  levels(): { input: number; output: number } {
    return { input: this.#input?.calculateVolume() ?? 0, output: this.#output?.calculateVolume() ?? 0 };
  }

  async setMuted(muted: boolean): Promise<void> {
    await this.#room?.localParticipant.setMicrophoneEnabled(!muted).catch(() => {});
  }

  /** Stops VoiceMate speaking. What it was doing carries on. */
  interrupt(): void {
    const data = new TextEncoder().encode(JSON.stringify({ type: "interrupt" }));
    void this.#room?.localParticipant.publishData(data, { reliable: true, topic: TOPIC_CONTROL }).catch(() => {});
  }

  /** Hangs up. */
  end(): void {
    this.#finish(null);
  }

  #finish(reason: string | null): void {
    if (this.#teardown()) this.#handlers.ended(reason);
  }

  /** Releases everything; false if that had already happened. */
  #teardown(): boolean {
    if (this.#over) return false;
    this.#over = true;
    clearTimeout(this.#waiting);
    void this.#input?.cleanup();
    void this.#output?.cleanup();
    for (const player of this.#players) player.remove();
    void this.#room?.disconnect();
    return true;
  }
}
