// Browser automation engine: the tool handlers and Chrome DevTools Protocol plumbing, forked from
// Open Claude in Chrome's extension/background.js at aa9c880 (MIT; see LICENSE and UPSTREAM.md).
// Changes from upstream are marked "Adral:".
//
// Adral: upstream drove one global "MCP" tab group for a single Claude Code session. Here several
// agents act at once (side-panel tasks, scheduled tasks, local MCP clients), so each gets a
// Session that owns its tab group. Debugger attachments and console/network buffers stay shared
// per tab, as upstream had them.

import { keySpecForChar, parseKeySequence } from "../lib/keys.js";
import {
  formatRef, isSkippableFrameUrl, matchIframeOffset, parseRef, rewriteRefsInTree,
} from "../lib/frame-refs.js";

// --- State (shared by all sessions) ---
const attachedTabs = new Map(); // tabId -> { enabledDomains: Set }
const consoleMessages = new Map(); // tabId -> [{level, text, timestamp, url}]
const networkRequests = new Map(); // tabId -> Map(requestId -> {url, method, status, type, timestamp})
const screenshotStore = new Map(); // imageId -> base64
const sessions = new Set(); // Adral: live sessions, so a tab stays attached while any of them uses it
const attaching = new Map(); // Adral: tabId -> in-flight attach, shared by concurrent callers

// --- CDP helpers ---
// Chrome (and Chromium generally) throttle a non-visible tab: its compositor
// stops committing frames, so Input.dispatchMouseEvent to it stalls ~5s. We
// make a tab the active/selected tab of its window ONLY when it is created —
// that is the moment the tab we are about to drive must be foreground. We do
// NOT re-activate on every action, and we NEVER focus/raise the window (that
// would steal OS focus, which is disruptive when the browser is shared). If a
// tab is later backgrounded (e.g. the user selects another tab), its input
// pays the throttle cost until it is foreground again — an accepted tradeoff.
async function activateTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) await chrome.tabs.update(tabId, { active: true });
  } catch (e) {
    console.warn("activateTab:", e.message);
  }
}

// Adral: Adral runs consecutive read-only tools concurrently, so two calls can reach an unattached
// tab at once; upstream's check-then-attach made the second fail with "Another debugger is already
// attached". Concurrent callers now share one attach.
function ensureAttached(tabId) {
  if (attachedTabs.has(tabId)) return Promise.resolve();
  if (!attaching.has(tabId)) {
    attaching.set(tabId, attach(tabId).finally(() => attaching.delete(tabId)));
  }
  return attaching.get(tabId);
}

