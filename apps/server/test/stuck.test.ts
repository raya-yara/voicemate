// Pages that stop responding, and pages that only look as if they had. A real local Chromium.

import type { BrowserContext, Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserActions, type Executed } from "../src/browser/actions.js";
import { Approvals, type ApprovalRequest } from "../src/browser/approvals.js";
import { BrowserManager } from "../src/browser/manager.js";
import type { BrowserSession } from "../src/browser/session.js";
import { fakeInternet, OPTIONS, type FakeInternet } from "./fake-internet.js";

vi.setConfig({ testTimeout: 25_000, hookTimeout: 30_000 });

const STUCK = 600;
const SOON = { timeout: 8000, interval: 20 };
const HOME = "shop.example.com/";
const LOOP = "setTimeout(() => { for (;;); }, 0); 0";
let net: FakeInternet;
let manager: BrowserManager;
let approvals: Approvals;
let actions: BrowserActions;

beforeAll(async () => { net = await fakeInternet(); });
afterAll(() => net.stop());
beforeEach(() => {
  net.reset();
  approvals = new Approvals();
  manager = new BrowserManager({ ...OPTIONS, stuckMs: STUCK }, net.network);
  actions = new BrowserActions(manager, approvals);
  net.pages.set(HOME, net.html("Shop", "<a href='#x'>Link</a><input aria-label='Name'><p>hello</p>"));
});
afterEach(() => manager.stop());

const run = (name: string, args: object = {}, signal = new AbortController().signal): Promise<Executed> =>
  actions.execute({ conversationId: "a", step: 1, name: name as any, args, summary: "", signal, onState: () => {} });
const ok = async (name: string, args: object = {}) => {
  const { result } = await run(name, args);
  expect(result).toMatchObject({ status: "ok" });
  return result as any;
};
const open = async (url = `http://${HOME}`) => {
  await ok("navigate", { url });
  return manager.get("a")!;
};
const ref = async (name: string): Promise<string> =>
  (await ok("read_page")).untrusted_page.elements.find((e: any) => e.name === name).ref;
const context = (s: BrowserSession): BrowserContext => s.page().context();
const jam = (page: Page) => page.evaluate(LOOP);
const recovered = (s: BrowserSession) =>
  vi.waitFor(() => expect(s.state).toMatchObject({ status: "error", error: "The page stopped responding. A new tab was opened." }), SOON);
