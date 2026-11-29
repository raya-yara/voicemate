// The socket the extension connects to, and the conversations working in the user's Chrome.

import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { DriverHost } from "../browser/driver.js";
import { reject } from "../browser/live.js";
import { BrowserError, CLOSED, type BrowserOptions, type BrowserState } from "../browser/types.js";
import { hostAllowed } from "../guard.js";
import type { Lookup } from "../tools/url-guard.js";
import { bridgeError, ChromeDriver } from "./chrome-driver.js";
import { newNonce, NONCE, ORIGIN, type Credentials } from "./pairing.js";

interface Events {
  state: [id: string, state: BrowserState];
  frame: [id: string, jpeg: Buffer];
  connection: [connected: boolean];
}

const AUTH_MS = 5000;
const BEAT_MS = 15_000;
const MAX_WAITING = 4;
const MAX_FRAME = 3_000_000;

export interface BridgeOptions {
  /** What to call this browser in messages. */
  name: string;
  options: BrowserOptions;
  credentials: Credentials;
  allowedHosts: string[];
  lookup?: Lookup;
  beatMs?: number;
}

export class ChromeBridge extends EventEmitter<Events> implements DriverHost {
  readonly options: BrowserOptions;
  readonly name: string;
  /** When an extension last failed to prove itself. */
  rejectedAt: number | null = null;
  readonly #credentials: Credentials;
  readonly #allowedHosts: string[];
  readonly #lookup: Lookup | undefined;
  readonly #wss = new WebSocketServer({ noServer: true, maxPayload: 16_000_000, perMessageDeflate: false });
  readonly #beat: NodeJS.Timeout;
  readonly #drivers = new Map<string, ChromeDriver>();
  readonly #last = new Map<string, BrowserState>();
  readonly #viewers = new Map<string, number>();
  readonly #timers = new Map<string, { idle?: NodeJS.Timeout; gone?: NodeJS.Timeout }>();
  readonly #calls = new Map<number, { resolve(v: any): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  #socket: WebSocket | null = null;
  #alive = false;
  #next = 1;

  constructor({ name, options, credentials, allowedHosts, lookup, beatMs }: BridgeOptions) {
    super();
    this.setMaxListeners(0);
    this.options = options;
    this.name = name;
    this.#credentials = credentials;
    this.#allowedHosts = allowedHosts;
    this.#lookup = lookup;
    // Keeps the extension's worker from being put to sleep, and notices if Chrome has gone.
    this.#beat = setInterval(() => {
      if (!this.#socket) return;
      if (!this.#alive) return this.#socket.terminate();
      this.#alive = false;
      this.#socket.send('{"t":"beat"}');
    }, beatMs ?? BEAT_MS);
    this.#beat.unref();
  }

  get connected(): boolean {
    return this.#socket !== null;
  }

  // ---- the extension ----

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const extension = ORIGIN.exec(req.headers.origin ?? "")?.[1];
    if (!extension || !hostAllowed(req.headers, this.#allowedHosts)) return reject(socket, 403);
    if (this.#wss.clients.size >= MAX_WAITING) return reject(socket, 503);
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#accept(ws, extension));
  }

  #accept(ws: WebSocket, extension: string): void {
    const server = newNonce();
    const timer = setTimeout(() => ws.close(4001, "Not authorised"), AUTH_MS);
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      clearTimeout(timer);
      if (this.#socket === ws) this.#lost();
    });
    ws.on("message", (data, isBinary) => {
      if (this.#socket === ws) return this.#onMessage(data as Buffer, isBinary);
      let m: any = null;
      try {
        if (!isBinary) m = JSON.parse(String(data));
      } catch {}
      clearTimeout(timer);
      const proof = !NONCE.test(m?.nonce) ? null
        : m.t === "pair" ? this.#credentials.finish({ server, client: m.nonce, extension }, m.proof)
        : m.t === "connect" ? this.#credentials.verify({ server, client: m.nonce, extension }, m.proof) : null;
      if (!proof) {
        this.rejectedAt = Date.now();
        ws.close(m?.t === "pair" ? 4002 : 4001, "Not authorised");
        return;
      }
      ws.send(JSON.stringify({ t: "ok", proof }));
      this.#adopt(ws);
    });
    ws.send(JSON.stringify({ t: "hello", version: 1, nonce: server }));
  }

  #adopt(ws: WebSocket): void {
    if (this.#socket) {
      const old = this.#socket;
      this.#lost();
      old.close(4003, "Replaced");
    }
    this.#socket = ws;
    this.#alive = true;
    this.rejectedAt = null;
    this.emit("connection", true);
  }

  #lost(): void {
    this.#socket = null;
    for (const [id, call] of this.#calls) {
      clearTimeout(call.timer);
      this.#calls.delete(id);
      call.reject(new BrowserError("closed", `${this.name} was disconnected.`));
    }
    for (const id of this.#drivers.keys()) this.#drop(id, `${this.name} was disconnected.`);
    this.emit("connection", false);
  }

  disconnect(): void {
    const socket = this.#socket;
    if (!socket) return;
    this.#lost();
    socket.close(4004, "Unpaired");
  }