async function attach(tabId) {
  await chrome.debugger.attach({ tabId }, "1.3");
  // Adral: Page events carry javascript dialogs. An unanswered alert()/confirm() blocks the page,
  // so every later command on the tab stalls and the dialog sits in the user's face.
  chrome.debugger.sendCommand({ tabId }, "Page.enable", {}).catch(() => {});
  attachedTabs.set(tabId, { enabledDomains: new Set() });
  // Force devicePixelRatio to 1 so screenshots match CSS coordinate space.
  // Without this, Retina displays produce 2x screenshots and all coordinates are wrong.
  // Adral: upstream also forced the layout size to the whole window's; with the side panel open
  // that is wider than the tab, pushing the page off-screen. 0 keeps the tab's own size.
  await chrome.debugger.sendCommand({ tabId }, "Emulation.setDeviceMetricsOverride", {
    width: 0,
    height: 0,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

async function ensureDomain(tabId, domain) {
  const state = attachedTabs.get(tabId);
  if (!state) throw new Error("Not attached to tab");
  if (state.enabledDomains.has(domain)) return;
  state.enabledDomains.add(domain); // Adral: claim it first so a concurrent call doesn't enable twice
  try {
    await chrome.debugger.sendCommand({ tabId }, `${domain}.enable`, {});
  } catch (e) {
    state.enabledDomains.delete(domain);
    throw e;
  }
}

// A single CDP command must never hang a tool call to the 60s MCP timeout.
// On a heavy page mid-reflow, Page.captureScreenshot (and other commands) can
// block indefinitely; bound every command so a stuck one fails fast and
// surfaces as a tool error the agent can react to, instead of a silent stall.
const CDP_TIMEOUT_MS = 20000;
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function cdp(tabId, method, params = {}) {
  await ensureAttached(tabId);
  return withTimeout(
    chrome.debugger.sendCommand({ tabId }, method, params),
    CDP_TIMEOUT_MS,
    `CDP ${method}`
  );
}

// Adral: a link with target="_blank" makes a tab outside the group, which the agent then can't
// use. Adopt it into the group of whichever session opened it, and say so.
chrome.tabs.onCreated.addListener(async (tab) => {
  if (tab.openerTabId == null) return;
  for (const session of sessions) {
    if (!session.touched.has(tab.openerTabId)) continue;
    await session.addTab(tab.id, { opened: true }).catch(() => {});
    session.notes.push(`The page opened a new tab [${tab.id}] ${tab.pendingUrl || tab.url || ""} ` +
      "in your tab group.");
    break;
  }
});

// Clean up when tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const session of sessions) session.forget(tabId);
  if (attachedTabs.has(tabId)) {
    try { chrome.debugger.detach({ tabId }); } catch {}
    attachedTabs.delete(tabId);
  }
  consoleMessages.delete(tabId);
  networkRequests.delete(tabId);
});

// Handle user dismissing debugger bar
chrome.debugger.onDetach.addListener((source, reason) => {
  attachedTabs.delete(source.tabId);
  // Adral: cancelling Chrome's "started debugging" bar is the user taking the browser back.
  if (reason === "canceled_by_user") {
    for (const session of sessions) if (session.touched.has(source.tabId)) session.canceled = true;
  }
});

// --- CDP event listeners for console and network ---
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;

  if (method === "Console.messageAdded" && params.message) {
    const msgs = consoleMessages.get(tabId) || [];
    msgs.push({
      level: params.message.level,
      text: params.message.text,
      url: params.message.url || "",
      timestamp: Date.now(),
    });
    // Keep last 1000
    if (msgs.length > 1000) msgs.splice(0, msgs.length - 1000);
    consoleMessages.set(tabId, msgs);
  }

  if (method === "Runtime.consoleAPICalled" && params.args) {
    const msgs = consoleMessages.get(tabId) || [];
    const text = params.args.map((a) => a.value ?? a.description ?? "").join(" ");
    msgs.push({
      level: params.type || "log",
      text,
      url: params.stackTrace?.callFrames?.[0]?.url || "",
      timestamp: Date.now(),
    });
    if (msgs.length > 1000) msgs.splice(0, msgs.length - 1000);
    consoleMessages.set(tabId, msgs);
  }

  // Adral: answer javascript dialogs. An alert is informational, so accept it; a page leaving
  // (beforeunload) is what the agent asked for; a confirm or prompt decides something on the
  // user's behalf, so dismiss it and let the model ask the user rather than deciding silently.
  if (method === "Page.javascriptDialogOpening") {
    const kind = params.type;
    const accept = kind === "alert" || kind === "beforeunload";
    chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept }).catch(() => {});
    for (const session of sessions) {
      if (!session.touched.has(tabId)) continue;
      session.notes.push(`The page opened a ${kind} dialog saying ${JSON.stringify(params.message)}, ` +
        (accept ? "which was accepted." : "which was dismissed — ask the user before confirming it."));
    }
  }

  // Adral: an uncaught error is the first thing you want when debugging, and upstream recorded
  // only console.* calls. Runtime is already enabled whenever the console is read.
  if (method === "Runtime.exceptionThrown" && params.exceptionDetails) {
    const details = params.exceptionDetails;
    const frame = details.stackTrace?.callFrames?.[0];
    const msgs = consoleMessages.get(tabId) || [];
    msgs.push({
      level: "error",
      text: details.exception?.description ?? details.text ?? "Uncaught error",
      url: frame?.url ? `${frame.url}:${frame.lineNumber + 1}` : details.url || "",
      timestamp: Date.now(),
    });
    if (msgs.length > 1000) msgs.splice(0, msgs.length - 1000);
    consoleMessages.set(tabId, msgs);
  }

  // Adral: upstream appended one entry per event, so every request showed up twice (once
  // pending, once with a status and a guessed method). Keyed by requestId, it's one row each.
  if (method === "Network.requestWillBeSent" && params.request) {
    const reqs = networkRequests.get(tabId) || new Map();
    reqs.set(params.requestId, {
      url: params.request.url,
      method: params.request.method,
      status: 0,
      type: params.type || "Other",
      timestamp: Date.now(),
    });
    if (reqs.size > 1000) reqs.delete(reqs.keys().next().value);
    networkRequests.set(tabId, reqs);
  }

  if (method === "Network.responseReceived" && params.response) {
    const request = networkRequests.get(tabId)?.get(params.requestId);
    if (request) {
      request.status = params.response.status;
      request.statusText = params.response.statusText;
      request.mimeType = params.response.mimeType;
    }
  }

  if (method === "Network.loadingFailed") {
    const request = networkRequests.get(tabId)?.get(params.requestId);
    if (request) request.error = params.canceled ? "canceled" : params.errorText;
  }
});

function parseModifierString(modStr) {
  if (!modStr) return 0;
  let modifiers = 0;
  const parts = modStr.split("+").map((p) => p.trim().toLowerCase());
  for (const part of parts) {
    if (part === "ctrl" || part === "control") modifiers |= 2;
    else if (part === "alt") modifiers |= 1;
    else if (part === "shift") modifiers |= 8;
    else if (part === "meta" || part === "cmd" || part === "command" || part === "win" || part === "windows") modifiers |= 4;
  }
  return modifiers;
}

// --- Content script communication (Adral: all frames, including legacy iframes) ---

async function listContentFrames(tabId) {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    if (!frames?.length) return [{ frameId: 0, parentFrameId: -1, url: "" }];
    return frames.filter((f) => !f.errorOccurred);
  } catch {
    return [{ frameId: 0, parentFrameId: -1, url: "" }];
  }
}

async function ensureContentScripts(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["engine/content.js"],
    });
  } catch {
    // Restricted URLs (chrome://, Web Store, etc.) reject injection; callers handle empty replies.
  }
}

async function sendToFrame(tabId, frameId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId });
  } catch {
    await ensureContentScripts(tabId);
    try {
      return await chrome.tabs.sendMessage(tabId, message, { frameId });
    } catch {
      return null;
    }
  }
}

async function getChildFrameOffsetInParent(tabId, parentFrameId, childFrameId, frames) {
  const child = frames.find((f) => f.frameId === childFrameId);
  if (!child) return { x: 0, y: 0 };
  const siblings = frames.filter((f) => f.parentFrameId === child.parentFrameId);
  const siblingIndex = Math.max(0, siblings.findIndex((f) => f.frameId === childFrameId));
  const resp = await sendToFrame(tabId, parentFrameId, { type: "getIframeOffsets" });
  return matchIframeOffset(resp?.result || [], child.url, siblingIndex);
}

/** Sum iframe offsets from a frame up to the top-level viewport. */
async function getFrameViewportOffset(tabId, frameId) {
  if (!frameId) return { x: 0, y: 0 };
  const frames = await listContentFrames(tabId);
  const byId = new Map(frames.map((f) => [f.frameId, f]));
  const chain = [];
  let id = frameId;
  while (id && id !== -1 && byId.has(id)) {
    const frame = byId.get(id);
    if (frame.parentFrameId === -1) break;
    chain.push(id);
    id = frame.parentFrameId;
  }
  let x = 0;
  let y = 0;
  for (let i = chain.length - 1; i >= 0; i--) {
    const childId = chain[i];
    const parentId = byId.get(childId)?.parentFrameId ?? 0;
    const offset = await getChildFrameOffsetInParent(tabId, parentId, childId, frames);
    x += offset.x || 0;
    y += offset.y || 0;
  }
  return { x, y };
}

