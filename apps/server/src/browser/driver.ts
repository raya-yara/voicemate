// What BrowserActions needs from a browser. Two things provide it: an isolated Chromium run by this
// server (playwright-driver.ts) and the user's own Chrome through the extension (bridge/). Deciding
// what is allowed happens above this line, once, for both.

import type { Description } from "./extract.js";
import type { ActionState, BrowserOptions, BrowserState } from "./types.js";

/** An element, held by the driver in a way that cannot drift to a different one. */
export interface Target {
  ref: string;
  description: Description;
  handle: unknown;
}

export interface Driver {
  readonly id: string;
  readonly options: BrowserOptions;
  readonly closed: boolean;
  readonly state: BrowserState;
  /** Why the latest navigation or submission was stopped, for the action that caused it. */
  blocked: string | null;

  use<T>(work: () => Promise<T>): Promise<T>;
  setAction(step: number, name: string, summary: string, state: ActionState): void;
  fail(error: string): void;

  /** The current page's address, exactly as the browser has it. */
  url(): string;
  /** Changes whenever the page being worked on is a different one. */
  pageId(): string;
  /** Rejects if `url`, or the page now open, is somewhere it must not be. */
  guard(url?: string): Promise<void>;
  open(url: string, signal: AbortSignal): Promise<{ status: number | null; blocked: boolean }>;
  leave(): Promise<void>;
  /** Wait for what was done to take effect. `expects`: it should lead to another page, which may be slow to begin. */
  settle(signal: AbortSignal, expects?: boolean): Promise<void>;

  snapshot(): Promise<Record<string, unknown>>;
  text(max: number): Promise<{ text: string; truncated: boolean }>;
  textOf(target: Target, max: number): Promise<{ text: string; truncated: boolean } | null>;
  links(max: number): Promise<{ links: { text: string; url: string }[]; truncated: boolean }>;
  scroll(screens: number): Promise<{ at: number; height: number; screen: number }>;
  screenshot(full: boolean): Promise<Buffer>;
  showFrame(jpeg: Buffer): void;

  locate(ref: string): Promise<Target>;
  describe(target: Target): Promise<Description>;
  click(target: Target, signal: AbortSignal): Promise<void>;
  fill(target: Target, text: string, signal: AbortSignal): Promise<void>;
  enter(target: Target, signal: AbortSignal): Promise<void>;
  /** Form submissions may leave the page only while an approved action is being carried out. */
  allowSubmit<T>(work: () => Promise<T>): Promise<T>;
}

/** Gives each conversation its driver, and knows whether anyone is watching. */
export interface DriverHost {
  driver(id: string): Promise<Driver>;
  viewers(id: string): number;
}
