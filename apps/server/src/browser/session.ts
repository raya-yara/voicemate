// One conversation's browser: its own context, so its own cookies, storage, tabs and cache.

import type { BrowserContext, CDPSession, Page, Request, Route } from "playwright-core";
import { checkTarget } from "../tools/url-guard.js";
import { MASK_SCRIPT, safeUrl } from "./sensitive.js";
import { BrowserError, CLOSED, type ActionState, type BrowserOptions, type BrowserState, type BrowserStatus } from "./types.js";
import type { PageSnapshot } from "./extract.js";

export interface SessionEvents {
  state(state: BrowserState): void;
  frame(jpeg: Buffer): void;
  closed(reason: string): void;
}

const TITLE_MS = 1500;
const STUCK_MS = 10_000;
/** How long closing a lost page, or opening the one that replaces it, may take. */
const REPLACE_MS = 5000;

/** Settles with the promise, or rejects once `ms` pass. The promise itself carries on. */
export function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BrowserError("timeout", "The page took too long to respond.")), ms);
  });
  promise.catch(() => {});
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * Is nothing there to answer? Only silence counts: an error is an answer too, and so is being closed.
 * Asked through DevTools, which needs no cooperation from the page and which the page cannot notice.
 */
async function silent(connect: () => Promise<CDPSession>, ask: (cdp: CDPSession) => Promise<unknown>, ms: number): Promise<boolean> {
  const asked = async () => {
    const cdp = await connect();
    try {
      await ask(cdp);
    } finally {
      void cdp.detach().catch(() => {});
    }
  };
  return within(asked(), ms).then(() => false, (error) => error instanceof BrowserError && error.code === "timeout");
}

export class BrowserSession {
  readonly id: string;
  readonly options: BrowserOptions;
  readonly #context: BrowserContext;
  readonly #events: SessionEvents;
  #page: Page | null = null;
  #closed = false;
  #busy = 0;
  #viewers = 0;
  #idleTimer: NodeJS.Timeout | undefined;
  #disconnectTimer: NodeJS.Timeout | undefined;
  #cast: { page: Page; cdp: CDPSession | null } | null = null;
  #state: BrowserState = { ...CLOSED, status: "starting" };
  #submitAllowedUntil = 0;
  #frameTimer: NodeJS.Timeout | undefined;
  #frameSentAt = 0;
  #watchTimer: NodeJS.Timeout | undefined;
  #checking: Promise<void> | null = null;
  /** For each page, the request for its next page, until that is answered or fails. */
  readonly #loading = new Map<Page, Request>();
  #recovery: Promise<void> | null = null;
  /** How many times a page has had to be replaced because it stopped responding. */
  lost = 0;
  lastUsed = Date.now();
  lastFrame: Buffer | null = null;
  /** What read_page last showed the model, which is what its refs mean. */
  snapshot: PageSnapshot | null = null;
  /** A page has been asked for and has not arrived or failed yet. */
  arriving = false;
  /** Why the latest navigation or submission was stopped, for the action that caused it. */
  blocked: string | null = null;

  private constructor(id: string, context: BrowserContext, options: BrowserOptions, events: SessionEvents) {
    this.id = id;
    this.options = options;
    this.#context = context;
    this.#events = events;
  }

