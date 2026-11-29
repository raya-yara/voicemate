// Starts Chromium when first needed, hands each conversation its own session, and cleans up.

import { EventEmitter } from "node:events";
import { chromium, type Browser } from "playwright-core";
import type { Lookup } from "../tools/url-guard.js";
import { GuardProxy, type Dial } from "./guard-proxy.js";
import type { Driver, DriverHost } from "./driver.js";
import { PlaywrightDriver } from "./playwright-driver.js";
import { BrowserSession } from "./session.js";
import { BrowserError, CLOSED, VIEWPORT, type BrowserOptions, type BrowserState } from "./types.js";

interface Running {
  browser: Browser;
  proxy: GuardProxy;
}

interface Events {
  state: [id: string, state: BrowserState];
  frame: [id: string, jpeg: Buffer];
}

const LAUNCH_MS = 30_000;
/** Chromium is stopped this long after its last session closes. */
const LINGER_MS = 60_000;

function launchArgs(noSandbox: boolean): string[] {
  return [
    // Every connection goes through the guard proxy: no direct UDP, and no DNS of Chromium's own.
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    "--disable-background-networking",
    "--renderer-process-limit=4",
    "--js-flags=--max-old-space-size=512",
    ...(noSandbox ? ["--disable-dev-shm-usage"] : []),
  ];
}

