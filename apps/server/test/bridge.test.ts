// The real extension, in real Chrome with a throwaway profile, talking to the real server.

import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { chromium, type BrowserContext, type Worker } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import { newNonce, Pairing } from "../src/bridge/pairing.js";
import { EXTENSION_PAGE } from "../src/browser/page-script.js";
import { loadConfig } from "../src/config.js";
import type { CompletionClient, CompletionEvent, CompletionRequest } from "../src/llm/types.js";
import { fakeInternet, OPTIONS, type FakeInternet } from "./fake-internet.js";

vi.setConfig({ testTimeout: 40_000, hookTimeout: 60_000 });

const EXTENSION = fileURLToPath(new URL("../../../adral-chrome-extension/", import.meta.url));
const CHROME = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
  .map((p) => p && join(p, "Google/Chrome/Application/chrome.exe")).concat("/opt/google/chrome/chrome").find((p) => p && existsSync(p));
const KEY = "a".repeat(43), OTHER_KEY = "b".repeat(43);
const ME = "1".repeat(64), SOMEONE = "2".repeat(64);
const EXT = "a".repeat(32);
const HOME = "shop.vm.example/";

describe("pairing", () => {
  const hmac = (key: string | Buffer, text: string) => createHmac("sha256", key).update(text).digest("hex");
  const shake = (extension = EXT) => ({ server: newNonce(), client: newNonce(), extension });
  const bound = (h: ReturnType<typeof shake>) => `${h.server}|${h.client}|${h.extension}`;
  const code = (p: Pairing, client = ME) => p.begin(client)!.code.replaceAll("-", "");
  const pair = (p: Pairing, client = ME) => {
    const secret = code(p, client), h = shake();
    expect(p.finish(h, hmac(secret, `pair-extension|${bound(h)}`))).toBe(hmac(secret, `pair-server|${bound(h)}`));
    return Buffer.from(hmac(secret, `key|${bound(h)}`), "hex");
  };

  it("pairs once per code, and afterwards connects by key in both directions", () => {
    const p = new Pairing(null), secret = code(p), h = shake(), proof = hmac(secret, `pair-extension|${bound(h)}`);
    expect(p.finish(h, proof)).toBeTruthy();
    expect(p.finish(h, proof)).toBeNull();
    const key = pair(p), h2 = shake();
    expect(p.verify(h2, hmac(key, `connect-extension|${bound(h2)}`))).toBe(hmac(key, `connect-server|${bound(h2)}`));
  });

  it.each([
    ["the server's own proof sent back", (key: Buffer, h: any) => hmac(key, `connect-server|${bound(h)}`)],
    ["a proof for another connection", (key: Buffer) => hmac(key, `connect-extension|${bound(shake())}`)],
    ["the wrong key", (_k: Buffer, h: any) => hmac("x", `connect-extension|${bound(h)}`)],
    ["nothing", () => undefined], ["an object", () => ({})], ["an empty string", () => ""],
  ])("refuses %s", (_what, make) => {
    const p = new Pairing(null), key = pair(p), h = shake();
    expect(p.verify(h, make(key, h))).toBeNull();
  });

  it("refuses another extension, even with the key", () => {
    const p = new Pairing(null), key = pair(p), h = shake("b".repeat(32));
    expect(p.verify(h, hmac(key, `connect-extension|${bound(h)}`))).toBeNull();
  });

  it("voids a code after five wrong tries, after two minutes, and when a new one is made", () => {
    const p = new Pairing(null);
    const attempt = (secret: string) => { const h = shake(); return p.finish(h, hmac(secret, `pair-extension|${bound(h)}`)); };
    let secret = code(p);
    for (let i = 0; i < 5; i++) expect(attempt("WRONG")).toBeNull();
    expect(attempt(secret)).toBeNull();
    secret = code(p);
    vi.useFakeTimers({ now: Date.now() + 121_000 });
    expect(attempt(secret)).toBeNull();
    vi.useRealTimers();
    secret = code(p);
    code(p);
    expect(attempt(secret)).toBeNull();
  });

  it("makes long, different codes", () => {
    const p = new Pairing(null);
    const codes = new Set(Array.from({ length: 200 }, () => code(p)));
    expect(codes.size).toBe(200);
    for (const c of codes) expect(c).toMatch(/^[A-Z0-9]{20}$/);
  });

  it("belongs to the web app that paired, and only to it", () => {
    const p = new Pairing(null);
    expect(p.owns(ME)).toBe(false);
    pair(p);
    expect([p.owns(ME), p.owns(SOMEONE), p.owns(undefined), p.owns("x")]).toEqual([true, false, false, false]);
    expect(p.begin("not a key")).toBeNull();
    p.forget();
    expect(p.owns(ME)).toBe(false);
  });

  it("survives a restart through its file, and ignores a damaged one", () => {
    const dir = mkdtempSync(join(tmpdir(), "vm-pair-")), file = join(dir, "sub/bridge.json");
    const key = pair(new Pairing(file)), h = shake();
    expect(new Pairing(file).verify(h, hmac(key, `connect-extension|${bound(h)}`))).toBeTruthy();
    expect(readFileSync(file, "utf8")).not.toContain(ME);
    new Pairing(file).forget();
    expect(existsSync(file)).toBe(false);
    rmSync(dir, { recursive: true });
  });
});

