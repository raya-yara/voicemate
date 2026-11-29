// What VoiceMate does in this browser: one set of tabs per conversation, in a tab group of its own.
// It starts with a new tab and never touches a tab it didn't open, unless the user drags one into the
// group. The server decides what is allowed; the checks that can be made here are made here as well.

import { cdp, mouseClick, Session } from "../engine/engine.js";
import { parseKeySequence } from "../lib/keys.js";
import { applyRules, isPrivateUrl } from "./rules.js";

const MAX_TABS = 4;
const MASK = "input[type=password],input[autocomplete^='cc-' i],input[autocomplete*='password' i],input[autocomplete='one-time-code' i]," +
  "input[name*=card i],input[id*=card i],input[name*=cvv i],input[name*=cvc i],input[name*=otp i],input[name*=ssn i],input[name*=aadhaar i]" +
  "{-webkit-text-security:disc!important}";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Problem extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const STALE = () => new Problem("stale_ref", "The page has changed since it was read. Call read_page again.");
const NO_PAGE = () => new Problem("no_page", "No web page is open. Use navigate or search first.");
const within = (promise, ms, message = "The page did not respond in time.") => {
  let timer;
  promise.catch(() => {});
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Problem("timeout", message)), ms); })])
    .finally(() => clearTimeout(timer));
};

/** The engine's tab group, plus knowing which tab is the one being worked in. */
class Tabs extends Session {
  constructor(job) {
    super({ title: "VoiceMate", background: true, agent: true });
    this.job = job;
  }
  async addTab(tabId, options = {}) {
    await super.addTab(tabId, options);
    this.touched.add(tabId);
    if (this.job.tabs.size >= MAX_TABS && !this.job.tabs.has(tabId)) {
      chrome.tabs.remove(tabId).catch(() => {});
      return;
    }
    // It may have begun loading before it was ours, or finished while this was being looked up.
    const loading = async () => /^https?:/.test((await chrome.tabs.get(tabId).catch(() => null))?.pendingUrl ?? "");
    const arriving = await loading();
    this.job.adopt(tabId, arriving);
    if (arriving && !(await loading()) && this.job.tab === tabId) this.job.arriving = false;
  }
}

class Job {
  constructor(id, work) {
    this.id = id;
    this.work = work;
    this.tabs = new Set();
    this.tab = null;
    this.session = new Tabs(this);
    this.allowed = false;
    this.blocked = false;
    this.arriving = false; // a page has been asked for and has not arrived or failed yet
    this.before = null; // where things stood before the latest click
    this.watching = false;
    this.casting = null;
    this.frameMs = 150;
    this.lastFrame = 0;
    this.frameTimer = null;
    this.waiting = null;
  }

  adopt(tabId, arriving = false) {
    this.tabs.add(tabId);
    this.tab = tabId;
    this.arriving = arriving;
    this.work.rules();
    this.cast();
    this.mask(tabId);
  }

  forget(tabId) {
    if (!this.tabs.delete(tabId)) return;
    if (this.tab === tabId) this.tab = [...this.tabs].at(-1) ?? null;
    if (this.tab === null) this.work.finish(this, "tab");
    else {
      this.work.rules();
      this.cast();
      this.tell();
    }
  }

  mask(tabId) {
    chrome.scripting.insertCSS({ target: { tabId, allFrames: true }, css: MASK, origin: "USER" }).catch(() => {});
  }

