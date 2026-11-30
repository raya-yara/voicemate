import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationAction } from "./conversations";
import type { Health } from "./health";
import {
  MIC_REFUSED, parseVoiceMessage, requestVoice, TOPIC_CONTROL, TOPIC_TURN, TurnRecorder, VoiceConnection, voiceReady, voiceStatus,
  type AgentState, type LiveKitModule, type TurnView, type VoiceMessage,
} from "./voice";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("voiceReady", () => {
  const incomplete = (missing: string[], invalid: string[] = []): Health => ({ state: "incomplete", missing, invalid });
  it("is ready when the server has the LiveKit settings, whatever else is missing", () => {
    expect(voiceReady({ state: "ready" })).toBe(true);
    expect(voiceReady(incomplete(["ADRAL_API_KEY"]))).toBe(true);
    expect(voiceReady(incomplete(["LIVEKIT_URL"]))).toBe(false);
    expect(voiceReady(incomplete([], ["LIVEKIT_API_SECRET"]))).toBe(false);
    expect(voiceReady({ state: "unreachable" })).toBe(false);
    expect(voiceReady({ state: "checking" })).toBe(false);
  });
});

describe("parseVoiceMessage", () => {
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  it("reads the worker's messages, turn events the same way as typed ones", () => {
    expect(parseVoiceMessage(bytes({ type: "turn_start", text: "hi", language: "ta-IN" }))).toEqual({ type: "turn_start", text: "hi", language: "ta-IN" });
    expect(parseVoiceMessage(bytes({ type: "turn_start", text: "hi" }))).toEqual({ type: "turn_start", text: "hi", language: null });
    expect(parseVoiceMessage(bytes({ type: "turn_event", event: { type: "text", delta: "Hel" } }))).toEqual({ type: "turn_event", event: { type: "text", delta: "Hel" } });
    expect(parseVoiceMessage(bytes({ type: "turn_event", event: { type: "tool", id: "1", name: "navigate", state: "running", summary: "Open" } })))
      .toEqual({ type: "turn_event", event: { type: "tool", plan: { id: "1", name: "navigate", state: "running", summary: "Open" } } });
    expect(parseVoiceMessage(bytes({ type: "said", text: "Say yes or no." }))).toEqual({ type: "said", text: "Say yes or no." });
    expect(parseVoiceMessage('{"type":"heard","text":"yes"}')).toEqual({ type: "heard", text: "yes" });
  });
  it("ignores anything else", () => {
    for (const value of [null, {}, { type: "turn_start" }, { type: "turn_event", event: { type: "nope" } }, { type: "interrupt" }]) {
      expect(parseVoiceMessage(bytes(value))).toBeNull();
    }
    expect(parseVoiceMessage("not json")).toBeNull();
  });
});

describe("requestVoice", () => {
  const owner = { id: "c1", key: "k".repeat(43) };
  it("asks for a room for this conversation as its owner", async () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    let url = "";
    let init: RequestInit = {};
    vi.stubGlobal("fetch", async (u: string, i: RequestInit) => {
      url = u;
      init = i;
      return Response.json({ serverUrl: "wss://x.livekit.cloud", token: "jwt", maxMinutes: 10 });
    });
    expect(await requestVoice(owner, "docker")).toEqual({ serverUrl: "wss://x.livekit.cloud", token: "jwt", maxMinutes: 10 });
    expect(url).toBe("/api/voice/token");
    expect(JSON.parse(String(init.body))).toEqual({ conversationId: "c1", browser: "docker" });
    const headers = init.headers as Record<string, string>;
    expect(headers["x-voicemate-session"]).toBe(owner.key);
    expect(headers["x-voicemate-client"]).toMatch(/^[0-9a-f]{64}$/);
  });
  it("says why there is no room", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: { code: "busy", message: "Too many people are talking." } }, { status: 429 }));
    expect(await requestVoice(owner, "isolated")).toEqual({ error: "Too many people are talking." });
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("failed");
    });
    expect(await requestVoice(owner, "isolated")).toEqual({ error: "The VoiceMate server can't be reached. Check that it's running, then try again." });
  });
});

describe("voiceStatus", () => {
  it("shows speaking first, then the turn, then listening", () => {
    expect(voiceStatus({ agent: "speaking", turn: true, working: true })).toBe("Speaking");
    expect(voiceStatus({ agent: "listening", turn: true, working: true })).toBe("Browser working");
    expect(voiceStatus({ agent: "thinking", turn: true, working: false })).toBe("Thinking");
    expect(voiceStatus({ agent: "listening", turn: false, working: false })).toBe("Listening");
    expect(voiceStatus({ agent: null, turn: false, working: false })).toBe("Listening");
  });
});

