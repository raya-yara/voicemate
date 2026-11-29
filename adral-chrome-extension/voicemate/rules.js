// Network rules for the tabs VoiceMate works in, enforced by Chrome itself before a request leaves.
// They apply to those tabs (and to pop-ups they open), never to the user's own browsing.

const FIRST = 910_000;
const LAST = FIRST + 99;
const ALL = ["main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object", "xmlhttprequest", "ping", "media", "websocket", "other"];
const CHANGES = ["post", "put", "patch", "delete"];

// Addresses that only mean something on this computer or network. DNS isn't visible here: the server
// resolves each site before it is opened.
const DOMAINS = [
  "localhost", "local", "localdomain", "internal", "intranet", "lan", "home", "corp", "private", "test", "invalid", "home.arpa",
];
// Chrome compiles each pattern into a small budget, so these are kept simple.
const PATTERNS = [
  "^[a-z]+://(0|10|127)\\.[0-9.]+([:/]|$)",
  "^[a-z]+://(192\\.168|169\\.254)\\.[0-9.]+([:/]|$)",
  "^[a-z]+://172\\.(1[6-9]|2[0-9]|3[01])\\.[0-9.]+([:/]|$)",
  "^[a-z]+://100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.[0-9.]+([:/]|$)",
  "^[a-z]+://\\[(::|f[cd]|fe[89ab]|ff|64:ff9b)",
  "^[a-z]+://[a-z0-9_-]+([:/]|$)",
];

export function isPrivateUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  // Matched without any user name, which Chrome also leaves out of what its rules see.
  return DOMAINS.some((d) => host === d || host.endsWith("." + d)) || PATTERNS.some((p) => new RegExp(p, "i").test(parsed.protocol + "//" + parsed.host + "/"));
}

/** `tabs`: ids VoiceMate works in. `open`: those where an approved action is under way. `sites`: hosts they show. */
export async function applyRules({ tabs, open, sites }) {
  const old = (await chrome.declarativeNetRequest.getSessionRules()).filter((r) => r.id >= FIRST && r.id <= LAST).map((r) => r.id);
  const addRules = [];
  const add = (condition) => addRules.push({ id: FIRST + addRules.length, priority: 100, action: { type: "block" }, condition });
  if (tabs.length) {
    add({ tabIds: tabs, requestDomains: DOMAINS, resourceTypes: ALL });
    for (const regexFilter of PATTERNS) add({ tabIds: tabs, regexFilter, isUrlFilterCaseSensitive: false, resourceTypes: ALL });
    const closed = tabs.filter((id) => !open.includes(id));
    if (closed.length) add({ tabIds: closed, requestMethods: CHANGES, resourceTypes: ["main_frame", "sub_frame"] });
    // A form can also be sent into a tab that doesn't exist yet. Every tab that does is left alone,
    // except one that a tab of VoiceMate's has just opened.
    if (!open.length && sites.length) {
      const existing = (await chrome.tabs.query({})).filter((t) => t.id !== undefined && !tabs.includes(t.openerTabId)).map((t) => t.id);
      add({ excludedTabIds: existing, initiatorDomains: sites, requestMethods: CHANGES, resourceTypes: ["main_frame"] });
    }
  }
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: old, addRules });
}
