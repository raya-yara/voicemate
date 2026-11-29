// Trust between this server and one copy of the extension.
//
// The user copies a one-time code from VoiceMate into the extension. Neither the code nor the key
// derived from it ever crosses the socket: each side proves it has them by HMAC over both sides'
// fresh random numbers, in both directions, every time. So another program on this machine can
// neither command the user's Chrome by pretending to be the server, nor pretend to be the extension.

import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const CODE_LENGTH = 20; // about 98 bits
const CODE_MS = 120_000;
const MAX_TRIES = 5;
const CLIENT = /^[0-9a-f]{64}$/;

export const ORIGIN = /^chrome-extension:\/\/([a-p]{32})$/;
export const NONCE = /^[0-9a-f]{64}$/;
export const newNonce = () => randomBytes(32).toString("hex");

const hmac = (key: string | Buffer, text: string) => createHmac("sha256", key).update(text).digest("hex");
const same = (a: string, b: unknown): boolean =>
  typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const hashClient = (client: string) => createHash("sha256").update(client).digest("hex");
export const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

export interface Handshake {
  server: string;
  client: string;
  extension: string;
}
const bound = ({ server, client, extension }: Handshake) => `${server}|${client}|${extension}`;

/** How a connecting extension shows it may connect. Returns our own proof, or null to refuse. */
export interface Credentials {
  finish(h: Handshake, proof: unknown): string | null;
  verify(h: Handshake, proof: unknown): string | null;
}

interface Paired {
  extension: string;
  /** Hex. Shared with the extension, and stored only here and there. */
  key: string;
  /** Hash of the web app's own key: whose Chrome this is. */
  owner: string;
}

export class Pairing implements Credentials {
  readonly #file: string | null;
  #paired: Paired | null = null;
  #pending: { code: string; owner: string; expires: number; tries: number } | null = null;

  constructor(file: string | null) {
    this.#file = file;
    if (!file) return;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (/^[a-p]{32}$/.test(saved.extension) && /^[0-9a-f]{64}$/.test(saved.key) && /^[0-9a-f]{64}$/.test(saved.owner)) this.#paired = saved;
    } catch {
      // Not paired yet, or unreadable: the user pairs again.
    }
  }

  get paired(): boolean {
    return this.#paired !== null;
  }

  /** Is this the web app that paired? Only it may use the user's Chrome. */
  owns(client: unknown): boolean {
    return this.#paired !== null && typeof client === "string" && CLIENT.test(client) && same(this.#paired.owner, hashClient(client));
  }

  /** A new one-time code. Any earlier one stops working. */
  begin(client: unknown): { code: string; msLeft: number } | null {
    if (typeof client !== "string" || !CLIENT.test(client)) return null;
    const code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    this.#pending = { code, owner: hashClient(client), expires: Date.now() + CODE_MS, tries: 0 };
    return { code: code.replace(/(.{5})(?=.)/g, "$1-"), msLeft: CODE_MS };
  }

  /** The extension claims to have the code. Returns our own proof if it does. */
  finish(h: Handshake, proof: unknown): string | null {
    const pending = this.#pending;
    if (!pending || Date.now() > pending.expires) return null;
    if (!same(hmac(pending.code, `pair-extension|${bound(h)}`), proof)) {
      if (++pending.tries >= MAX_TRIES) this.#pending = null;
      return null;
    }
    this.#pending = null;
    this.#paired = { extension: h.extension, owner: pending.owner, key: hmac(pending.code, `key|${bound(h)}`) };
    this.#save();
    return hmac(pending.code, `pair-server|${bound(h)}`);
  }

  /** The extension claims to have the key from an earlier pairing. */
  verify(h: Handshake, proof: unknown): string | null {
    const paired = this.#paired;
    if (!paired || paired.extension !== h.extension) return null;
    const key = Buffer.from(paired.key, "hex");
    return same(hmac(key, `connect-extension|${bound(h)}`), proof) ? hmac(key, `connect-server|${bound(h)}`) : null;
  }

  forget(): void {
    this.#paired = null;
    this.#pending = null;
    if (this.#file) rmSync(this.#file, { force: true });
  }

  #save(): void {
    if (!this.#file) return;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      writeFileSync(`${this.#file}.new`, JSON.stringify(this.#paired), { mode: 0o600 });
      renameSync(`${this.#file}.new`, this.#file);
    } catch {
      // Works until the server restarts, then needs pairing again.
    }
  }
}
