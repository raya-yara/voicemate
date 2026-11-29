// Adral's agent on top of the forked engine (engine/): which tools the side-panel and scheduled
// agent may use, how a task starts on a tab, and how engine results (MCP content blocks) become
// what the agent loop and the transcript need.

import { Session } from "../engine/engine.js";
import { AGENT_TOOLS, DEV_TOOLS } from "./agent.js";
import { appendToLog, countOrder, dayKey, describeOrder, validateOrder } from "./trading.js";
import { summarize, unpackResult } from "./results.js";

const PAGE_TEXT_LIMIT = 20000;
const READ_PAGE_DEFAULT_CHARS = 15000;

/** A tool failure the model should see and recover from. */
export class ToolError extends Error {}
/** The user took the browser back (cancelled Chrome's debugging bar); the task stops. */
export class UserCanceledError extends Error {}

/** The tab a new task starts on: the active tab in `windowId`, else wherever the user last was. */
export async function pickTab(windowId) {
  const extensionPage = chrome.runtime.getURL("");
  const usable = (tab) => tab && !(tab.url ?? "").startsWith(extensionPage);
  if (windowId != null) {
    const [tab] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
    if (usable(tab)) return tab;
  }
  const active = (await chrome.tabs.query({ active: true })).filter(usable);
  active.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  return active[0] ?? null;
}

/**
 * One task's hold on the browser: an engine Session with Adral's guardrails on.
 * `foreground` sessions work beside the user; background ones (scheduled tasks) open their own
 * unfocused window.
 */
export class AgentSession {
  constructor({ groupTitle = "VoiceMate", foreground = true, dev = false, onTabChange } = {}) {
    this.dev = dev;
    this.engine = new Session({ title: groupTitle, background: !foreground, agent: true, onTab: onTabChange });
  }

  /** Tabs this task opened (a scheduled run closes them when it finishes cleanly). */
  get opened() {
    return this.engine.opened;
  }

  /**
   * Start a task: at `url` in a fresh window, on `tabId`, on the user's active tab in `windowId`,
   * or (with `noTab`) with nothing open yet. Resolves to the starting tab or null.
   */
  async begin({ tabId, url, windowId, noTab = false } = {}) {
    if (url) {
      await this.engine.ensureTabGroup(true);
      const [tab] = await this.engine.tabs();
      await this.engine.call("navigate", { tabId: tab.id, url });
      return chrome.tabs.get(tab.id);
    }
    if (tabId == null && !noTab) tabId = (await pickTab(windowId))?.id;
    const tab = tabId == null ? null : await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return null;
    await this.engine.addTab(tab.id);
    this.engine.onTab(tab);
    return tab;
  }

  /** What this turn is allowed to do, set by runTurn before the model is asked anything. */
  beginTurn({ lastUserText = "", trading = null, unattended = false } = {}) {
    this.turn = { lastUserText, trading, unattended };
  }

  /** Run one tool. Resolves to { text, summary, image? }; throws ToolError for the model. */
  async run(name, args = {}) {
    if (name === "place_order") return this.#placeOrder(args);
    if (!AGENT_TOOLS.has(name) && !(this.dev && DEV_TOOLS.has(name))) {
      throw new ToolError(`There is no tool named "${name}".`);
    }
    const call = name === "read_page" ? { max_chars: READ_PAGE_DEFAULT_CHARS, ...args } : args;
    let result;
    try {
      result = await this.engine.call(name, call);
    } catch (error) {
      throw new UserCanceledError(error.message); // the engine only throws once the user took over
    }
    let { text, image } = unpackResult(result);
    if (result.isError) throw new ToolError(text);
    if (name === "get_page_text" && text.length > PAGE_TEXT_LIMIT) {
      text = `${text.slice(0, PAGE_TEXT_LIMIT)}\n… (truncated; use find or read_page for specific parts)`;
    }
    return { text, image, summary: summarize(name, args, text) };
  }

  /**
   * Place one order, if the user's own limits allow it.
   *
   * The model chooses what to propose; everything after that is this code's. The order is checked
   * against the settings and against today's tally (lib/trading.js), the checked numbers -- not the
   * proposed ones -- are typed into the form, and what happened is written to an audit log the user
   * can read. A refusal comes back as a ToolError, which the model sees and the user reads.
   */
  async #placeOrder(args = {}) {
    const turn = this.turn ?? {};
    if (turn.unattended) {
      throw new ToolError("This task is running unattended; orders are not placed with nobody watching.");
    }
    const { tradingDay = {}, tradingLog = [] } = await chrome.storage.local.get(["tradingDay", "tradingLog"]);
    const today = tradingDay.day === dayKey() ? tradingDay : {};
    const verdict = validateOrder(args, { settings: turn.trading, today, lastUserText: turn.lastUserText });
    if (!verdict.ok) throw new ToolError(verdict.reason);

    const { order } = verdict;
    const { tabId, refs = {} } = args;
    const record = async (outcome, detail) => {
      await chrome.storage.local.set({
        tradingDay: outcome === "placed" ? countOrder(today, order) : { day: dayKey(), ...today },
        tradingLog: appendToLog(tradingLog, { ...order, outcome, ...(detail ? { detail } : {}) }),
      });
    };

    try {
      // The numbers the limits were checked against are the ones that reach the page.
      await this.engine.call("form_input", { tabId, ref: refs.volume, value: String(order.volume) });
      if (order.stopLoss != null && refs.stopLoss) {
        await this.engine.call("form_input", { tabId, ref: refs.stopLoss, value: String(order.stopLoss) });
      }
      await this.engine.call("computer", { tabId, action: "left_click", ref: refs.submit });
    } catch (error) {
      await record("failed", error.message);
      throw new ToolError(`The order was allowed but the form did not take it: ${error.message}`);
    }
    await record("placed");
    const text = `Placed: ${describeOrder(order)}. Read the page to confirm the broker accepted it.`;
    return { text, summary: describeOrder(order) };
  }

  end() {
    return this.engine.end();
  }
}
