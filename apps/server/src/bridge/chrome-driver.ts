// The user's own Chrome, through the extension. The extension repeats the checks it can make itself
// (secret fields, exact element, web addresses, unapproved form posts); this side decides.

import { z } from "zod";
import { abortable, networkError, OUTCOMES } from "../browser/actions.js";
import type { Driver, Target } from "../browser/driver.js";
import { LIMITS, nextRef, shapePage, type Description, type ElementInfo } from "../browser/extract.js";
import { safeUrl } from "../browser/sensitive.js";
import { BrowserError, CLOSED, type ActionState, type BrowserErrorCode, type BrowserOptions, type BrowserState } from "../browser/types.js";
import { checkDestination, type Lookup } from "../tools/url-guard.js";

export type Call = (op: string, args: object, ms: number) => Promise<any>;

const DescriptionShape = z.object({
  tag: z.string(), type: z.string(), role: z.string(), name: z.string(), href: z.string(), placeholder: z.string(),
  secret: z.enum(["password", "payment", "secret"]).nullable(), submits: z.boolean(), inForm: z.boolean(), formTarget: z.string(),
  formMethod: z.string(), formHasSecret: z.boolean(), disabled: z.boolean(), readOnly: z.boolean(), expands: z.boolean(),
  scripted: z.boolean(), editable: z.boolean(),
});
const ElementShape = DescriptionShape.extend({
  path: z.string(), onScreen: z.boolean(), filled: z.boolean().optional(), selected: z.string().optional(),
  options: z.array(z.string()).optional(), checked: z.boolean().optional(),
});
const Link = z.object({ text: z.string(), url: z.string() });
const Read = z.object({ text: z.string(), truncated: z.boolean() });
const Links = z.object({ links: z.array(Link).max(100), truncated: z.boolean() });
const Scroll = z.object({ at: z.number(), height: z.number(), screen: z.number() });
const Snapshot = z.object({
  text: z.string().max(20_000), truncated: z.boolean(), links: z.array(Link).max(100), moreLinks: z.boolean(),
  elements: z.array(ElementShape).max(200), moreElements: z.boolean(), challenge: z.boolean(), scroll: Scroll,
});
const PageInfo = z.object({ tab: z.number(), doc: z.string().nullable(), url: z.string(), title: z.string(), tabs: z.number() });

const CODES = new Set<BrowserErrorCode>(["closed", "cancelled", "timeout", "navigation", "blocked", "no_page", "unknown_ref", "stale_ref", "ambiguous", "sensitive", "unsupported", "failed"]);
const FORGET_HOST_MS = 30_000;
const SETTLE_MS = 300;

/** What the extension reported, as an error safe to show. Unknown codes and long text are not passed on. */
export function bridgeError(error: any): BrowserError {
  const code = CODES.has(error?.code) ? (error.code as BrowserErrorCode) : "failed";
  const message = typeof error?.message === "string" && error.message.length < 300 ? error.message : "Chrome could not complete the action.";
  return (code === "navigation" && networkError(message)) || new BrowserError(code, message);
}

function shape<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BrowserError("failed", "Chrome sent something VoiceMate could not understand.");
  return parsed.data;
}

export class ChromeDriver implements Driver {
  readonly id: string;
  readonly options: BrowserOptions;
  readonly #call: Call;
  readonly #lookup: Lookup | undefined;
  readonly #publish: (state: BrowserState) => void;
  readonly #onFrame: (jpeg: Buffer) => void;
  readonly #hosts = new Map<string, number>();
  #state: BrowserState = { ...CLOSED, status: "idle" };
  #page = { tab: 0, doc: null as string | null, url: "", title: "" };
  #refs = new Map<string, { doc: string; description: Description }>();
  #busy = 0;
  closed = false;
  blocked: string | null = null;
  lastUsed = Date.now();
  lastFrame: Buffer | null = null;
  onUsed: () => void = () => {};

  constructor(o: { id: string; options: BrowserOptions; call: Call; lookup?: Lookup; publish: (s: BrowserState) => void; onFrame: (f: Buffer) => void }) {
    this.id = o.id;
    this.options = o.options;
    this.#call = o.call;
    this.#lookup = o.lookup;
    this.#publish = o.publish;
    this.#onFrame = o.onFrame;
  }

