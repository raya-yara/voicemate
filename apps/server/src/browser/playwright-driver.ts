// The isolated Chromium, driven by Playwright.

import { abortable, OUTCOMES } from "./actions.js";
import type { Driver, Target } from "./driver.js";
import { describeNow, locate, takeSnapshot, type Located } from "./extract.js";
import { BLOCKED_HEADER } from "./guard-proxy.js";
import { READ_ELEMENT, READ_LINKS, READ_TEXT, SCROLL_BY } from "./page-script.js";
import { urlNeedsApproval } from "./policy.js";
import { within, type BrowserSession } from "./session.js";
import { BrowserError } from "./types.js";

const SETTLE_MS = 300;
/** How long a click on a link is given to begin opening something. */
const EXPECT_MS = 3000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_SHOT_HEIGHT = 8000;
const PRESS_MS = 3000;
const LOST = "The page stopped responding and was closed. The action may or may not have taken effect. Open the page again to check.";

export class PlaywrightDriver implements Driver {
  readonly #session: BrowserSession;
  readonly #pages = new WeakMap<object, string>();
  #count = 0;
  /** Where things stood before the latest click. */
  #before: string | null = null;
  /** How many pages had been lost when the current action began. */
  #lost = 0;

  constructor(session: BrowserSession) {
    this.#session = session;
  }

  get id() { return this.#session.id; }
  get options() { return this.#session.options; }
  get closed() { return this.#session.closed; }
  get state() { return this.#session.state; }
  get blocked() { return this.#session.blocked; }
  set blocked(reason) { this.#session.blocked = reason; }

  async use<T>(work: () => Promise<T>): Promise<T> {
    const session = this.#session;
    return session.use(async () => {
      this.#lost = session.lost;
      const result = await work().catch((error: unknown) => {
        // What a decision says stands. Anything else is only how losing the page looked from here.
        const decided = error instanceof BrowserError && !["timeout", "stale_ref", "no_page", "crashed"].includes(error.code);
        if (decided || session.lost === this.#lost) throw error;
        return null;
      });
      if (session.lost !== this.#lost) throw new BrowserError("crashed", LOST);
      return result as T;
    });
  }
  setAction(...args: Parameters<Driver["setAction"]>) { this.#session.setAction(...args); }
  fail(error: string) { this.#session.fail(error); }
  url() { return this.#session.page().url(); }
  pageId() {
    const page = this.#session.page();
    let id = this.#pages.get(page);
    if (!id) this.#pages.set(page, (id = `p${++this.#count}`));
    return id;
  }
  async guard() {} // the proxy already refuses every connection it should

  async open(url: string, signal: AbortSignal) {
    // A page that no longer responds could not be left. Nothing has been done yet, so nothing is lost with it.
    await abortable(this.#session.check(), signal);
    this.#lost = this.#session.lost;
    const page = this.#session.page();
    for (let attempt = 0; ; attempt++) {
      this.#session.blocked = null;
      try {
        const response = await abortable(page.goto(url, { waitUntil: "domcontentloaded", timeout: this.options.navigationMs }), signal);
        return { status: response?.status() ?? null, blocked: !!response?.headers()[BLOCKED_HEADER] };
      } catch (error) {
        if (signal.aborted) {
          await this.leave(); // ends the load, before anything else starts
          throw error;
        }
        if (this.#session.blocked) throw new BrowserError("blocked", this.#session.blocked);
        // Only opening a page is repeated, and only if the connection itself dropped.
        const dropped = /ERR_(CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_CHANGED|EMPTY_RESPONSE)/.test(String(error));
        if (attempt >= 1 || !dropped || urlNeedsApproval(url)) throw error;
      }
    }
  }

  async leave() {
    await within(this.#session.page().goto("about:blank"), 2000).catch(() => {});
  }

  #where() {
    return `${this.pageId()} ${this.url()}`;
  }

  async settle(signal: AbortSignal, expects = false) {
    const session = this.#session;
    const before = this.#before;
    this.#before = null;
    await abortable(pause(SETTLE_MS), signal);
    const begun = () => session.arriving || session.blocked !== null || this.#where() !== before;
    for (const end = Date.now() + EXPECT_MS; expects && before && !begun() && Date.now() < end;) await abortable(pause(50), signal);
    for (const end = Date.now() + this.options.navigationMs; session.arriving && Date.now() < end;) await abortable(pause(50), signal);
    await abortable(this.#session.page().waitForLoadState("domcontentloaded", { timeout: this.options.navigationMs }), signal);
    await this.#session.refresh("idle");
  }

  snapshot() { return takeSnapshot(this.#session); }
  text(max: number) { return this.#session.page().evaluate(READ_TEXT, max); }
  textOf(target: Target, max: number) {
    // Playwright's own limit covers finding the element, not waiting for the page to answer.
    return within((target as Located).locator.evaluate(READ_ELEMENT, max, { timeout: this.options.actionMs }), this.options.actionMs);
  }
  links(max: number) { return this.#session.page().evaluate(READ_LINKS, max); }
  scroll(screens: number) { return this.#session.page().evaluate(SCROLL_BY, screens); }

  async screenshot(full: boolean) {
    const page = this.#session.page();
    const height = full ? Math.min((await within(this.scroll(0), this.options.actionMs)).height, MAX_SHOT_HEIGHT) : 0;
    return page.screenshot({
      type: "jpeg", quality: 60, timeout: this.options.navigationMs, animations: "disabled", caret: "hide", scale: "css",
      mask: [page.locator("input[type=password]")],
      ...(full ? { fullPage: true, clip: { x: 0, y: 0, width: page.viewportSize()?.width ?? 1280, height } } : {}),
    });
  }

  showFrame(jpeg: Buffer) { this.#session.showFrame(jpeg); }
  locate(ref: string) { return locate(this.#session, ref); }

  async describe(target: Target) {
    if (this.#session.snapshot?.page !== this.#session.page()) throw new BrowserError("stale_ref", "The page changed. Call read_page again.");
    return describeNow((target as Located).handle, this.options.actionMs);
  }

  /** Wait until the element can be used, then check for Stop once more, then do it. Never repeated. */
  async #press(target: Located, signal: AbortSignal, trial: boolean, act: (timeout: number) => Promise<unknown>) {
    const ms = this.options.actionMs;
    await target.locator.scrollIntoViewIfNeeded({ timeout: ms });
    if (trial) await target.locator.click({ trial: true, timeout: ms });
    if (signal.aborted) throw new BrowserError("cancelled", OUTCOMES.cancelled);
    await act(Math.min(ms, PRESS_MS));
  }

  click(target: Target, signal: AbortSignal) {
    this.#before = this.#where();
    const { locator, description } = target as Located;
    return this.#press(target as Located, signal, !description.editable, (timeout) => locator.click({ timeout }));
  }

  fill(target: Target, text: string, signal: AbortSignal) {
    const { locator, description } = target as Located;
    return this.#press(target as Located, signal, false, (timeout) =>
      description.tag === "select" ? locator.selectOption({ label: text }, { timeout }) : locator.fill(text, { timeout }));
  }

  async enter(target: Target, signal: AbortSignal) {
    if (signal.aborted) throw new BrowserError("cancelled", OUTCOMES.cancelled);
    await (target as Located).locator.press("Enter", { timeout: this.options.actionMs });
  }

  allowSubmit<T>(work: () => Promise<T>) { return this.#session.allowSubmit(work); }
}
