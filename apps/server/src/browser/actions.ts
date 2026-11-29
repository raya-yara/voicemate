// Carries out validated tool calls, in either browser. Every path to a page goes through here, so
// this is where approval, secrets and blocked addresses are decided.

import type { ToolName } from "../tools/registry.js";
import { displayText } from "../tools/registry.js";
import { checkUrl } from "../tools/url-guard.js";
import { fingerprint, type ApprovalRequest, type Approvals } from "./approvals.js";
import type { Driver, DriverHost, Target } from "./driver.js";
import { cleanLinks, LIMITS, type Description } from "./extract.js";
import { clickNeedsApproval, typeNeedsApproval, urlNeedsApproval } from "./policy.js";
import { looksSecret, redact, safeUrl } from "./sensitive.js";
import { within } from "./session.js";
import { BrowserError, type ActionState } from "./types.js";

/** What the model is told. Always bounded, and never raw HTML. */
export type ToolResult =
  | { status: "ok"; [field: string]: unknown }
  | { status: "error"; code: string; message: string };

export interface ExecuteOptions {
  conversationId: string;
  step: number;
  name: ToolName;
  args: Record<string, any>;
  summary: string;
  signal: AbortSignal;
  onState: (state: ActionState, summary: string, detail?: string) => void;
}

export interface Executed {
  result: ToolResult;
  state: ActionState;
  /** The arguments must not be kept: they contain, or were meant for, something sensitive. */
  sensitive: boolean;
}

/** What sites answer when they turn an automated browser away. */
const REFUSALS = new Set([403, 418, 429]);
const EXCERPT = 1500;
const FULL_TEXT = 8000;

export const OUTCOMES = {
  rejected: "The user rejected this action. Do not try it again unless they ask.",
  expired: "The user did not answer in time, so the action was not done.",
  cancelled: "Stopped by the user.",
  disconnected: "The user's browser panel is not connected, so nobody could approve this. The action was not done.",
} as const;

