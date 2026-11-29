// What must never reach the model, the screen, a log or the history.

/** Passes the check digit every payment card number has. */
function isCardNumber(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const CARD = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;
const SECRET = /\b(?:sk-[\w-]{16,}|adral_live_[\w-]{8,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\w-]{10,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]+)/g;
const REMOVED = "[removed]";

/** True if text the model wants to type is itself a card number or a credential. */
export function looksSecret(text: string): boolean {
  return redact(text) !== text;
}

export function redact(text: string): string {
  return text
    .replace(CARD, (match) => (isCardNumber(match.replace(/\D/g, "")) ? REMOVED : match))
    .replace(SECRET, REMOVED);
}

const SECRET_PARAM = /(^|[_-])(token|auth|key|apikey|secret|password|passwd|pwd|session|sid|sig|signature|code|otp|jwt|ticket|credential)s?($|[_-])|token$|key$|secret$/i;

/** A URL as it may be shown and given to the model: no credentials, tokens or fragments. */
export function safeUrl(raw: string, max = 500): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  url.username = url.password = "";
  if (url.hash.includes("=")) url.hash = "";
  for (const name of new Set(url.searchParams.keys())) {
    if (SECRET_PARAM.test(name)) url.searchParams.set(name, "removed");
  }
  const text = redact(url.href);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Runs in every page before its own scripts: shows password and payment fields as dots, so a value
 * the site fills in itself never appears in the preview or a screenshot. A constructed style sheet,
 * because a page's content security policy can forbid inline ones.
 */
export const MASK_SCRIPT = `(() => {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('input[type=password],input[autocomplete^="cc-" i],input[autocomplete*="password" i],input[autocomplete="one-time-code" i],input[name*="card" i],input[id*="card" i],input[name*="cvv" i],input[name*="cvc" i],input[name*="otp" i],input[name*="ssn" i],input[name*="aadhaar" i]{-webkit-text-security:disc!important}');
    const apply = () => { if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; };
    apply();
    document.addEventListener('DOMContentLoaded', apply);
  } catch {}
})()`;
