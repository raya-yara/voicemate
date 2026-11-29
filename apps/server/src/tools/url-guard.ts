// Decides whether the agent may open a URL. The model's output is untrusted: a page it reads can
// try to steer it at the local machine, the local network, or a cloud metadata service.
//
// Two layers: checkUrl() on the text, then checkDestination() on what the name resolves to (a public
// name can point at a private address). DNS can change between this check and the connection, and a
// page can redirect, so the browser phase MUST also enforce isPublicAddress() on every request it
// makes. This module is not sufficient on its own once something really connects.

import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP, isIPv6 } from "node:net";

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };
export type Lookup = (hostname: string) => Promise<string[]>;

const MAX_URL = 2048;
const DNS_TIMEOUT_MS = 3000;
const PORTS = new Set(["", "80", "443", "8080", "8443"]);
const PRIVATE_SUFFIXES = [
  "localhost", "local", "localdomain", "internal", "intranet", "lan", "home", "corp", "private",
  "home.arpa", "test", "invalid",
];

const blockedV4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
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

const refuse = (reason: string): UrlCheck => ({ ok: false, reason });

/** Everything that can be decided from the text alone. */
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
  if (!PORTS.has(url.port)) return refuse("That port is not allowed.");

  // URL has already normalised 127.1, 0x7f000001, 2130706433 and full-width digits to 127.0.0.1.
  const host = url.hostname.replace(/\.+$/, "").toLowerCase();
  const literal = host.startsWith("[") ? host.slice(1, -1) : host;
  if (isIP(literal)) {
    return isPublicAddress(literal) ? { ok: true, url } : refuse("Local and private network addresses are blocked.");
  }
  if (!host.includes(".")) return refuse("Local and private network addresses are blocked.");
  if (PRIVATE_SUFFIXES.some((suffix) => host.endsWith(`.${suffix}`))) {
    return refuse("Local and private network addresses are blocked.");
  }
  return { ok: true, url };
}

const systemLookup: Lookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/** checkUrl, plus every address the name resolves to must be public. Fails closed. */
export async function checkDestination(raw: string, lookup: Lookup = systemLookup): Promise<UrlCheck> {
  const result = checkUrl(raw);
  if (!result.ok) return result;
  const host = result.url.hostname.replace(/\.+$/, "");
  if (isIP(host) || isIPv6(host.replace(/^\[|\]$/g, ""))) return result;
  let timer: NodeJS.Timeout | undefined;
  try {
    const addresses = await Promise.race([
      lookup(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), DNS_TIMEOUT_MS);
      }),
    ]);
    if (addresses.length === 0) return refuse("That site could not be found.");
    if (!addresses.every(isPublicAddress)) return refuse("That site points at a local or private network address.");
    return result;
  } catch {
    return refuse("That site could not be found.");
  } finally {
    clearTimeout(timer);
  }
}
