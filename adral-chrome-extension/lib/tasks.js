// Tasks: conversations with the agent that run in the background service worker, so they keep
// going with the side panel closed. Each task keeps its model history and a transcript of display
// items; open panels receive item updates as they happen. At most MAX_RUNNING run at once and the
// rest queue. Tasks persist to storage (screenshots trimmed), so the list survives restarts; a
// task that was mid-run when the service worker died comes back as "stopped".

import { compactHistory, runTurn } from "./agent.js";
import { loadSettings } from "./auth.js";
import { AgentSession } from "./session.js";

const MAX_RUNNING = 3;
const MAX_KEPT = 50;
const INDEX_KEY = "tasks";
const LIVE = new Set(["running", "queued"]);

const clip = (text, max) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** What a tool row says while it runs. */
export function runningLabel(name, args = {}) {
  switch (name) {
    case "read_page": return "Reading the page";
    case "get_page_text": return "Reading the page text";
    case "find": return `Looking for "${clip(args.query, 30)}"`;
    case "form_input": return `Filling ${args.ref ?? "a field"}`;
    case "navigate": return `Opening ${clip(args.url, 40)}`;
    case "tabs_context_mcp": return "Checking tabs";
    case "tabs_create_mcp": return "Opening a new tab";
    case "tabs_close_mcp": return "Closing a tab";
    case "read_console_messages": return "Reading the console";
    case "read_network_requests": return "Reading network requests";
    case "computer":
      switch (args.action) {
        case "type": return `Typing "${clip(args.text, 36)}"`;
        case "key": return `Pressing ${clip(args.text, 30)}`;
        case "screenshot": return "Taking a screenshot";
        case "scroll": return `Scrolling ${args.scroll_direction ?? "down"}`;
        case "wait": return `Waiting ${args.duration ?? 1}s`;
        default: return "Clicking";
      }
    default: return name;
  }
}

export class TaskManager {
  /**
   * broadcast(message): push to every open panel. onChange(summaries): the list changed.
   * notify(task): a task finished or needs the user.
   */
  constructor({ broadcast, onChange, notify }) {
    this.broadcast = broadcast;
    this.onChange = onChange ?? (() => {});
    this.notify = notify ?? (() => {});
    this.summaries = [];
    this.loaded = new Map();   // id -> full task
    this.running = new Map();  // id -> AbortController
    this.queue = [];           // [{ id, text }]
    this.toolRows = new Map(); // id -> Map(step:callId -> item index)
    this.flushTimers = new Map();
    this.saveTimers = new Map();
    this.keepAlive = null;
    this.ready = this.load();
  }

  async load() {
    const { [INDEX_KEY]: index = [] } = await chrome.storage.local.get(INDEX_KEY);
    this.summaries = index.map((s) => (LIVE.has(s.status) ? { ...s, status: "stopped" } : s));
    this.onChange(this.summaries);
  }

  list() {
    return this.summaries;
  }

  async get(id) {
    await this.ready;
    if (this.loaded.has(id)) return this.loaded.get(id);
    const { [`task:${id}`]: task } = await chrome.storage.local.get(`task:${id}`);
    if (!task) return null;
    if (LIVE.has(task.status)) task.status = "stopped";
    this.loaded.set(id, task);
    return task;
  }

  /** What a panel needs to show a task. */
  view(task) {
    return {
      id: task.id, title: task.title, status: task.status, source: task.source,
      tabTitle: task.tabTitle, items: task.items,
    };
  }

  /**
   * Add a user message to a task (a new one if `taskId` is empty) and run it.
   * Resolves to the task id as soon as it's started or queued.
   */
  async send({ taskId, text, windowId, source = "panel", title, scheduleId, startUrl, foreground = true }) {
    await this.ready;
    let task = taskId ? await this.get(taskId) : null;
    if (task && LIVE.has(task.status)) throw new Error("That task is still running. Stop it or wait for it to finish.");
    if (!task) {
      task = {
        id: crypto.randomUUID(), title: clip(title ?? text, 60), source, scheduleId: scheduleId ?? null,
        status: "idle", createdAt: Date.now(), updatedAt: Date.now(), windowId: windowId ?? null,
        foreground, startUrl: startUrl ?? null, tabId: null, tabTitle: null, steps: 0,
        items: [], history: [],
      };
      this.loaded.set(task.id, task);
    }
    if (windowId != null) task.windowId = windowId;
    this.addItem(task, { kind: "user", text });
    if (this.running.size >= MAX_RUNNING) {
      task.status = "queued";
      this.queue.push({ id: task.id, text });
      this.addItem(task, { kind: "alert", tone: "info", text: `Queued: ${MAX_RUNNING} tasks are already running.` });
      this.touch(task);
    } else {
      this.start(task, text);
    }
    this.prune();
    return task.id;
  }

