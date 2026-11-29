// Turns the page into a small, structured description for the model, and refs back into elements.

import type { ElementHandle, JSHandle, Locator, Page } from "playwright-core";
import type { Target } from "./driver.js";
import { DESCRIBE, EXTRACT, IS_SAME } from "./page-script.js";
import { redact, safeUrl } from "./sensitive.js";
import { within, type BrowserSession } from "./session.js";
import { BrowserError } from "./types.js";

export const LIMITS = { text: 6000, elements: 80, links: 30 };
const MAX_CANDIDATES = 30;

export interface Description {
  tag: string;
  type: string;
  role: string;
  name: string;
  href: string;
  placeholder: string;
  secret: "password" | "payment" | "secret" | null;
  submits: boolean;
  inForm: boolean;
  formTarget: string;
  formMethod: string;
  formHasSecret: boolean;
  disabled: boolean;
  readOnly: boolean;
  expands: boolean;
  scripted: boolean;
  editable: boolean;
}

export interface ElementInfo extends Description {
  path: string;
  onScreen: boolean;
  filled?: boolean;
  selected?: string;
  options?: string[];
  checked?: boolean;
}

export interface PageSnapshot {
  page: Page;
  nodes: JSHandle;
  refs: Map<string, { index: number; info: ElementInfo }>;
}

let counter = 0;

/** Refs are never reused, so one from an earlier page can't quietly mean something else. */
export const nextRef = () => `e${(counter = (counter % 999_999) + 1)}`;

export function elementLine(ref: string, e: ElementInfo): Record<string, unknown> {
  return {
    ref, role: e.role, name: redact(e.name),
    ...(e.secret ? { sensitive: true } : {}),
    ...(e.filled !== undefined && !e.secret ? { filled: e.filled } : {}),
    ...(e.selected !== undefined ? { selected: e.selected, options: e.options } : {}),
    ...(e.checked !== undefined ? { checked: e.checked } : {}),
    ...(e.disabled ? { disabled: true } : {}),
    ...(e.onScreen ? {} : { off_screen: true }),
  };
}

export async function takeSnapshot(session: BrowserSession): Promise<Record<string, unknown>> {
  const page = session.page();
  const handle = await within(page.evaluateHandle(EXTRACT, LIMITS), session.options.actionMs);
  const info = await (await handle.getProperty("info")).jsonValue();
  const nodes = await handle.getProperty("nodes");
  void handle.dispose().catch(() => {});
  const refs: PageSnapshot["refs"] = new Map();
  const names = (info.elements as ElementInfo[]).map((e, index) => {
    const ref = nextRef();
    refs.set(ref, { index, info: e });
    return ref;
  });
  void session.snapshot?.nodes.dispose().catch(() => {});
  session.snapshot = { page, nodes, refs };
  return shapePage(info, names, page.url(), session.state.title);
}

/** What the model is shown of a page. */
export function shapePage(info: any, refs: string[], url: string, title: string): Record<string, unknown> {
  return {
    url: safeUrl(url),
    title,
    text: redact(info.text),
    ...(info.truncated ? { text_truncated: true } : {}),
    elements: (info.elements as ElementInfo[]).map((e, i) => elementLine(refs[i]!, e)),
    ...(info.moreElements ? { more_elements: true } : {}),
    links: cleanLinks(info.links),
    ...(info.moreLinks ? { more_links: true } : {}),
    scroll: info.scroll,
    ...(info.challenge ? { note: "The page shows a CAPTCHA or security check. Do not try to solve it; tell the user." } : {}),
  };
}

export const cleanLinks = (links: { text: string; url: string }[]) =>
  links.map(({ text, url }) => ({ text: redact(text), url: safeUrl(url, 300) })).filter((link) => link.url);

export interface Located extends Target {
  handle: ElementHandle;
  locator: Locator;
}

/** The element's current description, straight from the page. */
export async function describeNow(handle: ElementHandle, ms: number): Promise<Description> {
  const now = await within(handle.evaluate(DESCRIBE) as Promise<Description | null>, ms).catch((error) => {
    if (error instanceof BrowserError) throw error;
    return null;
  });
  if (!now) throw new BrowserError("stale_ref", "That element is no longer on the page. Call read_page again.");
  return now;
}

/**
 * A locator for a ref. Accessible ways of finding the element are tried first, and whatever matches
 * must be the very element read_page reported, so two buttons with one name are never confused.
 */
export async function locate(session: BrowserSession, ref: string): Promise<Located> {
  const page = session.page();
  const snapshot = session.snapshot;
  if (!snapshot || snapshot.page !== page) {
    throw new BrowserError("stale_ref", "The page has changed since it was read. Call read_page first.");
  }
  const entry = snapshot.refs.get(ref);
  if (!entry) throw new BrowserError("unknown_ref", `There is no element ${ref} on this page. Call read_page to get current refs.`);
  const ms = session.options.actionMs;
  let handle: ElementHandle | null = null;
  try {
    handle = (await within(snapshot.nodes.getProperty(String(entry.index)), ms)).asElement();
  } catch (error) {
    if (error instanceof BrowserError) throw error;
  }
  if (!handle) throw new BrowserError("stale_ref", "The page has changed since it was read. Call read_page again.");
  const description = await describeNow(handle, ms);

  const { role, name, placeholder, editable } = description;
  const candidates: Locator[] = [];
  if (name) {
    candidates.push(page.getByRole(role as Parameters<Page["getByRole"]>[0], { name, exact: true }));
    if (editable) candidates.push(page.getByLabel(name, { exact: true }));
    else candidates.push(page.getByText(name, { exact: true }));
  }
  if (placeholder) candidates.push(page.getByPlaceholder(placeholder, { exact: true }));
  candidates.push(page.locator(`css=${entry.info.path}`));

  const search = async (): Promise<Locator | null> => {
    for (const candidate of candidates) {
      try {
        const count = Math.min(await candidate.count(), MAX_CANDIDATES);
        for (let i = 0; i < count; i++) {
          const one = candidate.nth(i);
          if (await one.evaluate(IS_SAME, handle, { timeout: 1000 })) return one;
        }
      } catch {
        // An unusual role or a page in motion: try the next way of finding it.
      }
    }
    return null;
  };
  const locator = await within(search(), ms);
  if (!locator) {
    throw new BrowserError("ambiguous", "That element could not be found again with certainty. Call read_page and choose another.");
  }
  return { ref, handle, locator, description };
}
