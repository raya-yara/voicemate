// Everything the voice worker decides, apart from audio: what a finished utterance means, which chat
// turn is running, what gets spoken and when, and approvals by voice. LiveKit-free, so it can be tested.

// The same class as the global one, but the type LiveKit's API is written against.
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { matchDecision } from "./approvals.js";
import { lines, spokenLanguage } from "./phrases.js";
import type { TurnEvent, VoiceMessage } from "./protocol.js";
import type { Approval, LiveEvent, ServerApi } from "./server-api.js";

/** A speech being played. */
export interface Speech {
  readonly interrupted: boolean;
}

/** Text-to-speech output, as the LiveKit session provides it. */
export interface Speaker {
  say(text: string | ReadableStream<string>): Speech;
  setLanguage(language: string): void;
}

export interface ConductorOptions {
  api: ServerApi;
  speaker: Speaker;
  /** Sends a message to the web app. */
  relay: (message: VoiceMessage) => void;
  /** Silence while the browser works before VoiceMate says it is still on it. */
  progressMs?: number;
  now?: () => number;
}

interface Running {
  abort: AbortController;
  done: Promise<void>;
}

const WORKING = new Set(["running", "awaiting_approval"]);

export class Conductor {
  readonly #api: ServerApi;
  readonly #speaker: Speaker;
  readonly #relay: (message: VoiceMessage) => void;
  readonly #progressMs: number;
  readonly #now: () => number;
  readonly #stopWatching: () => void;

  #language = "en-IN";
  #detected: string | null = null;
  #turn: Running | null = null;
  /** Bumped by each new utterance, so a superseded one never starts. */
  #generation = 0;
  #segment: { controller: ReadableStreamDefaultController<string>; speech: Speech } | null = null;
  /** The user talked over this part of the reply: the rest of it stays unspoken. */
  #muted = false;
  #pending: (Approval & { expiresAt: number })[] = [];
  /** Approvals already asked about aloud: each is asked once, whichever event comes first. */
  readonly #asked = new Set<string>();
  #browserWorking = false;
  #lastSpoke = 0;
  #progress: NodeJS.Timeout | undefined;
  #closed = false;

  constructor({ api, speaker, relay, progressMs = 15_000, now = Date.now }: ConductorOptions) {
    this.#api = api;
    this.#speaker = speaker;
    this.#relay = relay;
    this.#progressMs = progressMs;
    this.#now = now;
    this.#stopWatching = api.watch((event) => this.#onLive(event));
  }

  /** What speech-to-text says the user is speaking, e.g. "ta-IN". Replies and prompts follow it. */
  set language(detected: string | null) {
    this.#detected = detected;
    this.#language = spokenLanguage(detected);
  }

  get language(): string {
    return this.#language;
  }

  get busy(): boolean {
    return this.#turn !== null;
  }

