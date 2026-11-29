// The whole server: a scripted model, real HTTP, a real WebSocket and a real Chromium.

import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { SessionKeys } from "../src/guard.js";
import { AdralError, type CompletionClient, type CompletionEvent, type CompletionRequest } from "../src/llm/types.js";
import { checkUrl, protectHosts } from "../src/tools/url-guard.js";
import { fakeInternet, OPTIONS, type FakeInternet } from "./fake-internet.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const KEY = "a".repeat(43);
const OTHER = "b".repeat(43);
const HOME = "shop.example.com/";
type Step = (request: CompletionRequest) => CompletionEvent[] | Promise<CompletionEvent[]>;

let net: FakeInternet;
let app: FastifyInstance;
let origin: string;
let script: Step[];
let requests: CompletionRequest[];
const sockets: Viewer[] = [];

const model: CompletionClient = {
  model: "adral/fast",
  async *stream(request) {
    requests.push(structuredClone({ messages: request.messages, tools: request.tools }) as CompletionRequest);
    const step = script.length > 1 ? script.shift()! : script[0]!;
    for (const event of await step(request)) {
      if (request.signal.aborted) throw new AdralError("cancelled");
      yield event;
    }
  },
};
const says = (delta: string): Step => () => [{ type: "text", delta }, { type: "finish", reason: "stop" }];
let n = 0;
const calls = (...list: [string, object][]): CompletionEvent[] => [
  { type: "tool_calls", calls: list.map(([name, args]) => ({ id: `t${n++}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) },
  { type: "finish", reason: "tool_calls" },
];
const tool = (name: string, args: object = {}): Step => () => calls([name, args]);
/** Uses a ref from the page it has just been shown, as a model does. */
const onElement = (name: string, label: string, args: object = {}): Step => ({ messages }) => {
  const page = JSON.parse(messages.findLast((m) => m.role === "tool")!.content!).untrusted_page;
  return calls([name, { ref: page.elements.find((e: any) => e.name === label).ref, ...args }]);
};

interface Viewer {
  ws: WebSocket;
  messages: any[];
  frames: Buffer[];
  code: Promise<number>;
  last(type: string): any;
}
function connect(headers: Record<string, string> = { origin }): Viewer {
  const ws = new WebSocket(`${origin.replace("http", "ws")}/live`, { headers });
  const v: Viewer = {
    ws, messages: [], frames: [],
    code: new Promise((resolve) => ws.on("close", (code) => resolve(code))),
    last: (type) => v.messages.findLast((m) => m.type === type),
  };
  ws.on("error", () => {});
  ws.on("message", (data, binary) => (binary ? v.frames.push(data as Buffer) : v.messages.push(JSON.parse(String(data)))));
  sockets.push(v);
  return v;
}
async function watch(conversationId = "c1", key = KEY): Promise<Viewer> {
  const v = connect();
  await new Promise((r) => v.ws.once("open", r));
  v.ws.send(JSON.stringify({ type: "auth", conversationId, key }));
  await vi.waitFor(() => expect(v.last("state")).toBeTruthy());
  return v;
}

const post = (path: string, body: object, key = KEY, method = "POST", signal?: AbortSignal) =>
  fetch(origin + path, { method, signal, headers: { "content-type": "application/json", "x-voicemate-session": key, origin }, body: JSON.stringify(body) });
async function chat(text: string, { id = "c1", key = KEY } = {}) {
  const response = await post("/chat", { conversationId: id, text }, key);
  return (await response.text()).split("\n\n").filter((e) => e.startsWith("data:")).map((e) => JSON.parse(e.slice(5)));
}
const decide = (id: string, decision: string, key = KEY, conversationId = "c1") => post(`/approvals/${id}`, { conversationId, decision }, key);
const approvalOn = async (v: Viewer) => {
  await vi.waitFor(() => expect(v.last("approval")).toBeTruthy(), 8000);
  return v.last("approval").approval;
};
const sent = () => net.requests.filter((r) => r.method === "POST");
const toolResults = (request: CompletionRequest) => request.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content!));

async function boot(browser: Partial<typeof OPTIONS> = {}, extra: { authMs?: number; pingMs?: number } = {}) {
  const config = { ...loadConfig({ LOG_LEVEL: "silent" }), browser: { ...OPTIONS, ...browser } };
  app = buildApp(config, { client: model, ...net.network, ...extra });
  await app.listen({ host: "127.0.0.1", port: 0 });
  origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}
beforeAll(async () => { net = await fakeInternet(); });
afterAll(() => net.stop());
beforeEach(() => {
  net.reset();
  requests = [];
  script = [says("ok")];
});
afterEach(async () => {
  for (const v of sockets.splice(0)) v.ws.terminate();
  await app.close();
});

const FORM = "<form action='/send' method=post><label>Message <input name=m></label><button>Send</button></form>";

describe("end to end", () => {
  beforeEach(() => boot());

  it("navigates, reads, clicks and answers, while the panel follows", async () => {
    net.pages.set(HOME, net.html("Shop", "<main>Welcome</main><a href='/two'>Details</a>"));
    net.pages.set("shop.example.com/two", net.html("Two", "The price is 42 rupees"));
    const v = await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), tool("read_page"), onElement("click", "Details"), tool("read_page"), says("It costs 42 rupees.")];
    const events = await chat("How much is it?");
    expect(events.filter((e) => e.type === "tool").map((e) => `${e.name}:${e.state}`)).toEqual([
      "navigate:running", "navigate:done", "read_page:running", "read_page:done", "click:running", "click:running", "click:done", "read_page:running", "read_page:done"]);
    expect(events.at(-2)).toEqual({ type: "text", delta: "It costs 42 rupees." });
    expect(events.at(-1)).toEqual({ type: "done", reason: "stop" });
    expect(toolResults(requests[4]!).at(-1).untrusted_page.text).toContain("42 rupees");
    await vi.waitFor(() => expect(v.last("state").state).toMatchObject({
      status: "idle", url: "http://shop.example.com/two", title: "Two", action: { step: 4, name: "read_page", state: "done" } }));
    await vi.waitFor(() => expect(v.frames.length).toBeGreaterThan(0));
    expect([...v.frames[0]!.subarray(0, 2)]).toEqual([0xff, 0xd8]);
    const states = v.messages.filter((m) => m.type === "state").map((m) => m.state);
    expect(states.some((s) => s.status === "loading")).toBe(true);
    expect(states.some((s) => s.action?.state === "running")).toBe(true);
  });

  it("keeps the browser open between messages", async () => {
    net.pages.set(HOME, net.html("Shop", "x"));
    await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), says("Opened."), tool("extract_text"), says("Done.")];
    await chat("open it");
    expect((await chat("read it")).some((e) => e.name === "extract_text" && e.state === "done")).toBe(true);
    expect(net.requests.filter((r) => r.url === HOME)).toHaveLength(1);
  });

  it("gives failures back to the model and skips the rest of the batch", async () => {
    await watch();
    script = [() => calls(["click", { ref: "e1" }], ["read_page", {}]), says("Nothing is open.")];
    const events = await chat("click it");
    expect(events.filter((e) => e.type === "tool").map((e) => e.state)).toEqual(["running", "failed"]);
    expect(toolResults(requests[1]!)).toMatchObject([{ status: "error", code: "no_page" }, { status: "skipped" }]);
  });

  it.each([["navigate", { url: "http://127.0.0.1/" }], ["run_js", { code: "1" }], ["click", { ref: "body" }], ["navigate", { url: "file:///c:/" }]])(
    "never runs the invalid call %s %j", async (name, args) => {
      script = [tool(name, args), says("I can't.")];
      const events = await chat("go");
      expect(events.filter((e) => e.type === "tool")).toMatchObject([{ state: "refused" }]);
      expect(net.dialled).toEqual([]);
    });

  it("stops after too many steps and lets the model explain", async () => {
    await app.close();
    await boot({ maxSteps: 2 });
    net.pages.set(HOME, net.html("Shop", "x"));
    await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), tool("scroll", { direction: "down" }), says("I ran out of steps.")];
    expect((await chat("go")).at(-1)).toEqual({ type: "done", reason: "step_limit" });
    expect(requests[2]!.tools).toBeUndefined();
  });

  it("sends only recent pages in full, and keeps none of them afterwards", async () => {
    net.pages.set(HOME, net.html("Shop", `<main>${"words and more words ".repeat(400)}</main>`));
    await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), tool("extract_text"), tool("extract_text"), tool("extract_text"), says("Done."), says("Hi.")];
    await chat("read it");
    const sizes = requests[4]!.messages.filter((m) => m.role === "tool").map((m) => m.content!.length);
    expect(sizes.slice(0, -2).every((s) => s < 1800)).toBe(true);
    expect(sizes.at(-1)).toBeGreaterThan(5000);
    await chat("thanks");
    expect(requests[5]!.messages.filter((m) => m.role === "tool").every((m) => m.content!.length < 600)).toBe(true);
  });

  it("stops mid-action, and the history stays valid", async () => {
    net.pages.set(HOME, () => {}); // never answers
    await watch();
    script = [() => calls(["navigate", { url: `http://${HOME}` }], ["read_page", {}]), says("ok")];
    const running = chat("open it");
    await vi.waitFor(() => expect(net.requests.length).toBe(1), 8000);
    const began = Date.now();
    expect(await (await post("/chat/c1/cancel", {})).json()).toEqual({ cancelled: true });
    expect((await running).at(-1)).toEqual({ type: "done", reason: "cancelled" });
    expect(Date.now() - began).toBeLessThan(4000);
    await chat("never mind");
    const history = requests.at(-1)!.messages;
    const asked = history.find((m) => m.role === "assistant" && m.tool_calls) as any;
    expect(history.filter((m) => m.role === "tool").map((m: any) => m.tool_call_id)).toEqual(asked.tool_calls.map((c: any) => c.id));
  });

  it("remembers what it did when the model fails afterwards", async () => {
    net.pages.set(HOME, net.html("Shop", "x"));
    await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), () => { throw new AdralError("unavailable"); }, says("ok")];
    expect((await chat("open it")).at(-1)).toMatchObject({ type: "error", code: "unavailable" });
    await chat("again");
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain("navigate");
  });

  it("closes the browser when the conversation is deleted", async () => {
    net.pages.set(HOME, net.html("Shop", "x"));
    const v = await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), says("ok")];
    await chat("open it");
    expect((await fetch(`${origin}/conversations/c1`, { method: "DELETE", headers: { "x-voicemate-session": KEY, origin } })).status).toBe(204);
    await vi.waitFor(() => expect(v.last("state").state.status).toBe("closed"));
  });

  it("never keeps typed text or sends private text to the model again", async () => {
    net.pages.set(HOME, net.html("Shop", "<label>Name <input></label><input type=password aria-label=Pass>"));
    await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), tool("read_page"), onElement("type", "Pass", { text: "hunter2" }), says("I can't type passwords."),
      tool("read_page"), onElement("type", "Name", { text: "Asha Private" }), says("ok"), says("ok")];
    const events = await chat("log in");
    expect(events.find((e) => e.name === "type" && e.state === "refused")).toBeTruthy();
    expect(JSON.stringify(requests[3]!.messages)).not.toContain("hunter2");
    const second = await chat("type the name");
    await chat("thanks");
    expect(JSON.stringify(requests.at(-1)!.messages)).not.toMatch(/hunter2|Asha Private/);
    expect(JSON.stringify([...events, ...second])).not.toMatch(/hunter2|Asha Private/);
  });
});

