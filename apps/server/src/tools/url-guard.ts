// Decides where the agent's browser may connect. The model's output is untrusted, and so is every
// page: either can try to reach this machine, the local network, or a cloud metadata service.
//
// One implementation, used three times:
//   checkUrl / checkDestination  before a navigation the model asks for
//   checkTarget                  on every request the browser starts (browser/session.ts)
//   resolveTarget                on every connection, by the proxy that all browser traffic must use
//                                (browser/guard-proxy.ts). It connects to the very address that was
//                                checked, so redirects and DNS rebinding cannot get around it.

import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };
export type Lookup = (hostname: string) => Promise<string[]>;

const MAX_URL = 2048;
const DNS_TIMEOUT_MS = 3000;
const PORTS = new Set([80, 443, 8080, 8443]);
const LOCAL = "Local and private network addresses are blocked.";
const PRIVATE_SUFFIXES = [
  "localhost", "local", "localdomain", "internal", "intranet", "lan", "home", "corp", "private",
  "home.arpa", "test", "invalid",
];

const blockedV4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
  ["168.63.129.16", 32], // Azure's host service, inside otherwise public space
] as const) blockedV4.addSubnet(net, bits, "ipv4");

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [net, bits] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) blockedV6.addSubnet(net, bits, "ipv6");

/** The last 32 bits of an IPv6 address, as dotted IPv4. */
function embeddedV4(address: string): string {
  const tail = new URL(`http://[${address}]/`).hostname.slice(1, -1).split(":").slice(-2);
  const [hi, lo] = tail.map((part) => parseInt(part || "0", 16)) as [number, number];
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

const translated = new BlockList();
translated.addSubnet("64:ff9b::", 96, "ipv6"); // NAT64: what an IPv6-only network's DNS returns

/** True only for an address on the public internet. Anything unrecognised is refused. */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return !blockedV4.check(address, "ipv4");
  if (version !== 6 || address.includes("%")) return false;
  if (translated.check(address, "ipv6")) return !blockedV4.check(embeddedV4(address), "ipv4");
  return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
}

/** This machine's own addresses, which can be public ones and would reach its own services. */
function isOwnAddress(address: string): boolean {
  for (const list of Object.values(networkInterfaces())) {
    if (list?.some((entry) => entry.address === address)) return true;
  }
  return false;
}

export const isAllowedAddress = (address: string) => isPublicAddress(address) && !isOwnAddress(address);

const protectedHosts = new Set<string>();

/** Names this server answers to, which the agent must not reach even when they resolve publicly. */
export function protectHosts(hosts: string[]): void {
  for (const host of hosts) protectedHosts.add(host.toLowerCase());
}

export type TargetCheck = { ok: true; host: string; port: number } | { ok: false; reason: string };
const refuse = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/** Everything about a destination that can be decided without looking it up. */
export function checkTarget(url: URL): TargetCheck {
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  if (!secure && url.protocol !== "http:" && url.protocol !== "ws:") {
    return refuse("Only http and https addresses can be opened.");
  }
  const port = url.port ? Number(url.port) : secure ? 443 : 80;
  if (!PORTS.has(port)) return refuse("That port is not allowed.");
  // URL has already normalised 127.1, 0x7f000001, 2130706433 and full-width digits to 127.0.0.1.
  const name = url.hostname.replace(/\.+$/, "").toLowerCase();
  const host = name.startsWith("[") ? name.slice(1, -1) : name;
  if (isIP(host)) return isAllowedAddress(host) ? { ok: true, host, port } : refuse(LOCAL);
  if (!host.includes(".") || protectedHosts.has(host)) return refuse(LOCAL);
  if (PRIVATE_SUFFIXES.some((suffix) => host.endsWith(`.${suffix}`))) return refuse(LOCAL);
  return { ok: true, host, port };
}

/** Everything that can be decided from the text of an address. */
export function checkUrl(raw: string): UrlCheck {
  if (raw.length > MAX_URL) return refuse("The address is too long.");
  // Parsers silently drop or rewrite these, so what is shown would not be what is opened.
  if (/[\s\\\p{Cc}\p{Cf}]/u.test(raw)) return refuse("The address contains characters that are not allowed.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return refuse("That is not a complete web address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return refuse("Only http and https addresses can be opened.");
  if (url.username || url.password) return refuse("Addresses containing a username or password are not allowed.");
  const target = checkTarget(url);
  return target.ok ? { ok: true, url } : target;
}

export const systemLookup: Lookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

export type Resolved = { ok: true; addresses: string[] } | { ok: false; reason: string };

/** The addresses a host may be reached at. Every one must be allowed. Fails closed. */
export async function resolveTarget(host: string, lookup: Lookup = systemLookup): Promise<Resolved> {
  if (isIP(host)) return isAllowedAddress(host) ? { ok: true, addresses: [host] } : refuse(LOCAL);
  let timer: NodeJS.Timeout | undefined;
  try {
    const addresses = await Promise.race([
      lookup(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), DNS_TIMEOUT_MS);
      }),
    ]);
    if (addresses.length === 0) return refuse("That site could not be found.");
    if (!addresses.every(isAllowedAddress)) return refuse("That site points at a local or private network address.");
    return { ok: true, addresses };
  } catch {
    return refuse("That site could not be found.");
  } finally {
    clearTimeout(timer);
  }
}

/** checkUrl, plus every address the name resolves to must be allowed. */
export async function checkDestination(raw: string, lookup?: Lookup): Promise<UrlCheck> {
  const result = checkUrl(raw);
  if (!result.ok) return result;
  const target = checkTarget(result.url);
  if (!target.ok) return target;
  const resolved = await resolveTarget(target.host, lookup);
  return resolved.ok ? result : resolved;
}