const renderers = async (s: BrowserSession): Promise<number[]> => {
  const cdp = await context(s).browser()!.newBrowserCDPSession();
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  await cdp.detach();
  return processInfo.filter((p) => p.type === "renderer").map((p) => p.id);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const watched = () => manager.addViewer("a");

describe("a page that stops responding", () => {
  it("is replaced while somebody watches, even if nothing is being done", async () => {
    watched();
    const s = await open();
    await context(s).addCookies([{ name: "kept", value: "yes", url: `http://${HOME}` }]);
    const page = s.page();
    await jam(page);
    await recovered(s);
    expect(page.isClosed()).toBe(true);
    expect(s.page().url()).toBe("about:blank");
    await vi.waitFor(() => expect(s.state).toMatchObject({ url: "", title: "", tabs: 1 }), SOON);
    await open();
    expect(manager.get("a")).toBe(s);
    expect(s.state).toMatchObject({ error: null, title: "Shop" });
    expect((await context(s).cookies()).map((c) => c.name)).toContain("kept");
  });

  it("does not leave its process running", async () => {
    watched();
    const s = await open();
    const [pid] = await renderers(s);
    await jam(s.page());
    await recovered(s);
    const alive = () => {
      try {
        return process.kill(pid!, 0);
      } catch {
        return false;
      }
    };
    await vi.waitFor(() => expect(alive()).toBe(false), SOON);
  });

  it.runIf(process.platform !== "win32").each(["SIGSTOP"] as const)("is replaced when its process is held still (%s)", async (signal) => {
    watched();
    const s = await open();
    for (const pid of await renderers(s)) process.kill(pid, signal);
    await recovered(s);
    await open();
    expect(s.state).toMatchObject({ error: null, title: "Shop" });
  });

  it.each([
    ["read_page", {}], ["extract_text", {}], ["extract_text", { ref: "Link" }], ["extract_links", {}], ["scroll", { direction: "down" }],
    ["click", { ref: "Link" }], ["type", { ref: "Name", text: "hi" }], ["take_screenshot", {}], ["take_screenshot", { full_page: true }],
  ])("ends %s %o with an error, unwatched, and can be left", async (name, args) => {
    const s = await open();
    const named = "ref" in args ? { ...args, ref: await ref(args.ref!) } : args;
    await jam(s.page());
    const t = Date.now();
    const { result, state } = await run(name, named);
    expect(Date.now() - t).toBeLessThan(6000);
    expect(state).toBe("failed");
    expect(result).toMatchObject({ status: "error", code: "crashed", message: expect.stringContaining("stopped responding") });
    expect((result as any).message).toContain("may or may not have taken effect");
    expect(s.state.error).toContain("stopped responding");
    await open();
    expect(manager.get("a")).toBe(s);
    expect(s.state).toMatchObject({ error: null, title: "Shop" });
  });

  it.each([["same", `http://${HOME}two`], ["another", "http://other.example.com/"]])("can be left for %s site straight away", async (_which, url) => {
    net.pages.set("shop.example.com/two", net.html("Two", "two"));
    net.pages.set("other.example.com/", net.html("Two", "other"));
    const s = await open();
    await jam(s.page());
    const t = Date.now();
    expect(await ok("navigate", { url })).toMatchObject({ title: "Two", http_status: 200 });
    expect(Date.now() - t).toBeLessThan(6000);
    expect(s.state).toMatchObject({ title: "Two", error: null, tabs: 1 });
    expect(s.lost).toBe(1);
    await ok("read_page");
  });

  it("opens nothing if the user stops while it is being asked", async () => {
    const s = await open();
    await jam(s.page());
    const asked = net.requests.length;
    const stop = new AbortController();
    const opening = run("navigate", { url: "http://other.example.com/" }, stop.signal);
    await wait(200);
    stop.abort();
    const t = Date.now();
    expect((await opening).state).toBe("cancelled");
    expect(Date.now() - t).toBeLessThan(300);
    await wait(STUCK * 4);
    expect(net.requests.length).toBe(asked);
  });

  it.each([["click", { ref: "Link" }], ["extract_text", { ref: "Link" }], ["take_screenshot", { full_page: true }]])(
    "never holds up %s for ever, even before it is noticed", async (name, args) => {
      await manager.stop();
      manager = new BrowserManager({ ...OPTIONS, stuckMs: 60_000, actionMs: 800 }, net.network);
      actions = new BrowserActions(manager, approvals);
      const s = await open();
      const named = "ref" in args ? { ...args, ref: await ref(args.ref) } : args;
      await jam(s.page());
      const { result } = await run(name, named);
      expect(result).toMatchObject({ status: "error", code: "timeout" });
      expect(s.lost).toBe(0);
    });

  it("is never acted on twice when the action itself is what stopped it", async () => {
    net.pages.set(HOME, net.html("Shop", `<button type="button" onclick="navigator.sendBeacon('/did'); for (;;);">Show more</button>`));
    const s = await open();
    const { result } = await run("click", { ref: await ref("Show more") });
    expect(result).toMatchObject({ status: "error" });
    watched();
    await recovered(s);
    expect(net.requests.filter((r) => r.url.endsWith("/did")).length).toBeLessThanOrEqual(1);
    expect(net.requests.filter((r) => r.url === HOME)).toHaveLength(1); // nor is the page opened again by itself
  });

  it("takes the tabs that share its process with it, and leaves one new tab", async () => {
    net.pages.set(`${HOME}two`, net.html("Two", "two"));
    watched();
    const s = await open();
    const first = s.page();
    await first.evaluate("void window.open('/two'); 0");
    await vi.waitFor(() => expect(s.page().url()).toContain("/two"), SOON);
    const second = s.page();
    await second.waitForLoadState();
    await jam(second);
    await recovered(s);
    expect([first.isClosed(), second.isClosed()]).toEqual([true, true]);
    expect(context(s).pages()).toHaveLength(1);
    expect(s.lost).toBe(1);
  });

  it("is replaced even with every tab in use, leaving the healthy ones alone", async () => {
    net.pages.set("other.example.com/", net.html("Other", "other"));
    watched();
    const s = await open();
    const c = context(s);
    for (let i = 0; i < 2; i++) await (await c.newPage()).goto("http://other.example.com/");
    expect(c.pages()).toHaveLength(OPTIONS.maxTabs);
    const bad = s.page();
    const good = c.pages().filter((p) => p !== bad);
    await bad.goto(`http://${HOME}`);
    await jam(bad);
    await recovered(s);
    expect(bad.isClosed()).toBe(true);
    expect(good.map((p) => p.isClosed())).toEqual([false, false]);
    expect(c.pages()).toHaveLength(OPTIONS.maxTabs);
  });

  it("is noticed on an empty tab too", async () => {
    watched();
    const s = await manager.session("a");
    await jam(s.page());
    await recovered(s);
    await open();
  });

  it("does not affect another conversation", async () => {
    watched();
    manager.addViewer("b");
    const s = await open();
    const other = await manager.session("b");
    const page = other.page();
    await jam(s.page());
    await recovered(s);
    expect(other.page()).toBe(page);
    expect(other.state.error).toBeNull();
    expect(await page.evaluate("1 + 1")).toBe(2);
  });

  it("does not carry an approval over to whatever replaces it", async () => {
    net.pages.set(HOME, net.html("Shop", "<form action='/buy' method='post'><button>Buy now</button></form>"));
    watched();
    const s = await open();
    const asked = new Promise<ApprovalRequest>((r) => approvals.once("opened", (_id, request) => r(request)));
    const clicking = run("click", { ref: await ref("Buy now") });
    const request = await asked;
    await jam(s.page());
    await recovered(s);
    approvals.decide("a", request.id, true);
    expect((await clicking).result).toMatchObject({ status: "error" });
    expect(net.requests.filter((r) => r.method === "POST")).toEqual([]);
  });

  it("leaves a refusal a refusal", async () => {
    net.pages.set(HOME, net.html("Shop", "<form action='/buy' method='post'><button>Buy now</button></form>"));
    watched();
    const s = await open();
    const asked = new Promise<ApprovalRequest>((r) => approvals.once("opened", (_id, request) => r(request)));
    const clicking = run("click", { ref: await ref("Buy now") });
    const request = await asked;
    await jam(s.page());
    await recovered(s);
    approvals.decide("a", request.id, false);
    expect(await clicking).toMatchObject({ state: "rejected", result: { code: "rejected", message: expect.stringContaining("user rejected") } });
  });

  it("is no longer asked once its session is closed", async () => {
    watched();
    const s = await open();
    const check = vi.spyOn(s, "check");
    await vi.waitFor(() => expect(check).toHaveBeenCalled(), SOON);
    await manager.close("a");
    check.mockClear();
    await wait(STUCK * 2);
    expect(check).not.toHaveBeenCalled();
  });

  it("never shows the old address beside the news that it is gone", async () => {
    watched();
    const s = await open();
    const shown: string[] = [];
    manager.on("state", (_id, state) => { if (state.error) shown.push(state.url + state.title); });
    await jam(s.page());
    await recovered(s);
    expect(new Set(shown)).toEqual(new Set([""]));
  });

  it("starts another browser for an action that waits for a recovery that fails", async () => {
    watched();
    const s = await open();
    let began = false;
    context(s).newPage = async () => { began = true; await wait(800); throw new Error("no"); };
    await jam(s.page());
    await vi.waitFor(() => expect(began).toBe(true), SOON);
    await open();
    expect(manager.get("a")).not.toBe(s);
  });

  it("can be stopped at once", async () => {
    const s = await open();
    const link = await ref("Link");
    await jam(s.page());
    const stop = new AbortController();
    const clicking = run("click", { ref: link }, stop.signal);
    await wait(150);
    stop.abort();
    const t = Date.now();
    expect((await clicking).state).toBe("cancelled");
    expect(Date.now() - t).toBeLessThan(500);
  });

  it("makes the next action wait for the new tab, unless it is stopped meanwhile", async () => {
    watched();
    const s = await open();
    const c = context(s);
    const newPage = c.newPage.bind(c);
    let began = 0;
    c.newPage = async () => {
      began = Date.now();
      await wait(1000);
      return newPage();
    };
    await jam(s.page());
    await vi.waitFor(() => expect(began).toBeGreaterThan(0), SOON);
    expect(s.state.error).toBe("The page stopped responding."); // said before the slow part
    const stop = new AbortController();
    const requests = net.requests.length;
    const stopped = run("navigate", { url: `http://${HOME}` }, stop.signal);
    const next = run("read_page");
    stop.abort();
    expect((await stopped).state).toBe("cancelled");
    expect(Date.now() - began).toBeLessThan(800);
    expect(net.requests.length).toBe(requests);
    expect((await next).result).toMatchObject({ code: "no_page", message: expect.stringContaining("No web page is open") });
    expect(Date.now() - began).toBeGreaterThanOrEqual(950);
  });

  it.each([["fails", () => Promise.reject(new Error("no"))], ["never ends", () => new Promise<Page>(() => {})]])(
    "closes the browser when opening a new tab %s, and the next action starts another", async (_how, newPage) => {
      watched();
      const s = await open();
      context(s).newPage = newPage;
      await jam(s.page());
      await vi.waitFor(() => expect(s.closed).toBe(true), { timeout: 15_000 });
      expect(manager.state("a").error).toContain("could not be opened");
      await open();
      expect(manager.get("a")).not.toBe(s);
    });
});

describe("a page that only looks stuck is left alone", () => {
  const unharmed = async (s: BrowserSession, page: Page, ms: number) => {
    await wait(ms);
    expect({ lost: s.lost, error: s.state.error, same: s.page() === page, open: !page.isClosed() })
      .toEqual({ lost: 0, error: null, same: true, open: true });
  };

  it.each([
    ["is quiet", "0"],
    ["works hard, but stops for breath", "setInterval(() => { for (const t = Date.now(); Date.now() - t < 400;); }, 450); 0"],
    ["takes a little too long once", `setTimeout(() => { for (const t = Date.now(); Date.now() - t < ${STUCK * 1.3};); }, 50); 0`],
    ["keeps opening dialogs", "setInterval(() => confirm('Sure?'), 100); 0"],
    ["throws all the time", "setInterval(() => { throw new Error('x'); }, 5); 0"],
    ["stops in the debugger", "setInterval(() => { debugger; }, 50); 0"],
    ["changes what it can of itself", "Object.prototype.toString = () => { for (;;); }; window.eval = null; document.open(); document.close(); 0"],
  ])("when it %s", async (_what, script) => {
    watched();
    const s = await open();
    const page = s.page();
    await page.evaluate(script);
    await unharmed(s, page, STUCK * 5);
  });

  it.each([
    ["never answers", () => {}],
    ["is slow to answer", (_q: any, res: any) => void setTimeout(() => res.end("late"), STUCK * 4)],
    ["starts a page and never ends it", (_q: any, res: any) => { res.writeHead(200, { "content-type": "text/html" }); res.write("<p>begin"); }],
    ["answers and then sends nothing", (_q: any, res: any) => { res.writeHead(200, { "content-type": "text/html" }); res.flushHeaders(); }],
    ["is slow to redirect", (_q: any, res: any) => void setTimeout(() => { res.writeHead(302, { location: `http://${HOME}` }); res.end(); }, STUCK * 4)],
  ])("when the next site %s", async (_what, handler) => {
    net.pages.set("slow.example.com/", handler as any);
    watched();
    const s = await open();
    const page = s.page();
    page.goto("http://slow.example.com/", { timeout: 20_000 }).catch(() => {});
    await unharmed(s, page, STUCK * 5);
  });

  it("when it waits for a script that never comes", async () => {
    net.pages.set("shop.example.com/slow.js", () => {});
    net.pages.set(HOME, net.html("Shop", "<script src='/slow.js'></script>"));
    watched();
    const s = await manager.session("a");
    s.page().goto(`http://${HOME}`, { timeout: 20_000 }).catch(() => {});
    await unharmed(s, s.page(), STUCK * 5);
  });

  it.each([["is still being held up by a script", "<script src='/slow.js'></script>"], ["is still being held up by a style", "<link rel='stylesheet' href='/slow.css'><p>x"]])(
    "when it %s and the next site never answers", async (_what, head) => {
      for (const path of ["slow.js", "slow.css"]) net.pages.set(`${HOME}${path}`, () => {});
      net.pages.set("slow.example.com/", () => {});
      net.pages.set(HOME, net.html("Shop", "x", head));
      watched();
      const s = await manager.session("a");
      const page = s.page();
      await page.goto(`http://${HOME}`, { timeout: 20_000, waitUntil: "commit" });
      page.goto("http://slow.example.com/", { timeout: 20_000 }).catch(() => {});
      await unharmed(s, page, STUCK * 5);
    });

  it.each([["", "window.open('http://slow.example.com/')"], [" it knows nothing of", "window.open('http://slow.example.com/', '_blank', 'noopener')"]])(
    "when it opens a tab%s on a site that never answers", async (_what, script) => {
      net.pages.set("slow.example.com/", (_q, res) => void setTimeout(() => res.end("late"), STUCK * 5));
      watched();
      const s = await open();
      const first = s.page();
      await first.evaluate(`void ${script}; 0`);
      await wait(STUCK * 4);
      expect([first.isClosed(), s.lost, s.state.error]).toEqual([false, 0, null]);
      await vi.waitFor(() => expect(s.page().url()).toContain("slow.example.com"), SOON);
      await wait(STUCK * 3);
      expect([first.isClosed(), s.page().isClosed(), s.lost, s.state.error]).toEqual([false, false, 0, null]);
    });

  it.each([
    ["has nothing to show", (_q: any, res: any) => { res.writeHead(204); res.end(); }],
    ["is a file", (_q: any, res: any) => { res.writeHead(200, { "content-disposition": "attachment; filename=a.txt" }); res.end("x"); }],
    ["has nothing to show, slowly", (_q: any, res: any) => void setTimeout(() => { res.writeHead(204); res.end(); }, STUCK * 3)],
    ["hangs up", (q: any) => q.socket.destroy()],
  ])("when the next page %s, and it is still noticed afterwards if it does get stuck", async (_what, handler) => {
    net.pages.set("odd.example.com/", handler as any);
    watched();
    const s = await open();
    await s.page().goto("http://odd.example.com/").catch(() => {});
    await wait(500);
    if (!s.page().url().includes("shop")) await s.page().goto(`http://${HOME}`);
    const page = s.page();
    await wait(STUCK * 3);
    expect([s.lost, page.isClosed()]).toEqual([0, false]);
    await jam(page);
    await recovered(s);
  });

  it("when news of an earlier page comes late, while the next is on the way", async () => {
    net.pages.set("slow.example.com/", () => {});
    watched();
    const s = await open();
    const page = s.page();
    const requests: unknown[] = [];
    page.on("request", (r) => requests.push(r));
    await page.goto(`http://${HOME}`);
    page.goto("http://slow.example.com/", { timeout: 20_000 }).catch(() => {});
    await vi.waitFor(() => expect(requests).toHaveLength(2), SOON);
    (page as any).emit("response", { request: () => requests[0] });
    (page as any).emit("requestfailed", requests[0]);
    s.setState({ error: null, status: "loading" });
    await unharmed(s, page, STUCK * 4);
  });

  it("when the first page it is ever given never answers", async () => {
    net.pages.set("slow.example.com/", () => {});
    watched();
    const s = await manager.session("a");
    const page = s.page();
    page.goto("http://slow.example.com/", { timeout: 20_000 }).catch(() => {});
    await unharmed(s, page, STUCK * 5);
  });

  it("when it moves from site to site all the time", async () => {
    for (const host of ["one", "two", "three"]) net.pages.set(`${host}.example.com/`, net.html(host, host));
    watched();
    const s = await open();
    const page = s.page();
    for (const end = Date.now() + STUCK * 5; Date.now() < end;) {
      for (const host of ["one", "two", "three"]) await page.goto(`http://${host}.example.com/`);
    }
    await unharmed(s, page, 0);
  });

  it("when an answer gets lost once", async () => {
    watched();
    const s = await open();
    const page = s.page();
    const c = context(s);
    const connect = c.newCDPSession.bind(c);
    let asked = 0;
    c.newCDPSession = (p) => (++asked === 1 ? new Promise(() => {}) : connect(p));
    await unharmed(s, page, STUCK * 4);
    expect(asked).toBeGreaterThan(2);
  });

  it("when it is Chromium that does not answer", async () => {
    const s = await open();
    const page = s.page();
    const browser = context(s).browser()!;
    const connect = browser.newBrowserCDPSession.bind(browser);
    browser.newBrowserCDPSession = () => new Promise(() => {});
    watched();
    await jam(page);
    await wait(STUCK * 4);
    expect([s.lost, page.isClosed()]).toEqual([0, false]);
    browser.newBrowserCDPSession = connect; // and once it does, the page is found out
    await recovered(s);
  });

  it("when nobody is watching and nothing is being done: it is not even asked", async () => {
    const s = await open();
    const c = context(s);
    const connect = c.newCDPSession.bind(c);
    let asked = 0;
    c.newCDPSession = (p) => { asked++; return connect(p); };
    await wait(STUCK * 3);
    expect(asked).toBe(0);
    watched();
    await vi.waitFor(() => expect(asked).toBeGreaterThan(2), SOON);
  });

  it("when the session is closed while it is being asked", async () => {
    watched();
    const s = await open();
    await jam(s.page());
    await wait(STUCK);
    await manager.close("a", "The browser was closed.");
    await wait(STUCK * 3);
    expect(s.lost).toBe(0);
    expect(manager.state("a")).toMatchObject({ status: "closed" });
  });
});