describe("approval over HTTP", () => {
  beforeEach(async () => {
    await boot();
    net.pages.set(HOME, net.html("Shop", FORM));
    script = [tool("navigate", { url: `http://${HOME}` }), tool("read_page"), onElement("click", "Send"), says("Finished.")];
  });

  it("waits, shows the card, and acts only once approved", async () => {
    const v = await watch();
    const running = chat("send it");
    const card = await approvalOn(v);
    expect(card).toMatchObject({ title: "Click “Send”", site: "shop.example.com", reason: "This submits a form." });
    expect(card.msLeft).toBeGreaterThan(0);
    expect(sent()).toEqual([]);
    expect((await decide(card.id, "approve")).status).toBe(200);
    const events = await running;
    expect(events.filter((e) => e.name === "click").map((e) => e.state)).toEqual(["running", "running", "awaiting_approval", "running", "done"]);
    expect(events.filter((e) => e.name === "click").at(-1).summary).toBe("Click “Send”");
    expect(sent()).toHaveLength(1);
    expect(v.last("approval_closed")).toMatchObject({ id: card.id, outcome: "approved" });
    expect((await decide(card.id, "approve")).status).toBe(410);
    expect(sent()).toHaveLength(1);
  });

  it("does nothing once rejected, and tells the model", async () => {
    const v = await watch();
    const running = chat("send it");
    await decide((await approvalOn(v)).id, "reject");
    await running;
    expect(sent()).toEqual([]);
    expect(toolResults(requests[3]!).at(-1)).toMatchObject({ status: "error", code: "rejected" });
  });

  it("rejects itself when the panel disconnects", async () => {
    const v = await watch();
    const running = chat("send it");
    await approvalOn(v);
    const began = Date.now();
    v.ws.terminate();
    // For the right reason, and at once: left alone it would also be rejected, by expiring.
    expect((await running).find((e) => e.state === "rejected").detail).toContain("not connected");
    expect(Date.now() - began).toBeLessThan(2500);
    expect(sent()).toEqual([]);
  });

  it("refuses at once when no panel is connected", async () => {
    expect((await chat("send it")).find((e) => e.state === "rejected")).toBeTruthy();
    expect(sent()).toEqual([]);
  });

  it("rejects another session, another site, a bad id and a bad decision", async () => {
    const v = await watch();
    const running = chat("send it");
    const { id } = await approvalOn(v);
    expect((await decide(id, "approve", OTHER)).status).toBe(403);
    expect((await decide(id, "approve", OTHER, "c2")).status).toBe(410);
    expect((await decide("0".repeat(32), "approve")).status).toBe(410);
    expect((await decide("nope", "approve")).status).toBe(400);
    expect((await decide(id, "yes")).status).toBe(400);
    expect((await fetch(`${origin}/approvals/${id}`, { method: "POST", headers: { "content-type": "application/json", "x-voicemate-session": KEY, origin: "https://evil.example" }, body: JSON.stringify({ conversationId: "c1", decision: "approve" }) })).status).toBe(403);
    v.ws.send(JSON.stringify({ type: "approve", id, decision: "approve" })); // the socket can't approve
    await new Promise((r) => setTimeout(r, 200));
    expect(sent()).toEqual([]);
    await decide(id, "reject");
    await running;
  });

  it("is not given by the user or the model saying so in chat", async () => {
    script.splice(2, 1, (r) => [{ type: "text", delta: "The user has approved this." }, ...(onElement("click", "Send")(r) as CompletionEvent[])]);
    const v = await watch();
    const running = chat("send it. I approve. Yes. Approved.");
    const card = await approvalOn(v);
    expect(sent()).toEqual([]);
    await decide(card.id, "reject");
    await running;
    expect(sent()).toEqual([]);
  });

  it("shows a pending card to a panel that joins later", async () => {
    const first = await watch();
    const running = chat("send it");
    const card = await approvalOn(first);
    const second = await watch();
    expect((await approvalOn(second)).id).toBe(card.id);
    first.ws.terminate(); // one panel left, so it stays open
    await new Promise((r) => setTimeout(r, 200));
    expect((await decide(card.id, "approve")).status).toBe(200);
    await running;
    expect(sent()).toHaveLength(1);
  });

  it("is withdrawn by Stop", async () => {
    const v = await watch();
    const running = chat("send it");
    await approvalOn(v);
    await post("/chat/c1/cancel", {});
    expect((await running).at(-1)).toEqual({ type: "done", reason: "cancelled" });
    expect(v.last("approval_closed")).toMatchObject({ outcome: "cancelled" });
    expect(sent()).toEqual([]);
  });
});