/** Rejects as soon as the user stops; the caller waits for the work itself to settle. */
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => {});
  if (signal.aborted) return Promise.reject(new BrowserError("cancelled", OUTCOMES.cancelled));
  return new Promise((resolve, reject) => {
    const stop = () => reject(new BrowserError("cancelled", OUTCOMES.cancelled));
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

const NETWORK: [RegExp, string][] = [
  [/ERR_NAME_NOT_RESOLVED/, "That site could not be found."],
  [/ERR_CERT|ERR_SSL/, "The site's security certificate is not valid, so it was not opened."],
  [/ERR_TUNNEL_CONNECTION_FAILED/, "The connection was blocked, or the site could not be reached."],
  [/ERR_BLOCKED_BY_CLIENT/, "VoiceMate blocked this address."],
  [/ERR_ABORTED/, "The page did not open. It may be a file download, which is not supported."],
  [/ERR_TOO_MANY_REDIRECTS/, "The site redirected too many times."],
  [/ERR_(CONNECTION|ADDRESS|NETWORK|INTERNET|EMPTY|PROXY|TIMED)/, "The site could not be reached."],
];

/** A failed page load, by Chromium's name for it. */
export function networkError(text: string): BrowserError | null {
  for (const [pattern, message] of NETWORK) {
    if (pattern.test(text)) return new BrowserError(pattern.source.includes("BLOCKED") ? "blocked" : "navigation", message);
  }
  return null;
}

function toError(error: unknown): BrowserError {
  if (error instanceof BrowserError) return error;
  const message = String((error as Error)?.message ?? "");
  if (/has been closed|Target closed|Target page|browser has disconnected|Page crashed|crashed/i.test(message)) {
    return new BrowserError("crashed", "The page or browser closed unexpectedly. Open the page again.");
  }
  const network = networkError(message);
  if (network) return network;
  if ((error as Error)?.name === "TimeoutError") {
    const hint = /intercepts pointer events/.test(message) ? "Something else on the page is covering it."
      : /not enabled|disabled/.test(message) ? "It is disabled."
      : /not visible|outside of the viewport/.test(message) ? "It is not visible."
      : /not stable/.test(message) ? "It keeps moving." : "The page did not respond in time.";
    return new BrowserError("timeout", `The action timed out. ${hint}`);
  }
  if (/Execution context was destroyed|because of a navigation|is interrupted by another navigation|JSHandle is disposed|Cannot find context|not attached|detached/i.test(message)) {
    return new BrowserError("stale_ref", "The page changed during the action. Call read_page again.");
  }
  return new BrowserError("failed", "The action could not be completed.");
}

const stateFor = (error: BrowserError): ActionState =>
  error.code === "cancelled" ? "cancelled" : error.code === "rejected" ? "rejected"
    : error.code === "blocked" || error.code === "sensitive" ? "refused" : "failed";

/** Reports progress. `better` replaces the description once the real element is known. */
type Show = (state: ActionState, detail?: string, better?: string) => void;
type Card = Omit<ApprovalRequest, "id" | "expiresAt" | "timeoutMs">;

export class BrowserActions {
  readonly host: DriverHost;
  readonly approvals: Approvals;

  constructor(host: DriverHost, approvals: Approvals) {
    this.host = host;
    this.approvals = approvals;
  }

  async execute(options: ExecuteOptions): Promise<Executed> {
    const { conversationId, step, name, signal, onState } = options;
    let { summary } = options;
    let sensitive = false;
    let driver: Driver | null = null;
    const show: Show = (state, detail, better) => {
      if (better) summary = redact(displayText(better));
      driver?.setAction(step, name, summary, state);
      onState(state, summary, detail);
    };
    try {
      if (signal.aborted) throw new BrowserError("cancelled", OUTCOMES.cancelled);
      onState("running", summary);
      driver = await abortable(this.host.driver(conversationId), signal);
      driver.setAction(step, name, summary, "running");
      const current = driver;
      const result = await current.use(() => this.#run(current, options, show));
      show("done");
      return { result, state: "done", sensitive };
    } catch (thrown) {
      const error = toError(thrown);
      sensitive = error.code === "sensitive";
      const state = stateFor(error);
      show(state, error.message);
      if (driver && !driver.closed && (error.code === "navigation" || error.code === "crashed")) driver.fail(error.message);
      return { result: { status: "error", code: error.code, message: error.message }, state, sensitive };
    }
  }

  async #run(driver: Driver, options: ExecuteOptions, show: Show): Promise<ToolResult> {
    const { name, args, signal } = options;
    driver.blocked = null;
    if (name === "navigate") return this.#navigate(driver, args.url, options, show);
    if (name === "search") return this.#navigate(driver, driver.options.searchUrl + encodeURIComponent(args.query), options, show);
    await this.#content(driver);
    switch (name) {
      case "click": return this.#click(driver, options, show);
      case "type": return this.#type(driver, options, show);
      case "scroll": {
        const screens = (args.direction === "down" ? 1 : -1) * (args.amount ?? 1);
        const at = await this.#read(driver, signal, () => driver.scroll(screens));
        return { status: "ok", scroll: at, at_end: at.at + at.screen >= at.height - 2, at_start: at.at <= 0 };
      }
      case "read_page":
        return { status: "ok", untrusted_page: await this.#read(driver, signal, () => driver.snapshot()) };
      case "extract_links": {
        const { links, truncated } = await this.#read(driver, signal, () => driver.links(Math.min(args.limit ?? LIMITS.links, 100)));
        return { status: "ok", url: safeUrl(driver.url()), untrusted_links: cleanLinks(links), more: truncated };
      }
      case "extract_text": {
        if (!args.ref) {
          const { text, truncated } = await this.#read(driver, signal, () => driver.text(FULL_TEXT));
          return { status: "ok", url: safeUrl(driver.url()), untrusted_text: redact(text), truncated };
        }
        const target = await abortable(driver.locate(args.ref), signal);
        const read = await abortable(driver.textOf(target, FULL_TEXT), signal);
        if (!read) throw new BrowserError("sensitive", "The contents of form fields are not read.");
        return { status: "ok", untrusted_text: redact(read.text), truncated: read.truncated };
      }
      case "take_screenshot": {
        const jpeg = await abortable(driver.screenshot(args.full_page === true), signal);
        driver.showFrame(jpeg);
        return { status: "ok", note: "The screenshot is shown to the user. You cannot see it; use read_page for its content.", bytes: jpeg.length };
      }
    }
  }

  /** The current page must be a real web page, and one that may be worked on. */
  async #content(driver: Driver): Promise<void> {
    const check = checkUrl(driver.url().slice(0, 2048).replace(/[\s\\\p{Cc}\p{Cf}]/gu, ""));
    if (!check.ok) throw new BrowserError("no_page", "No web page is open. Use navigate or search first.");
    await driver.guard();
  }

  /** Reading changes nothing, so it may be tried again if the page moved on underneath it. */
  async #read<T>(driver: Driver, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await abortable(within(work(), driver.options.actionMs), signal);
      } catch (thrown) {
        const error = toError(thrown);
        if (attempt >= 1 || error.code !== "stale_ref") throw error;
        await driver.settle(signal);
      }
    }
  }

  async #navigate(driver: Driver, url: string, options: ExecuteOptions, show: Show): Promise<ToolResult> {
    const { name, signal } = options;
    const check = checkUrl(url);
    if (!check.ok) throw new BrowserError("blocked", check.reason);
    if (name === "navigate" && urlNeedsApproval(url)) {
      await this.#approve(driver, options, show, async () => ({ url }), {
        action: name, title: `Open ${safeUrl(url, 120)}`, reason: "Opening this address may change something.", site: check.url.host, details: [],
      });
    }
    await driver.guard(url);
    const { status, blocked } = await driver.open(url, signal);
    if (blocked) {
      await driver.leave();
      throw new BrowserError("blocked", "That site leads to a blocked or unknown address.");
    }
    await driver.settle(signal);
    await driver.guard();
    const read = await this.#read(driver, signal, () => driver.text(EXCERPT)).catch(() => null);
    return {
      status: "ok", url: safeUrl(driver.url()), title: driver.state.title, http_status: status,
      ...(REFUSALS.has(status ?? 0) ? { note: "The site refused, most likely because it does not accept automated browsers. Do not try to get around that; tell the user." } : {}),
      untrusted_text_excerpt: redact(read?.text ?? ""),
    };
  }

  async #click(driver: Driver, options: ExecuteOptions, show: Show): Promise<ToolResult> {
    const { args, signal } = options;
    const target = await abortable(driver.locate(args.ref), signal);
    const e = target.description;
    if (e.disabled) throw new BrowserError("unsupported", "That element is disabled.");
    if (e.type === "file") throw new BrowserError("unsupported", "Uploading files is not supported.");
    if (e.tag === "a" && /^https?:/.test(e.href)) {
      const check = checkUrl(e.href.slice(0, 2048));
      if (!check.ok) throw new BrowserError("blocked", check.reason);
      await driver.guard(e.href);
    }
    show("running", undefined, `Click “${label(e)}”`);
    const reason = clickNeedsApproval(e);
    if (reason) {
      await this.#approve(driver, options, show, () => this.#look(driver, target, "click", args), {
        action: "click", title: `Click “${label(e)}”`, reason, site: siteOf(driver), details: formDetails(driver, e),
      });
    }
    const act = () => driver.click(target, signal);
    return this.#after(driver, signal, reason ? () => driver.allowSubmit(act) : act, leadsAway(driver, e));
  }

  async #type(driver: Driver, options: ExecuteOptions, show: Show): Promise<ToolResult> {
    const { args, signal } = options;
    const target = await abortable(driver.locate(args.ref), signal);
    const e = target.description;
    if (e.secret) {
      throw new BrowserError("sensitive", "That is a password, payment or other private field. VoiceMate never fills these in. Tell the user.");
    }
    if (looksSecret(args.text)) throw new BrowserError("sensitive", "The text looks like a card number or a secret key, so it was not typed. Tell the user.");
    if (!e.editable || e.disabled || e.readOnly) throw new BrowserError("unsupported", "That element cannot be typed into.");
    const submit = args.submit === true;
    show("running", undefined, `Type ${args.text.length} characters into “${label(e)}”${submit ? " and submit" : ""}`);
    const reason = typeNeedsApproval(e, submit);
    if (reason) {
      await this.#approve(driver, options, show, () => this.#look(driver, target, "type", args), {
        action: "type", title: `Type into “${label(e)}”${submit ? " and submit" : ""}`, reason, site: siteOf(driver),
        details: [{ label: "Text", value: displayText(args.text, 300) }, ...formDetails(driver, e)],
      });
    }
    const act = async () => {
      await driver.fill(target, args.text, signal);
      if (!submit) return;
      if (signal.aborted) throw new BrowserError("cancelled", OUTCOMES.cancelled);
      // Typing can run page code that swaps the field for another before Enter is pressed.
      const now = await driver.describe(target);
      if (now.secret || now.formTarget !== e.formTarget) throw new BrowserError("stale_ref", "The form changed while typing. Nothing was submitted.");
      await driver.enter(target, signal);
    };
    return this.#after(driver, signal, reason ? () => driver.allowSubmit(act) : act);
  }

  async #after(driver: Driver, signal: AbortSignal, act: () => Promise<void>, expects = false): Promise<ToolResult> {
    const page = driver.pageId();
    const url = driver.url();
    // Not abortable: once begun, an action is seen through, so the next one can't overlap it.
    await act();
    await driver.settle(signal, expects);
    if (driver.blocked) throw new BrowserError("blocked", driver.blocked);
    await driver.guard();
    const moved = driver.pageId() !== page;
    return {
      status: "ok", url: safeUrl(driver.url()), title: driver.state.title,
      page_changed: moved || driver.url() !== url,
      ...(moved ? { new_tab: true } : {}),
      next: "Call read_page to see the result.",
    };
  }

  /** The exact thing being approved, as it is right now. */
  async #look(driver: Driver, target: Target, name: string, args: unknown): Promise<unknown> {
    return { name, args, page: driver.pageId(), url: driver.url(), element: await driver.describe(target) };
  }

  async #approve(driver: Driver, options: ExecuteOptions, show: Show, look: () => Promise<unknown>, card: Card): Promise<void> {
    if (this.host.viewers(driver.id) === 0) throw new BrowserError("rejected", OUTCOMES.disconnected);
    const before = fingerprint(await look());
    show("awaiting_approval", card.title);
    const outcome = await this.approvals.ask(driver.id, {
      ...card, title: redact(displayText(card.title, 200)), site: displayText(card.site, 120),
      details: card.details.map((d) => ({ label: d.label, value: redact(displayText(d.value, 300)) })),
    }, driver.options.approvalMs, options.signal);
    if (outcome === "cancelled") throw new BrowserError("cancelled", OUTCOMES.cancelled);
    if (outcome !== "approved") throw new BrowserError("rejected", OUTCOMES[outcome]);
    // Approval is for what was shown. If any of it changed meanwhile, it does not carry over.
    if (fingerprint(await look()) !== before) {
      throw new BrowserError("rejected", "The page changed after the user approved, so the action was not done. Call read_page and ask again.");
    }
    if (options.signal.aborted) throw new BrowserError("cancelled", OUTCOMES.cancelled);
    show("running");
  }
}

/** Should clicking this open another page? A link within the same page doesn't. */
function leadsAway(driver: Driver, e: Description): boolean {
  if (e.tag !== "a" || !/^https?:/.test(e.href)) return false;
  return !(e.href.includes("#") && e.href.split("#")[0] === driver.url().split("#")[0]);
}

const label = (e: Description) => displayText(e.name, 80) || (e.tag === "a" ? "a link" : `an unnamed ${e.role}`);

function siteOf(driver: Driver): string {
  try {
    return new URL(driver.url()).host;
  } catch {
    return "";
  }
}

function formDetails(driver: Driver, e: Description): { label: string; value: string }[] {
  if (!e.inForm || !e.formTarget) return e.href ? [{ label: "Goes to", value: safeUrl(e.href, 200) }] : [];
  try {
    const host = new URL(e.formTarget).host;
    return host === siteOf(driver) ? [] : [{ label: "Sends to", value: host }];
  } catch {
    return [];
  }
}
