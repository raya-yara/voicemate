// Who may use the server, shared by the HTTP routes and the WebSocket.

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

const hostname = (host: string | undefined) => {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return "";
  }
};

export const hostAllowed = (headers: IncomingHttpHeaders, allowedHosts: string[]) => allowedHosts.includes(hostname(headers.host));

/**
 * Any website can make a browser send requests to localhost, and these routes spend the user's
 * tokens. The Host check stops DNS rebinding; the Origin check stops cross-site requests.
 */
export function refusal(headers: IncomingHttpHeaders, allowedHosts: string[], needOrigin = false): string | null {
  const { host, origin } = headers;
  if (!allowedHosts.includes(hostname(host))) return "This host is not allowed. Set ALLOWED_HOSTS.";
  if (origin === undefined) return needOrigin ? "Cross-site requests are not allowed." : null;
  try {
    return new URL(origin).host === host ? null : "Cross-site requests are not allowed.";
  } catch {
    return "Cross-site requests are not allowed.";
  }
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const KEY = /^[A-Za-z0-9_-]{32,128}$/;
const MAX_KEYS = 5000;

/**
 * Each conversation is owned by a random key its browser tab made up. The first use of an id claims
 * it; after that, only the same key can chat in it, watch its browser or answer its approvals.
 * Only a hash is kept.
 */
export class SessionKeys {
  readonly #hashes = new Map<string, Buffer>();
  readonly #inUse: (id: string) => boolean;

  constructor(inUse: (id: string) => boolean = () => false) {
    this.#inUse = inUse;
  }

  accept(id: unknown, key: unknown): boolean {
    if (typeof id !== "string" || typeof key !== "string" || !ID.test(id) || !KEY.test(key)) return false;
    const hash = createHash("sha256").update(key).digest();
    const known = this.#hashes.get(id);
    if (known) return timingSafeEqual(known, hash);
    if (this.#hashes.size >= MAX_KEYS) {
      const spare = [...this.#hashes.keys()].find((old) => !this.#inUse(old));
      if (spare === undefined) return false;
      this.#hashes.delete(spare);
    }
    this.#hashes.set(id, hash);
    return true;
  }
}
