// Docker mode, without Docker: the real extension, in real Chrome with the same flags the container
// uses, connecting by the shared secret and reaching the web only through the server's proxy.
// What this can't cover is in docker/README.md.

import { createHmac, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { chromium, type BrowserContext, type Worker } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import { DockerBrowser, SharedSecret } from "../src/bridge/docker.js";
import { newNonce } from "../src/bridge/pairing.js";
import { loadConfig } from "../src/config.js";
import type { CompletionClient, CompletionEvent, CompletionRequest } from "../src/llm/types.js";
import { fakeInternet, OPTIONS, type FakeInternet } from "./fake-internet.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const CHROME = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
  .map((p) => p && join(p, "Google/Chrome/Application/chrome.exe")).concat("/opt/google/chrome/chrome").find((p) => p && existsSync(p));
const KEY = "a".repeat(43);
const EXT = "a".repeat(32);
const newSecret = () => randomBytes(32).toString("hex");
const seconds = () => Math.floor(Date.now() / 1000);
const HOME = "shop.vm.example/";

describe("the shared secret", () => {
  let dir: string, file: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "vm-secret-")); file = join(dir, "secret"); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const shake = () => ({ server: newNonce(), client: newNonce(), extension: EXT });
  const prove = (secret: string, h: ReturnType<typeof shake>, label = "docker-extension") =>
    createHmac("sha256", Buffer.from(secret, "hex")).update(`${label}|${h.server}|${h.client}|${h.extension}`).digest("hex");

  it("accepts a proof of it, and proves itself in return, differently each time", () => {
    const secret = newSecret();
    writeFileSync(file, `${secret} ${seconds()}\n`);
    const s = new SharedSecret(file), one = shake(), two = shake();
    expect(s.verify(one, prove(secret, one))).toBe(prove(secret, one, "docker-server"));
    expect(s.verify(two, prove(secret, one))).toBeNull(); // a proof can't be used again
    expect(s.verify(one, prove(secret, one, "docker-server"))).toBeNull(); // nor our own sent back
    expect(s.verify(one, prove(secret, one, "connect-extension"))).toBeNull(); // nor another kind
  });

  it.each([undefined, "", "0".repeat(64), {}, "z".repeat(64), "0".repeat(63)])("refuses the proof %j", (proof) => {
    writeFileSync(file, `${newSecret()} ${seconds()}`);
    expect(new SharedSecret(file).verify(shake(), proof)).toBeNull();
  });

  it.each([
    ["missing", null], ["empty", ""], ["too short", `${"a".repeat(63)} ${1e9}`], ["undated", "a".repeat(64)], ["not hex", `${"g".repeat(64)} ${1e9}`],
    ["expired", `${"a".repeat(64)} ${Math.floor(Date.now() / 1000) - 31 * 86400}`], ["from the future", `${"a".repeat(64)} ${Math.floor(Date.now() / 1000) + 3600}`],
  ])("refuses everyone when it is %s", (_what, text) => {
    if (text !== null) writeFileSync(file, text);
    const s = new SharedSecret(file), h = shake();
    expect(s.present).toBe(false);
    expect(s.verify(h, prove("a".repeat(64), h))).toBeNull();
  });

  it("takes effect at once when replaced", () => {
    const [a, b] = [newSecret(), newSecret()], s = new SharedSecret(file), h = shake();
    writeFileSync(file, `${a} ${seconds()}`);
    expect(s.verify(h, prove(a, h))).toBeTruthy();
    writeFileSync(file, `${b} ${seconds()}`);
    expect(s.verify(h, prove(a, h))).toBeNull();
    expect(s.verify(h, prove(b, h))).toBeTruthy();
  });

  it("can't be obtained by pairing", () => {
    writeFileSync(file, `${newSecret()} ${seconds()}`);
    expect(new SharedSecret(file).finish()).toBeNull();
  });

  it("has a clear status at every stage", () => {
    const d = new DockerBrowser({ secretFile: file, bridgePort: 0, proxyPort: 0, host: "server" }, OPTIONS);
    const now = Date.now();
    expect(d.status()).toMatchObject({ state: "error", message: expect.stringContaining("secret") });
    writeFileSync(file, `${newSecret()} ${seconds()}`);
    expect(d.status(now).state).toBe("starting");
    expect(d.status(now + 121_000).state).toBe("error");
    d.bridge.emit("connection", false);
    expect(d.status(now + 1000).state).toBe("disconnected");
    expect(d.status(now + 62_000).state).toBe("error");
    d.bridge.rejectedAt = now;
    expect(d.status(now + 1000)).toMatchObject({ state: "error", message: expect.stringContaining("credentials") });
    d.bridge.stop();
  });
});