  /** A panel showed this task: it no longer needs flagging on the toolbar badge. */
  markSeen(id) {
    const task = this.loaded.get(id);
    const summary = this.summaries.find((s) => s.id === id);
    if (!summary || summary.seen) return;
    if (task) task.seen = true;
    summary.seen = true;
    this.onChange(this.summaries);
    this.saveIndex();
  }

  stop(id) {
    this.running.get(id)?.abort();
    const queued = this.queue.findIndex((entry) => entry.id === id);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      const task = this.loaded.get(id);
      if (task) {
        task.status = "stopped";
        this.touch(task);
      }
    }
  }

  async delete(id) {
    this.stop(id);
    this.loaded.delete(id);
    this.toolRows.delete(id);
    this.summaries = this.summaries.filter((s) => s.id !== id);
    await chrome.storage.local.remove(`task:${id}`);
    await this.saveIndex();
    this.onChange(this.summaries);
  }

  async start(task, text) {
    const controller = new AbortController();
    this.running.set(task.id, controller);
    task.status = "running";
    this.touch(task);
    this.updateKeepAlive();

    const settings = await loadSettings();
    const scheduled = task.source === "schedule";
    const session = new AgentSession({
      groupTitle: scheduled ? `VoiceMate · ${clip(task.title, 24)}` : "VoiceMate",
      foreground: task.foreground,
      dev: settings.devTools,
      onTabChange: (tab) => {
        task.tabId = tab.id;
        task.tabTitle = tab.title;
        this.touch(task);
      },
    });
    let outcome;
    try {
      if (!settings.token) {
        outcome = { status: "error", kind: "auth", message: "Sign in to Adral to run tasks.", steps: 0 };
      } else {
        const first = task.history.length === 0;
        let tab;
        if (first && task.startUrl) {
          tab = await session.begin({ url: task.startUrl, windowId: task.windowId });
        } else if (task.source === "panel") {
          tab = await session.begin({ windowId: task.windowId }); // the tab the user is looking at
        } else {
          const previous = task.tabId != null ? await chrome.tabs.get(task.tabId).catch(() => null) : null;
          tab = await session.begin({ tabId: previous?.id, noTab: !previous, windowId: task.windowId });
        }
        outcome = await runTurn({
          history: task.history, text, tab, session, settings, signal: controller.signal,
          dev: settings.devTools, unattended: scheduled, emit: (event) => this.onEvent(task, event),
        });
      }
    } catch (error) {
      outcome = { status: "error", kind: "internal", message: error.message ?? String(error), steps: 0 };
    } finally {
      await session.end().catch(() => {});
      this.running.delete(task.id);
    }

    // A scheduled run that finished cleanly tidies up the tabs it opened.
    if (scheduled && outcome.status === "done") {
      await Promise.all([...session.opened].map((id) => chrome.tabs.remove(id).catch(() => {})));
    }
    this.finish(task, outcome);
    this.updateKeepAlive();
    this.next();
  }

  next() {
    while (this.running.size < MAX_RUNNING && this.queue.length) {
      const { id, text } = this.queue.shift();
      const task = this.loaded.get(id);
      if (task) this.start(task, text);
    }
  }

  finish(task, outcome) {
    // Streaming text is sent on a short timer; send what's pending before saying the task is done.
    for (const [key, timer] of this.flushTimers) {
      if (!key.startsWith(`${task.id}:`)) continue;
      clearTimeout(timer);
      this.flushTimers.delete(key);
      this.emitItem(task, Number(key.slice(task.id.length + 1)));
    }
    const steps = outcome.steps ?? 0;
    const stepsText = `${steps} step${steps === 1 ? "" : "s"}`;
    switch (outcome.status) {
      case "done":
      case "needs_input":
        this.addItem(task, { kind: "meta", text: stepsText });
        break;
      case "limit":
        this.addItem(task, { kind: "alert", tone: "info", text: `Paused after ${steps} steps to check in. Reply "continue" to keep going.` });
        break;
      case "stopped":
        this.addItem(task, { kind: "alert", tone: "info", text: outcome.message ?? "Stopped." });
        break;
      default:
        this.addItem(task, {
          kind: "alert",
          tone: outcome.kind === "quota" ? "quota" : outcome.kind === "auth" ? "auth" : "error",
          text: outcome.message,
        });
    }
    task.status = outcome.status === "limit" ? "needs_input" : outcome.status;
    task.textIndex = null;
    task.seen = false;
    this.touch(task);
    this.save(task, true);
    if (task.status !== "stopped") this.notify(task);
  }

  onEvent(task, event) {
    switch (event.type) {
      case "step":
        task.textIndex = null;
        task.steps = event.steps;
        break;
      case "text":
        if (task.textIndex == null) task.textIndex = this.addItem(task, { kind: "text", text: "" });
        task.items[task.textIndex].text += event.delta;
        this.emitItem(task, task.textIndex, true);
        break;
      case "tool": {
        let rows = this.toolRows.get(task.id);
        if (!rows) this.toolRows.set(task.id, (rows = new Map()));
        const key = `${event.step}:${event.id}`;
        if (event.status === "running") {
          task.textIndex = null;
          rows.set(key, this.addItem(task, {
            kind: "tool", name: event.name, status: "running", label: runningLabel(event.name, event.args),
            icon: event.name === "computer" ? event.args?.action : event.name,
          }));
          break;
        }
        const index = rows.get(key);
        const item = task.items[index];
        if (!item) break;
        item.status = event.status;
        item.label = event.status === "error" ? event.text : event.summary ?? item.label;
        if (event.text) item.detail = event.text.length > 4000 ? `${event.text.slice(0, 4000)}\n…` : event.text;
        if (event.image) item.image = event.image;
        this.emitItem(task, index);
        break;
      }
    }
  }

  addItem(task, item) {
    task.items.push(item);
    const index = task.items.length - 1;
    this.emitItem(task, index);
    this.save(task);
    return index;
  }

  /** Push one transcript item to panels; streaming text is coalesced to ~20 updates a second. */
  emitItem(task, index, coalesce = false) {
    const send = () => this.broadcast({ type: "item", taskId: task.id, index, item: task.items[index] });
    if (!coalesce) return send();
    const key = `${task.id}:${index}`;
    if (this.flushTimers.has(key)) return;
    this.flushTimers.set(key, setTimeout(() => {
      this.flushTimers.delete(key);
      send();
    }, 50));
  }

  /** Update the task's row in the list (newest first) and tell listeners. */
  touch(task) {
    task.updatedAt = Date.now();
    const summary = {
      id: task.id, title: task.title, status: task.status, source: task.source,
      scheduleId: task.scheduleId, updatedAt: task.updatedAt, steps: task.steps, tabTitle: task.tabTitle,
      preview: clip(task.items.findLast((item) => item.kind === "text")?.text ?? "", 120),
      seen: task.seen ?? false,
    };
    this.summaries = [summary, ...this.summaries.filter((s) => s.id !== task.id)];
    this.broadcast({ type: "status", taskId: task.id, status: task.status, tabTitle: task.tabTitle });
    this.onChange(this.summaries);
    this.save(task);
  }

  /** Persist a task (debounced; `now` flushes). Screenshots stay only in memory. */
  save(task, now = false) {
    clearTimeout(this.saveTimers.get(task.id));
    const write = async () => {
      this.saveTimers.delete(task.id);
      const stored = {
        ...task,
        textIndex: undefined,
        items: task.items.map((item) => (item.image ? { ...item, image: undefined, hadImage: true } : item)),
        history: compactHistory(task.history, { keepReads: 12, keepImages: 0 }),
      };
      await chrome.storage.local.set({ [`task:${task.id}`]: stored });
      await this.saveIndex();
    };
    if (now) return write();
    this.saveTimers.set(task.id, setTimeout(write, 800));
  }

  saveIndex() {
    return chrome.storage.local.set({ [INDEX_KEY]: this.summaries });
  }

  /** Keep the newest MAX_KEPT tasks. */
  prune() {
    const removable = this.summaries.slice(MAX_KEPT).filter((s) => !this.running.has(s.id));
    for (const old of removable) this.delete(old.id);
  }

  /** Extension API calls reset the service worker's idle timer; tick one while work runs. */
  updateKeepAlive() {
    if (this.running.size && !this.keepAlive) {
      this.keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
    } else if (!this.running.size && this.keepAlive) {
      clearInterval(this.keepAlive);
      this.keepAlive = null;
    }
  }
}