export class BrowserManager extends EventEmitter<Events> implements DriverHost {
  readonly options: BrowserOptions;
  readonly #network: { lookup?: Lookup; dial?: Dial };
  readonly #sessions = new Map<string, Promise<BrowserSession>>();
  readonly #open = new Map<string, BrowserSession>();
  readonly #last = new Map<string, BrowserState>();
  readonly #viewers = new Map<string, number>();
  readonly #drivers = new WeakMap<BrowserSession, Driver>();
  #running: Promise<Running> | null = null;
  #linger: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(options: BrowserOptions, network: { lookup?: Lookup; dial?: Dial } = {}) {
    super();
    this.options = options;
    this.#network = network;
    this.setMaxListeners(0);
  }

  get lookup(): Lookup | undefined {
    return this.#network.lookup;
  }

  get(id: string): BrowserSession | undefined {
    const session = this.#open.get(id);
    return session?.closed ? undefined : session;
  }

  state(id: string): BrowserState {
    return this.get(id)?.state ?? this.#last.get(id) ?? CLOSED;
  }

  count(): number {
    return this.#sessions.size;
  }

  lastFrame(id: string): Buffer | null {
    return this.get(id)?.lastFrame ?? null;
  }

  async driver(id: string): Promise<Driver> {
    let session = await this.session(id);
    await session.recovery;
    if (session.closed) session = await this.session(id); // it could not be recovered
    let driver = this.#drivers.get(session);
    if (!driver) this.#drivers.set(session, (driver = new PlaywrightDriver(session)));
    return driver;
  }

  /** The conversation's session, created if it has none. */
  session(id: string): Promise<BrowserSession> {
    const existing = this.#sessions.get(id);
    if (existing) return existing;
    const created = this.#create(id);
    this.#sessions.set(id, created);
    created.catch(() => {
      if (this.#sessions.get(id) === created) this.#sessions.delete(id);
      this.#scheduleStop();
    });
    return created;
  }

  async #create(id: string): Promise<BrowserSession> {
    if (this.#stopped) throw new BrowserError("closed", "The server is shutting down.");
    clearTimeout(this.#linger);
    // This one's own entry is added only after the first await, so it isn't counted here.
    if (this.#sessions.size >= this.options.maxSessions) {
      const full = new BrowserError("capacity", "Too many browser sessions are open. Close another conversation's browser first.");
      const idle = [...this.#open.values()].filter((s) => !s.busy && s.viewers === 0).sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!idle) {
        this.#publish(id, { ...CLOSED, status: "error", error: full.message });
        throw full;
      }
      await idle.close("The browser was closed to make room for another conversation.");
    }
    this.#publish(id, { ...CLOSED, status: "starting" });
    try {
      const { browser, proxy: _ } = await this.#launch();
      const context = await browser.newContext({
        viewport: VIEWPORT, serviceWorkers: "block", acceptDownloads: false, ignoreHTTPSErrors: false, permissions: [],
      });
      let session: BrowserSession | null = null;
      try {
        session = await BrowserSession.create(id, context, this.options, {
          state: (state) => this.#publish(id, state),
          frame: (jpeg) => this.emit("frame", id, jpeg),
          closed: (reason) => this.#onClosed(id, reason),
        });
      } catch (error) {
        await context.close().catch(() => {});
        throw error;
      }
      if (this.#stopped) {
        await session.close("The server is shutting down.");
        throw new BrowserError("closed", "The server is shutting down.");
      }
      this.#open.set(id, session);
      for (let i = 0; i < (this.#viewers.get(id) ?? 0); i++) session.addViewer();
      return session;
    } catch (error) {
      const failure = error instanceof BrowserError ? error : new BrowserError("unavailable", "The browser could not be started.");
      this.#publish(id, { ...CLOSED, status: "error", error: failure.message });
      throw failure;
    }
  }

  #launch(): Promise<Running> {
    if (this.#running) return this.#running;
    const starting = (async (): Promise<Running> => {
      const proxy = new GuardProxy(this.#network);
      const port = await proxy.start();
      try {
        const browser = await chromium.launch({
          headless: true,
          executablePath: this.options.executablePath,
          chromiumSandbox: !this.options.noSandbox,
          timeout: LAUNCH_MS,
          // Without <-loopback> Chromium would connect to localhost directly, around the guard.
          proxy: { server: `http://127.0.0.1:${port}`, bypass: "<-loopback>" },
          args: launchArgs(this.options.noSandbox),
          // Playwright talks to Chromium over a pipe, so no debugging port is ever opened.
          handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
        });
        browser.on("disconnected", () => this.#onDisconnected(starting, proxy));
        return { browser, proxy };
      } catch (error) {
        await proxy.stop();
        const missing = /Executable doesn't exist/.test(String((error as Error)?.message));
        throw new BrowserError("unavailable", missing
          ? "Chromium is not installed. Run: pnpm --filter @voicemate/server exec playwright-core install chromium"
          : "Chromium could not be started.");
      }
    })();
    this.#running = starting;
    starting.catch(() => {
      if (this.#running === starting) this.#running = null;
    });
    return starting;
  }

  /** Chromium exited. Every session is lost; the next action starts a fresh one. */
  #onDisconnected(which: Promise<Running>, proxy: GuardProxy): void {
    void proxy.stop();
    if (this.#running === which) this.#running = null;
    if (this.#stopped) return;
    for (const session of this.#open.values()) void session.close("The browser stopped unexpectedly. It will restart when needed.");
  }

  #publish(id: string, state: BrowserState): void {
    this.#last.delete(id);
    this.#last.set(id, state);
    if (this.#last.size > 200) this.#last.delete(this.#last.keys().next().value!);
    this.emit("state", id, state);
  }

  #onClosed(id: string, reason: string): void {
    const action = this.#open.get(id)?.state.action ?? null;
    this.#open.delete(id);
    this.#sessions.delete(id);
    this.#publish(id, { ...CLOSED, error: reason, action });
    this.#scheduleStop();
  }

  #scheduleStop(): void {
    clearTimeout(this.#linger);
    if (this.#sessions.size > 0 || this.#stopped) return;
    this.#linger = setTimeout(() => void this.#stopBrowser(), LINGER_MS);
    this.#linger.unref();
  }

  async #stopBrowser(): Promise<void> {
    const running = this.#running;
    this.#running = null;
    const found = await running?.catch(() => null);
    await found?.browser.close().catch(() => {});
    await found?.proxy.stop().catch(() => {});
  }

  // Viewers are counted here as well as in the session, because the preview is usually open before
  // the session exists and stays open after it closes.
  addViewer(id: string): void {
    this.#viewers.set(id, (this.#viewers.get(id) ?? 0) + 1);
    this.get(id)?.addViewer();
  }

  removeViewer(id: string): void {
    const left = (this.#viewers.get(id) ?? 0) - 1;
    if (left > 0) this.#viewers.set(id, left);
    else this.#viewers.delete(id);
    this.get(id)?.removeViewer();
  }

  viewers(id: string): number {
    return this.#viewers.get(id) ?? 0;
  }

  async close(id: string, reason = "The browser was closed."): Promise<void> {
    const session = await this.#sessions.get(id)?.catch(() => null);
    await session?.close(reason);
    this.#last.delete(id);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#linger);
    const sessions = await Promise.all([...this.#sessions.values()].map((s) => s.catch(() => null)));
    await Promise.all(sessions.map((s) => s?.close("The server is shutting down.")));
    await this.#stopBrowser();
  }
}
