// The WebSocket behind the right panel: browser state, preview frames and approval requests. It only
// shows things. Nothing sent over it can act on a browser or approve anything.

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { refusal, type SessionKeys } from "../guard.js";
import type { ApprovalRequest, Approvals } from "./approvals.js";
import type { BrowserState } from "./types.js";

/** Whichever browser a panel is showing. */
export const HOSTS = ["isolated", "chrome", "docker"] as const;
export type HostName = (typeof HOSTS)[number];
export interface Viewable {
  on(event: "state", listener: (id: string, state: BrowserState) => void): unknown;
  on(event: "frame", listener: (id: string, jpeg: Buffer) => void): unknown;
  state(id: string): BrowserState;
  lastFrame(id: string): Buffer | null;
  addViewer(id: string): void;
  removeViewer(id: string): void;
  viewers(id: string): number;
}

export interface LiveOptions {
  hosts: Partial<Record<HostName, Viewable>>;
  /** May this web app see the user's Chrome? */
  ownsChrome: (client: unknown) => boolean;
  approvals: Approvals;
  keys: SessionKeys;
  allowedHosts: string[];
  authMs?: number;
  pingMs?: number;
}

const MAX_SOCKETS = 50;
/** Frames are dropped, not queued, for a viewer this far behind. */
const MAX_BACKLOG = 512_000;

export class Live {
  readonly #wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  readonly #viewers = new Map<WebSocket, { id: string; host: HostName }>();
  readonly #options: LiveOptions;
  readonly #ping: NodeJS.Timeout;

  constructor(options: LiveOptions) {
    this.#options = options;
    const { hosts, approvals } = options;
    for (const [name, host] of Object.entries(hosts) as [HostName, Viewable][]) {
      host.on("state", (id, state) => this.#tell(id, { type: "state", state }, name));
      host.on("frame", (id, jpeg) => {
        for (const [ws, v] of this.#viewers) {
          if (v.id === id && v.host === name && ws.readyState === ws.OPEN && ws.bufferedAmount < MAX_BACKLOG) ws.send(jpeg);
        }
      });
    }
    approvals.on("opened", (id, approval) => this.#tell(id, { type: "approval", approval: forClient(approval) }));
    approvals.on("closed", (id, approvalId, outcome) => this.#tell(id, { type: "approval_closed", id: approvalId, outcome }));
    // Finds connections that died without saying so: an unanswered approval must not wait on one.
    const answered = new WeakSet<WebSocket>();
    const seen = new WeakSet<WebSocket>();
    this.#ping = setInterval(() => {
      for (const ws of this.#wss.clients) {
        if (seen.has(ws) && !answered.has(ws)) {
          ws.terminate();
          continue;
        }
        seen.add(ws);
        answered.delete(ws);
        ws.once("pong", () => answered.add(ws));
        ws.ping();
      }
    }, options.pingMs ?? 15_000);
    this.#ping.unref();
  }

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (refusal(req.headers, this.#options.allowedHosts, true)) return reject(socket, 403);
    if (this.#wss.clients.size >= MAX_SOCKETS) return reject(socket, 503);
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#accept(ws));
  }

  #accept(ws: WebSocket): void {
    const { hosts, approvals, keys, ownsChrome } = this.#options;
    const timer = setTimeout(() => ws.close(4001, "Not authorised"), this.#options.authMs ?? 5000);
    ws.on("error", () => ws.terminate());
    ws.on("message", (data, isBinary) => {
      if (this.#viewers.has(ws)) return; // nothing a viewer says after this matters
      let message: any = null;
      try {
        if (!isBinary) message = JSON.parse(String(data));
      } catch {}
      // In a message rather than the address, so the key is never written to a log.
      clearTimeout(timer);
      const name: HostName = HOSTS.find((h) => h === message?.browser) ?? "isolated";
      const host = hosts[name];
      if (message?.type !== "auth" || !host || !keys.accept(message.conversationId, message.key) || (name === "chrome" && !ownsChrome(message.client))) {
        ws.close(4001, "Not authorised");
        return;
      }
      const id: string = message.conversationId;
      this.#viewers.set(ws, { id, host: name });
      // Everything needed to show the present moment, whether this is a first visit or a return.
      ws.send(JSON.stringify({ type: "ready" }));
      ws.send(JSON.stringify({ type: "state", state: host.state(id) }));
      for (const approval of approvals.open(id)) ws.send(JSON.stringify({ type: "approval", approval: forClient(approval) }));
      const frame = host.lastFrame(id);
      if (frame) ws.send(frame);
      host.addViewer(id);
    });
    ws.on("close", () => {
      clearTimeout(timer);
      const viewing = this.#viewers.get(ws);
      if (!viewing) return;
      this.#viewers.delete(ws);
      const host = hosts[viewing.host]!;
      host.removeViewer(viewing.id);
      if (host.viewers(viewing.id) === 0) approvals.disconnect(viewing.id);
    });
  }

  #tell(id: string, message: object, host?: HostName): void {
    const text = JSON.stringify(message);
    for (const [ws, v] of this.#viewers) if (v.id === id && (!host || v.host === host) && ws.readyState === ws.OPEN) ws.send(text);
  }

  stop(): void {
    clearInterval(this.#ping);
    for (const ws of this.#wss.clients) ws.terminate();
    this.#wss.close();
  }
}

/** Time left rather than a time of day, since the two clocks may differ. */
const forClient = ({ id, title, reason, site, details, expiresAt }: ApprovalRequest) =>
  ({ id, title, reason, site, details, msLeft: Math.max(0, expiresAt - Date.now()) });

export function reject(socket: Duplex, status: number): void {
  socket.on("error", () => {});
  socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
