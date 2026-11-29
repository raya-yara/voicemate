import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openLive, parseLive, type Connection, type LiveMessage } from "./live";

const KEY = "k".repeat(64);
const AUTH = { conversationId: "c1", key: KEY, browser: "chrome" as const, client: "c".repeat(64) };
const state = { status: "idle", url: "https://x.example/", title: "X", tabs: 1, error: null, action: { step: 1, name: "click", summary: "Click", state: "done" } };
const approval = { id: "a1", title: "Click “Send”", reason: "r", site: "x.example", details: [{ label: "Text", value: "hi" }], msLeft: 5000 };

describe("parseLive", () => {
  it("reads state, approvals and their end", () => {
    expect(parseLive(JSON.stringify({ type: "state", state }))).toEqual({ type: "state", state });
    expect(parseLive(JSON.stringify({ type: "approval", approval }), 1000)).toMatchObject({ approval: { id: "a1", expiresAt: 6000, details: approval.details } });
    expect(parseLive('{"type":"approval_closed","id":"a1","outcome":"expired"}')).toEqual({ type: "approval_closed", id: "a1", outcome: "expired" });
  });
  it.each(["", "null", "{", "{}", '{"type":"state"}', '{"type":"state","state":{"status":"odd"}}', '{"type":"approval","approval":{"id":1}}', '{"type":"approval_closed"}',
    JSON.stringify({ type: "approval", approval: { ...approval, msLeft: "x" } })])("ignores %j", (data) => expect(parseLive(data)).toBeNull());
  it("drops a malformed action rather than the whole state", () =>
    expect(parseLive(JSON.stringify({ type: "state", state: { ...state, action: { step: "x" } } }))).toMatchObject({ state: { title: "X", action: null } }));
});

class FakeSocket {
  static all: FakeSocket[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: unknown }) => void;
  onclose?: (e: { code: number }) => void;
  sent: string[] = [];
  closed = false;
  binaryType = "";
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  send(data: string) { this.sent.push(data); }
  close() { this.closed = true; }
  receive(message: object) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

describe("openLive", () => {
  let messages: LiveMessage[], frames: ArrayBuffer[], connections: Connection[], close: () => void;
  const now = () => FakeSocket.all.at(-1)!;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    FakeSocket.all = [];
    [messages, frames, connections] = [[], [], []];
    close = openLive("ws://h/api/live", AUTH, {
      message: (m) => messages.push(m), frame: (f) => frames.push(f), connection: (c) => connections.push(c),
    }, FakeSocket as unknown as typeof WebSocket);
  });
  afterEach(() => {
    close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("sends the key in a message, never in the address", () => {
    now().onopen!();
    expect(JSON.parse(now().sent[0]!)).toEqual({ type: "auth", ...AUTH });
    expect(now().url).not.toContain(KEY);
  });

  it("delivers state and frames", () => {
    now().receive({ type: "ready" });
    now().receive({ type: "state", state });
    now().onmessage!({ data: new ArrayBuffer(3) });
    expect(messages.map((m) => m.type)).toEqual(["ready", "state"]);
    expect(frames).toHaveLength(1);
    expect(connections).toEqual(["connecting", "open"]);
  });

  it("reconnects with growing pauses, authorises again, and resets once connected", () => {
    for (const pause of [500, 1000, 2000]) {
      now().onclose!({ code: 1006 });
      const count = FakeSocket.all.length;
      vi.advanceTimersByTime(pause - 1);
      expect(FakeSocket.all).toHaveLength(count);
      vi.advanceTimersByTime(1);
      expect(FakeSocket.all).toHaveLength(count + 1);
    }
    now().onopen!();
    expect(now().sent).toHaveLength(1);
    now().receive({ type: "ready" });
    now().onclose!({ code: 1006 });
    vi.advanceTimersByTime(500);
    expect(FakeSocket.all).toHaveLength(5);
    expect(connections).toEqual(["connecting", "lost", "lost", "lost", "open", "lost"]);
  });

  it("does not retry when refused", () => {
    now().onclose!({ code: 4001 });
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
    expect(connections.at(-1)).toBe("refused");
  });

  it("ignores everything after it is closed, and an old socket after a new one opens", () => {
    const old = now();
    old.onclose!({ code: 1006 });
    vi.advanceTimersByTime(500);
    old.receive({ type: "state", state });
    expect(messages).toEqual([]);
    close();
    now().receive({ type: "state", state });
    now().onclose!({ code: 1006 });
    vi.advanceTimersByTime(60_000);
    expect(messages).toEqual([]);
    expect(FakeSocket.all).toHaveLength(2);
    expect(now().closed).toBe(true);
  });
});
