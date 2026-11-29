// Settings and sign-in.
//
// The extension has no login of its own: it adopts the session of an adral.ai tab, reading the
// same `authToken` the web app keeps in localStorage (exactly what the desktop app does with its
// Home tab, apps/desktop/main.mjs readAuthToken). Signing out on adral.ai revokes that token
// server-side, so the extension signs out with it; "Sign out" here only forgets the token and
// leaves the site signed in.

import { normalizeSettings } from "./trading.js";

export const DEFAULT_BASE_URL = "https://adral.ai";

/** Origin only ("https://adral.ai"), or null for anything that isn't http(s). */
export function normalizeBaseUrl(value) {
  try {
    const url = new URL(String(value ?? "").trim());
    return /^https?:$/.test(url.protocol) ? url.origin : null;
  } catch {
    return null;
  }
}

/** Session tokens are "<account>:<secret>". */
export const isSessionToken = (value) => typeof value === "string" && /^[^:\s]+:\S+$/.test(value);

export async function loadSettings() {
  const stored = await chrome.storage.local.get(["baseUrl", "token", "model", "devTools", "bridgeEnabled", "trading"]);
  return {
    baseUrl: normalizeBaseUrl(stored.baseUrl) ?? DEFAULT_BASE_URL,
    token: isSessionToken(stored.token) ? stored.token : null,
    model: typeof stored.model === "string" ? stored.model : null,
    devTools: stored.devTools === true,
    bridgeEnabled: stored.bridgeEnabled === true,
    // Off unless the user set it; normalizeSettings fills in the rest (lib/trading.js).
    trading: normalizeSettings(stored.trading),
  };
}

export const saveSettings = (patch) => chrome.storage.local.set(patch);

// Injected into an Adral tab; must be self-contained.
function readSiteToken() {
  try {
    return localStorage.getItem("authToken");
  } catch {
    return null;
  }
}

/**
 * The session of the first open tab on `baseUrl`'s origin.
 * Resolves { found: false } when no such tab is open, else { found: true, token } where token is
 * null if that tab is signed out.
 */
export async function readSessionFromTabs(baseUrl) {
  const tabs = (await chrome.tabs.query({})).filter((tab) => {
    try {
      return new URL(tab.url).origin === baseUrl;
    } catch {
      return false;
    }
  });
  let found = false;
  for (const tab of tabs) {
    try {
      const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readSiteToken });
      found = true;
      if (isSessionToken(result?.result)) return { found, token: result.result };
    } catch {
      // Discarded or still-loading tabs can't be scripted; try the next one.
    }
  }
  return { found, token: null };
}

/** The deployment's model catalog, under Adral names. Throws { status: 401 } on a dead session. */
export async function fetchModels({ baseUrl, token }) {
  const response = await fetch(`${baseUrl}/api/code/v1/models`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const error = new Error(`Adral returned ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  const body = await response.json();
  return (body.data ?? []).map((model) => ({ id: model.id, name: model.name ?? model.id }));
}