  async info() {
    const tab = this.tab === null ? null : await chrome.tabs.get(this.tab).catch(() => null);
    const frame = tab ? await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null) : null;
    const real = frame && /^https?:/.test(frame.url) && !frame.errorOccurred;
    return { tab: tab?.id ?? 0, doc: real ? frame.documentId ?? null : null, url: real ? frame.url : "", title: real ? tab.title ?? "" : "", tabs: this.tabs.size };
  }

  async tell(status) {
    this.work.link.send({ t: "page", s: this.id, status, page: await this.info() });
  }

  /** Run one of the page functions in the current document, or in exactly `doc`. */
  async page(name, args = [], doc = null) {
    if (this.tab === null) throw NO_PAGE();
    const documentId = doc ?? (await this.info()).doc;
    if (!documentId) throw NO_PAGE();
    const target = { tabId: this.tab, documentIds: [documentId] };
    try {
      await chrome.scripting.executeScript({ target, files: ["voicemate/page.js"] });
      const [ran] = await chrome.scripting.executeScript({ target, func: (n, a) => globalThis.__voicemate[n](...a), args: [name, args] });
      return { value: ran?.result ?? null, doc: documentId };
    } catch (error) {
      if (/Cannot access|cannot be scripted|extensions gallery/i.test(error.message)) throw new Problem("blocked", "Chrome does not let extensions work on this page.");
      throw STALE();
    }
  }

  /** The same, for functions that answer { value } or { error }. */
  async ask(name, args, doc) {
    const { value } = await this.page(name, args, doc);
    if (!value) throw STALE();
    if (value.error) throw new Problem(value.error.code, value.error.message);
    return value.value;
  }

  async ensureTab() {
    if (this.tab !== null && (await chrome.tabs.get(this.tab).catch(() => null))) return;
    await this.session.ensureTabGroup(true);
    if (this.tab === null) throw new Problem("failed", "A tab could not be opened.");
    await this.work.rules();
  }

  /** Resolves when the tab's next page has loaded enough to read, or failed to. */
  navigation(ms) {
    const tabId = this.tab;
    return new Promise((resolve) => {
      const done = (result) => {
        clearTimeout(timer);
        chrome.webNavigation.onDOMContentLoaded.removeListener(loaded);
        chrome.webNavigation.onErrorOccurred.removeListener(failed);
        resolve(result);
      };
      const loaded = (d) => { if (d.tabId === tabId && d.frameId === 0 && d.url !== "about:blank") done({ ok: true }); };
      const failed = (d) => { if (d.tabId === tabId && d.frameId === 0) done({ error: d.error }); };
      const timer = setTimeout(() => done({ error: "timeout" }), ms);
      chrome.webNavigation.onDOMContentLoaded.addListener(loaded);
      chrome.webNavigation.onErrorOccurred.addListener(failed);
    });
  }

  // ---- preview ----

  async cast() {
    const want = this.watching ? this.tab : null;
    if (this.casting === want) return;
    const old = this.casting;
    this.casting = want;
    if (old !== null) cdp(old, "Page.stopScreencast").catch(() => {});
    if (want !== null) {
      await cdp(want, "Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 })
        .catch(() => { if (this.casting === want) this.casting = null; });
    }
  }

  /** At most one frame per frameMs, always the newest. */
  frame(data) {
    this.waiting = data;
    if (this.frameTimer) return;
    const send = () => {
      this.frameTimer = null;
      if (!this.watching || !this.waiting) return;
      this.lastFrame = Date.now();
      this.work.link.sendFrame(this.id, this.waiting);
      this.waiting = null;
    };
    const wait = this.lastFrame + this.frameMs - Date.now();
    if (wait <= 0) send();
    else this.frameTimer = setTimeout(send, wait);
  }

  /** A tab that isn't in front may send no frames of its own accord, so one is taken after each action. */
  async look() {
    if (!this.watching || this.tab === null || Date.now() - this.lastFrame < 250) return;
    const shot = await within(cdp(this.tab, "Page.captureScreenshot", { format: "jpeg", quality: 60 }), 2000).catch(() => null);
    if (shot?.data) this.frame(shot.data);
  }
}

