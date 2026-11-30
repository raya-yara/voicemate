import type { ReadableStream } from "node:stream/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conductor, type Speaker } from "../src/conductor.js";
import type { TurnEvent, VoiceMessage } from "../src/protocol.js";
import type { Approval, LiveEvent, ServerApi } from "../src/server-api.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 10; i++) await tick();
};

/** A chat turn the test feeds one event at a time. */
class Script {
  readonly events: TurnEvent[] = [];
  #wake: (() => void) | null = null;
  #ended = false;
  push(...events: TurnEvent[]) {
    this.events.push(...events);
    this.#wake?.();
  }
  end() {
    this.#ended = true;
    this.#wake?.();
  }
  async *run(signal: AbortSignal): AsyncGenerator<TurnEvent, void> {
    for (;;) {
      if (signal.aborted) return;
      const next = this.events.shift();
      if (next) {
        yield next;
        if (next.type === "done" || next.type === "error") return;
        continue;
      }
      if (this.#ended) return;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
  }
}

function setup(options: { progressMs?: number; now?: () => number } = {}) {
  const scripts: Script[] = [];
  const asked: string[] = [];
  const decisions: [string, string][] = [];
  let live: ((event: LiveEvent) => void) | null = null;
  let cancels = 0;
  const api: ServerApi = {
    chat: (text, signal) => {
      asked.push(text);
      const script = new Script();
      scripts.push(script);
      return script.run(signal);
    },
    cancel: async () => {
      cancels++;
    },
    decide: async (id, decision) => {
      decisions.push([id, decision]);
      return true;
    },
    watch: (onEvent) => {
      live = onEvent;
      return () => {
        live = null;
      };
    },
  };
  /** Everything spoken: whole lines, and streamed segments once they close. */
  const spoken: string[] = [];
  const speeches: { interrupted: boolean }[] = [];
  const languages: string[] = [];
  const speaker: Speaker = {
    say(text) {
      const speech = { interrupted: false };
      speeches.push(speech);
      if (typeof text === "string") spoken.push(text);
      else void read(text).then((all) => spoken.push(all));
      return speech;
    },
    setLanguage: (language) => languages.push(language),
  };
  const relayed: VoiceMessage[] = [];
  const conductor = new Conductor({ api, speaker, relay: (m) => relayed.push(m), ...options });
  return {
    conductor, scripts, asked, decisions, spoken, speeches, languages, relayed,
    live: (event: LiveEvent) => live?.(event),
    get cancels() {
      return cancels;
    },
    get watching() {
      return live !== null;
    },
  };
}

async function read(stream: ReadableStream<string>): Promise<string> {
  let all = "";
  for await (const part of stream) all += part;
  return all;
}

const approval = (id: string, site = "example.com"): Approval => ({ id, title: "Submit the form", reason: "", site, details: [], msLeft: 60_000 });

afterEach(() => {
  vi.useRealTimers();
});

describe("Conductor", () => {
  it("runs what the user said as a chat turn, relays it, and speaks the reply", async () => {
    const t = setup();
    t.conductor.language = "ta-IN";
    t.conductor.heard("  Chennai pathi oru fact sollu ");
    await settle();
    expect(t.asked).toEqual(["Chennai pathi oru fact sollu"]);
    t.scripts[0]!.push({ type: "start", model: "m" }, { type: "text", delta: "சென்னை " }, { type: "text", delta: "1639-ல் நிறுவப்பட்டது." }, { type: "done", reason: "stop" });
    await settle();
    expect(t.spoken).toEqual(["சென்னை 1639-ல் நிறுவப்பட்டது."]);
    expect(t.languages).toEqual(["ta-IN"]);
    expect(t.relayed[0]).toEqual({ type: "turn_start", text: "Chennai pathi oru fact sollu", language: "ta-IN" });
    expect(t.relayed.slice(1).map((m) => m.type === "turn_event" && m.event.type)).toEqual(["start", "text", "text", "done"]);
    expect(t.conductor.busy).toBe(false);
  });

  it("speaks a segment at a time: before browser work, between rounds, and after", async () => {
    const t = setup();
    t.conductor.heard("open wikipedia");
    await settle();
    t.scripts[0]!.push(
      { type: "text", delta: "Opening Wikipedia." },
      { type: "tool", id: "1", name: "navigate", state: "running", summary: "Open https://en.wikipedia.org" },
      { type: "tool", id: "1", name: "navigate", state: "done", summary: "Open https://en.wikipedia.org" },
      { type: "text", delta: "\n" }, { type: "text", delta: "It's open." },
      { type: "done", reason: "stop" },
    );
    await settle();
    expect(t.spoken).toEqual(["Opening Wikipedia.", "It's open."]);
  });

  it("stops speaking the rest of a part the user talked over, and speaks again after it", async () => {
    const t = setup();
    t.conductor.heard("tell me a long story");
    await settle();
    t.scripts[0]!.push({ type: "text", delta: "Once upon " });
    await settle();
    t.speeches[0]!.interrupted = true;
    t.scripts[0]!.push({ type: "text", delta: "a time, " }, { type: "text", delta: "there was" }, { type: "text", delta: "\n" }, { type: "text", delta: "The end." }, { type: "done", reason: "stop" });
    await settle();
    expect(t.spoken).toEqual(["Once upon ", "The end."]);
  });

  it("a new request cancels the one still running, and that one is reported as ended", async () => {
    const t = setup();
    t.conductor.heard("search for cats");
    await settle();
    t.scripts[0]!.push({ type: "text", delta: "Searching" });
    await settle();
    t.conductor.heard("no, search for dogs");
    await settle();
    expect(t.cancels).toBe(1);
    expect(t.asked).toEqual(["search for cats", "no, search for dogs"]);
    const ends = t.relayed.filter((m) => m.type === "turn_event" && m.event.type === "done");
    expect(ends).toEqual([{ type: "turn_event", event: { type: "done", reason: "cancelled" } }]);
    const starts = t.relayed.filter((m) => m.type === "turn_start").map((m) => m.type === "turn_start" && m.text);
    expect(starts).toEqual(["search for cats", "no, search for dogs"]);
  });

  it("only the last of several quick requests runs", async () => {
    const t = setup();
    t.conductor.heard("one");
    await settle();
    t.conductor.heard("two");
    t.conductor.heard("three");
    await settle();
    expect(t.asked).toEqual(["one", "three"]);
  });

  it("asks for approval aloud and takes a spoken yes, without starting a turn", async () => {
    const t = setup();
    t.conductor.language = "en-IN";
    t.conductor.heard("submit the form");
    await settle();
    t.live({ type: "approval", approval: approval("a".repeat(32)) });
    expect(t.spoken.at(-1)).toBe("I need your OK to continue on example.com. Say yes or no.");
    expect(t.relayed.at(-1)).toEqual({ type: "said", text: "I need your OK to continue on example.com. Say yes or no." });

    t.conductor.heard("hmm, what?");
    await settle();
    expect(t.spoken.at(-1)).toBe("Sorry, was that a yes or a no?");
    expect(t.decisions).toEqual([]);

    t.conductor.heard("yes");
    await settle();
    expect(t.decisions).toEqual([["a".repeat(32), "approve"]]);
    expect(t.spoken.at(-1)).toBe("Okay, going ahead.");
    expect(t.asked).toEqual(["submit the form"]);
    expect(t.relayed.filter((m) => m.type === "heard").map((m) => m.type === "heard" && m.text)).toEqual(["hmm, what?", "yes"]);

    // Once answered, speech is a request again.
    t.live({ type: "approval_closed", id: "a".repeat(32), outcome: "approved" });
    t.scripts[0]!.push({ type: "done", reason: "stop" });
    await settle();
    t.conductor.heard("thanks, now search for dogs");
    await settle();
    expect(t.asked).toEqual(["submit the form", "thanks, now search for dogs"]);
  });

  it("asks in the language the user speaks, and asks each approval once", async () => {
    const t = setup();
    t.conductor.language = "ta-IN";
    t.live({ type: "approval", approval: approval("b".repeat(32), "") });
    t.live({ type: "approval", approval: approval("b".repeat(32), "") });
    t.live({ type: "approval", approval: approval("c".repeat(32), "") });
    expect(t.spoken).toEqual(["தொடர உங்க அனுமதி வேணும். ஆமா இல்லன்னா வேண்டாம்னு சொல்லுங்க."]);
    t.conductor.heard("வேண்டாம்");
    await settle();
    expect(t.decisions).toEqual([["b".repeat(32), "reject"]]);
    // The closed event and the answer both lead to the next one; it is still asked only once.
    t.live({ type: "approval_closed", id: "b".repeat(32), outcome: "rejected" });
    expect(t.spoken.filter((s) => s.startsWith("தொடர"))).toHaveLength(2);
    expect(t.spoken).toContain("சரி, செய்யமாட்டேன்.");
  });

  it("forgets an approval whose time ran out, even if nobody said it closed", async () => {
    let time = 0;
    const t = setup({ now: () => time });
    t.live({ type: "approval", approval: { ...approval("d".repeat(32)), msLeft: 5000 } });
    time = 5000;
    t.conductor.heard("search for cats");
    await settle();
    expect(t.asked).toEqual(["search for cats"]);
    expect(t.decisions).toEqual([]);
  });

  it("says it is still working when the browser has been busy and quiet for a while", async () => {
    vi.useFakeTimers();
    let time = 0;
    const t = setup({ progressMs: 15_000, now: () => time });
    t.conductor.heard("find the cheapest flight");
    await vi.advanceTimersByTimeAsync(0);
    t.scripts[0]!.push({ type: "tool", id: "1", name: "navigate", state: "running", summary: "Open a site" });
    await vi.advanceTimersByTimeAsync(0);
    time = 14_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.spoken).toEqual([]);
    time = 15_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.spoken).toHaveLength(1);
    expect(["Still working on it.", "Almost there.", "Still on it."]).toContain(t.spoken[0]);
    t.scripts[0]!.push({ type: "tool", id: "1", name: "navigate", state: "done", summary: "Open a site" });
    await vi.advanceTimersByTimeAsync(0);
    time = 60_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.spoken).toHaveLength(1);
    t.conductor.close();
  });

  it("speaks a failure, and stops everything when closed", async () => {
    const t = setup();
    t.conductor.heard("hello");
    await settle();
    t.scripts[0]!.push({ type: "error", code: "not_configured", message: "Adral API key not configured." });
    await settle();
    expect(t.spoken).toEqual(["Adral API key not configured."]);

    t.conductor.heard("again");
    await settle();
    t.conductor.close();
    await settle();
    expect(t.cancels).toBe(1);
    expect(t.watching).toBe(false);
    t.conductor.heard("anyone there?");
    t.live({ type: "approval", approval: approval("e".repeat(32)) });
    await settle();
    expect(t.asked).toEqual(["hello", "again"]);
    expect(t.spoken).toEqual(["Adral API key not configured."]);
  });
});
