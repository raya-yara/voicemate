import { afterEach, describe, expect, it, vi } from "vitest";
import { decideApproval, historyFor, parseEvent, readEvents, streamChat, withPlan } from "./chat";
import { active, initialState, parseState, reducer, titleOf } from "./conversations";
import { clientKey, parseBrowsers, parseStatus } from "./chrome";
import { needsKey, NO_KEY, parseHealth, wrongSettings } from "./health";

const add = (id: string, text: string) => ({ type: "add" as const, id, messages: [{ role: "user" as const, text }] });
const say = (state: ReturnType<typeof initialState>, text: string) => reducer(state, add(state.activeId, text));

describe("conversations", () => {
  it("adds messages to the active conversation and titles it from the first", () => {
    const state = say(say(initialState(), "hello\n there"), "again");
    expect(active(state).messages.map((m) => m.text)).toEqual(["hello\n there", "again"]);
    expect(titleOf(active(state))).toBe("hello there");
  });

  it("starts a new conversation, but never a second blank one", () => {
    const state = reducer(say(initialState(), "one"), { type: "new" });
    expect(state.conversations).toHaveLength(2);
    expect(active(state).messages).toEqual([]);
    expect(reducer(state, { type: "new" }).conversations).toHaveLength(2);
  });

  it("clears only the active conversation", () => {
    let state = say(initialState(), "keep");
    const keepId = state.activeId;
    state = reducer(say(reducer(state, { type: "new" }), "drop"), { type: "clear" });
    expect(active(state).messages).toEqual([]);
    expect(active(reducer(state, { type: "open", id: keepId })).messages[0]!.text).toBe("keep");
  });

  it("adds a late reply to the conversation it belongs to, and drops it if that was cleared", () => {
    let state = say(initialState(), "first");
    const id = state.activeId;
    state = reducer(state, { type: "new" });
    const late = reducer(state, add(id, "late"));
    expect(active(late).messages).toEqual([]);
    expect(late.conversations.find((c) => c.id === id)!.messages).toHaveLength(2);
    const cleared = reducer(reducer(state, { type: "open", id }), { type: "clear" });
    expect(cleared.activeId).not.toBe(id);
    expect(reducer(cleared, add(id, "late"))).toBe(cleared);
  });

  it("ignores opening an unknown conversation", () => {
    const state = initialState();
    expect(reducer(state, { type: "open", id: "nope" })).toBe(state);
  });

  it("round-trips through storage", () => {
    const state = say(initialState(), "saved");
    expect(parseState(JSON.stringify(state))).toEqual(state);
  });

  it.each([null, "", "{", "null", "[]", '{"conversations":5}', '{"conversations":[{"id":1}]}'])(
    "survives bad saved data: %j",
    (json) => expect(parseState(json).conversations).toHaveLength(1),
  );
});