describe("TurnRecorder", () => {
  const setup = () => {
    const actions: ConversationAction[] = [];
    const views: TurnView[] = [];
    const recorder = new TurnRecorder("c1", (a) => actions.push(a), (v) => views.push(v));
    const added = () => actions.flatMap((a) => (a.type === "add" ? a.messages.map((m) => `${m.role}: ${m.text}`) : []));
    return { recorder, actions, views, added, take: (m: VoiceMessage) => recorder.take(m) };
  };

  it("puts a spoken turn in the conversation like a typed one", () => {
    const t = setup();
    t.take({ type: "turn_start", text: "Chennai pathi sollu", language: "ta-IN" });
    expect(t.recorder.view.live).toEqual({ conversationId: "c1", text: "" });
    expect(t.recorder.view.caption).toEqual({ who: "you", text: "Chennai pathi sollu" });
    t.take({ type: "turn_event", event: { type: "start" } });
    t.take({ type: "turn_event", event: { type: "text", delta: "சென்னை " } });
    t.take({ type: "turn_event", event: { type: "tool", plan: { id: "1", name: "navigate", state: "running", summary: "Open a page" } } });
    expect(t.recorder.view.working).toBe(true);
    t.take({ type: "turn_event", event: { type: "tool", plan: { id: "1", name: "navigate", state: "done", summary: "Open a page" } } });
    expect(t.recorder.view.working).toBe(false);
    t.take({ type: "turn_event", event: { type: "text", delta: "1639-ல் நிறுவப்பட்டது." } });
    expect(t.recorder.view.live?.text).toBe("சென்னை 1639-ல் நிறுவப்பட்டது.");
    expect(t.recorder.view.caption).toEqual({ who: "voicemate", text: "சென்னை 1639-ல் நிறுவப்பட்டது." });
    t.take({ type: "turn_event", event: { type: "done", reason: "stop" } });
    expect(t.added()).toEqual(["user: Chennai pathi sollu", "assistant: சென்னை 1639-ல் நிறுவப்பட்டது."]);
    expect(t.actions.every((a) => a.type !== "add" || a.id === "c1")).toBe(true);
    expect(t.recorder.view.live).toBeNull();
    expect(t.recorder.view.plans).toEqual([{ id: "1", name: "navigate", state: "done", summary: "Open a page" }]);
  });

  it("notes how a turn ended when it didn't end normally", () => {
    const t = setup();
    t.take({ type: "turn_start", text: "one", language: null });
    t.take({ type: "turn_event", event: { type: "tool", plan: { id: "1", name: "click", state: "awaiting_approval", summary: "Submit" } } });
    t.take({ type: "turn_event", event: { type: "done", reason: "cancelled" } });
    expect(t.recorder.view.plans[0]!.state).toBe("cancelled");
    t.take({ type: "turn_start", text: "two", language: null });
    t.take({ type: "turn_event", event: { type: "error", message: "Adral API key not configured." } });
    expect(t.added()).toEqual(["user: one", "notice: Stopped.", "user: two", "notice: Adral API key not configured."]);
  });

  it("ends a turn cut off by the next one, or by hanging up", () => {
    const t = setup();
    t.take({ type: "turn_start", text: "one", language: null });
    t.take({ type: "turn_event", event: { type: "text", delta: "Half" } });
    t.take({ type: "turn_start", text: "two", language: null });
    t.take({ type: "turn_event", event: { type: "text", delta: "Also half" } });
    t.recorder.stop();
    t.recorder.stop();
    expect(t.added()).toEqual(["user: one", "assistant: Half", "notice: Stopped.", "user: two", "assistant: Also half", "notice: Stopped."]);
  });

  it("shows answers and its own lines as captions only", () => {
    const t = setup();
    t.take({ type: "said", text: "Say yes or no." });
    expect(t.recorder.view.caption).toEqual({ who: "voicemate", text: "Say yes or no." });
    t.take({ type: "heard", text: "yes" });
    expect(t.recorder.view.caption).toEqual({ who: "you", text: "yes" });
    t.take({ type: "turn_event", event: { type: "text", delta: "stray" } });
    expect(t.actions).toEqual([]);
  });
});