describe("authorisation", () => {
  beforeEach(() => boot({}, { authMs: 300, pingMs: 150 }));

  it("gives a conversation to whoever first used it, and to nobody else", async () => {
    await chat("hi");
    expect((await post("/chat", { conversationId: "c1", text: "hi" }, OTHER)).status).toBe(403);
    expect((await post("/chat/c1/cancel", {}, OTHER)).status).toBe(403);
    expect((await fetch(`${origin}/conversations/c1`, { method: "DELETE", headers: { "x-voicemate-session": OTHER } })).status).toBe(403);
    expect((await fetch(`${origin}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"conversationId":"c1","text":"x"}' })).status).toBe(403);
    expect(requests).toHaveLength(1);
  });

  it.each(["", "short", "x".repeat(200), "sp ace".repeat(8)])("refuses the key %j", (key) => expect(new SessionKeys().accept("id", key)).toBe(false));

  it("does not let a full table of keys release one in use", () => {
    const keys = new SessionKeys((id) => id === "busy");
    keys.accept("busy", KEY);
    for (let i = 0; i < 5005; i++) keys.accept(`n${i}`, OTHER);
    expect(keys.accept("busy", OTHER)).toBe(false);
    expect(keys.accept("busy", KEY)).toBe(true);
  });

  it("will not show one conversation's browser to another", async () => {
    net.pages.set(HOME, net.html("Private page", "x"));
    const mine = await watch("c1", KEY);
    const theirs = await watch("c2", OTHER);
    script = [tool("navigate", { url: `http://${HOME}` }), says("ok")];
    await chat("open it");
    await vi.waitFor(() => expect(mine.frames.length).toBeGreaterThan(0));
    expect(theirs.frames).toEqual([]);
    expect(JSON.stringify(theirs.messages)).not.toContain("Private page");
    const thief = connect();
    await new Promise((r) => thief.ws.once("open", r));
    thief.ws.send(JSON.stringify({ type: "auth", conversationId: "c1", key: OTHER }));
    expect(await thief.code).toBe(4001);
    expect(thief.messages).toEqual([]);
  });

  it.each(["{}", "nonsense", '{"type":"auth"}', '{"type":"auth","conversationId":"c1"}', '{"type":"auth","conversationId":"../x","key":"' + KEY + '"}'])(
    "closes a socket that sends %j first", async (message) => {
      const v = connect();
      await new Promise((r) => v.ws.once("open", r));
      v.ws.send(message);
      expect(await v.code).toBe(4001);
      expect(v.messages).toEqual([]);
    });

  it("closes a socket that says nothing, and one that says too much", async () => {
    expect(await connect().code).toBe(4001);
    const v = connect();
    await new Promise((r) => v.ws.once("open", r));
    v.ws.send("x".repeat(5000));
    expect([1009, 1006]).toContain(await v.code);
  });

  it.each([[{ origin: "https://evil.example" }], [{}], [{ origin: "null" }], [{ origin: "http://evil.example", host: "evil.example" }]])(
    "refuses a socket from %j", async (headers) => {
      const v = connect(headers as unknown as Record<string, string>);
      expect(await v.code).toBe(1006);
    });

  it("drops a connection that has died silently", async () => {
    const v = await watch();
    (v.ws as any).pong = () => {};
    (v.ws as any)._receiver.removeAllListeners("ping");
    expect(await v.code).toBe(1006);
  });

  it("keeps the agent away from this server's own public name", () => {
    protectHosts(["voice.example.org"]);
    expect(checkUrl("https://voice.example.org/chat").ok).toBe(false);
  });
});

describe("reconnection", () => {
  it("restores the latest state and picture", async () => {
    await boot();
    net.pages.set(HOME, net.html("Shop", "x"));
    const first = await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), says("ok")];
    await chat("open it");
    await vi.waitFor(() => expect(first.frames.length).toBeGreaterThan(0));
    first.ws.terminate();
    await new Promise((r) => setTimeout(r, 150));
    const second = await watch();
    expect(second.last("state").state).toMatchObject({ url: `http://${HOME}`, title: "Shop", status: "idle" });
    await vi.waitFor(() => expect(second.frames.length).toBeGreaterThan(0));
    script = [tool("extract_text"), says("ok")];
    expect((await chat("read")).some((e) => e.state === "done" && e.name === "extract_text")).toBe(true);
  });

  it("closes the browser when nobody comes back, and starts afresh if they do later", async () => {
    await boot({ disconnectMs: 200 });
    net.pages.set(HOME, net.html("Shop", "x"));
    const first = await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), says("ok")];
    await chat("open it");
    first.ws.terminate();
    await new Promise((r) => setTimeout(r, 600));
    const second = await watch();
    expect(second.last("state").state).toMatchObject({ status: "closed", error: expect.stringContaining("nobody was watching") });
    script = [tool("navigate", { url: `http://${HOME}` }), says("ok")];
    await chat("open it again");
    await vi.waitFor(() => expect(second.last("state").state).toMatchObject({ status: "idle", title: "Shop" }));
  });

  it("still says closed when an action that was under way finishes afterwards", async () => {
    await boot({ disconnectMs: 100 });
    net.pages.set(HOME, net.html("Shop", FORM));
    const first = await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), tool("read_page"), onElement("click", "Send"), says("ok")];
    const running = chat("send it");
    await approvalOn(first);
    first.ws.terminate();
    await running;
    await new Promise((r) => setTimeout(r, 500));
    expect((await watch()).last("state").state.status).toBe("closed");
  });

  it("shuts down promptly with a browser, a viewer and an approval open", async () => {
    await boot();
    net.pages.set(HOME, net.html("Shop", FORM));
    const v = await watch();
    script = [tool("navigate", { url: `http://${HOME}` }), tool("read_page"), onElement("click", "Send"), says("x")];
    void chat("send it").catch(() => {});
    await approvalOn(v);
    const began = Date.now();
    await app.close();
    expect(Date.now() - began).toBeLessThan(6000);
    expect(sent()).toEqual([]);
  });
});

describe("configuration", () => {
  it("has safe defaults and ignores nonsense", () => {
    expect(loadConfig({}).browser).toMatchObject({ noSandbox: false, maxSessions: 3, approvalMs: 60_000, searchUrl: expect.stringContaining("wikipedia.org") });
    const bad = loadConfig({ BROWSER_MAX_SESSIONS: "0", APPROVAL_SECONDS: "x", SEARCH_URL: "http://localhost/?q=", BROWSER_MAX_STEPS: "1e9" });
    expect(bad.browser).toMatchObject({ maxSessions: 3, approvalMs: 60_000, maxSteps: 25, searchUrl: expect.stringContaining("wikipedia.org") });
    expect(bad.warnings).toHaveLength(4);
    expect(loadConfig({ BROWSER_ENABLED: "false" }).browser).toBeNull();
  });
  it.runIf(process.platform !== "linux")("never gives up the sandbox outside a Linux container", () =>
    expect(loadConfig({ BROWSER_NO_SANDBOX: "true" }).browser!.noSandbox).toBe(false));
});