describe("connecting Chrome", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps one long random key for this browser, replacing a damaged one", () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    const key = clientKey();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(clientKey()).toBe(key);
    saved.set("voicemate.client", "damaged");
    expect(clientKey()).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([null, {}, "<html>", { available: true, paired: true, yours: "yes", connected: true }])("does not believe %j about Chrome", (body) =>
    expect(parseStatus(body)).toBeNull());

  it("reads which browsers there are, keeping the server's order and ignoring what it doesn't know", () => {
    expect(parseBrowsers({ modes: ["docker"], docker: { state: "starting", message: "m" } })).toEqual({ modes: ["docker"], docker: { state: "starting", message: "m" } });
    expect(parseBrowsers({ modes: ["chrome", "isolated", "toaster"], docker: null })).toEqual({ modes: ["chrome", "isolated"], docker: null });
    for (const bad of [null, {}, "<html>", { modes: "docker" }]) expect(parseBrowsers(bad)).toBeNull();
    expect(parseBrowsers({ modes: ["docker"], docker: { state: "odd", message: "m" } })!.docker).toBeNull();
  });

  it("sends the choice of browser and this browser's key with each message", async () => {
    let sent: RequestInit = {};
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => { sent = init; return new Response("{}", { status: 409 }); });
    const conversation = { id: "c", key: "k".repeat(64), messages: [], updatedAt: 1 };
    for await (const _ of streamChat({ conversation, text: "hi", browser: "chrome" }, new AbortController().signal)) { /* to the end */ }
    expect(JSON.parse(String(sent.body)).browser).toBe("chrome");
    expect((sent.headers as Record<string, string>)["x-voicemate-client"]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("without an API key", () => {
  const health = (missing: string[], invalid: string[] = []) => parseHealth({ service: "voicemate-server", config: { missing, invalid } });
  it("says exactly what the server says, and only for a missing key", () => {
    expect(NO_KEY).toBe("Adral API key not configured. Add your key to enable AI features.");
    expect(needsKey(health(["ADRAL_API_KEY", "LIVEKIT_URL"]))).toBe(true);
    for (const h of [health([]), health(["LIVEKIT_URL"]), health([], ["ADRAL_API_KEY"]), parseHealth(null)]) expect(needsKey(h)).toBe(false);
  });
  it("treats settings for voice as optional, but not ones that are wrong", () => {
    expect(wrongSettings(health(["LIVEKIT_URL"]))).toEqual([]);
    expect(wrongSettings(health([], ["LIVEKIT_URL"]))).toEqual(["LIVEKIT_URL"]);
  });
});

describe("parseHealth", () => {
  const body = (missing: string[], invalid: string[]) => ({ service: "voicemate-server", config: { missing, invalid } });
  it("recognises ready and incomplete", () => {
    expect(parseHealth(body([], []))).toEqual({ state: "ready" });
    expect(parseHealth(body(["A"], ["B"]))).toEqual({ state: "incomplete", missing: ["A"], invalid: ["B"] });
  });
  it.each([null, {}, "<html>", { service: "other", config: { missing: [], invalid: [] } }])(
    "treats %j as unreachable",
    (value) => expect(parseHealth(value)).toEqual({ state: "unreachable" }),
  );
});

describe("chat stream", () => {
  afterEach(() => vi.unstubAllGlobals());
  const bodyOf = (text: string, step: number) => {
    const bytes = new TextEncoder().encode(text);
    return new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += step) c.enqueue(bytes.slice(i, i + step));
        c.close();
      },
    });
  };
  const collect = async (items: AsyncGenerator<any>) => {
    const out: any[] = [];
    for await (const item of items) out.push(item);
    return out;
  };
  const run = (signal = new AbortController().signal) =>
    collect(streamChat({ conversation: { id: "c", key: "k".repeat(64), messages: [], updatedAt: 1 }, text: "hi", browser: "isolated" }, signal));

  it.each([1, 2, 5, 999])("reads events whatever the chunk size (%i)", async (step) => {
    const text = ': x\n\ndata: {"type":"text","delta":"வணக்கம்"}\r\n\ndata: {"type":"done","reason":"stop"}\n\n';
    expect(await collect(readEvents(bodyOf(text, step)))).toEqual([
      { type: "text", delta: "வணக்கம்" }, { type: "done", reason: "stop" }]);
  });

  it.each(["", "null", "{", '{"type":"text"}', '{"type":"done","reason":"x"}',
    '{"type":"tool","id":"1","name":"a","state":"ran"}', '{"type":"tool","id":"1","name":"a","state":"planned"}'])(
    "ignores an unrecognised event: %j", (data) => expect(parseEvent(data)).toBeNull());

  it("reports a stream that ends without an ending", async () => {
    vi.stubGlobal("fetch", async () => new Response(bodyOf('data: {"type":"text","delta":"a"}\n\n', 9)));
    expect((await run()).map((e) => e.type)).toEqual(["text", "error"]);
  });

  it("shows the server's own message for a refused request", async () => {
    vi.stubGlobal("fetch", async () => new Response('{"error":{"message":"Not set up"}}', { status: 503 }));
    expect(await run()).toEqual([{ type: "error", message: "Not set up" }]);
  });

  it("reports an unreachable server, but stays quiet when stopped", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("failed"); });
    expect((await run())[0].type).toBe("error");
    expect(await run(AbortSignal.abort())).toEqual([]);
  });

  it("reads every action state, and replaces an action's earlier one", () => {
    const event = (state: string) => parseEvent(JSON.stringify({ type: "tool", id: "1", name: "click", state, summary: "Click" }));
    for (const state of ["planned", "running", "done", "failed", "awaiting_approval", "rejected", "cancelled"]) expect(event(state)).toMatchObject({ plan: { state } });
    const one = { id: "1", name: "click", state: "running" as const, summary: "Click" };
    const two = { ...one, id: "2" };
    expect(withPlan(withPlan([one], two), { ...one, state: "done" })).toEqual([{ ...one, state: "done" }, two]);
  });

  it("sends the key with every request, and reports an answer that did not arrive", async () => {
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response('{"error":{"message":"Expired"}}', { status: 410 });
    });
    const owner = { id: "c", key: "k".repeat(64) };
    expect(await decideApproval(owner, "a1", true)).toBe("Expired");
    await run();
    expect(calls.every(([, init]) => (init.headers as Record<string, string>)["x-voicemate-session"] === owner.key)).toBe(true);
    expect(JSON.parse(String(calls[0]![1].body))).toEqual({ conversationId: "c", decision: "approve" });
    vi.stubGlobal("fetch", async () => { throw new TypeError("x"); });
    expect(await decideApproval(owner, "a1", true)).toBeTruthy();
  });

  it("gives each conversation its own long random key, including older saved ones", () => {
    const a = initialState().conversations[0]!, b = initialState().conversations[0]!;
    expect(a.key).toMatch(/^[0-9a-f]{64}$/);
    expect(a.key).not.toBe(b.key);
    const old = parseState('{"activeId":"x","conversations":[{"id":"x","messages":[],"updatedAt":1}]}');
    expect(old.conversations[0]!.key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("sends only what was said, never notices", () =>
    expect(historyFor([
      { id: "1", role: "user", text: "a", at: 1 }, { id: "2", role: "notice", text: "n", at: 1 }, { id: "3", role: "assistant", text: "b", at: 1 },
    ])).toEqual([{ role: "user", text: "a" }, { role: "assistant", text: "b" }]));
});