const OPS = {
  async open(job, { url }) {
    if (!/^https?:\/\//i.test(url) || isPrivateUrl(url)) throw new Problem("blocked", "Local and private network addresses are blocked.");
    await job.ensureTab();
    await cdp(job.tab, "Page.enable"); // attached before the page runs, so its dialogs are answered
    const arrived = job.navigation(20000);
    await chrome.tabs.update(job.tab, { url });
    const result = await arrived;
    if (result.error === "timeout") throw new Problem("timeout", "The page took too long to open.");
    if (result.error) throw new Problem("navigation", result.error);
    const { value } = await job.page("info");
    return { status: value?.status ?? null };
  },
  async leave(job) {
    if (job.tab !== null) await chrome.tabs.update(job.tab, { url: "about:blank" });
  },
  async settle(job, { ms, expects }) {
    // A click on a link is given a while to begin opening something, then as long as that takes.
    const before = job.before;
    job.before = null;
    for (const end = Date.now() + 3000; expects && before && Date.now() < end; await sleep(50)) {
      if (job.arriving || job.blocked || job.tab !== before.tab || (await job.info()).doc !== before.doc) break;
    }
    const until = Date.now() + Math.min(ms ?? 5000, 30000);
    while (job.arriving && Date.now() < until) await sleep(50);
    while (job.tab !== null && Date.now() < until) {
      const info = await job.info();
      if (!info.doc || (await job.page("info", [], info.doc).catch(() => null))?.value?.ready !== "loading") break;
      await sleep(100);
    }
    const { blocked } = job;
    job.blocked = false;
    return { blocked };
  },
  async snapshot(job, { limits }) {
    const { value, doc } = await job.page("snapshot", [limits]);
    if (!value) throw STALE();
    return { info: value, doc };
  },
  async name(job, { doc, refs }) { return (await job.page("name", [refs], doc)).value; },
  async text(job, { max }) { return (await job.page("text", [max])).value; },
  async links(job, { max }) { return (await job.page("links", [max])).value; },
  async scroll(job, { screens }) { return (await job.page("scroll", [screens])).value; },
  async textOf(job, { ref, doc, max }) { return job.ask("textOf", [ref, max], doc); },
  async describe(job, { ref, doc }) { return (await job.page("describe", [ref], doc)).value; },
  async click(job, { ref, doc, expect }) {
    const tab = job.tab;
    job.before = { tab, doc };
    const { x, y } = await job.ask("point", [ref, expect, 5000], doc);
    if (job.tab !== tab) throw STALE();
    await mouseClick(tab, x, y);
  },
  async fill(job, { ref, doc, expect, text }) {
    if (expect.tag === "select") return job.ask("choose", [ref, expect, text], doc);
    await job.ask("focus", [ref, expect], doc);
    await cdp(job.tab, "Input.insertText", { text });
  },
  async enter(job, { ref, doc, expect }) {
    const { value } = await job.page("focused", [ref], doc);
    const now = (await job.page("describe", [ref], doc)).value;
    if (!value || !now || now.secret || now.formTarget !== expect.formTarget) throw STALE();
    for (const spec of parseKeySequence("Enter", false)) {
      const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode };
      await cdp(job.tab, "Input.dispatchKeyEvent", { ...base, type: spec.text ? "keyDown" : "rawKeyDown", ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}) });
      await cdp(job.tab, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
    }
  },
  async allow(job, { on }) {
    job.allowed = on === true;
    await job.work.rules();
  },
  async screenshot(job, { full }) {
    if (job.tab === null) throw NO_PAGE();
    const params = { format: "jpeg", quality: 60 };
    if (full) {
      const { cssContentSize: size } = await cdp(job.tab, "Page.getLayoutMetrics");
      Object.assign(params, { captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.min(size.width, 2000), height: Math.min(size.height, 8000), scale: 1 } });
    }
    return (await cdp(job.tab, "Page.captureScreenshot", params)).data;
  },
  async watch(job, { on, frameMs }) {
    job.watching = on === true;
    if (Number.isFinite(frameMs)) job.frameMs = Math.max(30, frameMs);
    await job.cast();
    if (on) await job.look();
  },
  async end(job) { job.work.finish(job, null); },
};
const ACTIONS = new Set(["open", "click", "fill", "enter", "scroll"]);

