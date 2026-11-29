// The browser that runs in its own container, with the extension already in it. Nobody pairs it: both
// containers are given the same secret when they start, and prove they have it exactly as a paired
// Chrome proves its key. The secret itself never crosses the network.

import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { GuardProxy, type Dial } from "../browser/guard-proxy.js";
import { reject } from "../browser/live.js";
import type { BrowserOptions } from "../browser/types.js";
import type { Lookup } from "../tools/url-guard.js";
import { ChromeBridge } from "./bridge.js";
import type { Credentials, Handshake } from "./pairing.js";

export interface DockerOptions {
  secretFile: string;
  /** Only the private network reaches these two. */
  bridgePort: number;
  proxyPort: number;
  /** The name the browser container knows this server by. */
  host: string;
}

const MAX_AGE_S = 30 * 24 * 3600;
const START_MS = 120_000;
const LOST_MS = 60_000;
const REJECTED_MS = 30_000;

const hmac = (key: Buffer, text: string) => createHmac("sha256", key).update(text).digest();
const bound = (h: Handshake) => `${h.server}|${h.client}|${h.extension}`;

/** The secret, read afresh for every connection so that replacing it takes effect at once. */
export class SharedSecret implements Credentials {
  readonly #file: string;

  constructor(file: string) {
    this.#file = file;
  }

  /** "<64 hex digits> <time issued, in seconds>". Anything else, or too old, is no secret at all. */
  #key(): Buffer | null {
    try {
      const match = /^([0-9a-f]{64}) (\d{9,12})\s*$/.exec(readFileSync(this.#file, "utf8"));
      const age = match ? Date.now() / 1000 - Number(match[2]) : -1;
      return match && age > -300 && age < MAX_AGE_S ? Buffer.from(match[1]!, "hex") : null;
    } catch {
      return null;
    }
  }

  get present(): boolean {
    return this.#key() !== null;
  }

  finish(): null {
    return null; // there is no pairing here
  }

  verify(h: Handshake, proof: unknown): string | null {
    const key = this.#key();
    if (!key || typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) return null;
    return timingSafeEqual(hmac(key, `docker-extension|${bound(h)}`), Buffer.from(proof, "hex"))
      ? hmac(key, `docker-server|${bound(h)}`).toString("hex") : null;
  }
}

export interface DockerStatus {
  state: "starting" | "connected" | "disconnected" | "error";
  message: string;
}

export class DockerBrowser {
  readonly bridge: ChromeBridge;
  readonly #options: DockerOptions;
  readonly #secret: SharedSecret;
  readonly #proxy: GuardProxy;
  readonly #server: Server;
  readonly #started = Date.now();
  #lostAt: number | null = null;

  constructor(docker: DockerOptions, options: BrowserOptions, network: { lookup?: Lookup; dial?: Dial; beatMs?: number } = {}) {
    this.#options = docker;
    this.#secret = new SharedSecret(docker.secretFile);
    this.bridge = new ChromeBridge({
      name: "The Docker browser", options, credentials: this.#secret, allowedHosts: [docker.host], lookup: network.lookup, beatMs: network.beatMs,
    });
    this.bridge.on("connection", (connected) => {
      this.#lostAt = connected ? null : Date.now();
    });
    // The container has no other way out, so nothing it runs can reach a private address.
    this.#proxy = new GuardProxy(network);
    this.#server = createServer((req, res) => {
      const ok = req.method === "GET" && req.url === "/status";
      res.writeHead(ok ? 200 : 404, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(ok ? JSON.stringify({ connected: this.bridge.connected }) : "{}");
    });
    this.#server.on("upgrade", (req, socket, head) => {
      if (req.url === "/bridge") this.bridge.upgrade(req, socket, head);
      else reject(socket, 404);
    });
  }

  async start(host: string): Promise<{ bridgePort: number; proxyPort: number }> {
    const proxyPort = await this.#proxy.start(this.#options.proxyPort, host);
    await new Promise<void>((resolve, fail) => {
      this.#server.once("error", fail);
      this.#server.listen(this.#options.bridgePort, host, resolve);
    });
    return { bridgePort: (this.#server.address() as AddressInfo).port, proxyPort };
  }

  status(now = Date.now()): DockerStatus {
    if (this.bridge.connected) return { state: "connected", message: "The Docker browser is connected." };
    if (!this.#secret.present) return { state: "error", message: "The Docker browser's secret is missing or has expired. Run docker compose up again." };
    const { rejectedAt } = this.bridge;
    if (rejectedAt !== null && now - rejectedAt < REJECTED_MS) {
      return { state: "error", message: "The Docker browser's credentials were not accepted. Run docker compose up again." };
    }
    if (this.#lostAt !== null) {
      return now - this.#lostAt < LOST_MS ? { state: "disconnected", message: "The Docker browser disconnected. Waiting for it to come back." }
        : { state: "error", message: "The Docker browser has not come back. See: docker compose logs browser" };
    }
    return now - this.#started < START_MS ? { state: "starting", message: "The Docker browser is starting." }
      : { state: "error", message: "The Docker browser did not start. See: docker compose logs browser" };
  }

  async stop(): Promise<void> {
    this.bridge.stop();
    await this.#proxy.stop();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}
