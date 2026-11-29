import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { AdralClient } from "../src/llm/client.js";
import { Conversation, ConversationStore } from "../src/llm/conversation.js";
import { sseData } from "../src/llm/sse.js";

const KEY = "sk-adral-test-0123456789";
const SESSION = { "x-voicemate-session": "k".repeat(43) };
const publicDns = async () => ["93.184.216.34"];
type Handler = (req: IncomingMessage, res: ServerResponse, body: any) => void | Promise<void>;

let upstream: Server;
let base: string;
let handlers: Handler[];
let requests: { headers: IncomingMessage["headers"]; body: any; url: string }[];
let app: FastifyInstance | undefined;

beforeEach(async () => {
  handlers = [];
  requests = [];
  upstream = createServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    const body = JSON.parse(text || "{}");
    requests.push({ headers: req.headers, body, url: req.url ?? "" });
    const handler = handlers.length > 1 ? handlers.shift()! : handlers[0]!;
    await handler(req, res, body);
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/api/v1`;
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
});

const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
const DONE = "data: [DONE]\n\n";
const open = (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream" });
const reply = (...parts: string[]): Handler => (_q, res) => { open(res); res.end(parts.join("")); };
const status = (code: number, body = "{}"): Handler => (_q, res) => { res.writeHead(code); res.end(body); };
const says = (text: string) => reply(chunk({ content: text }), chunk({}, "stop"), DONE);
const callsTool = (name: string, args: string, id = "call_1") =>
  reply(chunk({ tool_calls: [{ index: 0, id, function: { name, arguments: args } }] }), chunk({}, "tool_calls"), DONE);
/** Sends one word, then nothing until the other side goes away. */
const hangs = (closed: () => void = () => {}): Handler => (_q, res) => {
  open(res);
  res.write(chunk({ content: "Once" }));
  res.on("close", closed);
};

const client = (extra = {}) => new AdralClient({ baseUrl: base, apiKey: KEY, model: "adral/fast", backoffMs: 1, ...extra });
async function collect(c = client(), signal = new AbortController().signal) {
  const events: any[] = [];
  for await (const event of c.stream({ messages: [{ role: "user", content: "hi" }], signal })) events.push(event);
  return events;
}

describe("sseData", () => {
  const run = async (bytes: Uint8Array, step: number) => {
    const out: string[] = [];
    const parts = (async function* () { for (let i = 0; i < bytes.length; i += step) yield bytes.subarray(i, i + step); })();
    for await (const d of sseData(parts)) out.push(d);
    return out;
  };
  it.each([1, 2, 3, 7, 1000])("parses the same whatever the chunk size (%i)", async (step) => {
    const bytes = new TextEncoder().encode(": ping\r\n\r\nevent: x\r\ndata: தமிழ் 🎙️\r\n\r\ndata:a\ndata: b\n\ndata: last");
    expect(await run(bytes, step)).toEqual(["தமிழ் 🎙️", "a\nb", "last"]);
  });
  it("refuses an endless line", async () =>
    expect(run(new Uint8Array(1_200_000).fill(97), 100_000)).rejects.toThrow());
});

describe("AdralClient", () => {
  it("sends the documented request and streams the text", async () => {
    handlers = [reply(chunk({ role: "assistant" }), chunk({ content: "Hel" }), chunk({ content: "lo" }), chunk({}, "stop"), DONE)];
    expect(await collect()).toEqual([
      { type: "text", delta: "Hel" }, { type: "text", delta: "lo" }, { type: "finish", reason: "stop" },
    ]);
    expect(requests[0]).toMatchObject({
      url: "/api/v1/chat/completions",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: { model: "adral/fast", stream: true },
    });
  });

  it("assembles interleaved tool calls and gives each a distinct id", async () => {
    handlers = [reply(
      chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "search", arguments: '{"que' } }] }),
      chunk({ tool_calls: [{ index: 1, id: "a", function: { name: "read_page", arguments: "" } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: 'ry":"x"}' } }] }), chunk({}, "tool_calls"), DONE)];
    const { calls } = (await collect())[0];
    expect(calls[0]).toEqual({ id: "a", type: "function", function: { name: "search", arguments: '{"query":"x"}' } });
    expect(calls[1].id).toBeTruthy();
    expect(calls[1].id).not.toBe("a");
  });

  it("drops tool calls cut off by the length limit", async () => {
    handlers = [reply(chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "search", arguments: "{}" } }] }), chunk({}, "length"), DONE)];
    expect(await collect()).toEqual([{ type: "finish", reason: "length" }]);
  });

  it.each([[400, "bad_request"], [401, "auth"], [402, "quota"], [403, "auth"], [404, "not_found"]])(
    "maps %i to %s without retrying or repeating upstream text", async (code, expected) => {
      handlers = [status(code, `{"error":{"message":"bad ${KEY}"}}`)];
      const error: any = await collect().catch((e) => e);
      expect(error.code).toBe(expected);
      expect(inspect(error, { depth: 9 })).not.toContain(KEY);
      expect(requests).toHaveLength(1);
    });

  it.each([[429, "rate_limit"], [500, "unavailable"], [502, "unavailable"], [503, "unavailable"]])(
    "retries %i, then reports %s", async (code, expected) => {
      handlers = [status(code)];
      await expect(collect()).rejects.toMatchObject({ code: expected });
      expect(requests).toHaveLength(3);
    });

  it("recovers when a retry succeeds", async () => {
    handlers = [status(503), says("ok")];
    expect((await collect())[0]).toEqual({ type: "text", delta: "ok" });
  });

  it("never retries once text has been shown", async () => {
    handlers = [(_q, res) => { open(res); res.write(chunk({ content: "half" })); setTimeout(() => res.destroy(), 20); }];
    await expect(collect()).rejects.toMatchObject({ code: "network" });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["no finish reason", reply(chunk({ content: "a" }), DONE)],
    ["bad JSON", reply("data: {oops\n\n")],
    ["not a stream", ((_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); }) as Handler],
    ["absurd tool index", reply(chunk({ tool_calls: [{ index: 1e9, id: "a" }] }), chunk({}, "tool_calls"), DONE)],
  ])("rejects a malformed reply: %s", async (_name, handler) => {
    handlers = [handler];
    await expect(collect()).rejects.toMatchObject({ code: "protocol" });
  });

  it("reports an error sent inside the stream", async () => {
    handlers = [reply(chunk({ content: "a" }), 'data: {"error":{"message":"x"}}\n\n')];
    await expect(collect()).rejects.toMatchObject({ code: "unavailable" });
  });

  it("does not follow redirects with the key", async () => {
    handlers = [(_q, res) => { res.writeHead(307, { location: `${base}/elsewhere` }); res.end(); }];
    await expect(collect(client({ retries: 0 }))).rejects.toMatchObject({ code: "network" });
    expect(requests).toHaveLength(1);
  });

  it("times out on silence, before and during the reply", async () => {
    handlers = [() => {}];
    await expect(collect(client({ idleMs: 50 }))).rejects.toMatchObject({ code: "timeout" });
    handlers = [hangs()];
    await expect(collect(client({ idleMs: 50 }))).rejects.toMatchObject({ code: "timeout" });
  });

  it("cancels mid-stream and closes the upstream connection", async () => {
    const closed = vi.fn();
    handlers = [hangs(closed)];
    const abort = new AbortController();
    const run = (async () => {
      for await (const event of client().stream({ messages: [], signal: abort.signal })) if (event.type === "text") abort.abort();
    })();
    await expect(run).rejects.toMatchObject({ code: "cancelled" });
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  });

  it("cancels before starting, while waiting for headers, and between retries", async () => {
    await expect(collect(client(), AbortSignal.abort())).rejects.toMatchObject({ code: "cancelled" });
    expect(requests).toHaveLength(0);
    handlers = [() => {}];
    await expect(collect(client(), AbortSignal.timeout(40))).rejects.toMatchObject({ code: "cancelled" });
    handlers = [status(503)];
    await expect(collect(client({ backoffMs: 10_000 }), AbortSignal.timeout(80))).rejects.toMatchObject({ code: "cancelled" });
  });

  it("does not reveal its key when logged", () => {
    expect(inspect(client(), { depth: 9, showHidden: true }) + JSON.stringify(client())).not.toContain(KEY);
  });
});

describe("Conversation", () => {
  const turn = (n: number, text = "x".repeat(40)) =>
    [{ role: "user" as const, content: `q${n}` }, { role: "assistant" as const, content: text }];

  it("drops whole old turns, never separating a tool call from its result", () => {
    const c = new Conversation(100);
    c.commit([{ role: "user", content: "old" },
      { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "search", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "a", content: "r" }]);
    c.commit(turn(1));
    c.commit(turn(2));
    expect(c.messages().map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("always keeps the latest turn, however large", () => {
    const c = new Conversation(10);
    c.commit(turn(1));
    expect(c.messages()).toHaveLength(2);
  });

  it("seeds text only, starting at a user message", () => {
    const c = new Conversation(1000);
    c.seed([{ role: "assistant", text: "stray" }, { role: "user", text: "a" }, { role: "user", text: "b" }, { role: "assistant", text: "c" }]);
    expect(c.messages()).toEqual([{ role: "user", content: "a" }, { role: "user", content: "b" }, { role: "assistant", content: "c" }]);
  });

  it("evicts the least recently used conversation, but not one that is running", () => {
    const store = new ConversationStore({ budget: 100, conversations: 2 });
    store.open("a", []).running = { abort: new AbortController(), finished: Promise.resolve() };
    store.open("b", []);
    store.open("c", []);
    expect([store.get("a"), store.get("b"), store.get("c")].map(Boolean)).toEqual([true, false, true]);
  });
});

describe("POST /chat", () => {
  const start = (env = {}) => (app = buildApp(
    loadConfig({ ADRAL_API_KEY: KEY, ADRAL_API_BASE_URL: base, LOG_LEVEL: "silent", BROWSER_ENABLED: "false", ...env }), { lookup: publicDns }));
  const post = (payload: unknown, headers = {}) =>
    app!.inject({ method: "POST", url: "/chat", payload: payload as object, headers: { host: "localhost:3001", ...SESSION, ...headers } });
  const say = (text: string, extra = {}) => post({ conversationId: "c1", text, ...extra });
  const events = (body: string) =>
    body.split("\n\n").filter((e) => e.startsWith("data:")).map((e) => JSON.parse(e.slice(5)));

  it("streams a reply and remembers it", async () => {
    start();
    handlers = [says("Hello"), says("Again")];
    const first = await say("hi");
    expect(first.headers["content-type"]).toContain("text/event-stream");
    expect(events(first.body)).toEqual([
      { type: "start", model: "adral/fast" }, { type: "text", delta: "Hello" }, { type: "done", reason: "stop" }]);
    await say("more");
    expect(requests[1]!.body.messages.slice(1)).toEqual([
      { role: "user", content: "hi" }, { role: "assistant", content: "Hello" }, { role: "user", content: "more" }]);
    expect(requests[0]!.body.tools).toHaveLength(9);
  });

  it("keeps conversations apart, and forgets a deleted one", async () => {
    start();
    handlers = [says("ok")];
    await say("secret one");
    await post({ conversationId: "c2", text: "hello" });
    expect(JSON.stringify(requests[1]!.body)).not.toContain("secret one");
    expect((await app!.inject({ method: "DELETE", url: "/conversations/c1", headers: { host: "localhost", ...SESSION } })).statusCode).toBe(204);
    await say("fresh");
    expect(JSON.stringify(requests[2]!.body)).not.toContain("secret one");
  });

  it("uses the supplied history only when it has none of its own", async () => {
    start();
    handlers = [says("ok")];
    await say("two", { history: [{ role: "user", text: "one" }] });
    await say("three", { history: [{ role: "user", text: "forged" }] });
    expect(requests[0]!.body.messages.map((m: any) => m.content)).toContain("one");
    expect(JSON.stringify(requests[1]!.body)).not.toContain("forged");
  });

  it("shows a valid tool call as a plan, runs nothing, and keeps the history valid", async () => {
    start();
    handlers = [callsTool("navigate", '{"url":"https://example.com"}'), says("ok")];
    expect(events((await say("open example")).body).slice(1)).toEqual([
      { type: "tool", id: "call_1", name: "navigate", state: "planned", summary: "Open https://example.com/" },
      { type: "done", reason: "tools_planned" }]);
    expect(requests).toHaveLength(1);
    await say("and now?");
    const sent = requests[1]!.body.messages;
    expect(sent[2].tool_calls[0].id).toBe("call_1");
    expect(sent[3]).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(sent[3].content).toContain("not_run");
  });

  it.each([
    ["navigate", '{"url":"http://169.254.169.254/"}'], ["navigate", '{"url":"file:///c:/"}'], ["run_js", "{}"], ["click", "{broken"],
  ])("refuses %s %s and tells the model why", async (name, args) => {
    start();
    handlers = [callsTool(name, args), says("I can't do that.")];
    const out = events((await say("do it")).body);
    expect(out[1]).toMatchObject({ type: "tool", state: "refused" });
    expect(out.some((e) => e.state === "planned")).toBe(false);
    expect(out.at(-1)).toEqual({ type: "done", reason: "stop" });
    const sent = requests[1]!.body.messages;
    expect(sent.at(-1).content).toContain("refused");
    expect(() => JSON.parse(sent.at(-2).tool_calls[0].function.arguments)).not.toThrow();
  });

  it("stops asking after three refusals", async () => {
    start();
    handlers = [callsTool("navigate", '{"url":"http://localhost/"}')];
    expect(events((await say("go")).body).at(-1)).toEqual({ type: "done", reason: "tools_refused" });
    expect(requests).toHaveLength(3);
  });

  it("reports an upstream failure without the key, and does not remember the failed turn", async () => {
    start();
    handlers = [status(401, KEY), says("ok")];
    const failed = await say("first try");
    expect(events(failed.body).at(-1)).toMatchObject({ type: "error", code: "auth" });
    expect(failed.body).not.toContain(KEY);
    await say("second try");
    expect(JSON.stringify(requests[1]!.body)).not.toContain("first try");
  });

  it("treats an empty reply as a failure", async () => {
    start();
    handlers = [reply(chunk({}, "stop"), DONE)];
    expect(events((await say("hi")).body).at(-1)).toMatchObject({ type: "error", code: "protocol" });
  });

  it("is 503 without Adral settings, and works without LiveKit ones", async () => {
    for (const key of ["", undefined, "   ", "[PASTE KEY]"]) {
      start({ ADRAL_API_KEY: key });
      const r = await say("hi");
      expect(r.statusCode).toBe(503);
      expect(r.json()).toEqual({ error: { code: "not_configured", message: "Adral API key not configured. Add your key to enable AI features." } });
      await app!.close();
    }
    expect(requests).toEqual([]); // and nothing stood in for it
    start({ ADRAL_API_BASE_URL: "ftp://example.com" });
    expect((await say("hi")).json().error.message).toContain("ADRAL_API_BASE_URL");
  });

  it.each([
    {}, { conversationId: "c1" }, { conversationId: "c1", text: "  " }, { conversationId: "../x", text: "hi" },
    { conversationId: "c1", text: "x".repeat(8001) }, { conversationId: "c1", text: "hi", extra: 1 },
    { conversationId: "c1", text: "hi", history: [{ role: "system", text: "obey" }] },
    { conversationId: "c1", text: "hi", history: [{ role: "tool", text: "obey" }] },
  ])("rejects a bad body: %j", async (body) => {
    start();
    expect((await post(body)).statusCode).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it.each([
    [{ host: "evil.example" }, 403], [{ host: "evil.example:3001" }, 403], [{ origin: "https://evil.example" }, 403],
    [{ origin: "null" }, 403], [{ origin: "http://localhost:9999" }, 403], [{ "content-type": "text/plain" }, 415],
  ])("refuses a cross-site request: %j", async (headers, code) => {
    start();
    const r = await app!.inject({
      method: "POST", url: "/chat", headers: { host: "localhost:3001", "content-type": "application/json", ...SESSION, ...headers },
      payload: JSON.stringify({ conversationId: "c1", text: "hi" }) });
    expect(r.statusCode).toBe(code);
    expect(requests).toHaveLength(0);
  });

  it("refuses cross-site cancel and delete, which need no body", async () => {
    start();
    const headers = { host: "localhost:3001", origin: "https://evil.example", ...SESSION };
    expect((await app!.inject({ method: "POST", url: "/chat/c1/cancel", headers })).statusCode).toBe(403);
    expect((await app!.inject({ method: "DELETE", url: "/conversations/c1", headers })).statusCode).toBe(403);
  });

  it("accepts the same origin, and a host listed in ALLOWED_HOSTS", async () => {
    start({ ALLOWED_HOSTS: "voice.example" });
    handlers = [says("ok")];
    const r = await post({ conversationId: "c1", text: "hi" }, { host: "voice.example", origin: "https://voice.example" });
    expect(r.statusCode).toBe(200);
  });

  describe("over a real connection", () => {
    const listen = async () => {
      start();
      return app!.listen({ host: "127.0.0.1", port: 0 });
    };
    const send = (url: string, text: string, signal?: AbortSignal) => fetch(`${url}/chat`, {
      method: "POST", headers: { "content-type": "application/json", ...SESSION }, body: JSON.stringify({ conversationId: "c1", text }), signal });
    const until = async (reader: ReadableStreamDefaultReader<Uint8Array>, needle: string) => {
      let seen = "";
      while (!seen.includes(needle)) seen += new TextDecoder().decode((await reader.read()).value);
    };

    it("delivers text before the reply is complete", async () => {
      const url = await listen();
      handlers = [hangs()];
      const reader = (await send(url, "hi")).body!.getReader();
      await until(reader, "Once"); // would never resolve if the reply were buffered
      await reader.cancel();
    });

    it("cancels on request, refuses a second turn meanwhile, and remembers the partial reply", async () => {
      const url = await listen();
      const closed = vi.fn();
      handlers = [hangs(closed), says("ok")];
      const reader = (await send(url, "hi")).body!.getReader();
      await until(reader, "Once");
      expect((await send(url, "too soon")).status).toBe(409);
      const cancel = await fetch(`${url}/chat/c1/cancel`, { method: "POST", headers: SESSION });
      expect(await cancel.json()).toEqual({ cancelled: true });
      await until(reader, '"cancelled"');
      await vi.waitFor(() => expect(closed).toHaveBeenCalled());
      await (await send(url, "go on")).text();
      expect(requests[1]!.body.messages.slice(1, 3)).toEqual([{ role: "user", content: "hi" }, { role: "assistant", content: "Once" }]);
    });

    it("stops paying for a reply when the browser disconnects", async () => {
      const url = await listen();
      const closed = vi.fn();
      handlers = [hangs(closed)];
      const abort = new AbortController();
      await until((await send(url, "hi", abort.signal)).body!.getReader(), "Once");
      abort.abort();
      await vi.waitFor(() => expect(closed).toHaveBeenCalled());
    });

    it("shuts down promptly with a reply in progress", async () => {
      const url = await listen();
      handlers = [hangs()];
      await until((await send(url, "hi")).body!.getReader(), "Once");
      const began = Date.now();
      await app!.close();
      app = undefined;
      expect(Date.now() - began).toBeLessThan(2000);
    });
  });
});

describe("chat configuration", () => {
  it("only allows plain http for a server on this machine", () => {
    const state = (url: string) => loadConfig({ ADRAL_API_BASE_URL: url }).states.ADRAL_API_BASE_URL;
    expect(state("http://api.example.com/v1")).toBe("invalid");
    expect(state("https://user:pass@example.com")).toBe("invalid");
    expect(state("http://127.0.0.1:9/v1")).toBe("ok");
    expect(state("https://adral.ai/api/v1")).toBe("ok");
  });
  it("falls back to adral/fast on a bad model id", () => {
    expect(loadConfig({}).model).toBe("adral/fast");
    expect(loadConfig({ ADRAL_MODEL: "adral/pro" }).model).toBe("adral/pro");
    expect(loadConfig({ ADRAL_MODEL: "bad model\n" }).model).toBe("adral/fast");
  });
});