  static async create(id: string, context: BrowserContext, options: BrowserOptions, events: SessionEvents) {
    const session = new BrowserSession(id, context, options, events);
    context.setDefaultTimeout(options.actionMs);
    context.setDefaultNavigationTimeout(options.navigationMs);
    await context.addInitScript(MASK_SCRIPT);
    await context.route("**/*", (route, request) => session.#onRequest(route, request));
    context.on("page", (page) => session.#adopt(page));
    await context.newPage();
    session.touch();
    session.#watchTimer = setInterval(() => {
      if (session.#viewers > 0 || session.#busy > 0) void session.check();
    }, session.#stuckMs / 2);
    session.#watchTimer.unref();
    session.setState({ status: "idle" });
    return session;
  }

  get state(): BrowserState {
    return this.#state;
  }
  get closed(): boolean {
    return this.#closed;
  }
  /** A page being replaced, if one is. Until it ends there may be no page open. */
  get recovery(): Promise<void> | null {
    return this.#recovery;
  }
  get busy(): boolean {
    return this.#busy > 0;
  }
  get viewers(): number {
    return this.#viewers;
  }

  /** The tab being worked on. */
  page(): Page {
    if (this.#closed) throw new BrowserError("closed", "The browser session was closed.");
    if (!this.#page || this.#page.isClosed()) throw new BrowserError("no_page", "No page is open.");
    return this.#page;
  }

  touch(): void {
    this.lastUsed = Date.now();
    clearTimeout(this.#idleTimer);
    if (this.#closed) return;
    this.#idleTimer = setTimeout(() => {
      if (this.busy) this.touch();
      else void this.close("The browser was closed after a period of inactivity.");
    }, this.options.idleMs);
    this.#idleTimer.unref();
  }

  /** Marks the session in use, so it is not expired or evicted mid-action. */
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

  setState(patch: Partial<BrowserState>): void {
    if (this.#closed) return; // a late update must not undo "closed"
    const next = { ...this.#state, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.#state)) return;
    this.#state = next;
    this.#events.state(next);
  }

  setAction(step: number, name: string, summary: string, state: ActionState): void {
    this.setState({ action: { step, name, summary, state } });
  }

  /** Form submissions may leave the page only while an approved action is being carried out. */
  async allowSubmit<T>(work: () => Promise<T>): Promise<T> {
    this.#submitAllowedUntil = Date.now() + this.options.actionMs + this.options.navigationMs;
    try {
      return await work();
    } finally {
      this.#submitAllowedUntil = 0;
    }
  }

  async #onRequest(route: Route, request: Request): Promise<void> {
    try {
      const url = new URL(request.url());
      const navigation = request.isNavigationRequest();
      if (url.protocol === "data:" || url.protocol === "blob:") {
        // No network involved, but neither may become the page itself.
        return navigation && !request.frame().parentFrame() ? await route.abort("blockedbyclient") : await route.continue();
      }
      const target = checkTarget(url);
      if (!target.ok) {
        if (navigation) this.blocked = target.reason;
        return await route.abort("blockedbyclient");
      }
      if (navigation && !["GET", "HEAD"].includes(request.method()) && Date.now() > this.#submitAllowedUntil) {
        this.blocked = "The site tried to submit a form without your approval.";
        return await route.abort("blockedbyclient");
      }
      if (request.resourceType() === "media") return await route.abort("blockedbyclient"); // video costs too much here
      await route.continue();
    } catch {
      // Anything unexpected is refused. Harmless if the page has already gone.
      await route.abort("blockedbyclient").catch(() => {});
    }
  }

  #adopt(page: Page): void {
    if (this.#closed || this.#context.pages().length > this.options.maxTabs) {
      void page.close().catch(() => {});
      return;
    }
    this.#page = page;
    this.arriving = false;
    this.snapshot = null;
    page.on("dialog", (dialog) => {
      // Accepting a confirm could agree to something; an alert can only be acknowledged.
      void (dialog.type() === "alert" ? dialog.accept() : dialog.dismiss()).catch(() => {});
    });
    page.on("request", (request) => {
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
      this.#loading.set(page, request);
      if (page === this.#page) {
        this.arriving = true;
        this.setState({ status: "loading", error: null });
      }
    });
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame() || page !== this.#page) return;
      this.arriving = false;
      this.snapshot = null;
      void this.refresh();
    });
    page.on("domcontentloaded", () => void this.refresh());
    page.on("load", () => void this.refresh("idle"));
    page.on("requestfailed", (request) => {
      answered(request);
      if (page === this.#page && request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        this.arriving = false;
        void this.refresh("idle");
      }
    });
    const answered = (request: Request) => {
      if (this.#loading.get(page) === request) this.#loading.delete(page);
    };
    page.on("response", (response) => answered(response.request()));
    page.on("crash", () => void this.#onPageCrash(page));
    page.on("close", () => {
      this.#loading.delete(page);
      if (page !== this.#page || this.#closed) return;
      this.#page = this.#context.pages().findLast((other) => !other.isClosed() && other !== page) ?? null;
      this.snapshot = null;
      void this.refresh("idle");
      void this.#syncCast();
    });
    void this.refresh();
    void this.#syncCast();
  }

  async #onPageCrash(page: Page): Promise<void> {
    await this.#replace([page], "The page crashed.");
  }

  get #stuckMs(): number {
    return this.options.stuckMs ?? STUCK_MS;
  }

  /** Ask the page if it still responds, and replace it if not. Settles in no time on a page that does. */
  check(): Promise<void> {
    return (this.#checking ??= this.#check().finally(() => {
      this.#checking = null;
    }));
  }

  // Chromium reports a crash only once the page's process is gone, and a process can hang, or be held
  // while the system writes a crash dump, without ever going.
  async #check(): Promise<void> {
    const page = this.#page;
    if (!page || this.#closed || this.#recovery || !this.#askable(page)) return;
    if (!(await this.#mute(page, this.#stuckMs))) return;
    // Once more, afresh: this computer may have been asleep, or the answer lost as the page moved to another process.
    const browser = this.#context.browser();
    const last = this.#stuckMs / 2;
    const [down, ...mute] = await Promise.all([
      browser ? silent(() => browser.newBrowserCDPSession(), (cdp) => cdp.send("Browser.getVersion"), last) : true,
      ...this.#context.pages().map(async (one) => ((await this.#mute(one, last)) ? one : null)),
    ]);
    const stuck = mute.filter((one) => one !== null);
    if (down || page !== this.#page || !stuck.includes(page)) return;
    this.lost++;
    await this.#replace(stuck, "The page stopped responding."); // any tab that shares its process is stuck too
  }

  /** Chromium puts every question to a page aside while its next page is on the way, so silence then means nothing. */
  #askable(page: Page): boolean {
    return !this.#loading.has(page);
  }

  async #mute(page: Page, ms: number): Promise<boolean> {
    if (!this.#askable(page)) return false;
    const quiet = await silent(() => this.#context.newCDPSession(page), (cdp) => cdp.send("Runtime.evaluate", { expression: "0" }), ms);
    return quiet && this.#askable(page);
  }

  /** Close pages that are beyond use and open a new tab. One at a time, and never waiting on them for long. */
  #replace(pages: Page[], what: string): Promise<void> {
    const work = async () => {
      if (this.#closed) return;
      this.snapshot = null;
      this.arriving = false;
      const current = this.#page !== null && pages.includes(this.#page);
      if (current) this.#page = null;
      this.setState({ status: "error", error: what, ...(current ? { url: "", title: "" } : {}) });
      await Promise.all(pages.map((page) => within(page.close(), REPLACE_MS).catch(() => {})));
      if (this.#closed) return;
      const opened = await within(this.#context.newPage(), REPLACE_MS).then((page) => page === this.#page, () => false);
      if (this.#closed) return;
      if (opened) this.setState({ status: "error", error: `${what} A new tab was opened.` });
      else await this.close(`${what} A new tab could not be opened, so the browser was closed. It will restart when needed.`);
    };
    const recovery: Promise<void> = (this.#recovery ?? Promise.resolve()).then(work).finally(() => {
      if (this.#recovery === recovery) this.#recovery = null;
    });
    this.#recovery = recovery;
    return recovery;
  }

  /** Bring the published URL and title up to date with the real page. */
  async refresh(status?: BrowserStatus): Promise<void> {
    const page = this.#page;
    if (!page || this.#closed) {
      if (!this.#closed) this.setState({ url: "", title: "", tabs: this.#context.pages().length, ...(status ? { status } : {}) });
      return;
    }
    const url = page.url();
    const title = await within(page.title(), TITLE_MS).catch(() => "");
    if (page !== this.#page || this.#closed) return;
    // A failed page load shows Chromium's own error page, which is not a place anyone went.
    const real = /^https?:/.test(url);
    this.setState({
      url: real ? safeUrl(url) : "", title: real ? title.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 200) : "",
      tabs: this.#context.pages().length, ...(status && !(this.#state.status === "error" && this.#state.error) ? { status } : {}),
    });
  }

  fail(error: string): void {
    this.setState({ status: "error", error });
  }

  // ---- preview ----

  addViewer(): void {
    this.#viewers++;
    clearTimeout(this.#disconnectTimer);
    this.touch();
    void this.#syncCast();
  }

  removeViewer(): void {
    this.#viewers = Math.max(0, this.#viewers - 1);
    if (this.#viewers > 0 || this.#closed) return;
    void this.#syncCast();
    clearTimeout(this.#disconnectTimer);
    this.#disconnectTimer = setTimeout(
      () => void this.close("The browser was closed because nobody was watching."), this.options.disconnectMs);
    this.#disconnectTimer.unref();
  }

  /** Chromium sends a frame when the picture changes, and the next only once this one is acknowledged. */
  async #syncCast(): Promise<void> {
    const want = this.#viewers > 0 && !this.#closed ? this.#page : null;
    if (this.#cast?.page === want) return;
    const old = this.#cast;
    const cast = want ? { page: want, cdp: null as CDPSession | null } : null;
    this.#cast = cast;
    void old?.cdp?.detach().catch(() => {});
    if (!cast) return;
    try {
      const cdp = await this.#context.newCDPSession(cast.page);
      if (this.#cast !== cast) return void cdp.detach().catch(() => {});
      cast.cdp = cdp;
      cdp.on("Page.screencastFrame", ({ data, sessionId }) => {
        if (this.#cast !== cast) return;
        this.showFrame(Buffer.from(data, "base64"));
        setTimeout(() => {
          if (this.#cast === cast) cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
        }, this.options.frameMs).unref();
      });
      await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 });
    } catch {
      if (this.#cast === cast) this.#cast = null;
    }
  }

  /** At most one frame per frameMs, and always the newest: Chromium sends a few before it waits. */
  showFrame(jpeg: Buffer): void {
    this.lastFrame = jpeg;
    if (this.#frameTimer) return;
    const send = () => {
      this.#frameTimer = undefined;
      if (this.#closed || !this.lastFrame) return;
      this.#frameSentAt = Date.now();
      this.#events.frame(this.lastFrame);
    };
    const wait = this.#frameSentAt + this.options.frameMs - Date.now();
    if (wait <= 0) return send();
    this.#frameTimer = setTimeout(send, wait);
    this.#frameTimer.unref();
  }

  async close(reason: string): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#idleTimer);
    clearTimeout(this.#disconnectTimer);
    clearTimeout(this.#frameTimer);
    clearInterval(this.#watchTimer);
    this.#cast = null;
    this.#page = null;
    this.snapshot = null;
    this.lastFrame = null;
    this.#events.closed(reason);
    await within(this.#context.close(), 5000).catch(() => {});
  }
}