  /** The user finished saying something. */
  heard(text: string): void {
    const said = text.trim();
    if (!said || this.#closed) return;
    // Expired ones may never be reported closed if the connection dropped.
    this.#pending = this.#pending.filter((a) => a.expiresAt > this.#now());
    if (this.#pending.length) {
      void this.#answer(said);
      return;
    }
    void this.#start(said);
  }

  /** The session is about to end because its time is up. */
  timeUp(): void {
    this.#line(lines(this.#language).timeUp);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#generation++;
    this.#stopWatching();
    clearInterval(this.#progress);
    this.#endSegment();
    if (this.#turn) {
      this.#turn.abort.abort();
      void this.#api.cancel();
    }
  }

  async #start(text: string): Promise<void> {
    const generation = ++this.#generation;
    const previous = this.#turn;
    if (previous) {
      // A new request replaces the one still running, as typing does after Stop.
      previous.abort.abort();
      await this.#api.cancel();
      await previous.done;
    }
    if (generation !== this.#generation || this.#closed) return;
    const abort = new AbortController();
    let finished!: () => void;
    const turn: Running = { abort, done: new Promise((resolve) => { finished = resolve; }) };
    this.#turn = turn;
    try {
      await this.#run(text, abort.signal);
    } finally {
      if (this.#turn === turn) this.#turn = null;
      finished();
    }
  }

  async #run(text: string, signal: AbortSignal): Promise<void> {
    this.#relay({ type: "turn_start", text, language: this.#detected });
    this.#muted = false;
    this.#lastSpoke = this.#now();
    this.#progress = setInterval(() => this.#maybeProgress(), 1000);
    let ended = false;
    try {
      for await (const event of this.#api.chat(text, signal)) {
        if (signal.aborted) break;
        this.#relay({ type: "turn_event", event });
        this.#onTurnEvent(event);
        if (event.type === "done" || event.type === "error") ended = true;
      }
    } finally {
      clearInterval(this.#progress);
      this.#browserWorking = false;
      this.#endSegment();
      // The web app finishes a turn only when told it ended.
      if (!ended) this.#relay({ type: "turn_event", event: { type: "done", reason: "cancelled" } });
    }
  }

  #onTurnEvent(event: TurnEvent): void {
    switch (event.type) {
      case "text":
        this.#speak(event.delta);
        break;
      case "tool":
        // The model has stopped writing for now; speech resumes with its next words.
        this.#endSegment();
        this.#muted = false;
        this.#browserWorking = WORKING.has(event.state);
        break;
      case "error":
        this.#line(event.message);
        break;
      case "done":
        this.#endSegment();
        break;
    }
  }

  /** Streams reply text into speech, a segment at a time. */
  #speak(delta: string): void {
    if (delta === "\n") {
      // The server puts this between the model's rounds: a natural place to pause.
      this.#endSegment();
      this.#muted = false;
      return;
    }
    if (this.#muted) return;
    if (this.#segment?.speech.interrupted) {
      this.#endSegment();
      this.#muted = true;
      return;
    }
    if (!this.#segment) {
      this.#speaker.setLanguage(this.#language);
      let controller!: ReadableStreamDefaultController<string>;
      const stream = new ReadableStream<string>({ start: (c) => { controller = c; } });
      this.#segment = { controller, speech: this.#speaker.say(stream) };
    }
    this.#segment.controller.enqueue(delta);
    this.#lastSpoke = this.#now();
  }

  #endSegment(): void {
    if (!this.#segment) return;
    try {
      this.#segment.controller.close();
    } catch {}
    this.#segment = null;
  }

  /** A whole sentence of VoiceMate's own, shown on screen as well. */
  #line(text: string): void {
    if (this.#closed || !text) return;
    this.#endSegment();
    this.#speaker.setLanguage(this.#language);
    this.#speaker.say(text);
    this.#relay({ type: "said", text });
    this.#lastSpoke = this.#now();
  }

  #maybeProgress(): void {
    if (!this.#browserWorking || this.#segment || this.#pending.length) return;
    if (this.#now() - this.#lastSpoke < this.#progressMs) return;
    const options = lines(this.#language).working;
    this.#line(options[Math.floor(Math.random() * options.length)] ?? "");
  }

  #onLive(event: LiveEvent): void {
    if (this.#closed) return;
    if (event.type === "approval") {
      if (this.#pending.some((a) => a.id === event.approval.id)) return;
      this.#pending.push({ ...event.approval, expiresAt: this.#now() + event.approval.msLeft });
    } else {
      this.#pending = this.#pending.filter((a) => a.id !== event.id);
    }
    this.#askFirst();
  }

  #askFirst(): void {
    const approval = this.#pending[0];
    if (!approval || this.#asked.has(approval.id)) return;
    this.#asked.add(approval.id);
    this.#line(lines(this.#language).ask(approval.site));
  }

  async #answer(text: string): Promise<void> {
    this.#relay({ type: "heard", text });
    const approval = this.#pending[0];
    if (!approval) return;
    const decision = matchDecision(text);
    const say = lines(this.#language);
    if (!decision) {
      this.#line(say.again);
      return;
    }
    const decided = await this.#api.decide(approval.id, decision);
    this.#pending = this.#pending.filter((a) => a.id !== approval.id);
    if (decided) this.#line(decision === "approve" ? say.approved : say.rejected);
    this.#askFirst();
  }
}
