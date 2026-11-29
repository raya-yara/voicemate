// The browser's only way out. Chromium is launched with this as its proxy for everything, loopback
// included, and with its own DNS switched off. Each connection is resolved here, every address is
// checked, and the socket is opened to the address that was checked. A redirect, a script, an image
// or a WebSocket is just another connection, so none of them can reach a blocked address, and a name
// that changes its answer between the check and the connection gains nothing.

import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { checkTarget, resolveTarget, type Lookup } from "../tools/url-guard.js";

/** Opens a socket to an address that has already been checked. Replaceable in tests only. */
export type Dial = (address: string, port: number) => Socket;

const CONNECT_TIMEOUT_MS = 5000;
const IDLE_MS = 120_000;
const MAX_SOCKETS = 256;
const MAX_BYTES = 200_000_000;
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te",
  "trailer", "transfer-encoding", "upgrade",
]);

export const BLOCKED_HEADER = "x-voicemate-blocked";

type Opened = { ok: true; socket: Socket } | { ok: false; blocked: boolean };

/** Attached after whatever reads the socket, since a data listener starts it flowing. */
function limit(socket: Socket): void {
  let bytes = 0;
  socket.on("data", (part) => {
    bytes += part.length;
    if (bytes > MAX_BYTES) socket.destroy();
  });
}

export class GuardProxy {
  readonly #server: Server;
  readonly #lookup: Lookup | undefined;
  readonly #dial: Dial;
  readonly #sockets = new Set<Duplex>();

  constructor({ lookup, dial }: { lookup?: Lookup; dial?: Dial } = {}) {
    this.#lookup = lookup;
    this.#dial = dial ?? ((host, port) => connect({ host, port }));
    this.#server = createServer((req, res) => void this.#onRequest(req, res));
    this.#server.on("connect", (req, socket, head) => void this.#onConnect(req, socket, head));
    this.#server.on("upgrade", (_req, socket) => socket.destroy());
    this.#server.on("connection", (socket) => this.#track(socket));
  }

  /** Resolves to the port. Loopback only, unless a container needs it on its private network. */
  async start(port = 0, host = "127.0.0.1"): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(port, host, resolve);
    });
    return (this.#server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #track(socket: Socket): void {
    if (this.#sockets.size >= MAX_SOCKETS * 2) {
      socket.destroy();
      return;
    }
    this.#sockets.add(socket);
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("close", () => this.#sockets.delete(socket));
  }

  async #open(url: URL): Promise<Opened> {
    const target = checkTarget(url);
    if (!target.ok) return { ok: false, blocked: true };
    const resolved = await resolveTarget(target.host, this.#lookup);
    if (!resolved.ok) return { ok: false, blocked: true };
    // IPv4 first: many home networks resolve IPv6 without being able to reach it.
    const addresses = [...resolved.addresses].sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
    // Opening a connection has no effect on a site, so one that stalls is simply tried again.
    const order = addresses.length === 1 ? [addresses[0]!, addresses[0]!] : addresses.slice(0, 3);
    for (const address of order) {
      const socket = await this.#connect(address, target.port);
      if (socket) return { ok: true, socket };
    }
    return { ok: false, blocked: false };
  }

  #connect(address: string, port: number): Promise<Socket | null> {
    return new Promise((resolve) => {
      const socket = this.#dial(address, port);
      this.#track(socket);
      const timer = setTimeout(() => socket.destroy(), CONNECT_TIMEOUT_MS);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once("close", () => {
        clearTimeout(timer);
        resolve(null);
      });
    });
  }

  async #onConnect(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    client.on("error", () => client.destroy());
    let url: URL | null = null;
    try {
      // The authority form carries no scheme. Tunnels on 80 are plain WebSockets.
      url = new URL(`${req.url?.endsWith(":80") ? "http" : "https"}://${req.url}/`);
    } catch {}
    const opened: Opened = url && url.pathname === "/" && !url.username
      ? await this.#open(url) : { ok: false, blocked: true };
    if (client.destroyed) {
      if (opened.ok) opened.socket.destroy();
      return;
    }
    if (!opened.ok) {
      client.end(opened.blocked
        ? `HTTP/1.1 403 Forbidden\r\n${BLOCKED_HEADER}: 1\r\n\r\n` : "HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    const { socket } = opened;
    client.write("HTTP/1.1 200 OK\r\n\r\n");
    if (head.length) socket.write(head);
    socket.pipe(client);
    client.pipe(socket);
    limit(socket);
    socket.on("close", () => client.destroy());
    client.on("close", () => socket.destroy());
  }

  async #onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.on("error", () => {});
    let url: URL | null = null;
    try {
      url = new URL(req.url ?? ""); // absolute form only: this is a proxy, not a web server
    } catch {}
    if (!url || url.protocol !== "http:" || url.username || url.password) {
      res.writeHead(400).end();
      return;
    }
    const opened = await this.#open(url);
    if (!opened.ok) {
      if (opened.blocked) res.setHeader(BLOCKED_HEADER, "1");
      // Hanging up makes Chromium report a failed connection; a 502 would look like a page.
      if (opened.blocked) res.writeHead(403).end();
      else res.destroy();
      return;
    }
    const { socket } = opened;
    if (res.destroyed) {
      socket.destroy();
      return;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && !HOP_BY_HOP.has(name)) headers[name] = value;
    }
    headers.host = url.host; // what was checked, whatever the request claimed
    headers.connection = "close";
    const outgoing = httpRequest({
      createConnection: () => socket, method: req.method, path: url.pathname + url.search, headers, setHost: false,
    });
    outgoing.on("response", (incoming) => {
      limit(socket);
      const back: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined && !HOP_BY_HOP.has(name) && name !== BLOCKED_HEADER) back[name] = value;
      }
      res.writeHead(incoming.statusCode ?? 502, back);
      incoming.pipe(res);
      incoming.on("error", () => res.destroy());
    });
    outgoing.on("error", () => {
      res.destroy();
    });
    res.on("close", () => socket.destroy());
    req.pipe(outgoing);
  }
}