describe("VoiceConnection", () => {
  type Listener = (...args: any[]) => void;
  class FakeRoom {
    static last: FakeRoom;
    listeners = new Map<string, Listener[]>();
    connected: [string, string] | null = null;
    disconnected = 0;
    remoteParticipants = new Map<string, { isAgent: boolean }>();
    published: { data: Uint8Array; options: any }[] = [];
    micOptions: unknown[] = [];
    micFails = false;
    localParticipant = {
      setMicrophoneEnabled: async (on: boolean, options?: unknown) => {
        if (this.micFails && on) throw new DOMException("denied", "NotAllowedError");
        this.micOptions.push([on, options]);
      },
      getTrackPublication: () => ({ track: { kind: "audio" } }),
      publishData: async (data: Uint8Array, options: any) => {
        this.published.push({ data, options });
      },
    };
    constructor() {
      FakeRoom.last = this;
    }
    on(event: string, listener: Listener) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }
    async connect(url: string, token: string) {
      this.connected = [url, token];
    }
    async startAudio() {}
    async disconnect() {
      this.disconnected++;
      this.emit("disconnected");
    }
  }
  const lk = {
    Room: FakeRoom,
    RoomEvent: {
      DataReceived: "dataReceived", ParticipantAttributesChanged: "participantAttributesChanged", ParticipantConnected: "participantConnected",
      TrackSubscribed: "trackSubscribed", ParticipantDisconnected: "participantDisconnected", Disconnected: "disconnected",
    },
    Track: { Kind: { Audio: "audio" }, Source: { Microphone: "microphone" } },
    createAudioAnalyser: () => ({ calculateVolume: () => 0.4, cleanup: async () => {} }),
  } as unknown as LiveKitModule;
  const grant = { serverUrl: "wss://x.livekit.cloud", token: "jwt", maxMinutes: 10 };
  const agent = { isAgent: true };
  const person = { isAgent: false };

  const setup = () => {
    const messages: VoiceMessage[] = [];
    const states: AgentState[] = [];
    const ended: (string | null)[] = [];
    const connection = new VoiceConnection(lk, { message: (m) => messages.push(m), agentState: (s) => states.push(s), ended: (r) => ended.push(r) });
    return { connection, messages, states, ended };
  };

  it("joins the room with the microphone on, and passes on the worker's messages", async () => {
    const t = setup();
    await t.connection.start(grant);
    const room = FakeRoom.last;
    expect(room.connected).toEqual(["wss://x.livekit.cloud", "jwt"]);
    expect(room.micOptions).toEqual([[true, { echoCancellation: true, noiseSuppression: true, autoGainControl: true }]]);
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    room.emit("dataReceived", encode({ type: "heard", text: "yes" }), agent, 0, TOPIC_TURN);
    room.emit("dataReceived", encode({ type: "heard", text: "elsewhere" }), agent, 0, "other");
    room.emit("dataReceived", new TextEncoder().encode("{oops"), agent, 0, TOPIC_TURN);
    expect(t.messages).toEqual([{ type: "heard", text: "yes" }]);

    room.emit("participantAttributesChanged", { "lk.agent.state": "speaking" }, agent);
    room.emit("participantAttributesChanged", { "lk.agent.state": "speaking" }, person);
    room.emit("participantAttributesChanged", { "lk.agent.state": "dancing" }, agent);
    expect(t.states).toEqual(["speaking"]);
    expect(t.connection.levels()).toEqual({ input: 0.4, output: 0 });
    t.connection.end();
  });

  it("interrupts by asking the worker, and mutes the microphone", async () => {
    const t = setup();
    await t.connection.start(grant);
    t.connection.interrupt();
    const room = FakeRoom.last;
    await new Promise((r) => setTimeout(r, 0));
    expect(room.published).toHaveLength(1);
    expect(room.published[0]!.options).toEqual({ reliable: true, topic: TOPIC_CONTROL });
    expect(JSON.parse(new TextDecoder().decode(room.published[0]!.data))).toEqual({ type: "interrupt" });
    await t.connection.setMuted(true);
    expect(room.micOptions.at(-1)).toEqual([false, undefined]);
    t.connection.end();
  });

  it("hangs up once, and says why when it wasn't this page that ended it", async () => {
    const t = setup();
    await t.connection.start(grant);
    FakeRoom.last.emit("participantConnected", agent);
    FakeRoom.last.emit("participantDisconnected", agent);
    t.connection.end();
    expect(t.ended).toEqual(["VoiceMate has left the call."]);
    expect(FakeRoom.last.disconnected).toBe(1);

    const u = setup();
    await u.connection.start(grant);
    u.connection.end();
    u.connection.end();
    expect(u.ended).toEqual([null]);
  });

  it("gives up if VoiceMate's voice never joins", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.connection.start(grant);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(t.ended).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.ended).toEqual(["VoiceMate's voice isn't answering. The voice service may not be running."]);
  });

  it("says so when the microphone is refused, without reporting a call that never was", async () => {
    const t = setup();
    const start = t.connection.start(grant);
    FakeRoom.last.micFails = true;
    await expect(start).rejects.toThrow(MIC_REFUSED);
    expect(t.ended).toEqual([]);
    expect(FakeRoom.last.disconnected).toBe(1);
  });
});
