import { describe, expect, it } from "vitest";
import { active, initialState, parseState, reducer, titleOf } from "./conversations";
import { parseHealth } from "./health";

const say = (text: string) => ({ type: "add" as const, messages: [{ role: "user" as const, text }] });

describe("conversations", () => {
  it("adds messages to the active conversation and titles it from the first", () => {
    const state = reducer(reducer(initialState(), say("hello\n there")), say("again"));
    expect(active(state).messages.map((m) => m.text)).toEqual(["hello\n there", "again"]);
    expect(titleOf(active(state))).toBe("hello there");
  });

  it("starts a new conversation, but never a second blank one", () => {
    const state = reducer(reducer(initialState(), say("one")), { type: "new" });
    expect(state.conversations).toHaveLength(2);
    expect(active(state).messages).toEqual([]);
    expect(reducer(state, { type: "new" }).conversations).toHaveLength(2);
  });

  it("clears only the active conversation", () => {
    let state = reducer(initialState(), say("keep"));
    const keepId = state.activeId;
    state = reducer(reducer(reducer(state, { type: "new" }), say("drop")), { type: "clear" });
    expect(active(state).messages).toEqual([]);
    expect(active(reducer(state, { type: "open", id: keepId })).messages[0]!.text).toBe("keep");
  });

  it("ignores opening an unknown conversation", () => {
    const state = initialState();
    expect(reducer(state, { type: "open", id: "nope" })).toBe(state);
  });

  it("round-trips through storage", () => {
    const state = reducer(initialState(), say("saved"));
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