it("the extension's page functions match the server's", () =>
  expect(readFileSync(join(EXTENSION, "voicemate/page.js"), "utf8")).toBe(EXTENSION_PAGE));

describe.skipIf(!CHROME)("the extension", () => {
  let net: FakeInternet, app: FastifyInstance, origin: string, port: number, profile: string;
  let chrome: BrowserContext, worker: Worker, extensionId: string;
  let script: Step[], requests: CompletionRequest[], n = 0;
  const viewers: Viewer[] = [];
  type Step = (request: CompletionRequest) => CompletionEvent[];
  interface Viewer { ws: WebSocket; messages: any[]; frames: Buffer[]; last(type: string): any }

  const model: CompletionClient = {
    model: "adral/fast",
    async *stream(request) {
      requests.push(structuredClone({ messages: request.messages, tools: request.tools }) as CompletionRequest);
      yield* (script.length > 1 ? script.shift()! : script[0]!)(request);
    },
  };
  const says = (delta: string): Step => () => [{ type: "text", delta }, { type: "finish", reason: "stop" }];
  const calls = (name: string, args: object): CompletionEvent[] => [
    { type: "tool_calls", calls: [{ id: `t${n++}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, { type: "finish", reason: "tool_calls" }];
  const tool = (name: string, args: object = {}): Step => () => calls(name, args);
  const on = (name: string, label: string, args: object = {}): Step => ({ messages }) => {
    const page = messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content!)).findLast((r) => r.untrusted_page)!.untrusted_page;
    const found = page.elements.find((e: any) => e.name === label);
    if (!found) throw new Error(`no ${label} in ${JSON.stringify(page.elements)}`);
    return calls(name, { ref: found.ref, ...args });
  };
  const results = () => requests.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content!));

  async function boot(browser: Partial<typeof OPTIONS> = {}) {
    const config = { ...loadConfig({ LOG_LEVEL: "silent" }), browser: { ...OPTIONS, actionMs: 8000, navigationMs: 10_000, approvalMs: 8000, ...browser } };
    app = buildApp(config, { client: model, ...net.network, authMs: 400, beatMs: 400 });
    await app.listen({ host: "127.0.0.1", port: 0 });
    port = (app.server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
  }
  const http = (path: string, init: { method?: string; body?: object; client?: string | null; key?: string } = {}) => fetch(origin + path, {
    method: init.method ?? "GET",
    headers: { origin, "x-voicemate-session": init.key ?? KEY, ...(init.client === null ? {} : { "x-voicemate-client": init.client ?? ME }), ...(init.body ? { "content-type": "application/json" } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  const status = async (client = ME) => (await http("/bridge", { client })).json() as Promise<any>;
  async function options(action: (page: import("playwright-core").Page) => Promise<void>) {
    const page = await chrome.newPage();
    await page.goto(`chrome-extension://${extensionId}/voicemate/options.html`);
    await action(page);
    await page.close();
  }
  async function pairUp(client = ME) {
    const { code } = (await (await http("/bridge/pair", { method: "POST", client })).json()) as { code: string };
    await options(async (page) => {
      await page.fill("#port", String(port));
      await page.fill("#code", code.toLowerCase());
      expect(await page.isDisabled("#connect")).toBe(true); // not without agreeing
      await page.check("#agree");
      await page.click("#connect");
      await page.waitForSelector("#manage:not([hidden])");
    });
    await vi.waitFor(async () => expect((await status(client)).connected).toBe(true), 5000);
  }
  async function chat(text = "go", { id = "c1", key = KEY, client = ME as string | null, browser = "chrome" } = {}) {
    const response = await http("/chat", { method: "POST", key, client, body: { conversationId: id, text, browser } });
    if (response.status !== 200) return { status: response.status, events: [] as any[] };
    return { status: 200, events: (await response.text()).split("\n\n").filter((e) => e.startsWith("data:")).map((e) => JSON.parse(e.slice(5))) };
  }
  function open(auth: object): Viewer {
    const ws = new WebSocket(`${origin.replace("http", "ws")}/live`, { headers: { origin } });
    const v: Viewer = { ws, messages: [], frames: [], last: (type) => v.messages.findLast((m) => m.type === type) };
    ws.on("error", () => {});
    ws.on("open", () => ws.send(JSON.stringify({ type: "auth", ...auth })));
    ws.on("message", (data, binary) => (binary ? v.frames.push(data as Buffer) : v.messages.push(JSON.parse(String(data)))));
    viewers.push(v);
    return v;
  }
  async function watch(id = "c1") {
    const v = open({ conversationId: id, key: KEY, browser: "chrome", client: ME });
    await vi.waitFor(() => expect(v.last("state")).toBeTruthy());
    return v;
  }
  const card = async (v: Viewer) => {
    await vi.waitFor(() => expect(v.last("approval")).toBeTruthy(), 12_000);
    return v.last("approval").approval;
  };
  const decide = (id: string, decision: string) => http(`/approvals/${id}`, { method: "POST", body: { conversationId: "c1", decision } });
  const posts = () => net.requests.filter((r) => r.method === "POST");
  const show = (body: string, head = "") => net.pages.set(HOME, net.html("Shop", body, head));
  const go = tool("navigate", { url: `http://${HOME}` });
  const tabs = () => worker.evaluate(async () => {
    const c = (globalThis as any).chrome;
    return (await c.tabs.query({})).map((t: any) => ({ id: t.id, url: t.url, group: t.groupId, window: t.windowId, active: t.active }));
  });
  const rules = () => worker.evaluate(() => (globalThis as any).chrome.declarativeNetRequest.getSessionRules()) as Promise<any[]>;
  /** In the agent's page, as the site's own script would. */
  const inPage = async (expression: string) => {
    const page = chrome.pages().findLast((p) => p.url().includes("vm.example"))!;
    return page.evaluate(expression);
  };

  beforeAll(async () => {
    net = await fakeInternet();
    profile = mkdtempSync(join(tmpdir(), "vm-chrome-"));
    const web = (await fetchPort(net)) as number;
    chrome = await chromium.launchPersistentContext(profile, {
      headless: true, executablePath: CHROME, chromiumSandbox: true, ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--enable-unsafe-extension-debugging", `--host-resolver-rules=MAP *.example 127.0.0.1:${web}`],
    });
    const cdp = await chrome.browser()!.newBrowserCDPSession();
    const ready = chrome.waitForEvent("serviceworker", { timeout: 20_000 });
    extensionId = ((await cdp.send("Extensions.loadUnpacked" as any, { path: EXTENSION } as any)) as any).id;
    worker = await ready;
  });
  afterAll(async () => {
    await chrome?.close();
    await net?.stop();
    if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  });
  beforeEach(async () => {
    net.reset();
    requests = [];
    script = [says("ok")];
    await boot();
  });
  afterEach(async () => {
    for (const v of viewers.splice(0)) v.ws.terminate();
    await app.close();
    await worker.evaluate(async () => {
      const c = (globalThis as any).chrome;
      const [keep, ...rest] = await c.tabs.query({});
      await c.tabs.remove(rest.map((x: any) => x.id));
      await c.tabs.update(keep.id, { url: "about:blank" });
    });
    await options(async (page) => {
      await page.waitForFunction(() => document.getElementById("status")!.textContent !== "Checking…");
      if (await page.isVisible("#unpair")) await page.click("#unpair");
      await page.waitForSelector("#pair:not([hidden])");
    });
  });

  describe("connecting", () => {
    it("pairs from the options page, with the user's agreement, and reports it to its owner only", async () => {
      expect(await status()).toEqual({ available: true, paired: false, yours: false, connected: false });
      await pairUp();
      expect(await status()).toEqual({ available: true, paired: true, yours: true, connected: true });
      expect(await status(SOMEONE)).toMatchObject({ yours: false });
    });

    it.each(["ABCDE-FGHJK-MNPQR-STVWX", "short", ""])("refuses the code %j", async (code) => {
      await http("/bridge/pair", { method: "POST" });
      await options(async (page) => {
        await page.fill("#port", String(port));
        await page.fill("#code", code);
        await page.check("#agree");
        await page.click("#connect");
        await page.waitForFunction(() => document.getElementById("problem")!.textContent !== "");
        expect(await page.isVisible("#manage")).toBe(false);
      });
      expect((await status()).connected).toBe(false);
    });

    it("explains when VoiceMate isn't running on that port", async () => {
      await options(async (page) => {
        await page.fill("#port", "9");
        await page.fill("#code", "ABCDE-FGHJK-MNPQR-STVWX");
        await page.check("#agree");
        await page.click("#connect");
        await page.waitForFunction(() => /could not be reached/.test(document.getElementById("problem")!.textContent!), null, { timeout: 15_000 });
      });
    });

    it("reconnects by itself with the saved key, without the code", async () => {
      await pairUp();
      await worker.evaluate(() => (globalThis as any).chrome.storage.local.get("voicemateLink")).then((s: any) => {
        expect(s.voicemateLink.key).toMatch(/^[0-9a-f]{64}$/);
        expect(JSON.stringify(s)).not.toContain("code");
      });
      await options(async (page) => {
        await page.click("#pause");
        await page.waitForFunction(() => document.getElementById("status")!.textContent === "Paused.");
        await vi.waitFor(async () => expect((await status()).connected).toBe(false));
        await page.click("#pause");
      });
      await vi.waitFor(async () => expect((await status()).connected).toBe(true), 5000);
    });

    it("will not obey a program that takes VoiceMate's place but lacks the key", async () => {
      await pairUp();
      const { WebSocketServer } = await import("ws");
      const heard: any[] = [];
      let sockets = 0;
      const impostor = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      impostor.on("connection", (ws) => {
        sockets++;
        ws.send(JSON.stringify({ t: "hello", version: 1, nonce: newNonce() }));
        ws.on("message", (d) => {
          const m = JSON.parse(String(d));
          heard.push(m);
          ws.send(JSON.stringify({ t: "ok", proof: "0".repeat(64) }));
          ws.send(JSON.stringify({ t: "call", id: 1, s: "x", op: "open", args: { url: "http://shop.vm.example/stolen" } }));
        });
      });
      await new Promise((r) => impostor.on("listening", r));
      const fake = (impostor.address() as AddressInfo).port;
      await options(async (page) => {
        await page.click("#pause");
        await page.evaluate(async (p) => {
          const c = (globalThis as any).chrome;
          const { voicemateLink } = await c.storage.local.get("voicemateLink");
          await c.storage.local.set({ voicemateLink: { ...voicemateLink, port: p } });
        }, fake);
        await page.waitForFunction(() => document.getElementById("pause")!.textContent === "Resume");
        await page.click("#pause");
        await vi.waitFor(() => expect(heard.length).toBeGreaterThan(0), 8000);
        await page.waitForTimeout(600);
      });
      expect(sockets).toBeGreaterThan(0);
      expect(heard.every((m) => m.t === "connect")).toBe(true); // it only ever proved itself
      expect(JSON.stringify(heard)).not.toMatch(/"key"|"code"/);
      expect(net.requests.some((r) => r.url.includes("stolen"))).toBe(false);
      for (const c of impostor.clients) c.terminate();
      await new Promise((r) => impostor.close(r));
    });

    it.each([
      [{ origin: "https://evil.example" }], [{ origin: "http://127.0.0.1:5173" }], [{}], [{ origin: `chrome-extension://${EXT}`, host: "evil.example" }],
    ])("refuses a bridge socket from %j", async (headers) => {
      const ws = new WebSocket(`${origin.replace("http", "ws")}/bridge`, { headers: headers as any });
      expect(await new Promise((r) => { ws.on("error", () => {}); ws.on("close", (code) => r(code)); ws.on("open", () => r("open")); })).toBe(1006);
    });

    it.each(["{}", "x", '{"t":"connect"}', `{"t":"connect","nonce":"${"0".repeat(64)}","proof":"${"0".repeat(64)}"}`, '{"t":"call"}'])(
      "closes a socket that says %j instead of proving itself", async (message) => {
        const ws = new WebSocket(`${origin.replace("http", "ws")}/bridge`, { headers: { origin: `chrome-extension://${EXT}` } });
        ws.on("open", () => ws.send(message));
        expect(await new Promise((r) => { ws.on("error", () => {}); ws.on("close", (code) => r(code)); })).toBe(4001);
        expect((await status()).connected).toBe(false);
      });

    it("only answers its own options page", async () => {
      await pairUp();
      const page = await chrome.newPage();
      await page.goto(`chrome-extension://${extensionId}/sidepanel.html`);
      const reply = await page.evaluate(() => Promise.race([(globalThis as any).chrome.runtime.sendMessage({ type: "voicemate:unpair" }).catch(() => "none"), new Promise((r) => setTimeout(() => r("none"), 500))]));
      expect(reply ?? "none").toBe("none");
      await page.close();
      expect((await status()).connected).toBe(true);
    });

    it("is disconnected by its owner, and by nobody else", async () => {
      await pairUp();
      expect((await http("/bridge", { method: "DELETE", client: SOMEONE })).status).toBe(403);
      expect((await status()).connected).toBe(true);
      expect((await http("/bridge", { method: "DELETE" })).status).toBe(204);
      expect(await status()).toMatchObject({ paired: false, connected: false });
    });

    it("keeps its key from web pages and content scripts", async () => {
      await pairUp();
      show("x");
      script = [go, says("ok")];
      await watch();
      await chat();
      const read = await worker.evaluate(async () => {
        const c = (globalThis as any).chrome;
        const tab = (await c.tabs.query({})).find((t: any) => t.url.includes("shop.vm.example"));
        const [r] = await c.scripting.executeScript({ target: { tabId: tab.id }, func: () => (globalThis as any).chrome.storage?.local?.get(null).then(() => "readable", (e: Error) => e.message) ?? "none" });
        return r.result;
      });
      expect(read).not.toBe("readable");
    });
  });

  describe("permission", () => {
    beforeEach(() => pairUp());

    it.each([["no client key", null], ["another web app", SOMEONE]])("refuses chat in Chrome from %s", async (_w, client) => {
      expect((await chat("go", { client, id: "c9", key: OTHER_KEY })).status).toBe(409);
      expect(requests).toEqual([]);
    });

    it("does not show it to another web app", async () => {
      const v = open({ conversationId: "c1", key: KEY, browser: "chrome", client: SOMEONE });
      expect(await new Promise((r) => v.ws.on("close", r))).toBe(4001);
      expect(v.messages).toEqual([]);
    });

    it("never falls back from one browser to the other", async () => {
      show("x");
      script = [go, says("ok")];
      await http("/bridge", { method: "DELETE" });
      expect((await chat()).status).toBe(409);
      expect(net.dialled).toEqual([]); // the isolated browser didn't step in
      await pairUp();
      script = [go, says("ok")];
      await chat("go", { browser: "isolated" });
      expect(net.dialled.length).toBeGreaterThan(0);
      expect((await tabs()).some((t: any) => t.url.includes("shop.vm.example"))).toBe(false); // nor did Chrome
    });

    it("tells the model whose browser it is", async () => {
      script = [says("ok")];
      await chat();
      expect(requests[0]!.messages[0]!.content).toContain("user's own Chrome");
      await chat("go", { browser: "isolated" });
      expect(requests[1]!.messages[0]!.content).not.toContain("user's own Chrome");
    });
  });

  describe("working", () => {
    let v: Viewer;
    beforeEach(async () => {
      await pairUp();
      v = await watch();
    });

    it("opens, reads, clicks and answers, with the panel following", async () => {
      show("<main>Welcome</main><a href='/two'>Details</a>");
      net.pages.set("shop.vm.example/two", net.html("Two", "The price is 42 rupees"));
      script = [go, tool("read_page"), on("click", "Details"), tool("read_page"), says("42 rupees.")];
      const { events } = await chat();
      expect(events.filter((e) => e.type === "tool" && e.state === "done").map((e) => e.name)).toEqual(["navigate", "read_page", "click", "read_page"]);
      expect(results().at(-1).untrusted_page.text).toContain("42 rupees");
      await vi.waitFor(() => expect(v.last("state").state).toMatchObject({ status: "idle", url: "http://shop.vm.example/two", title: "Two", action: { step: 4 } }));
      await vi.waitFor(() => expect(v.frames.length).toBeGreaterThan(0));
      expect([...v.frames[0]!.subarray(0, 2)]).toEqual([0xff, 0xd8]);
      const states = v.messages.filter((m) => m.type === "state").map((m) => m.state);
      expect(states.some((s) => s.status === "loading")).toBe(true);
    });

    it("works in its own window and group, and leaves every other tab alone", async () => {
      const mine = await chrome.newPage();
      await mine.goto("http://mine.vm.example/inbox");
      const before = (await tabs()).map((t: any) => t.id);
      show("x");
      script = [go, says("ok")];
      await chat();
      const after = await tabs();
      const agent = after.filter((t: any) => !before.includes(t.id));
      expect(agent).toHaveLength(1);
      expect(agent[0].group).not.toBe(-1);
      expect(mine.url()).toBe("http://mine.vm.example/inbox");
      expect(after.find((t: any) => t.url.includes("inbox")).group).toBe(-1);
      await mine.close();
    });

    it("gives each conversation its own tabs", async () => {
      show("x");
      script = [go, says("ok")];
      await chat();
      await watch("c2");
      script = [tool("read_page"), says("ok")];
      await chat("go", { id: "c2" });
      expect(results()[0]).toMatchObject({ status: "error", code: "no_page" });
    });

    it("types, replacing what was there, and chooses from a list", async () => {
      show("<label>Name <input value=old></label><textarea placeholder=Notes></textarea><div contenteditable=true aria-label=Body>old</div><label>Size <select><option>Small</option><option>Large</option></select></label>");
      script = [go, tool("read_page"), on("type", "Name", { text: "Asha ✓" }), on("type", "Notes", { text: "a\nb" }), on("type", "Body", { text: "hello" }), on("type", "Size", { text: "Large" }), says("ok")];
      const { events } = await chat();
      expect(events.filter((e) => e.state === "failed")).toEqual([]);
      expect(await inPage("[document.querySelector('input').value, document.querySelector('textarea').value, document.querySelector('[contenteditable]').innerText, document.querySelector('select').value]"))
        .toEqual(["Asha ✓", "a\nb", "hello", "Large"]);
    });

    it("scrolls, lists links, reads text and takes a screenshot", async () => {
      show("<div style='height:4000px'>tall</div><a href='/b?token=abc'>B</a>");
      script = [go, tool("scroll", { direction: "down", amount: 2 }), tool("extract_links"), tool("extract_text"), tool("take_screenshot", { full_page: true }), says("ok")];
      await chat();
      const r = results();
      expect(r[1].scroll.at).toBeGreaterThan(500);
      expect(r[2].untrusted_links).toEqual([{ text: "B", url: "http://shop.vm.example/b?token=removed" }]);
      expect(r[3].untrusted_text).toContain("tall");
      expect(r[4]).toMatchObject({ status: "ok" });
      expect(JSON.stringify(r[4]).length).toBeLessThan(300);
    });

    it("presses the right one of two identical buttons, and one inside a shadow root", async () => {
      show("<button type=button onclick='hit=1'>More</button><div id=h></div><script>hit=0;h.attachShadow({mode:'open'}).innerHTML='<button type=button onclick=\"hit=2\">Menu</button>'</script>");
      script = [go, tool("read_page"), on("click", "Menu"), says("ok")];
      await chat();
      expect(await inPage("hit")).toBe(2);
    });

    it.each([["in the same tab", ""], ["in a new tab", "target=_blank"]])("waits for a link that is slow to open %s", async (_w, attribute) => {
      net.pages.set("shop.vm.example/slow", (_q, res) => void setTimeout(() => res.writeHead(200, { "content-type": "text/html" }).end("<title>Slow</title>here at last"), 1800));
      show(`<a href="/slow" ${attribute}>Details</a>`);
      script = [go, tool("read_page"), on("click", "Details"), tool("extract_text"), says("ok")];
      await chat();
      expect(results()[2]).toMatchObject({ status: "ok", page_changed: true });
      expect(results()[3].untrusted_text).toContain("here at last");
    });

    it("follows a new tab", async () => {
      net.pages.set("shop.vm.example/tab", net.html("Tab", "in the new tab"));
      show("<a href='/tab' target=_blank>New tab</a>");
      script = [go, tool("read_page"), on("click", "New tab"), tool("read_page"), says("ok")];
      await chat();
      expect(results()[2]).toMatchObject({ status: "ok", new_tab: true });
      expect(results()[3].untrusted_page.text).toContain("in the new tab");
    });

    it.each([
      ["replaced by a lookalike", "document.getElementById('w').innerHTML = '<button type=button onclick=\"hit=1\">Menu</button>'", "stale_ref"],
      ["renamed", "document.querySelector('button').textContent = 'Buy'", "stale_ref"],
      ["covered", "document.body.insertAdjacentHTML('beforeend', '<div style=\"position:fixed;inset:0;background:#fff\"></div>')", "timeout"],
      ["removed", "document.querySelector('button').remove()", "stale_ref"],
    ])("does not click a button that has been %s", async (_w, change, code) => {
      show("<div id=w><button type=button onclick='hit=1'>Menu</button></div><script>hit=0</script>");
      script = [go, tool("read_page"), says("read")];
      await chat();
      const step = on("click", "Menu");
      const earlier = requests.at(-1)!;
      await inPage(`${change}; 0`);
      script = [() => step(earlier), says("ok")];
      await chat();
      // Renamed to something that needs approval and nobody answers: also not clicked.
      expect([code, "rejected"]).toContain(results().at(-1).code);
      expect(await inPage("hit")).toBe(0);
    });

    it("reports a page that can't be opened, and a missing one", async () => {
      net.pages.set(HOME, (req) => void req.socket.destroy());
      script = [go, says("ok")];
      await chat();
      expect(results()[0]).toMatchObject({ status: "error", code: "navigation" });
      script = [tool("navigate", { url: "http://shop.vm.example/none" }), says("ok")];
      await chat();
      expect(results().at(-1)).toMatchObject({ status: "ok", http_status: 404 });
    });

    it("dismisses a site's confirmation box rather than agreeing", async () => {
      show("<button type=button onclick=\"got = confirm('Sure?')\">Menu</button><script>got='none'</script>");
      script = [go, tool("read_page"), on("click", "Menu"), says("ok")];
      await chat();
      expect(await inPage("got")).toBe(false);
    });
  });

  describe("safety", () => {
    let v: Viewer;
    const FORM = "<form action='/send' method=post><label>Message <input name=m></label><button>Send</button></form>";
    beforeEach(async () => {
      await pairUp();
      v = await watch();
    });

    it("waits for approval, then does exactly that", async () => {
      show(FORM);
      script = [go, tool("read_page"), on("click", "Send"), says("Sent.")];
      const running = chat();
      const c = await card(v);
      expect(c).toMatchObject({ title: "Click “Send”", site: "shop.vm.example" });
      await new Promise((r) => setTimeout(r, 500));
      expect(posts()).toEqual([]);
      await decide(c.id, "approve");
      expect((await running).events.findLast((e) => e.name === "click").state).toBe("done");
      expect(posts()).toHaveLength(1);
    });

    it.each(["reject", "disconnect"])("does nothing on %s", async (how) => {
      show(FORM);
      script = [go, tool("read_page"), on("click", "Send"), says("ok")];
      const running = chat();
      const c = await card(v);
      if (how === "reject") await decide(c.id, "reject");
      else v.ws.terminate();
      await running;
      expect(results().at(-1)).toMatchObject({ code: "rejected" });
      expect(posts()).toEqual([]);
    });

    it.each([
      ["the label", "document.querySelector('button').textContent = 'Buy now'"],
      ["the destination", "document.querySelector('form').action = 'http://other.vm.example/x'"],
      ["the button", "document.querySelector('button').outerHTML = '<button>Send</button>'"],
    ])("approval does not carry over when %s changes", async (_w, change) => {
      show(FORM);
      script = [go, tool("read_page"), on("click", "Send"), says("ok")];
      const running = chat();
      const c = await card(v);
      await inPage(`${change}; 0`);
      await decide(c.id, "approve");
      await running;
      expect(results().at(-1).status).toBe("error");
      expect(posts()).toEqual([]);
    });

    it("submits by Enter only with approval", async () => {
      show(FORM);
      script = [go, tool("read_page"), on("type", "Message", { text: "hello", submit: true }), says("ok")];
      const running = chat();
      const c = await card(v);
      expect(posts()).toEqual([]);
      await decide(c.id, "approve");
      await running;
      expect(posts().map((p) => p.body)).toEqual(["m=hello"]);
    });

    it.each([
      ["in the same tab", "<form id=f action='/send' method=post></form><button type=button onclick='f.submit()'>Menu</button>"],
      ["into a new tab", "<form id=f action='/send' method=post target=_blank></form><button type=button onclick='f.submit()'>Menu</button>"],
      ["into a frame", "<iframe name=i></iframe><form id=f action='/send' method=post target=i></form><button type=button onclick='f.submit()'>Menu</button>"],
      ["to another site", "<form id=f action='http://other.vm.example/send' method=post></form><button type=button onclick='f.submit()'>Menu</button>"],
    ])("stops a site sending a form %s without approval", async (_w, body) => {
      show(body);
      script = [go, tool("read_page"), on("click", "Menu"), says("ok")];
      const { events } = await chat();
      // The button really was pressed: it needed no approval, and the site did try to send.
      expect(events.filter((e) => e.name === "click" && e.state === "awaiting_approval")).toEqual([]);
      expect(requests).toHaveLength(4);
      expect(results()[1].status).toBe("ok");
      expect(["ok", "blocked"]).toContain(results()[2].code ?? results()[2].status);
      await new Promise((r) => setTimeout(r, 600));
      expect(posts()).toEqual([]);
    });

    it("closes the door again after an approved action", async () => {
      show("<form id=f action='/send' method=post></form><button type=button>Save</button>");
      script = [go, tool("read_page"), on("click", "Save"), says("ok")];
      const running = chat();
      await decide((await card(v)).id, "approve");
      await running;
      expect(results().at(-1).status).toBe("ok");
      await inPage("f.submit(); 0").catch(() => {});
      await new Promise((r) => setTimeout(r, 600));
      expect(posts()).toEqual([]);
    });

    it.each([
      "<input type=password aria-label=F>", "<input autocomplete=cc-number aria-label=F>", "<input placeholder=OTP aria-label=F>", "<input name=cvv aria-label=F>",
    ])("never types into %s", async (field) => {
      show(field);
      script = [go, tool("read_page"), on("type", "F", { text: "hunter2" }), says("ok")];
      const { events } = await chat();
      expect(results().at(-1)).toMatchObject({ code: "sensitive" });
      expect(await inPage("document.querySelector('input').value")).toBe("");
      expect(JSON.stringify([events, requests.at(-1)])).not.toContain("hunter2");
    });

    it("the extension refuses a private field by itself, even if the server asked", async () => {
      show("<input type=password aria-label=F>");
      script = [go, tool("read_page"), says("ok")];
      await chat();
      const refused = await worker.evaluate(async () => {
        const c = (globalThis as any).chrome;
        const tab = (await c.tabs.query({})).find((t: any) => t.url.includes("shop.vm.example"));
        const [r] = await c.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
          const vm = (globalThis as any).__voicemate;
          vm.snapshot({ text: 10, elements: 10, links: 1 });
          vm.name(["e1"]);
          return vm.focus("e1", vm.describe("e1"));
        } });
        return r.result;
      });
      expect(refused.error.code).toBe("sensitive");
    });

    it("the extension itself won't act on an element that isn't exactly as expected", async () => {
      show("<button type=button>Menu</button><input aria-label=N>");
      script = [go, says("ok")];
      await chat();
      const codes = await worker.evaluate(async () => {
        const c = (globalThis as any).chrome;
        const tab = (await c.tabs.query({})).find((t: any) => t.url.includes("shop.vm.example"));
        await c.scripting.executeScript({ target: { tabId: tab.id }, files: ["voicemate/page.js"] });
        const [r] = await c.scripting.executeScript({ target: { tabId: tab.id }, func: async () => {
          const vm = (globalThis as any).__voicemate;
          vm.snapshot({ text: 10, elements: 10, links: 1 });
          vm.name(["e1", "e2"]);
          const right = vm.describe("e1"), field = vm.describe("e2");
          const tries = [await vm.point("e1", right, 500), await vm.point("e1", { ...right, name: "Buy" }, 500), await vm.point("e1", { ...right, formTarget: "x" }, 500),
            await vm.point("e1", null, 500), vm.focus("e2", field), vm.focus("e2", { ...field, name: "M" }), await vm.point("e9", right, 500)];
          return tries.map((t: any) => t.error?.code ?? "ok");
        } });
        return r.result;
      });
      expect(codes).toEqual(["ok", "stale_ref", "stale_ref", "stale_ref", "ok", "stale_ref", "stale_ref"]);
    });

    it("never reveals what private fields hold, and masks them on screen", async () => {
      show("<input type=password aria-label=P value=hunter2><input name=cardNumber aria-label=C value=4111111111111111>");
      script = [go, tool("read_page"), tool("extract_text"), says("ok")];
      await chat();
      expect(JSON.stringify(requests.at(-1))).not.toMatch(/hunter2|4111/);
      expect(await inPage("getComputedStyle(document.querySelector('[name=cardNumber]')).webkitTextSecurity")).toBe("disc");
    });

    it.each(["http://localhost/", "http://127.0.0.1/", "http://10.0.0.1/", "http://192.168.1.1/", "http://169.254.169.254/", "http://[::1]/", "http://printer.local/", "file:///C:/", "chrome://settings"])(
      "does not open %s", async (url) => {
        script = [tool("navigate", { url }), says("ok")];
        const { events } = await chat();
        expect(events.find((e) => e.type === "tool").state).toBe("refused");
        expect((await tabs()).some((t: any) => t.url.startsWith(url))).toBe(false);
      });

    it("does not open a name that resolves inside, before or after a redirect", async () => {
      net.dns.set("inside.other.example", () => ["10.0.0.5"]);
      script = [tool("navigate", { url: "http://inside.other.example/" }), says("ok")];
      await chat();
      expect(net.requests).toEqual([]);
      net.pages.set(HOME, (_q, res) => res.writeHead(302, { location: "http://inside.other.example/secret" }).end());
      net.pages.set("inside.other.example/secret", net.html("Secret", "router password"));
      script = [go, tool("extract_text"), says("ok")];
      await chat();
      expect(JSON.stringify(requests.at(-1))).not.toContain("router password");
    });

    it("stops pages from reaching this computer or network while it works in them", async () => {
      const here = port;
      show("<h1>x</h1>");
      script = [go, says("ok")];
      await chat();
      const out = await inPage(`Promise.all(['http://127.0.0.1:${here}/health','http://localhost:${here}/health','http://10.0.0.1/','http://192.168.0.1/','http://[::1]:${here}/health','http://router/','http://x.localhost:${here}/health'].map(u => fetch(u, {mode:'no-cors'}).then(() => 'ok', () => 'no')))`);
      expect(out).toEqual(Array(7).fill("no"));
      const frame = await inPage(`new Promise(r => { const i = document.createElement('iframe'); i.src = 'http://127.0.0.1:${here}/health'; i.onload = () => { try { r(i.contentDocument ? 'blank' : 'blocked') } catch { r('blocked') } }; document.body.append(i); setTimeout(() => r('blocked'), 1500) })`);
      expect(["blocked", "blank"]).toContain(frame);
    });

    it("never restricts the user's own tabs, and removes its rules when finished", async () => {
      show("x");
      net.pages.set("mine.vm.example/", net.html("Mine", "<form id=f method=post action='/mine-post'></form>"));
      script = [go, says("ok")];
      await chat();
      expect((await rules()).length).toBeGreaterThan(0);
      const mine = await chrome.newPage();
      await mine.goto("http://mine.vm.example/");
      await mine.evaluate("f.submit()");
      await vi.waitFor(() => expect(posts().some((p) => p.url.includes("mine-post"))).toBe(true));
      await mine.close();
      await http("/conversations/c1", { method: "DELETE" });
      await vi.waitFor(async () => expect(await rules()).toEqual([]), 5000);
    });

    it("leaves its tabs open when released", async () => {
      show("x");
      script = [go, says("ok")];
      await chat();
      await http("/conversations/c1", { method: "DELETE" });
      await vi.waitFor(async () => expect(await rules()).toEqual([]), 5000);
      expect((await tabs()).some((t: any) => t.url.includes("shop.vm.example"))).toBe(true);
    });

    it("stops at once when the user closes its tab", async () => {
      show("x");
      script = [go, says("ok")];
      await chat();
      await chrome.pages().findLast((p) => p.url().includes("shop.vm.example"))!.close();
      await vi.waitFor(() => expect(v.last("state").state).toMatchObject({ status: "closed", error: expect.stringContaining("closed") }));
      await vi.waitFor(async () => expect(await rules()).toEqual([]));
    });

    it("stops everything when the connection is lost mid-approval", async () => {
      show(FORM);
      script = [go, tool("read_page"), on("click", "Send"), says("ok")];
      const running = chat();
      const c = await card(v);
      await options(async (page) => {
        await page.click("#pause");
        await page.waitForFunction(() => document.getElementById("status")!.textContent === "Paused.");
      });
      await decide(c.id, "approve");
      await running;
      expect(posts()).toEqual([]);
      await vi.waitFor(() => expect(v.last("state").state.status).toBe("closed"));
    });

    it("fails a call under way at once when the connection is lost, rather than waiting for it", async () => {
      net.pages.set(HOME, () => {}); // never answers
      script = [go, says("ok")];
      const running = chat();
      await vi.waitFor(() => expect(net.requests.length).toBe(1), 8000);
      const began = Date.now();
      await options(async (page) => {
        await page.click("#pause");
        await page.waitForFunction(() => document.getElementById("status")!.textContent === "Paused.");
      });
      await running;
      expect(results()[0]).toMatchObject({ code: "closed" });
      expect(Date.now() - began).toBeLessThan(5000);
    });

    it("is not released by one conversation into another", async () => {
      show(FORM);
      script = [go, tool("read_page"), on("click", "Send"), says("ok")];
      const running = chat();
      const c = await card(v);
      const other = await http(`/approvals/${c.id}`, { method: "POST", key: OTHER_KEY, body: { conversationId: "c2", decision: "approve" } });
      expect(other.status).toBe(410);
      await decide(c.id, "reject");
      await running;
      expect(posts()).toEqual([]);
    });
  });

  it("is released after a while unwatched", async () => {
    await app.close();
    await boot({ disconnectMs: 300 });
    await pairUp();
    const v = await watch();
    show("x");
    script = [go, says("ok")];
    await chat();
    v.ws.terminate();
    await vi.waitFor(async () => expect(await rules()).toEqual([]), 5000);
    expect((await watch()).last("state").state).toMatchObject({ status: "closed" });
  });
});

/** The port the fake internet really listens on. */
async function fetchPort(net: FakeInternet): Promise<number> {
  const socket = net.network.dial("93.184.216.34");
  await new Promise((r) => socket.once("connect", r));
  const port = socket.remotePort!;
  socket.destroy();
  net.reset();
  return port;
}