  get state() { return this.#state; }
  get busy() { return this.#busy > 0; }

  async use<T>(work: () => Promise<T>): Promise<T> {
    this.#busy++;
    this.touch();
    try {
      return await work();
    } finally {
      this.#busy--;
      this.touch();
    }
  }

  touch() {
    this.lastUsed = Date.now();
    this.onUsed();
  }

  setState(patch: Partial<BrowserState>) {
    if (this.closed) return; // a late update must not undo "closed"
    const next = { ...this.#state, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.#state)) return;
    this.#state = next;
    this.#publish(next);
  }

  setAction(step: number, name: string, summary: string, state: ActionState) {
    this.setState({ action: { step, name, summary, state } });
  }

  fail(error: string) {
    this.setState({ status: "error", error });
  }

  /** News from the extension about the page this conversation is working on. */
  onPage(raw: unknown, status?: "loading" | "idle") {
    const page = shape(PageInfo, raw);
    this.#page = { tab: page.tab, doc: page.doc, url: page.url.slice(0, 8000), title: page.title };
    const real = /^https?:/.test(page.url);
    this.setState({
      url: real ? safeUrl(page.url) : "", title: real ? page.title.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 200) : "", tabs: page.tabs,
      ...(status ? { status: status === "idle" && this.#state.status === "error" ? "error" : status, ...(status === "loading" ? { error: null } : {}) } : {}),
    });
  }

  async #ask(op: string, args: object = {}, ms = this.options.actionMs): Promise<any> {
    if (this.closed) throw new BrowserError("closed", "Chrome is no longer connected.");
    const { page, value } = await this.#call(op, args, ms);
    if (page) this.onPage(page);
    return value;
  }

  url() { return this.#page.url; }
  pageId() { return `tab${this.#page.tab}`; }

  /** Chrome can't use the server's proxy, so each address is resolved and checked here instead. */
  async guard(url?: string) {
    const address = url ?? this.#page.url;
    if (!/^https?:/.test(address)) return;
    const { host } = new URL(address);
    if ((this.#hosts.get(host) ?? 0) > Date.now()) return;
    const check = await checkDestination(new URL(address).origin, this.#lookup);
    if (!check.ok) {
      if (!url) await this.leave();
      throw new BrowserError("blocked", check.reason);
    }
    this.#hosts.set(host, Date.now() + FORGET_HOST_MS);
    if (this.#hosts.size > 200) this.#hosts.delete(this.#hosts.keys().next().value!);
  }

  async open(url: string, signal: AbortSignal) {
    this.blocked = null;
    try {
      const value = await abortable(this.#ask("open", { url }, this.options.navigationMs + 2000), signal);
      return { status: Number.isInteger(value?.status) ? (value.status as number) : null, blocked: false };
    } catch (error) {
      if (signal.aborted) await this.leave();
      throw error;
    }
  }

  async leave() {
    await this.#ask("leave", {}, 3000).catch(() => {});
  }

  async settle(signal: AbortSignal, expects = false) {
    await abortable(new Promise((resolve) => setTimeout(resolve, SETTLE_MS)), signal);
    const value = await abortable(this.#ask("settle", { ms: this.options.navigationMs, expects }, this.options.navigationMs + 6000), signal);
    if (value?.blocked === true) this.blocked = "The site tried to submit a form without your approval.";
    if (this.#state.status !== "error") this.setState({ status: "idle" });
  }

  #doc(): string {
    if (!this.#page.doc) throw new BrowserError("no_page", "No web page is open. Use navigate or search first.");
    return this.#page.doc;
  }

  async snapshot() {
    const value = await this.#ask("snapshot", { limits: LIMITS });
    const info = shape(Snapshot, value?.info);
    const doc = this.#doc();
    if (value.doc !== doc) throw new BrowserError("stale_ref", "The page changed while it was being read. Call read_page again.");
    const refs = info.elements.map(() => nextRef());
    await this.#ask("name", { doc, refs });
    this.#refs = new Map(info.elements.map((e, i) => [refs[i]!, { doc, description: e as ElementInfo }]));
    return shapePage(info, refs, this.#page.url, this.#state.title);
  }

  async text(max: number) { return shape(Read, await this.#ask("text", { max })); }
  async links(max: number) { return shape(Links, await this.#ask("links", { max })); }
  async scroll(screens: number) { return shape(Scroll, await this.#ask("scroll", { screens })); }
  async textOf(target: Target, max: number) {
    return shape(Read.nullable(), await this.#ask("textOf", { ref: target.ref, doc: target.handle, max }));
  }

  async screenshot(full: boolean) {
    const value = await this.#ask("screenshot", { full }, this.options.navigationMs);
    if (typeof value !== "string" || value.length > 8_000_000) throw new BrowserError("failed", "The screenshot could not be taken.");
    return Buffer.from(value, "base64");
  }

  showFrame(jpeg: Buffer) {
    this.lastFrame = jpeg;
    this.#onFrame(jpeg);
  }

  async locate(ref: string): Promise<Target> {
    const known = this.#refs.get(ref);
    if (!known) throw this.#refs.size === 0
      ? new BrowserError("stale_ref", "The page has changed since it was read. Call read_page first.")
      : new BrowserError("unknown_ref", `There is no element ${ref} on this page. Call read_page to get current refs.`);
    const target = { ref, handle: known.doc, description: known.description };
    return { ...target, description: await this.describe(target) };
  }

  async describe(target: Target): Promise<Description> {
    if (target.handle !== this.#page.doc) throw new BrowserError("stale_ref", "The page has changed since it was read. Call read_page again.");
    const now = shape(DescriptionShape.nullable(), await this.#ask("describe", { ref: target.ref, doc: target.handle }));
    if (!now) throw new BrowserError("stale_ref", "That element is no longer on the page. Call read_page again.");
    return now;
  }

  async #act(op: string, target: Target, signal: AbortSignal, args: object = {}) {
    if (signal.aborted) throw new BrowserError("cancelled", OUTCOMES.cancelled);
    // `expect` is compared inside the page in the same step that acts, so nothing can be swapped between.
    await this.#ask(op, { ref: target.ref, doc: target.handle, expect: target.description, ...args }, this.options.actionMs + 4000);
  }

  click(target: Target, signal: AbortSignal) { return this.#act("click", target, signal); }
  fill(target: Target, text: string, signal: AbortSignal) { return this.#act("fill", target, signal, { text }); }
  enter(target: Target, signal: AbortSignal) { return this.#act("enter", target, signal); }

  async allowSubmit<T>(work: () => Promise<T>): Promise<T> {
    await this.#ask("allow", { on: true });
    try {
      return await work();
    } finally {
      // What was approved has begun; give its request time to leave, then close the door again.
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      await this.#ask("allow", { on: false }).catch(() => {});
    }
  }
}