  #onMessage(data: Buffer, isBinary: boolean): void {
    this.#alive = true;
    try {
      if (isBinary) {
        const length = data[0] ?? 0;
        const id = data.subarray(1, 1 + length).toString("ascii");
        const jpeg = data.subarray(1 + length);
        if (jpeg.length <= MAX_FRAME && jpeg[0] === 0xff && jpeg[1] === 0xd8) this.#drivers.get(id)?.showFrame(jpeg);
        return;
      }
      const m = JSON.parse(String(data));
      if (m?.t === "result") {
        const call = this.#calls.get(m.id);
        if (!call) return;
        this.#calls.delete(m.id);
        clearTimeout(call.timer);
        if (m.ok === true) call.resolve({ value: m.value, page: m.page });
        else call.reject(bridgeError(m.error));
      } else if (m?.t === "page") {
        this.#drivers.get(m.s)?.onPage(m.page, m.status === "loading" || m.status === "idle" ? m.status : undefined);
      } else if (m?.t === "ended") {
        this.#drop(String(m.s), m.why === "user" ? `You took the browser back in ${this.name}.` : "The browser tab was closed.");
      }
    } catch {
      // A message that can't be read is ignored; a call that never gets its answer times out.
    }
  }

  #call(session: string, op: string, args: object, ms: number): Promise<any> {
    const socket = this.#socket;
    if (!socket) return Promise.reject(new BrowserError("closed", `${this.name} is not connected.`));
    const id = this.#next++;
    return new Promise((resolve, rejectCall) => {
      const timer = setTimeout(() => {
        this.#calls.delete(id);
        rejectCall(new BrowserError("timeout", `${this.name} did not respond in time.`));
      }, ms);
      this.#calls.set(id, { resolve, reject: rejectCall, timer });
      socket.send(JSON.stringify({ t: "call", id, s: session, op, args }));
    });
  }

  // ---- conversations ----

  async driver(id: string): Promise<ChromeDriver> {
    const existing = this.#drivers.get(id);
    if (existing) return existing;
    if (!this.#socket) throw new BrowserError("unavailable", `${this.name} is not connected.`);
    if (this.#drivers.size >= this.options.maxSessions) {
      const idle = [...this.#drivers.values()].filter((d) => !d.busy && this.viewers(d.id) === 0).toSorted((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!idle) throw new BrowserError("capacity", "Too many conversations are using this browser. Clear another one first.");
      this.end(idle.id, "The browser was released to make room for another conversation.");
    }
    const driver = new ChromeDriver({
      id, options: this.options, lookup: this.#lookup,
      call: (op, args, ms) => this.#call(id, op, args, ms),
      publish: (state) => this.#publish(id, state),
      onFrame: (jpeg) => this.emit("frame", id, jpeg),
    });
    driver.onUsed = () => this.#armIdle(driver);
    this.#drivers.set(id, driver);
    this.#publish(id, driver.state);
    driver.touch();
    if (this.viewers(id) > 0) void this.#watch(id, true);
    return driver;
  }

  #publish(id: string, state: BrowserState): void {
    this.#last.delete(id);
    this.#last.set(id, state);
    if (this.#last.size > 200) this.#last.delete(this.#last.keys().next().value!);
    this.emit("state", id, state);
  }

  #armIdle(driver: ChromeDriver): void {
    const timers = this.#timersFor(driver.id);
    clearTimeout(timers.idle);
    if (driver.closed) return;
    timers.idle = setTimeout(() => {
      if (driver.busy) this.#armIdle(driver);
      else this.end(driver.id, "The browser was released after a period of inactivity.");
    }, this.options.idleMs);
    timers.idle.unref();
  }

  #timersFor(id: string) {
    let timers = this.#timers.get(id);
    if (!timers) this.#timers.set(id, (timers = {}));
    return timers;
  }

  #drop(id: string, reason: string): void {
    const driver = this.#drivers.get(id);
    if (!driver) return;
    this.#drivers.delete(id);
    driver.closed = true;
    driver.lastFrame = null;
    const timers = this.#timers.get(id);
    clearTimeout(timers?.idle);
    clearTimeout(timers?.gone);
    this.#timers.delete(id);
    this.#publish(id, { ...CLOSED, error: reason, action: driver.state.action });
  }

  /** Stop working in this conversation's tabs. They stay open: they are the user's. */
  end(id: string, reason = "The browser was released."): void {
    if (!this.#drivers.has(id)) return;
    if (this.#socket) this.#call(id, "end", {}, 5000).catch(() => {});
    this.#drop(id, reason);
  }

  async close(id: string): Promise<void> {
    this.end(id);
    this.#last.delete(id);
  }

  state(id: string): BrowserState {
    return this.#drivers.get(id)?.state ?? this.#last.get(id) ?? CLOSED;
  }
  lastFrame(id: string): Buffer | null {
    return this.#drivers.get(id)?.lastFrame ?? null;
  }
  viewers(id: string): number {
    return this.#viewers.get(id) ?? 0;
  }

  async #watch(id: string, on: boolean): Promise<void> {
    await this.#call(id, "watch", { on, frameMs: this.options.frameMs }, 5000).catch(() => {});
  }

  addViewer(id: string): void {
    this.#viewers.set(id, this.viewers(id) + 1);
    if (!this.#drivers.has(id)) return;
    clearTimeout(this.#timers.get(id)?.gone);
    if (this.viewers(id) === 1) void this.#watch(id, true);
  }

  removeViewer(id: string): void {
    const left = this.viewers(id) - 1;
    if (left > 0) return void this.#viewers.set(id, left);
    this.#viewers.delete(id);
    if (!this.#drivers.has(id)) return;
    void this.#watch(id, false);
    const timers = this.#timersFor(id);
    clearTimeout(timers.gone);
    timers.gone = setTimeout(() => this.end(id, "The browser was released because nobody was watching."), this.options.disconnectMs);
    timers.gone.unref();
  }

  stop(): void {
    clearInterval(this.#beat);
    for (const id of this.#drivers.keys()) this.end(id, "The server is shutting down.");
    for (const ws of this.#wss.clients) ws.terminate();
    this.#wss.close();
  }
}