async function toTopCoordinates(tabId, frameId, point) {
  if (!point) return null;
  if (point.topRelative || !frameId) {
    return { x: point.x, y: point.y, label: point.label, covered: point.covered };
  }
  const offset = await getFrameViewportOffset(tabId, frameId);
  return {
    x: Math.round(point.x + offset.x),
    y: Math.round(point.y + offset.y),
    label: point.label,
    covered: point.covered,
  };
}

// --- Resolve ref to coordinates ---
// Adral: also returns what the element is (role and name) so results can say what was clicked.
const coveredNote = (covered) => (covered
  ? `. Note: ${covered} is on top at that point, so the click may have gone to it instead`
  : "");

async function resolveRefToCoordinates(tabId, ref) {
  const { frameId, localRef } = parseRef(ref);
  const resp = await sendToFrame(tabId, frameId, { type: "getRefCoordinates", ref: localRef });
  if (!resp?.result) return null;
  const top = await toTopCoordinates(tabId, frameId, resp.result);
  if (!top) return null;
  return [top.x, top.y, top.label, top.covered];
}

async function isSecretFieldOnTab(tabId, ref) {
  if (ref) {
    const { frameId, localRef } = parseRef(ref);
    return !!(await sendToFrame(tabId, frameId, { type: "isSecretField", ref: localRef }))?.result;
  }
  const frames = await listContentFrames(tabId);
  for (const frame of frames) {
    if ((await sendToFrame(tabId, frame.frameId, { type: "isSecretField" }))?.result) return true;
  }
  return false;
}


// --- Screenshot helper ---
async function takeScreenshot(tabId, clip) {
  await ensureAttached(tabId);

  // With deviceScaleFactor: 1 set in ensureAttached, screenshots are captured
  // at CSS pixel dimensions (e.g., 1080x746), matching the coordinate space
  // used by Input.dispatchMouseEvent. No scaling tricks needed.
  const result = await cdp(tabId, "Page.captureScreenshot", {
    format: "jpeg",
    quality: 55,
    optimizeForSpeed: true,
    captureBeyondViewport: false,
    ...(clip ? { clip } : {}),
  });
  let base64 = result.data;

  // If still too large (>500KB base64 ≈ ~375KB binary), reduce quality further
  if (base64.length > 500000) {
    const smaller = await cdp(tabId, "Page.captureScreenshot", {
      format: "jpeg",
      quality: 30,
      optimizeForSpeed: true,
      captureBeyondViewport: false,
      ...(clip ? { clip } : {}),
    });
    base64 = smaller.data;
  }

  const imageId = `screenshot_${Date.now()}`;
  screenshotStore.set(imageId, base64);
  // Keep only last 10 screenshots (less memory pressure)
  const keys = Array.from(screenshotStore.keys());
  while (keys.length > 10) {
    screenshotStore.delete(keys.shift());
  }

  return { base64, imageId };
}

// --- Mouse helpers ---
// Brave withholds the debugger ack for synthesized mouse events (a constant
// ~5s flush for move/press/release; mouseWheel is never acked at all) while
// applying the event itself immediately. Chrome acks instantly. Move/press/
// release MUST be dispatched serially with each ack awaited (correctness over
// speed); ONLY mouseWheel may use a bounded race, because its effect is
// verified to apply without the ack and nothing depends on it inside the same
// action. Chrome acks everything instantly, so the awaits cost nothing there.
const INPUT_ACK_WAIT_MS = 250;

async function sendMouseEvent(tabId, params, { awaitAck = true } = {}) {
  await ensureAttached(tabId);
  const send = withTimeout(
    chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", params),
    CDP_TIMEOUT_MS,
    "CDP Input.dispatchMouseEvent",
  );
  if (awaitAck) {
    await send;
    return;
  }
  await Promise.race([
    send.catch((e) => console.warn("Input.dispatchMouseEvent late ack/failure:", e.message)),
    sleep(INPUT_ACK_WAIT_MS),
  ]);
}

async function dispatchMouse(tabId, type, x, y, opts = {}) {
  await sendMouseEvent(tabId, {
    type,
    x,
    y,
    button: opts.button || "left",
    clickCount: opts.clickCount || 1,
    modifiers: opts.modifiers || 0,
  });
}

// Adral: a click can open a tab or a dialog, and the browser tells us just after the event is
// dispatched; pause briefly so the result can mention it (and so the page can react).
const CLICK_SETTLE_MS = 150;

