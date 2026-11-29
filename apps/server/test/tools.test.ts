import { describe, expect, it } from "vitest";
import { displayText, TOOL_DEFINITIONS, TOOL_NAMES, validateCall } from "../src/tools/registry.js";
import { checkDestination, checkUrl, isPublicAddress } from "../src/tools/url-guard.js";

const publicDns = async () => ["93.184.216.34"];
const call = (name: string, args: unknown) =>
  ({ id: "c1", type: "function" as const, function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
const check = (name: string, args: unknown) => validateCall(call(name, args), publicDns);

describe("checkUrl", () => {
  it.each([
    "https://example.com/", "http://example.com:8080/a?b=c#d", "https://8.8.8.8/",
    "https://[2606:4700:4700::1111]/", "https://bücher.example.com/", "https://localhost.example.com/",
  ])("allows %s", (url) => expect(checkUrl(url).ok).toBe(true));

  it.each([
    // schemes
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,x", "file:///etc/passwd", "ftp://example.com/",
    "chrome://settings", "about:blank", "blob:https://example.com/x", "view-source:https://example.com",
    "ws://example.com", "vbscript:x", "mailto:a@example.com",
    // this machine
    "http://localhost/", "http://LOCALHOST:8080/", "http://localhost./", "http://app.localhost/", "http://127.0.0.1/",
    "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/", "http://0.0.0.0/",
    "http://127.0.0.1./", "http://１２７.0.0.1/", "http://[::1]/", "http://[::]/", "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/", "http://[0:0:0:0:0:0:0:1]/", "http://[64:ff9b::7f00:1]/", "http://[2002:7f00:1::]/",
    // private networks and metadata services
    "http://10.0.0.1/", "http://172.16.0.1/", "http://172.31.255.255/", "http://192.168.1.1/", "http://100.64.0.1/",
    "http://169.254.169.254/latest/meta-data/", "http://[fe80::1]/", "http://[fd00::1]/", "http://[ff02::1]/",
    "http://metadata.google.internal/", "http://router.lan/", "http://printer.local/", "http://nas.home.arpa/",
    "http://intranet/", "http://224.0.0.1/", "http://255.255.255.255/", "http://198.18.0.1/",
    // tricks
    "https://user:pass@example.com/", "https://example.com@127.0.0.1/", "https://example.com:22/", "https://example.com:6379/",
    "java\nscript:alert(1)", " https://example.com", "https://exa mple.com", "https:\\\\example.com", "https://example.com/‮",
    "https://exam​ple.com/", "", "example.com", "//example.com", `https://example.com/${"a".repeat(2100)}`,
  ])("blocks %j", (url) => expect(checkUrl(url).ok).toBe(false));
});

describe("isPublicAddress", () => {
  it("decodes NAT64 rather than trusting or refusing it outright", () => {
    expect(isPublicAddress("64:ff9b::808:808")).toBe(true);
    expect(isPublicAddress("64:ff9b::a00:1")).toBe(false);
    expect(isPublicAddress("64:ff9b::")).toBe(false);
  });
  it.each(["", "nope", "fe80::1%eth0", "172.15.255.255x"])("refuses %j", (a) => expect(isPublicAddress(a)).toBe(false));
  it.each(["172.15.255.255", "172.32.0.0", "100.63.255.255", "192.167.1.1"])("allows %s, just outside a private range", (a) =>
    expect(isPublicAddress(a)).toBe(true));
});

describe("checkDestination", () => {
  const url = "https://rebind.example.com/";
  it("allows a name that resolves publicly", async () => expect((await checkDestination(url, publicDns)).ok).toBe(true));
  it.each([[["127.0.0.1"]], [["93.184.216.34", "10.0.0.1"]], [["::1"]], [["::ffff:10.0.0.1"]], [["not-an-ip"]], [[]]])(
    "blocks a name resolving to %j", async (addresses) =>
      expect((await checkDestination(url, async () => addresses)).ok).toBe(false));
  it("fails closed when the lookup fails", async () =>
    expect((await checkDestination(url, async () => { throw new Error("ENOTFOUND"); })).ok).toBe(false));
  it("does not look up an address that is already refused", async () => {
    let looked = false;
    await checkDestination("http://localhost/", async () => { looked = true; return ["8.8.8.8"]; });
    expect(looked).toBe(false);
  });
});

describe("registry", () => {
  it("offers exactly the nine tools, each refusing unknown properties", () => {
    expect([...TOOL_NAMES].sort()).toEqual([
      "click", "extract_links", "extract_text", "navigate", "read_page", "scroll", "search", "take_screenshot", "type",
    ]);
    for (const definition of TOOL_DEFINITIONS) {
      expect(definition.function.parameters).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it.each([
    ["navigate", { url: "https://example.com" }, "Open https://example.com/"],
    ["search", { query: "weather in Chennai" }, "Search for “weather in Chennai”"],
    ["click", { ref: "e12" }, "Click element e12"],
    ["type", { ref: "e3", text: "hello", submit: true }, "Type 5 characters into e3 and submit"],
    ["scroll", { direction: "down", amount: 3 }, "Scroll down 3 screens"],
    ["read_page", {}, "Read the page"],
    ["read_page", "", "Read the page"],
    ["extract_links", { limit: 10 }, "Collect the page's links"],
    ["extract_text", { ref: "e1" }, "Get the text of e1"],
    ["take_screenshot", { full_page: true }, "Take a full-page screenshot"],
  ])("accepts %s %j", async (name, args, summary) =>
    expect(await check(name, args)).toMatchObject({ ok: true, name, summary }));

  it.each([
    ["constructor", {}], ["__proto__", {}], ["toString", {}], ["", {}], ["Navigate", { url: "https://example.com" }], ["run_js", {}],
    ["navigate", {}], ["navigate", { url: 5 }], ["navigate", { url: "http://localhost:3001/" }], ["navigate", { url: "javascript:alert(1)" }],
    ["navigate", { url: "https://example.com", extra: 1 }],
    ["search", { query: "   " }], ["search", { query: "a\u0000b" }], ["search", { query: "x".repeat(301) }],
    ["click", { ref: "#login" }], ["click", { ref: "e12; drop" }], ["click", { ref: "e12\n" }], ["click", { ref: "e12", x: 1 }],
    ["type", { ref: "e1", text: "" }], ["type", { ref: "e1", text: "a\u001b[2J" }], ["type", { ref: "e1", text: "x".repeat(5001) }],
    ["scroll", { direction: "left" }], ["scroll", { direction: "up", amount: 0 }], ["scroll", { direction: "up", amount: 1.5 }],
    ["scroll", { direction: "up", amount: "3" }], ["read_page", { a: 1 }], ["read_page", []], ["read_page", "null"],
    ["extract_links", { limit: 1000 }], ["take_screenshot", { full_page: "yes" }],
    ["navigate", "{not json"], ["search", `{"query":"${"x".repeat(17000)}"}`],
  ])("refuses %s %j", async (name, args) => expect((await check(name, args)).ok).toBe(false));

  it("never shows typed text", async () =>
    expect(JSON.stringify(await check("type", { ref: "e1", text: "my secret" }).then((c) => c.ok && c.summary))).not.toContain("secret"));

  it("removes direction and control characters from display text", () =>
    expect(displayText("a‮b\u0000\nc")).toBe("ab c"));
});
