// Which actions need the user's approval. Decided from the real element, never from what the model
// says about it. Anything not recognised as harmless needs approval.

import type { Description } from "./extract.js";

const CONSEQUENTIAL = new RegExp(String.raw`\b(${[
  "buy", "pay", "payment", "purchase", "order", "checkout", "check out", "subscribe", "unsubscribe", "donate", "bid", "book", "reserve",
  "add to (cart|bag|basket)", "send", "submit", "post", "publish", "share", "reply", "comment", "tweet", "repost", "retweet", "message", "invite",
  "delete", "remove", "erase", "clear", "discard", "trash", "archive", "deactivate", "close account", "disable", "enable", "reset", "revoke",
  "save", "update", "change", "edit", "apply", "confirm", "approve", "accept", "agree", "allow", "authori[sz]e", "grant", "continue", "proceed",
  "sign ?in", "log ?in", "sign ?up", "sign ?out", "log ?out", "register", "create", "join", "connect", "install", "download", "upload", "import",
  "transfer", "withdraw", "deposit", "follow", "unfollow", "like", "vote", "report", "block", "start", "get started", "try",
].join("|")})\b`, "i");

const HARMLESS = /^(next|previous|prev|back|forward|close|dismiss|menu|open menu|main menu|(open|close|toggle)( the)? (menu|navigation|sidebar|search)|show (more|less|all)|see (more|less|all)|view (more|less|all)|read more|load more|more|less|expand( all)?|collapse( all)?|filters?|sort( by)?|zoom (in|out)|skip( to)?( main)?( content)?|page \d+|\d{1,3}|hide|help|home|reject( all)?|decline( all)?|no,? thanks|not now|[‹›«»<>×✕x])$/i;

const CONSEQUENTIAL_PATH = /(^|[/_.=&?-])(log-?out|sign-?out|delete|remove|destroy|unsubscribe|deactivate|checkout|purchase|buy|pay|payment|confirm|approve|authorize|accept|cancel|revoke|transfer|withdraw|add-?to-?cart|vote|unfollow|follow|like)(?=$|[/_.=&?-])/i;

export function urlNeedsApproval(raw: string): boolean {
  try {
    const url = new URL(raw);
    return CONSEQUENTIAL_PATH.test(decodeURIComponent(url.pathname)) ||
      [...url.searchParams].some(([name, value]) => CONSEQUENTIAL_PATH.test(name) || (value.length < 30 && /^(action|do|cmd|op|operation|method)$/i.test(name) && CONSEQUENTIAL_PATH.test(value)));
  } catch {
    return true;
  }
}

/** Why clicking this needs approval, or null if it doesn't. */
export function clickNeedsApproval(e: Description): string | null {
  if (e.submits) return "This submits a form.";
  if (e.scripted) return "This sends a request to the site.";
  if (e.formHasSecret && !e.editable) return "This is part of a sign-in or payment form.";
  // Headlines contain words like "order" and "post", so for links only short, button-like text counts.
  const labelled = e.name.split(" ").length <= (e.tag === "a" ? 4 : 12) && CONSEQUENTIAL.test(e.name);
  const isLink = e.tag === "a" && e.role === "link" && /^https?:/.test(e.href);
  if (isLink) {
    if (urlNeedsApproval(e.href)) return "This link may change something.";
    return labelled ? "This link may change something." : null;
  }
  if (e.editable) return null; // putting the cursor in a field
  if (labelled) return "This may change, send or buy something.";
  if (e.role === "switch") return "This may change a setting.";
  if (["tab", "checkbox", "radio", "option"].includes(e.role)) return null;
  if (e.expands && !e.inForm) return null;
  if (!e.inForm && HARMLESS.test(e.name)) return null;
  return "What this button does could not be determined.";
}

/** Why typing here needs approval, or null if it doesn't. */
export function typeNeedsApproval(e: Description, submit: boolean): string | null {
  if (e.formHasSecret) return "This is a sign-in or payment form.";
  if (submit) return "Pressing Enter here submits what was typed.";
  return null;
}