async function mouseClick(tabId, x, y, opts = {}) {
  const button = opts.button || "left";
  const clickCount = opts.clickCount || 1;
  const modifiers = opts.modifiers || 0;

  await dispatchMouse(tabId, "mouseMoved", x, y, { modifiers });
  await sleep(50);
  await dispatchMouse(tabId, "mousePressed", x, y, { button, clickCount, modifiers });
  await sleep(50);
  await dispatchMouse(tabId, "mouseReleased", x, y, { button, clickCount, modifiers });
  await sleep(CLICK_SETTLE_MS);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const text = (message) => ({ content: [{ type: "text", text: message }] });
const IS_MAC = /Mac/i.test(globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform ?? "");

/** Adral: what an agent session refuses, as an error result the model (and the user) can see. */
const refused = (message) => ({ ...text(message), isError: true });
const REFUSED_SECRET = refused(
  "That's a password or payment field. VoiceMate never types secrets; ask the user to fill it in themselves.");

// --- Tool handlers ---
// Adral: each handler takes the calling Session (`s`) and uses its tab group where upstream used
// the global one.
const toolHandlers = {
  async tabs_context_mcp(args, s) {
    await s.ensureTabGroup(args.createIfEmpty);
    const tabs = await s.tabs();
    if (tabs.length === 0) {
      return text("No tab group exists yet. Use createIfEmpty: true to create one.");
    }
    return s.formatTabContext(tabs);
  },

  async tabs_create_mcp(args, s) {
    await s.ensureTabGroup(true);
    // Adral: create the tab in the group's own window rather than creating it wherever focus is
    // and letting chrome.tabs.group() move it.
    const windowId = await s.windowId();
    const tab = await chrome.tabs.create({ active: true, ...(windowId != null ? { windowId } : {}) });
    await s.addTab(tab.id, { opened: true });
    // Foreground the freshly created tab (grouping can drop it into another
    // window). This is the ONLY place we activate a tab — no per-action
    // re-activation, no window focus-stealing.
    await activateTab(tab.id);
    const result = s.formatTabContext(await s.tabs());
    result.content[0].text = `Created new tab. Tab ID: ${tab.id}\n\n` + result.content[0].text;
    return result;
  },

  async tabs_close_mcp(args, s) {
    // Accept either a single tabId (most common) or a tabIds array for
    // batch close. Validate every id is actually in the group
    // so we never close the user's other tabs.
    const requested = Array.isArray(args?.tabIds)
      ? args.tabIds
      : args?.tabId !== undefined
        ? [args.tabId]
        : [];
    if (requested.length === 0) {
      return text("No tabId provided. Pass `tabId: <number>` or `tabIds: [<number>, ...]`.");
    }
    const inGroup = [];
    const skipped = [];
    for (const id of requested) {
      const idNum = typeof id === "string" ? Number(id) : id;
      // Adral: agent sessions only close tabs they opened; the user's own tabs stay put.
      if ((await s.isInGroup(idNum)) && (!s.agent || s.opened.has(idNum))) inGroup.push(idNum);
      else skipped.push(idNum);
    }
    if (inGroup.length === 0) {
      return text(`None of the requested tabs can be closed from your group. Requested: [${requested.join(", ")}]. Use tabs_context_mcp to see what is in the group.`);
    }
    // chrome.tabs.remove force-closes — no beforeunload prompt. Detach any
    // CDP debuggers proactively so the onRemoved handler doesn't race.
    for (const id of inGroup) {
      if (attachedTabs.has(id)) {
        try { await chrome.debugger.detach({ tabId: id }); } catch {}
        attachedTabs.delete(id);
      }
    }
    await chrome.tabs.remove(inGroup);
    for (const id of inGroup) s.forget(id);

    const tabs = await s.tabs();
    const closed = `Closed ${inGroup.length} tab(s): [${inGroup.join(", ")}]` +
      (skipped.length ? `. Skipped (not closable from your group): [${skipped.join(", ")}]` : "");
    if (tabs.length === 0) {
      s.groupId = null;
      return text(`${closed}. The tab group is now empty. Use tabs_context_mcp({ createIfEmpty: true }) to start a new group.`);
    }
    const result = s.formatTabContext(tabs);
    result.content[0].text = `${closed}.\n\n` + result.content[0].text;
    return result;
  },

  async navigate(args, s) {
    const { url, tabId } = args;
    if (!(await s.isInGroup(tabId))) return s.notInGroup(tabId);

    if (url === "back") {
      await chrome.tabs.goBack(tabId);
    } else if (url === "forward") {
      await chrome.tabs.goForward(tabId);
    } else {
      let targetUrl = url;
      // Strip any malformed protocol prefix before normalizing
      if (!targetUrl.match(/^https?:\/\//i) && !targetUrl.startsWith("about:") && !targetUrl.startsWith("chrome:") && !targetUrl.startsWith("brave:")) {
        // Remove any partial/broken protocol prefix (e.g., "hps://", "http:/", "ht://")
        targetUrl = targetUrl.replace(/^[a-z]{1,5}:\/+/i, "");
        targetUrl = "https://" + targetUrl;
      }
      if (!URL.canParse(targetUrl)) { // Validate URL before passing to Chrome
        return text(`Invalid URL: "${url}". Could not parse as a valid URL.`);
      }
      // Adral: an agent session browses the web, not browser settings pages.
      if (s.agent && !/^(https?:\/\/|about:blank$)/i.test(targetUrl)) {
        return refused(`VoiceMate only opens web pages (http or https), not "${targetUrl}".`);
      }
      await chrome.tabs.update(tabId, { url: targetUrl });
    }

    // Wait for page load — short timeout to avoid service worker idle kill
    // If the page takes longer, the caller can use screenshot/wait to check
    await new Promise((resolve) => {
      const listener = (updatedTabId, info) => {
        if (updatedTabId === tabId && info.status === "complete") {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
      // 10s max — enough for most pages, avoids service worker timeout
      setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }, 10000);
    });

    const tab = await chrome.tabs.get(tabId);
    const tabs = await s.tabs();
    const loading = tab.status !== "complete" ? " (still loading)" : "";
    return text(`Navigated to ${tab.url}${loading}.\n## Pages\n` +
      tabs.map((t, i) => `${i + 1}: ${t.url}${t.id === tabId ? " [selected]" : ""}`).join("\n"));
  },

  async computer(args, s) {
    const { action, tabId } = args;
    if (!(await s.isInGroup(tabId))) return s.notInGroup(tabId);

    let coordinate = args.coordinate;
    let target = "at";
    let covered = null; // Adral: something on top of the target (banner, modal)
    // Resolve ref to coordinates if provided
    if (args.ref && !coordinate) {
      const coords = await resolveRefToCoordinates(tabId, args.ref);
      if (!coords) return text(`Could not resolve ref "${args.ref}" to coordinates.`);
      coordinate = coords.slice(0, 2);
      if (coords[2]) target = `${coords[2]} at`;
      covered = coords[3] ?? null;
    }

    const modifiers = parseModifierString(args.modifiers);

    switch (action) {
      case "screenshot": {
        const { base64, imageId } = await takeScreenshot(tabId);
        // Get viewport dimensions for the response message
        let dims = "";
        try {
          const vp = await cdp(tabId, "Runtime.evaluate", {
            expression: "window.innerWidth + 'x' + window.innerHeight",
          });
          if (vp?.result?.value) dims = vp.result.value;
        } catch {}
        return {
          content: [
            { type: "text", text: `Successfully captured screenshot (${dims}, jpeg) - ID: ${imageId}` },
            { type: "image", data: base64, mimeType: "image/jpeg" },
          ],
        };
      }

      case "left_click": {
        if (!coordinate) return text("coordinate is required for left_click");
        await mouseClick(tabId, coordinate[0], coordinate[1], { modifiers });
        return text(`Clicked ${target} (${coordinate[0]}, ${coordinate[1]})${coveredNote(covered)}`);
      }

      case "right_click": {
        if (!coordinate) return text("coordinate is required for right_click");
        await mouseClick(tabId, coordinate[0], coordinate[1], { button: "right", modifiers });
        return text(`Right-clicked ${target} (${coordinate[0]}, ${coordinate[1]})`);
      }

      case "double_click": {
        if (!coordinate) return text("coordinate is required for double_click");
        await mouseClick(tabId, coordinate[0], coordinate[1], { clickCount: 2, modifiers });
        return text(`Double-clicked ${target} (${coordinate[0]}, ${coordinate[1]})`);
      }

      case "triple_click": {
        if (!coordinate) return text("coordinate is required for triple_click");
        await mouseClick(tabId, coordinate[0], coordinate[1], { clickCount: 3, modifiers });
        return text(`Triple-clicked ${target} (${coordinate[0]}, ${coordinate[1]})`);
      }

      case "hover": {
        if (!coordinate) return text("coordinate is required for hover");
        await dispatchMouse(tabId, "mouseMoved", coordinate[0], coordinate[1], { modifiers });
        await sleep(200);
        return text(`Hovered ${target} (${coordinate[0]}, ${coordinate[1]})`);
      }

      case "type": {
        if (!args.text) return text("text is required for type action");
        // Adral: agent sessions never type into password or payment fields.
        if (s.agent && (await isSecretFieldOnTab(tabId))) return REFUSED_SECRET;
        await ensureAttached(tabId);
        // Type character by character for better compatibility.
        // Adral: as real key events where the character allows. Upstream used Input.insertText,
        // which fires only beforeinput/input, so a typeahead or shortcut handler listening for
        // keydown/keyup (as plenty of search boxes do) never reacted to the agent's typing.
        for (const char of args.text) {
          const spec = keySpecForChar(char);
          if (spec) {
            const base = {
              key: spec.key, code: spec.code,
              windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode,
            };
            await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyDown", text: spec.text, unmodifiedText: spec.text });
            await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
          } else {
            await cdp(tabId, "Input.insertText", { text: char });
          }
          await sleep(10);
        }
        return text(`Typed "${args.text.substring(0, 50)}${args.text.length > 50 ? "..." : ""}"`);
      }

      case "key": {
        if (!args.text) return text("text is required for key action");
        await ensureAttached(tabId);
        const repeat = Math.min(args.repeat || 1, 100);
        // Adral: upstream sent the key's first letter as its key code and no text, so "Enter"
        // arrived as "E" and never submitted a form. lib/keys.js gives real codes, text, and the
        // editing commands (select all, copy, paste) that synthetic chords need.
        let specs;
        try {
          specs = parseKeySequence(args.text, IS_MAC);
        } catch (e) {
          return text(e.message);
        }
        for (let r = 0; r < repeat; r++) {
          for (const spec of specs) {
            const base = {
              key: spec.key, code: spec.code, modifiers: spec.modifiers,
              windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode,
            };
            await cdp(tabId, "Input.dispatchKeyEvent", {
              ...base,
              type: spec.text ? "keyDown" : "rawKeyDown",
              ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
              ...(spec.commands ? { commands: spec.commands } : {}),
            });
            await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
            await sleep(30);
          }
        }
        return text(`Pressed ${repeat} key${repeat > 1 ? "s" : ""}: ${args.text}`);
      }

      case "scroll": {
        if (!coordinate) return text("coordinate is required for scroll");
        const dir = args.scroll_direction || "down";
        const amount = Math.min(args.scroll_amount || 3, 10);
        const deltaX = dir === "left" ? -amount * 100 : dir === "right" ? amount * 100 : 0;
        const deltaY = dir === "up" ? -amount * 100 : dir === "down" ? amount * 100 : 0;
        await sendMouseEvent(tabId, {
          type: "mouseWheel",
          x: coordinate[0],
          y: coordinate[1],
          deltaX,
          deltaY,
          modifiers,
        }, { awaitAck: false });
        await sleep(300);
        // The scroll already happened; the confirmation screenshot is best-effort.
        // On a heavy page still re-rendering after the scroll, the capture can
        // block, so bound it and degrade to a text-only result rather than
        // stalling the whole scroll (and the agent's retries) to the 60s cap.
        const scrollContent = [
          { type: "text", text: `Scrolled ${dir} by ${amount} ticks at (${coordinate[0]}, ${coordinate[1]})` },
        ];
        try {
          const { base64 } = await withTimeout(takeScreenshot(tabId), 6000, "scroll screenshot");
          scrollContent.push({ type: "image", data: base64, mimeType: "image/jpeg" });
        } catch (e) {
          scrollContent[0].text += ` (post-scroll screenshot unavailable: ${e.message}; take a screenshot to see the result)`;
        }
        return { content: scrollContent };
      }

      case "scroll_to": {
        if (!coordinate && !args.ref) return text("coordinate or ref is required for scroll_to");
        // Adral: resolving the ref above already scrolled it into view (content.js); only a
        // bare coordinate still means "scroll the window there".
        if (!args.ref) {
          await cdp(tabId, "Runtime.evaluate", {
            expression: `window.scrollTo(${Number(coordinate[0])}, ${Number(coordinate[1])})`,
          });
        }
        await sleep(300);
        return text("Scrolled to target");
      }

      case "wait": {
        const duration = Math.min(args.duration || 1, 30);
        await sleep(duration * 1000);
        return text(`Waited for ${duration} second${duration !== 1 ? "s" : ""}`);
      }

      case "left_click_drag": {
        if (!args.start_coordinate || !coordinate) {
          return text("start_coordinate and coordinate are required for left_click_drag");
        }
        const [sx, sy] = args.start_coordinate;
        const [ex, ey] = coordinate;
        await dispatchMouse(tabId, "mouseMoved", sx, sy, { modifiers });
        await sleep(50);
        await dispatchMouse(tabId, "mousePressed", sx, sy, { button: "left", modifiers });
        await sleep(50);
        // Move in steps
        const steps = 10;
        for (let i = 1; i <= steps; i++) {
          const mx = sx + ((ex - sx) * i) / steps;
          const my = sy + ((ey - sy) * i) / steps;
          await dispatchMouse(tabId, "mouseMoved", mx, my, { modifiers });
          await sleep(20);
        }
        await dispatchMouse(tabId, "mouseReleased", ex, ey, { button: "left", modifiers });
        return text(`Dragged from (${sx}, ${sy}) to (${ex}, ${ey})`);
      }

      case "zoom": {
        if (!args.region || args.region.length !== 4) {
          return text("region [x0, y0, x1, y1] is required for zoom");
        }
        // Adral: upstream returned the whole screenshot (labelled PNG) and left cropping to the
        // client; capture just the region instead, at 2x so small text is legible.
        const [x0, y0, x1, y1] = args.region.map(Number);
        const { base64 } = await takeScreenshot(tabId, {
          x: Math.min(x0, x1), y: Math.min(y0, y1),
          width: Math.max(1, Math.abs(x1 - x0)), height: Math.max(1, Math.abs(y1 - y0)), scale: 2,
        });
        return {
          content: [
            { type: "text", text: `Zoom region: [${args.region.join(", ")}]` },
            { type: "image", data: base64, mimeType: "image/jpeg" },
          ],
        };
      }

      default:
        return text(`Unknown computer action: ${action}`);
    }
  },

  async read_page(args, s) {
    const { tabId } = args;
    if (!(await s.isInGroup(tabId))) return s.notInGroup(tabId);

    const options = {
      filter: args.filter,
      depth: args.depth,
      max_chars: args.max_chars,
      ref_id: undefined,
    };

    // Adral: a scoped ref_id stays inside its frame; otherwise merge top + iframes.
    if (args.ref_id) {
      const { frameId, localRef } = parseRef(args.ref_id);
      options.ref_id = localRef;
      const resp = await sendToFrame(tabId, frameId, {
        type: "generateAccessibilityTree",
        options,
      });
      let tree = resp?.result || "Error: Could not generate accessibility tree";
      tree = rewriteRefsInTree(tree, frameId);
      try {
        await ensureAttached(tabId);
        const vp = await cdp(tabId, "Runtime.evaluate", {
          expression: "window.innerWidth + 'x' + window.innerHeight",
        });
        if (vp?.result?.value) tree += `\n\nViewport: ${vp.result.value}`;
      } catch {}
      return text(tree);
    }

    const frames = await listContentFrames(tabId);
    const maxChars = args.max_chars || 50000;
    let used = 0;
    const parts = [];

    for (const frame of frames) {
      if (isSkippableFrameUrl(frame.url) && frame.frameId !== 0) continue;
      const perFrameBudget = Math.max(2000, maxChars - used);
      if (perFrameBudget <= 0) break;
      const resp = await sendToFrame(tabId, frame.frameId, {
        type: "generateAccessibilityTree",
        options: { ...options, max_chars: perFrameBudget },
      });
      let tree = resp?.result;
      if (!tree || tree.startsWith("Error:")) continue;
      tree = rewriteRefsInTree(tree, frame.frameId);
      if (frame.frameId === 0) {
        parts.push(tree);
      } else {
        parts.push(`\n--- iframe frameId=${frame.frameId} url=${frame.url || "(unknown)"} ---\n${tree}`);
      }
      used += tree.length;
      if (used >= maxChars) {
        parts.push("\n... (truncated; remaining iframes omitted)");
        break;
      }
    }

    let tree = parts.join("\n").trim() || "Error: Could not generate accessibility tree";
    try {
      await ensureAttached(tabId);
      const vp = await cdp(tabId, "Runtime.evaluate", {
        expression: "window.innerWidth + 'x' + window.innerHeight",
      });
      if (vp?.result?.value) tree += `\n\nViewport: ${vp.result.value}`;
    } catch {}
    return text(tree);
  },

  async get_page_text(args, s) {
    const { tabId } = args;
    if (!(await s.isInGroup(tabId))) return s.notInGroup(tabId);

    const frames = await listContentFrames(tabId);
    const chunks = [];
    for (const frame of frames) {
      if (isSkippableFrameUrl(frame.url) && frame.frameId !== 0) continue;
      const resp = await sendToFrame(tabId, frame.frameId, { type: "getPageText" });
      if (!resp?.result) continue;
      try {
        const data = JSON.parse(resp.result);
        const header =
          frame.frameId === 0
            ? `Title: ${data.title}\nURL: ${data.url}\nSource: <${data.sourceTag}>`
            : `Iframe frameId=${frame.frameId}\nURL: ${data.url || frame.url}\nSource: <${data.sourceTag}>`;
        chunks.push(`${header}\n\n${data.text}`);
      } catch {
        chunks.push(resp.result);
      }
    }
    if (!chunks.length) return text("Error: Could not extract page text");
    return text(chunks.join("\n\n-----\n\n"));
  },

  async find(args, s) {
    const { query, tabId } = args;
    if (!(await s.isInGroup(tabId))) return s.notInGroup(tabId);

    const frames = await listContentFrames(tabId);
    const results = [];
    for (const frame of frames) {
      if (isSkippableFrameUrl(frame.url) && frame.frameId !== 0) continue;
      const resp = await sendToFrame(tabId, frame.frameId, { type: "findElements", query });
      const found = resp?.result || [];
      for (const r of found) {
        const top = await toTopCoordinates(tabId, frame.frameId, {
          x: r.coordinates?.[0] ?? 0,
          y: r.coordinates?.[1] ?? 0,
          topRelative: r.topRelative,
        });
        results.push({
          ...r,
          ref: formatRef(frame.frameId, r.ref),
          coordinates: top ? [top.x, top.y] : r.coordinates,
        });
        if (results.length >= 20) break;
      }
      if (results.length >= 20) break;
    }

    if (results.length === 0) {
      return text(`No elements found matching "${query}"`);
    }

    let out = `Found ${results.length} element(s) matching "${query}":\n\n`;
    for (const r of results) {
      out += `[${r.ref}] ${r.role} "${r.name}" at (${r.coordinates[0]}, ${r.coordinates[1]})\n`;
    }

    return text(out);
  },

  async form_input(args, s) {
    const { ref, value, tabId } = args;
    if (!(await s.isInGroup(tabId))) return s.notInGroup(tabId);
    // Adral: agent sessions never fill password or payment fields.
    if (s.agent && (await isSecretFieldOnTab(tabId, ref))) return REFUSED_SECRET;

    const { frameId, localRef } = parseRef(ref);
    const resp = await sendToFrame(tabId, frameId, { type: "setFormValue", ref: localRef, value });
    const result = resp?.result;

    if (result?.error) return text(`Error: ${result.error}`);
    return text(`Set ${ref} to "${value}". Result: ${JSON.stringify(result)}`);
  },


  async read_console_messages(args, s) {
    const { tabId, pattern, limit = 100, onlyErrors, clear } = args;
    if (!(await s.isInGroup(tabId))) return s.notInGroup(tabId);

    // Ensure console domain is enabled
    await ensureAttached(tabId);
    await ensureDomain(tabId, "Console");
    await ensureDomain(tabId, "Runtime");

    let msgs = consoleMessages.get(tabId) || [];

    if (onlyErrors) {
      msgs = msgs.filter((m) => ["error", "exception"].includes(m.level));
    }

    if (pattern) {
      try {
        const re = new RegExp(pattern, "i");
        msgs = msgs.filter((m) => re.test(m.text) || re.test(m.level));
      } catch {
        // Invalid regex, use as substring
        msgs = msgs.filter((m) => m.text.includes(pattern));
      }
    }

    msgs = msgs.slice(-limit);

    if (clear) {
      consoleMessages.set(tabId, []);
    }

    if (msgs.length === 0) {
      return text("No console messages matching the pattern.");
    }

    return text(`Console messages (${msgs.length}):\n` + msgs
      .map((m) => `[${m.level}] ${m.text}${m.url ? ` (${m.url})` : ""}`)
      .join("\n"));
  },

  async read_network_requests(args, s) {
    const { tabId, urlPattern, limit = 100, clear } = args;
    if (!(await s.isInGroup(tabId))) return s.notInGroup(tabId);

    // Ensure network domain is enabled
    await ensureAttached(tabId);
    await ensureDomain(tabId, "Network");

    let reqs = [...(networkRequests.get(tabId)?.values() || [])];

    if (urlPattern) {
      reqs = reqs.filter((r) => r.url.includes(urlPattern));
    }

    reqs = reqs.slice(-limit);

    if (clear) {
      networkRequests.set(tabId, new Map());
    }

    if (reqs.length === 0) {
      return text("No network requests matching the pattern.");
    }

    return text(`Network requests (${reqs.length}):\n` + reqs
      .map((r) => `${r.method} ${r.url} ${r.error ? `→ failed (${r.error})` : r.status ? `→ ${r.status}` : "(pending)"}${r.mimeType ? ` [${r.mimeType}]` : ""}`)
      .join("\n"));
  },

  async resize_window(args, s) {
    const { width, height, tabId } = args;
    if (!(await s.isInGroup(tabId))) return s.notInGroup(tabId);

    await ensureAttached(tabId);
    const tab = await chrome.tabs.get(tabId);
    // A maximized/fullscreen window silently ignores width/height (notably on
    // macOS), so normalize the state first, then size it.
    try { await chrome.windows.update(tab.windowId, { state: "normal" }); } catch (e) {}
    await chrome.windows.update(tab.windowId, { width, height });
    // The page's layout viewport and every screenshot are pinned by the CDP
    // device-metrics override (set at attach to dpr=1). Re-apply the override at
    // the requested size so the viewport and captures follow the window.
    await cdp(tabId, "Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    return text(`Resized window to ${width}x${height}`);
  },
};

/** Names of the tools this engine implements. */
export const ENGINE_TOOL_NAMES = Object.keys(toolHandlers);

/**
 * Some MCP clients serialize numbers and arrays as strings; the handlers expect real types.
 * (From upstream host/tool-runtime.js.) Mutates and returns args.
 */
export function coerceArgs(args) {
  if (!args || typeof args !== "object") return args;
  if (typeof args.tabId === "string") args.tabId = Number(args.tabId);
  for (const key of ["coordinate", "start_coordinate", "region", "tabIds"]) {
    if (typeof args[key] === "string") {
      try {
        args[key] = JSON.parse(args[key]);
      } catch {}
    }
  }
  return args;
}

/**
 * Adral: one agent's tab group and the tools it calls through it (upstream kept this state in
 * module globals, for exactly one Claude Code session).
 *
 * `title` names the group; `background` sessions create their window unfocused; `agent`
 * sessions (Adral's own agent, as opposed to a local MCP client the user runs) get the extra
 * guardrails: no secrets typed, web pages only, only their own tabs closed.
 */
export class Session {
  constructor({ title = "VoiceMate", background = false, agent = false, onTab } = {}) {
    this.title = title;
    this.background = background;
    this.agent = agent;
    this.onTab = onTab ?? (() => {});
    this.groupId = null;
    this.loose = new Set();   // tabs we may use though they couldn't be grouped (pinned, user groups)
    this.opened = new Set();  // tabs this session created
    this.touched = new Set(); // tabs it acted on (so the debugger can be released at the end)
    this.canceled = false;
    this.notes = []; // Adral: dialogs answered and tabs adopted while a tool ran
    sessions.add(this);
  }

  /** Every tab in this session's group (plus loose ones). */
  async tabs() {
    const found = [];
    if (this.groupId != null) {
      try {
        found.push(...(await chrome.tabs.query({ groupId: this.groupId })));
      } catch {
        this.groupId = null;
      }
    }
    for (const tabId of this.loose) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && !found.some((t) => t.id === tabId)) found.push(tab);
    }
    return found;
  }

  async windowId() {
    if (this.groupId == null) return null;
    return (await chrome.tabGroups.get(this.groupId).catch(() => null))?.windowId ?? null;
  }

  async ensureTabGroup(createIfEmpty) {
    if ((await this.tabs()).length > 0 || !createIfEmpty) return;
    // Create a new window with a tab, group it
    const win = await chrome.windows.create({ focused: !this.background, url: "about:blank" });
    const tab = win.tabs[0];
    this.groupId = null;
    await this.addTab(tab.id, { opened: true });
  }

  /**
   * Put a tab in this session's group. A tab already in an Adral group brings that group along;
   * a pinned tab, or one in a group the user made, stays where it is and is used loose.
   */
  async addTab(tabId, { opened = false } = {}) {
    if (opened) this.opened.add(tabId);
    const tab = await chrome.tabs.get(tabId);
    try {
      if (this.groupId != null) {
        if (tab.groupId !== this.groupId) await chrome.tabs.group({ groupId: this.groupId, tabIds: [tabId] });
      } else if (tab.groupId != null && tab.groupId !== -1) {
        const group = await chrome.tabGroups.get(tab.groupId);
        if (!group.title?.startsWith("VoiceMate")) throw new Error("in the user's own group");
        this.groupId = tab.groupId;
      } else {
        this.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
        await chrome.tabGroups.update(this.groupId, { title: this.title, color: "grey" });
      }
    } catch {
      this.loose.add(tabId);
    }
  }

  async isInGroup(tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      const inside = this.loose.has(tabId) || (this.groupId != null && tab.groupId === this.groupId);
      if (inside) {
        // Adral: Chrome's memory saver can discard a background tab mid-task, which loses the
        // page (and its refs) under the agent.
        if (!this.touched.has(tabId)) chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
        this.touched.add(tabId);
        this.onTab(tab);
      }
      return inside;
    } catch {
      return false;
    }
  }

  forget(tabId) {
    this.loose.delete(tabId);
    this.opened.delete(tabId);
    this.touched.delete(tabId);
  }

  notInGroup(tabId) {
    return text(`Tab ${tabId} is not in your tab group. Use tabs_context_mcp to see the tabs you can use.`);
  }

  formatTabContext(tabs) {
    const available = tabs.map((t) => ({
      tabId: t.id,
      title: t.title || "Untitled",
      url: t.url || "",
    }));

    let out = `Tab Context:\n- Available tabs:\n`;
    for (const t of available) {
      out += `  • tabId ${t.tabId}: "${t.title}" (${t.url})\n`;
    }

    return text(JSON.stringify({ availableTabs: available, tabGroupId: this.groupId }) + "\n\n" + out);
  }

  /** Run one tool. Always resolves to an MCP CallToolResult. */
  async call(tool, args = {}) {
    if (this.canceled) throw new Error("The user stopped VoiceMate from controlling the browser.");
    const handler = toolHandlers[tool];
    if (!handler) return { ...text(`Unknown tool: ${tool}`), isError: true };
    try {
      const result = await handler(coerceArgs({ ...args }), this);
      return this.withNotes(result);
    } catch (err) {
      if (this.canceled) throw new Error("The user stopped VoiceMate from controlling the browser.", { cause: err });
      return { ...text(`${tool} failed: ${err.message}`), isError: true };
    }
  }

  /** Add what happened during the call (dialogs, new tabs) to its result. */
  withNotes(result) {
    if (!this.notes.length) return result;
    const notes = this.notes.splice(0);
    const content = [...(result.content ?? [])];
    const first = content.findIndex((block) => block.type === "text");
    const note = notes.join(" ");
    if (first >= 0) content[first] = { ...content[first], text: `${content[first].text}\n${note}` };
    else content.unshift({ type: "text", text: note });
    return { ...result, content };
  }

  /** Release the debugger on tabs no other live session is using. */
  async end() {
    sessions.delete(this);
    for (const tabId of this.touched) chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
    const stillUsed = new Set([...sessions].flatMap((s) => [...s.touched]));
    await Promise.all([...this.touched].filter((tabId) => !stillUsed.has(tabId)).map(async (tabId) => {
      if (!attachedTabs.has(tabId)) return;
      attachedTabs.delete(tabId);
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }));
  }
}

// VoiceMate: used by voicemate/work.js.
export { cdp, mouseClick };