describe("configuration", () => {
  it("makes Docker the only browser, with My Chrome and the isolated one off", () => {
    expect(loadConfig({ BROWSER_MODE: "docker" })).toMatchObject({ docker: { secretFile: "/run/voicemate/secret", bridgePort: 3002, proxyPort: 3128, host: "server" }, bridge: false });
    expect(loadConfig({})).toMatchObject({ docker: null, bridge: true });
    expect(loadConfig({ BROWSER_MODE: "nonsense" })).toMatchObject({ docker: null, warnings: [expect.stringContaining("BROWSER_MODE")] });
  });

  it("opens its private listeners just by starting, as it does in the container", async () => {
    const free = async () => { const s = createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); const { port } = s.address() as AddressInfo; await new Promise((r) => s.close(r)); return port; };
    const [bridgePort, proxyPort] = [await free(), await free()];
    const base = loadConfig({ LOG_LEVEL: "silent", BROWSER_MODE: "docker" });
    const app = buildApp({ ...base, docker: { secretFile: "none", bridgePort, proxyPort, host: "server" } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    expect(await (await fetch(`http://127.0.0.1:${bridgePort}/status`)).json()).toEqual({ connected: false });
    expect((await fetch(`http://127.0.0.1:${proxyPort}/`)).status).toBe(400);
    await app.close();
  });

  it("offers the other two, isolated first, outside Docker", async () => {
    const app = buildApp({ ...loadConfig({ LOG_LEVEL: "silent" }) });
    expect((await app.inject({ url: "/browsers", headers: { host: "localhost" } })).json()).toEqual({ modes: ["isolated", "chrome"], docker: null });
    await app.close();
  });
});

describe("what is shipped", () => {
  const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
  it("has no deployment file or secret in the extension source, and can't be told to make one public", () => {
    expect(existsSync(join(ROOT, "adral-chrome-extension/voicemate/docker.json"))).toBe(false);
    expect(JSON.parse(read("adral-chrome-extension/manifest.json"))).not.toHaveProperty("web_accessible_resources");
    expect(read(".gitignore")).toContain("adral-chrome-extension/voicemate/docker.json");
    expect(read(".dockerignore")).toContain("adral-chrome-extension/voicemate/docker.json");
  });
  it("publishes only the web port, and gives the browser no network of its own", () => {
    const compose = read("docker-compose.yml");
    expect(compose.match(/^ {4}ports:/gm)).toHaveLength(1);
    expect(compose.match(/^ {6}- "127\.0\.0\.1:\$\{WEB_PORT:-5173\}:8080"/gm)).toHaveLength(1);
    expect(compose).toMatch(/\n {2}browser:\n {4}internal: true/);
    expect(compose).toMatch(/networks: \[browser\]\n {4}healthcheck/);
    expect(compose + read("docker/browser/start.sh") + read("docker/browser/Dockerfile")).not.toMatch(/remote-debugging|EXPOSE|privileged: true|SYS_ADMIN/);
    expect(compose).not.toMatch(/sk-adral|[0-9a-f]{32}/);
  });
  it("uses Unix line endings in every script", () => {
    for (const f of ["docker/secret.sh", "docker/browser/start.sh", "docker/browser/health.sh"]) expect(read(f)).not.toContain("\r");
    expect(read(".gitattributes")).toContain("*.sh text eol=lf");
  });
});

describe.skipIf(!CHROME)("the Docker browser", () => {
  let net: FakeInternet, app: FastifyInstance, origin: string, dir: string, secretFile: string, secret: string;
  let ports: { bridgePort: number; proxyPort: number }, fixed: typeof ports | null = null;
  let chrome: BrowserContext | null = null, worker: Worker, extension: string;
  let script: Step[], requests: CompletionRequest[], n = 0, log: string[];
  const viewers: Viewer[] = [];
  type Step = (request: CompletionRequest) => CompletionEvent[] | Promise<CompletionEvent[]>;
  interface Viewer { ws: WebSocket; messages: any[]; frames: Buffer[]; last(type: string): any }

  const model: CompletionClient = {
    model: "adral/fast",
    async *stream(request) {
      requests.push(structuredClone({ messages: request.messages }) as CompletionRequest);
      yield* await (script.length > 1 ? script.shift()! : script[0]!)(request);
    },
  };
  const says = (delta: string): Step => () => [{ type: "text", delta }, { type: "finish", reason: "stop" }];
  const calls = (name: string, args: object): CompletionEvent[] => [
    { type: "tool_calls", calls: [{ id: `t${n++}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, { type: "finish", reason: "tool_calls" }];
  const tool = (name: string, args: object = {}): Step => () => calls(name, args);
  const on = (name: string, label: string, args: object = {}): Step => ({ messages }) => {
    const page = messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content!)).findLast((r) => r.untrusted_page)!.untrusted_page;
    return calls(name, { ref: page.elements.find((e: any) => e.name === label).ref, ...args });
  };
  const results = () => requests.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content!));
  const go = tool("navigate", { url: `http://${HOME}` });
  const show = (body: string) => net.pages.set(HOME, net.html("Shop", body));
  const posts = () => net.requests.filter((r) => r.method === "POST");

  const writeSecret = () => writeFileSync(secretFile, `${(secret = newSecret())} ${seconds()}\n`);
  async function boot() {
    const base = loadConfig({ LOG_LEVEL: "silent", BROWSER_MODE: "docker" });
    const config = { ...base, browser: { ...OPTIONS, actionMs: 8000, navigationMs: 10_000, approvalMs: 8000, searchUrl: "http://search.vm.example/?q=" },
      docker: { secretFile, bridgePort: fixed?.bridgePort ?? 0, proxyPort: fixed?.proxyPort ?? 0, host: "server" } };
    app = buildApp(config, { client: model, ...net.network, authMs: 400, beatMs: 400, onDocker: (p) => { ports = p; } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    fixed = ports;
    origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  }
  /** What docker/browser/start.sh does, with "server" pointed at this machine. */
  async function start(key = secret, server = `server:${ports.bridgePort}`) {
    extension = join(dir, `ext${n++}`);
    cpSync(join(ROOT, "adral-chrome-extension"), extension, { recursive: true });
    if (key) writeFileSync(join(extension, "voicemate/docker.json"), JSON.stringify({ server, key }));
    chrome = await chromium.launchPersistentContext(join(dir, `profile${n++}`), {
      headless: true, executablePath: CHROME, chromiumSandbox: true, ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        "--enable-unsafe-extension-debugging", // Google's Chrome won't take --load-extension; the container's Chromium does
        `--proxy-server=http://127.0.0.1:${ports.proxyPort}`, `--proxy-bypass-list=<-loopback>;server:${ports.bridgePort}`,
        "--host-resolver-rules=MAP server 127.0.0.1 , MAP * ~NOTFOUND , EXCLUDE 127.0.0.1", "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--silent-debugger-extension-api",
      ],
    });
    const cdp = await chrome.browser()!.newBrowserCDPSession();
    const ready = chrome.waitForEvent("serviceworker", { timeout: 20_000 });
    await cdp.send("Extensions.loadUnpacked" as any, { path: extension } as any);
    worker = await ready;
    worker.on("console", (m) => log.push(m.text()));
  }
  const stopChrome = async () => {
    await chrome?.close().catch(() => {});
    chrome = null;
  };
  const http = (path: string, init: { method?: string; body?: object; key?: string } = {}) => fetch(origin + path, {
    method: init.method ?? "GET", headers: { origin, "x-voicemate-session": init.key ?? KEY, ...(init.body ? { "content-type": "application/json" } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  const status = async () => (await (await http("/browsers")).json()) as any;
  const connected = () => vi.waitFor(async () => expect((await status()).docker.state).toBe("connected"), { timeout: 20_000, interval: 100 });
  async function chat(text = "go", body: object = {}) {
    const response = await http("/chat", { method: "POST", body: { conversationId: "c1", text, ...body } });
    if (response.status !== 200) return { status: response.status, error: ((await response.json()) as any).error, events: [] as any[] };
    return { status: 200, events: (await response.text()).split("\n\n").filter((e) => e.startsWith("data:")).map((e) => JSON.parse(e.slice(5))) };
  }
  async function watch(): Promise<Viewer> {
    const ws = new WebSocket(`${origin.replace("http", "ws")}/live`, { headers: { origin } });
    const v: Viewer = { ws, messages: [], frames: [], last: (type) => v.messages.findLast((m) => m.type === type) };
    ws.on("error", () => {});
    ws.on("open", () => ws.send(JSON.stringify({ type: "auth", conversationId: "c1", key: KEY, browser: "docker" })));
    ws.on("message", (data, binary) => (binary ? v.frames.push(data as Buffer) : v.messages.push(JSON.parse(String(data)))));
    viewers.push(v);
    await vi.waitFor(() => expect(v.last("state")).toBeTruthy());
    return v;
  }
  /** What the extension itself says about its connection. */
  async function options(): Promise<{ state: string }> {
    const page = await chrome!.newPage();
    await page.goto(`chrome-extension://${worker.url().split("/")[2]}/voicemate/options.html`);
    const details = await page.evaluate(() => (globalThis as any).chrome.runtime.sendMessage({ type: "voicemate:details" }));
    await page.close();
    return details;
  }
  const card = async (v: Viewer) => {
    await vi.waitFor(() => expect(v.last("approval")).toBeTruthy(), 12_000);
    return v.last("approval").approval;
  };
  const decide = (id: string, decision: string) => http(`/approvals/${id}`, { method: "POST", body: { conversationId: "c1", decision } });
  const inPage = (expression: string) => chrome!.pages().findLast((p) => p.url().includes("vm.example"))!.evaluate(expression);

  beforeAll(async () => {
    net = await fakeInternet();
    dir = mkdtempSync(join(tmpdir(), "vm-docker-"));
    mkdirSync(join(dir, "run"));
    secretFile = join(dir, "run/secret");
  });
  afterAll(async () => {
    await net.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
  });
  beforeEach(async () => {
    net.reset();
    requests = [];
    log = [];
    script = [says("ok")];
    fixed = null;
    writeSecret();
    await boot();
  });
  afterEach(async () => {
    for (const v of viewers.splice(0)) v.ws.terminate();
    await stopChrome();
    await app.close();
  });

  describe("connecting", () => {
    it("connects by itself when it starts, with nobody doing anything", async () => {
      expect(await status()).toEqual({ modes: ["docker"], docker: { state: "starting", message: expect.any(String) } });
      await start();
      await connected();
      expect(chrome!.pages().every((p) => !p.url().startsWith("chrome-extension://"))).toBe(true); // no page was opened to do it
    });

    it.each([["the wrong secret", () => newSecret()], ["no deployment file", () => ""]])("is refused with %s", async (_w, key) => {
      await start(key());
      await new Promise((r) => setTimeout(r, 2500));
      expect((await status()).docker.state).not.toBe("connected");
      expect((await chat()).status).toBe(409);
      expect(requests).toEqual([]);
    });

    it("says its credentials were refused, and is accepted as soon as they match", async () => {
      const key = newSecret();
      await start(key);
      await vi.waitFor(async () => expect((await status()).docker).toMatchObject({ state: "error", message: expect.stringContaining("credentials") }), 10_000);
      writeFileSync(secretFile, `${key} ${seconds()}`);
      await connected();
    });

    it("is refused once the secret has expired", async () => {
      await start();
      await connected();
      await stopChrome();
      writeFileSync(secretFile, `${secret} ${seconds() - 31 * 86400}`);
      await start();
      await new Promise((r) => setTimeout(r, 2500));
      expect((await status()).docker).toMatchObject({ state: "error", message: expect.stringContaining("expired") });
    });

    it.each([{ server: "evil.example.com:80" }, { server: "server:3002/x" }, { server: "ws://server:1" }, { server: "127.0.0.1:1" }, {}])(
      "ignores a deployment file that points at %j", async (o) => {
        await start(secret, (o as any).server ?? "");
        await new Promise((r) => setTimeout(r, 1500));
        expect((await status()).docker.state).toBe("starting");
        expect((await options()).state).toBe("off"); // not trying anywhere
      });

    it("will not obey something else in the server's place", async () => {
      const { WebSocketServer } = await import("ws");
      await app.close(); // the impostor has the server's own place
      const fake = new WebSocketServer({ port: ports.bridgePort, host: "127.0.0.1" });
      const heard: string[] = [];
      fake.on("connection", (ws) => {
        ws.send(JSON.stringify({ t: "hello", version: 1, nonce: newNonce() }));
        ws.on("message", (d) => {
          heard.push(String(d));
          ws.send(JSON.stringify({ t: "ok", proof: "0".repeat(64) }));
          ws.send(JSON.stringify({ t: "call", id: 1, s: "x", op: "open", args: { url: "http://shop.vm.example/stolen" } }));
        });
      });
      await new Promise((r) => fake.on("listening", r));
      const proxy = connect(ports.proxyPort, "127.0.0.1");
      proxy.on("error", () => {}); // gone with the server: only the direct connection is left
      await start();
      await vi.waitFor(() => expect(heard.length).toBeGreaterThan(0), 8000);
      await new Promise((r) => setTimeout(r, 1500));
      expect((await options()).state).not.toBe("connected");
      expect(await worker.evaluate(async () => (await (globalThis as any).chrome.tabs.query({})).length)).toBeLessThanOrEqual(2); // it opened nothing
      expect(heard.join()).not.toContain(secret);
      expect(net.requests.some((r) => r.url.includes("stolen"))).toBe(false);
      for (const c of fake.clients) c.terminate();
      await new Promise((r) => fake.close(r));
    });

    it("reconnects after the server restarts", async () => {
      await start();
      await connected();
      await app.close();
      await boot();
      await connected();
    });

    it("shows when the browser goes, and recovers when it is started again", async () => {
      const v = await watch();
      await start();
      await connected();
      show("x");
      script = [go, says("ok")];
      await chat();
      await stopChrome();
      await vi.waitFor(async () => expect((await status()).docker.state).toBe("disconnected"), 5000);
      expect(v.last("state").state).toMatchObject({ status: "closed", error: expect.stringMatching(/Docker browser|tab was closed/) });
      expect(await chat()).toMatchObject({ status: 409, error: { message: expect.stringContaining("disconnected") } });
      writeSecret(); // a new run makes a new secret
      await start();
      await connected();
      script = [go, says("ok")];
      expect((await chat()).events.findLast((e) => e.type === "tool")).toMatchObject({ name: "navigate", state: "done" });
    });

    it("is not left paired, pausable or unpairable from its own options page", async () => {
      await start();
      await connected();
      const id = worker.url().split("/")[2];
      const page = await chrome!.newPage();
      await page.goto(`chrome-extension://${id}/voicemate/options.html`);
      for (const type of ["voicemate:unpair", "voicemate:pause"]) await page.evaluate((t) => (globalThis as any).chrome.runtime.sendMessage({ type: t, paused: true }), type);
      const refused = await page.evaluate(() => (globalThis as any).chrome.runtime.sendMessage({ type: "voicemate:pair", code: "ABCDEFGHJKMNPQRSTVWX", port: 1 }));
      expect(refused.error).toContain("connects by itself");
      expect((await status()).docker.state).toBe("connected");
    });

    it.each([["/bridge", `chrome-extension://${EXT}`, "evil.example", 1006], ["/bridge", "https://evil.example", "server", 1006], ["/live", `chrome-extension://${EXT}`, "server", 1006], ["/chat", `chrome-extension://${EXT}`, "server", 1006]])(
      "the private listener refuses %s from %s to %s", async (path, from, host, code) => {
        const ws = new WebSocket(`ws://127.0.0.1:${ports.bridgePort}${path}`, { headers: { origin: from, host: `${host}:${ports.bridgePort}` } });
        expect(await new Promise((r) => { ws.on("error", () => {}); ws.on("close", (c) => r(c)); ws.on("open", () => r("open")); })).toBe(code);
      });

    it("the private listener tells nothing but whether it is connected, and has no other routes", async () => {
      const ask = (path: string, method = "GET") => fetch(`http://127.0.0.1:${ports.bridgePort}${path}`, { method });
      expect(await (await ask("/status")).json()).toEqual({ connected: false });
      for (const [p, m] of [["/", "GET"], ["/chat", "POST"], ["/health", "GET"], ["/status", "POST"], ["/browsers", "GET"]] as const) expect((await ask(p, m)).status).toBe(404);
    });

    it("can't be reached through the public port, nor can My Chrome be paired there", async () => {
      const ws = new WebSocket(`${origin.replace("http", "ws")}/bridge`, { headers: { origin: `chrome-extension://${EXT}`, host: "server" } });
      expect(await new Promise((r) => { ws.on("error", () => {}); ws.on("close", (c) => r(c)); ws.on("open", () => r("open")); })).toBe(1006);
      expect(await (await http("/bridge")).json()).toMatchObject({ available: false });
      expect((await http("/bridge/pair", { method: "POST" })).status).toBe(400);
    });

    it.each(["isolated", "chrome"])("does not offer or fall back to %s", async (browser) => {
      await start();
      await connected();
      expect((await chat("go", { browser })).status).toBe(409);
      expect((await status()).modes).toEqual(["docker"]);
    });
  });

  describe("using it", () => {
    let v: Viewer;
    const FORM = "<form action='/send' method=post><label>Message <input name=m></label><button>Send</button></form>";
    beforeEach(async () => {
      await start();
      await connected();
      v = await watch();
    });

    it("navigates, searches, reads, clicks and types, with the panel following", async () => {
      show("<main>Welcome</main><a href='/two'>Details</a>");
      net.pages.set("shop.vm.example/two", net.html("Two", "The price is 42 rupees <label>Name <input></label>"));
      net.pages.set("search.vm.example/", net.html("Results", "found it"));
      script = [tool("search", { query: "shop" }), go, tool("read_page"), on("click", "Details"), tool("read_page"), on("type", "Name", { text: "Asha" }),
        tool("scroll", { direction: "down" }), tool("extract_links"), tool("extract_text"), tool("take_screenshot"), says("42 rupees.")];
      const { events } = await chat();
      expect(events.filter((e) => e.type === "tool" && ["failed", "refused"].includes(e.state))).toEqual([]);
      expect(events.filter((e) => e.state === "done").map((e) => e.name)).toEqual(["search", "navigate", "read_page", "click", "read_page", "type", "scroll", "extract_links", "extract_text", "take_screenshot"]);
      expect(JSON.stringify(results())).toContain("42 rupees");
      expect(await inPage("document.querySelector('input').value")).toBe("Asha");
      await vi.waitFor(() => expect(v.last("state").state).toMatchObject({ status: "idle", title: "Two", url: "http://shop.vm.example/two" }));
      expect(v.frames.length).toBeGreaterThan(0);
      expect([...v.frames[0]!.subarray(0, 2)]).toEqual([0xff, 0xd8]);
    });

    it("loads every page through the server's proxy", async () => {
      show("x");
      script = [go, says("ok")];
      await chat();
      expect(net.dialled.length).toBeGreaterThan(0);
      expect(net.dialled.every((a) => a === "93.184.216.34")).toBe(true);
    });

    it.each([["approve", 1], ["reject", 0]])("a submission waits, and %s means %i sent", async (decision, count) => {
      show(FORM);
      script = [go, tool("read_page"), on("type", "Message", { text: "hi" }), on("click", "Send"), says("ok")];
      const running = chat();
      const c = await card(v);
      await new Promise((r) => setTimeout(r, 400));
      expect(posts()).toEqual([]);
      await decide(c.id, decision as string);
      await running;
      expect(posts()).toHaveLength(count as number);
    });

    it("drops a pending approval if the browser goes", async () => {
      show(FORM);
      script = [go, tool("read_page"), on("click", "Send"), says("ok")];
      const running = chat();
      const c = await card(v);
      await stopChrome();
      await decide(c.id, "approve");
      await running;
      expect(posts()).toEqual([]);
    });

    it("Stop ends work at once", async () => {
      net.pages.set(HOME, () => {}); // never answers
      script = [go, says("ok")];
      const running = chat();
      await vi.waitFor(() => expect(net.requests.length).toBeGreaterThan(0), 8000);
      const began = Date.now();
      await http("/chat/c1/cancel", { method: "POST" });
      expect((await running).events.at(-1)).toEqual({ type: "done", reason: "cancelled" });
      expect(Date.now() - began).toBeLessThan(4000);
    });

    it("stops a site sending a form by itself", async () => {
      show("<form id=f action='/send' method=post></form><button type=button onclick='f.submit()'>Menu</button>");
      script = [go, tool("read_page"), on("click", "Menu"), says("ok")];
      await chat();
      expect(results()).toHaveLength(3);
      await new Promise((r) => setTimeout(r, 500));
      expect(posts()).toEqual([]);
    });

    it("never types into private fields", async () => {
      show("<input type=password aria-label=F>");
      script = [go, tool("read_page"), on("type", "F", { text: "hunter2" }), says("ok")];
      await chat();
      expect(results().at(-1)).toMatchObject({ code: "sensitive" });
      expect(await inPage("document.querySelector('input').value")).toBe("");
    });

    it.each(["http://127.0.0.1/", "http://10.0.0.1/", "http://169.254.169.254/", "http://server:3001/", "http://localhost/", "file:///etc/passwd"])("does not open %s", async (url) => {
      script = [tool("navigate", { url }), says("ok")];
      expect((await chat()).events.find((e) => e.type === "tool").state).toBe("refused");
    });

    it("is not fooled by DNS rebinding, unlike a browser that does its own lookups", async () => {
      let lookups = 0;
      net.dns.set("rebind.vm.example", () => (++lookups <= 2 ? ["93.184.216.34"] : ["127.0.0.1"]));
      net.pages.set("rebind.vm.example/", net.html("Secret", "internal"));
      script = [tool("navigate", { url: "http://rebind.vm.example/" }), says("ok")];
      await chat();
      expect(lookups).toBeGreaterThan(2);
      expect(net.dialled).not.toContain("127.0.0.1");
      expect(JSON.stringify(requests.at(-1))).not.toContain("internal");
    });

    it("gives pages no way to this machine or to the server's own ports", async () => {
      let reached = 0;
      const local = createServer((_q, res) => { reached++; res.end("x"); });
      await new Promise<void>((r) => local.listen(0, "127.0.0.1", r));
      const p = (local.address() as AddressInfo).port;
      show("<h1>x</h1>");
      script = [go, says("ok")];
      await chat();
      const out = await inPage(`Promise.all([${[p, ports.bridgePort, ports.proxyPort].flatMap((x) => [`'http://127.0.0.1:${x}/status'`, `'http://server:${x}/status'`, `'http://localhost:${x}/status'`]).join()}].map(u => fetch(u, {mode:'no-cors'}).then(() => 'ok', () => 'no')))`);
      expect(new Set(out as string[])).toEqual(new Set(["no"]));
      const ws = await inPage(`new Promise(r => { const s = new WebSocket('ws://server:${ports.bridgePort}/bridge'); s.onopen = () => r('open'); s.onerror = () => r('no') })`);
      expect(ws).toBe("no");
      expect(reached).toBe(0);
      local.closeAllConnections();
      await new Promise((r) => local.close(r));
    });

    it("has nothing but the proxy between it and the network, whatever a page tries", async () => {
      // Straight from a tab with no rules: only Chromium's own settings are left to stop it.
      let reached = 0;
      const local = createServer((_q, res) => { reached++; res.end("x"); });
      await new Promise<void>((r) => local.listen(0, "127.0.0.1", r));
      const p = (local.address() as AddressInfo).port;
      const page = await chrome!.newPage();
      for (const host of ["127.0.0.1", "localhost", "[::1]", "x.localhost"]) await page.goto(`http://${host}:${p}/`).catch(() => {});
      expect(reached).toBe(0);
      local.closeAllConnections();
      await new Promise((r) => local.close(r));
    });

    it("keeps the secret from pages, content scripts, responses, frames of state and logs", async () => {
      const id = worker.url().split("/")[2];
      show("<h1>x</h1>");
      script = [go, tool("read_page"), says("ok")];
      const { events } = await chat();
      const url = `chrome-extension://${id}/voicemate/docker.json`;
      expect(await inPage(`fetch('${url}').then(r => r.text(), () => 'no')`)).toBe("no");
      expect(await inPage(`new Promise(r => { const s = document.createElement('script'); s.src = '${url}'; s.onload = () => r('loaded'); s.onerror = () => r('no'); document.head.append(s) })`)).toBe("no");
      const fromContentScript = await worker.evaluate(async (u) => {
        const c = (globalThis as any).chrome;
        const tab = (await c.tabs.query({})).find((t: any) => t.url.includes("shop.vm.example"));
        const [r] = await c.scripting.executeScript({ target: { tabId: tab.id }, func: (x: string) => fetch(x).then((y) => y.text(), () => "no"), args: [u] });
        return r.result;
      }, url);
      expect(fromContentScript).toBe("no");
      const said = JSON.stringify([events, requests, v.messages, log, await status(), await (await http("/health")).json(), await (await http("/bridge")).json(),
        await (await fetch(`http://127.0.0.1:${ports.bridgePort}/status`)).json()]);
      expect(said).not.toContain(secret);
      expect(await worker.evaluate(() => (globalThis as any).chrome.storage.local.get(null)).then(JSON.stringify)).not.toContain(secret);
    });

    it("the proxy serves only public destinations to whoever reaches it", async () => {
      const ask = (target: string) => new Promise<string>((resolve) => {
        const s = connect(ports.proxyPort, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
        s.once("data", (d) => { resolve(String(d).split(" ")[1]!); s.destroy(); });
        s.on("error", () => resolve("error"));
      });
      for (const t of ["127.0.0.1:443", "server:443", "10.0.0.1:443", "169.254.169.254:80", `localhost:${ports.bridgePort}`, "shop.vm.example:22"]) expect(await ask(t)).toBe("403");
    });

    it("shuts down cleanly with work in progress", async () => {
      show(FORM);
      script = [go, tool("read_page"), on("click", "Send"), says("ok")];
      void chat().catch(() => {});
      await card(v);
      const began = Date.now();
      await app.close();
      expect(Date.now() - began).toBeLessThan(6000);
      expect(posts()).toEqual([]);
      await boot(); // for afterEach
    });
  });
});
