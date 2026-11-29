// Connecting the user's own Chrome, through the extension.

import { read, write } from "./storage";

export const BROWSERS = ["isolated", "chrome", "docker"] as const;
export type Browser = (typeof BROWSERS)[number];

export interface ChromeStatus {
  available: boolean;
  paired: boolean;
  yours: boolean;
  connected: boolean;
}

/** Identifies this copy of the web app to the server, which lets only the one that paired use Chrome. */
export function clientKey(): string {
  let key = read("client");
  if (!key || !/^[0-9a-f]{64}$/.test(key)) {
    key = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    write("client", key);
  }
  return key;
}

export const clientHeader = () => ({ "x-voicemate-client": clientKey() });

export function parseStatus(body: any): ChromeStatus | null {
  const keys = ["available", "paired", "yours", "connected"] as const;
  return body && keys.every((k) => typeof body[k] === "boolean")
    ? { available: body.available, paired: body.paired, yours: body.yours, connected: body.connected } : null;
}

export interface DockerStatus {
  state: "starting" | "connected" | "disconnected" | "error";
  message: string;
}

export interface Browsers {
  /** The first is the one used unless the user chooses another. */
  modes: Browser[];
  docker: DockerStatus | null;
}

export function parseBrowsers(body: any): Browsers | null {
  if (!Array.isArray(body?.modes)) return null;
  const modes = BROWSERS.filter((b) => body.modes.includes(b)).toSorted((a, b) => body.modes.indexOf(a) - body.modes.indexOf(b));
  const d = body.docker;
  const docker = d && ["starting", "connected", "disconnected", "error"].includes(d.state) && typeof d.message === "string"
    ? { state: d.state, message: d.message } : null;
  return { modes, docker };
}

export async function browsers(): Promise<Browsers | null> {
  try {
    const response = await request("/api/browsers", "GET");
    return response.ok ? parseBrowsers(await response.json()) : null;
  } catch {
    return null;
  }
}

const request = (path: string, method: string) =>
  fetch(path, { method, cache: "no-store", headers: clientHeader(), signal: AbortSignal.timeout(5000) });

export async function chromeStatus(): Promise<ChromeStatus | null> {
  try {
    const response = await request("/api/bridge", "GET");
    return response.ok ? parseStatus(await response.json()) : null;
  } catch {
    return null;
  }
}

export interface PairingCode {
  code: string;
  expiresAt: number;
}

export async function newCode(): Promise<PairingCode | null> {
  try {
    const response = await request("/api/bridge/pair", "POST");
    const body = response.ok ? await response.json() : null;
    return typeof body?.code === "string" && Number.isFinite(body.msLeft) ? { code: body.code, expiresAt: Date.now() + body.msLeft } : null;
  } catch {
    return null;
  }
}

export async function disconnectChrome(): Promise<void> {
  await request("/api/bridge", "DELETE").catch(() => {});
}
