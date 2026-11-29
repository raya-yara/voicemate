// TEMPORARY DIAGNOSTIC. Not for raya or main.
// Wraps (never replaces) the calls that page-crash recovery makes, and writes down when each starts and ends.
import { appendFileSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { BrowserSession } from "../src/browser/session.js";

const file = process.env.TRACE_FILE;
const started = Date.now();
export const lines: string[] = [];
export function note(text: string) {
  const line = `${String(Date.now() - started).padStart(7)}ms  ${text}`;
  lines.push(line);
  if (file) appendFileSync(file, line + "\n");
}

const ids = new WeakMap<object, string>();
let count = 0;
const name = (page: object) => {
  if (!ids.has(page)) ids.set(page, `page${++count}`);
  return ids.get(page)!;
};
const short = (error: unknown) => String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 120);

function timed<T>(what: string, work: () => Promise<T>): Promise<T> {
  const t = Date.now();
  note(`${what}: called`);
  const slow = setInterval(() => note(`${what}: STILL PENDING after ${Date.now() - t}ms`), 5000);
  slow.unref();
  return work().then(
    (value) => { clearInterval(slow); note(`${what}: done in ${Date.now() - t}ms`); return value; },
    (error) => { clearInterval(slow); note(`${what}: FAILED in ${Date.now() - t}ms: ${short(error)}`); throw error; },
  );
}

const seen = new WeakSet<object>();
function watchPage(page: Page) {
  if (seen.has(page)) return;
  seen.add(page);
  const id = name(page);
  note(`${id}: created`);
  page.on("crash", () => note(`${id}: Playwright "crash" event`));
  page.on("close", () => note(`${id}: Playwright "close" event`));
  const close = page.close.bind(page), goto = page.goto.bind(page);
  page.close = (...args) => timed(`${id}.close()`, () => close(...args));
  page.goto = (...args) => timed(`${id}.goto(${String(args[0]).slice(0, 40)})`, () => goto(...args));
}

export function watchContext(context: BrowserContext) {
  const newPage = context.newPage.bind(context), newCdp = context.newCDPSession.bind(context);
  context.on("page", watchPage);
  context.newPage = () => timed("context.newPage()", newPage);
  context.newCDPSession = async (page) => {
    const cdp: CDPSession = await timed("context.newCDPSession()", () => newCdp(page));
    const send = cdp.send.bind(cdp);
    cdp.send = ((method: any, params: any) =>
      method === "Page.crash" ? timed("cdp Page.crash", () => send(method, params) as Promise<any>) : send(method, params)) as typeof cdp.send;
    return cdp;
  };
}

export let observer: CDPSession | null = null;
export let browser: Browser | null = null;
const launch = chromium.launch.bind(chromium);
chromium.launch = async (options) => {
  const b = await launch(options);
  browser = b;
  note(`launched Chromium ${b.version()}, sandbox ${options?.chromiumSandbox}`);
  const newContext = b.newContext.bind(b);
  b.newContext = async (o) => {
    const context = await newContext(o);
    watchContext(context);
    return context;
  };
  b.on("disconnected", () => note("browser disconnected"));
  if (process.env.OBSERVE !== "0") {
    // What Chromium itself says, independent of Playwright's own bookkeeping.
    observer = await b.newBrowserCDPSession();
    observer.on("Target.targetCrashed", (e) => note(`Chromium says targetCrashed ${e.targetId.slice(0, 6)} status=${e.status} code=${e.errorCode}`));
    observer.on("Target.targetDestroyed", (e) => note(`Chromium says targetDestroyed ${e.targetId.slice(0, 6)}`));
    observer.on("Target.targetCreated", (e) => { if (e.targetInfo.type === "page") note(`Chromium says targetCreated ${e.targetInfo.targetId.slice(0, 6)} ${e.targetInfo.url.slice(0, 40)}`); });
    await observer.send("Target.setDiscoverTargets", { discover: true });
  }
  return b;
};

const setState = BrowserSession.prototype.setState;
BrowserSession.prototype.setState = function (patch) {
  const before = this.state.error;
  setState.call(this, patch);
  if ("error" in patch || this.state.error !== before) note(`state: status=${this.state.status} error=${JSON.stringify(this.state.error)} (was ${JSON.stringify(before)})`);
};