export class Work {
  constructor() {
    this.jobs = new Map();
    this.link = null; // set once the link exists
    this.ruling = Promise.resolve();

    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (method !== "Page.screencastFrame") return;
      const job = this.jobOf(source.tabId);
      if (job?.casting === source.tabId) job.frame(params.data);
      const wait = job ? job.frameMs : 1000;
      setTimeout(() => chrome.debugger.sendCommand(source, "Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {}), wait);
    });
    chrome.debugger.onDetach.addListener((source, reason) => {
      const job = this.jobOf(source.tabId);
      // Cancelling Chrome's "started debugging" bar is the user taking the browser back.
      if (job && reason === "canceled_by_user") this.finish(job, "user");
      else if (job?.casting === source.tabId) job.casting = null;
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      this.jobOf(tabId)?.forget(tabId);
      this.rules();
    });
    chrome.tabs.onCreated.addListener(() => this.rules());
    chrome.webNavigation.onBeforeNavigate.addListener((d) => {
      const job = d.frameId === 0 ? this.jobOf(d.tabId) : null;
      if (!job) return;
      if (job.tab === d.tabId) job.arriving = true;
      job.tell("loading");
    });
    chrome.webNavigation.onCommitted.addListener((d) => {
      const job = this.jobOf(d.tabId);
      if (!job) return;
      job.mask(d.tabId);
      if (d.frameId !== 0 || job.tab !== d.tabId) return;
      job.arriving = false;
      job.tell();
      this.rules();
    });
    for (const event of ["onCompleted", "onErrorOccurred"]) {
      chrome.webNavigation[event].addListener((d) => {
        const job = this.jobOf(d.tabId);
        if (!job) return;
        // With private addresses refused before opening, this is a form that was sent without approval.
        if (event === "onErrorOccurred" && /BLOCKED_BY_CLIENT/.test(d.error) && !job.allowed) job.blocked = true;
        if (d.frameId !== 0 || job.tab !== d.tabId) return;
        job.arriving = false;
        job.tell("idle");
      });
    }
    chrome.tabs.onUpdated.addListener((tabId, change) => {
      if (change.title !== undefined) {
        const job = this.jobOf(tabId);
        if (job?.tab === tabId) job.tell();
      }
    });
    this.rules(); // a worker that was restarted has no tabs, so any rules left over go
  }

  jobOf(tabId) {
    for (const job of this.jobs.values()) if (job.tabs.has(tabId)) return job;
    return null;
  }

  /** Rules are rebuilt whole, one rebuild at a time, so they always match the tabs as they are. */
  rules() {
    this.ruling = this.ruling.catch(() => {}).then(async () => {
      const tabs = [...this.jobs.values()].flatMap((j) => [...j.tabs]);
      const open = [...this.jobs.values()].filter((j) => j.allowed).flatMap((j) => [...j.tabs]);
      const sites = new Set();
      for (const id of tabs) {
        const tab = await chrome.tabs.get(id).catch(() => null);
        try {
          const { hostname, protocol } = new URL(tab?.url ?? "");
          if (/^https?:$/.test(protocol)) sites.add(hostname.replace(/^\[|\]$/g, ""));
        } catch {}
      }
      await applyRules({ tabs, open, sites: [...sites] });
    });
    return this.ruling;
  }

  async run(session, op, args) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(session) || !Object.hasOwn(OPS, op)) throw new Problem("failed", "Unknown request.");
    let job = this.jobs.get(session);
    if (!job) {
      if (op !== "open" && op !== "watch") {
        if (["end", "allow", "leave"].includes(op)) return {};
        throw NO_PAGE();
      }
      this.jobs.set(session, (job = new Job(session, this)));
    }
    // Without its rules a tab must not be worked in. Fails closed if Chrome would not set them.
    if (ACTIONS.has(op)) await this.rules();
    let value;
    try {
      value = await OPS[op](job, args);
    } catch (error) {
      if (error instanceof Problem) throw error;
      if (/Another debugger|Cannot attach/i.test(error.message)) throw new Problem("unsupported", "Another tool is already controlling that tab.");
      if (/No tab with|not attached|Detached|closed/i.test(error.message)) throw NO_PAGE();
      throw new Problem("failed", "Chrome could not complete the action.");
    }
    if (ACTIONS.has(op)) job.look();
    if (!this.jobs.has(session)) return { value: value ?? null };
    return { value: value ?? null, page: await job.info() };
  }

  /** Stop working in a conversation's tabs. They are left open. */
  finish(job, why) {
    if (!this.jobs.delete(job.id)) return;
    job.watching = false;
    job.cast();
    clearTimeout(job.frameTimer);
    job.session.end().catch(() => {});
    this.rules();
    if (why) this.link?.send({ t: "ended", s: job.id, why });
  }

  disconnected() {
    for (const job of [...this.jobs.values()]) this.finish(job, null);
  }
}
