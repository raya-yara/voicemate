import { afterEach, describe, expect, it, vi } from "vitest";
import { historyFor, parseEvent, readEvents, streamChat } from "./chat";
import { active, initialState, parseState, reducer, titleOf } from "./conversations";
import { parseHealth } from "./health";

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
    collect(streamChat({ conversationId: "c", text: "hi", history: [] }, signal));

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

  it("sends only what was said, never notices", () =>
    expect(historyFor([
      { id: "1", role: "user", text: "a", at: 1 }, { id: "2", role: "notice", text: "n", at: 1 }, { id: "3", role: "assistant", text: "b", at: 1 },
    ])).toEqual([{ role: "user", text: "a" }, { role: "assistant", text: "b" }]));
});
