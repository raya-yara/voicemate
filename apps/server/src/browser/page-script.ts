// The fixed functions VoiceMate runs inside pages to see what is on them. The model cannot supply or
// alter any of this. Kept as source text because build tools add helpers to functions that do not
// exist inside a page.

const LIB = String.raw`
const clean = (s, max) => {
  const t = String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};
const visibility = new WeakMap();
const visible = (el) => {
  const known = visibility.get(el);
  if (known !== undefined) return known;
  const check = () => {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
    if (el.closest('[aria-hidden="true"],[inert]')) return false;
    const style = getComputedStyle(el);
    if (style.display === 'contents') return true;
    if (parseFloat(style.fontSize) < 2) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return style.display === 'inline' || style.overflow === 'visible' && el.childElementCount > 0;
    if (r.width <= 1 && r.height <= 1) return false;
    if (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)') return false;
    return r.right + scrollX > 0 && r.bottom + scrollY > 0;
  };
  const result = check() && (!el.parentElement || el.parentElement === document.documentElement || visible(el.parentElement));
  visibility.set(el, result);
  return result;
};
const onScreen = (el) => {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
};
const FIELD = 'input,select,textarea';
const textOf = (el) => clean(el.matches(FIELD) ? '' : el.innerText ?? el.textContent, 100);
// A label's own words, without those of the control it wraps.
const labelText = (node) => node.nodeType === 3 ? node.data
  : node.nodeType !== 1 || node.matches('input,select,textarea,button') || !node.checkVisibility() ? ''
  : [...node.childNodes].map(labelText).join(' ');
const nameOf = (el) => {
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const t = clean(by.split(/\s+/).map((id) => { const n = el.getRootNode().getElementById?.(id); return n ? textOf(n) : ''; }).join(' '), 100);
    if (t) return t;
  }
  const label = clean(el.getAttribute('aria-label'), 100);
  if (label) return label;
  if (el.matches(FIELD)) {
    const l = clean([...(el.labels ?? [])].map((n) => labelText(n)).join(' '), 100);
    if (l) return l;
    if (el.matches('input[type=submit],input[type=button],input[type=reset]')) return clean(el.value || el.type, 100);
    return clean(el.alt || el.getAttribute('placeholder') || el.title || el.name, 100);
  }
  return textOf(el) || clean(el.querySelector('img[alt]')?.alt || el.querySelector('svg title')?.textContent || el.title, 100);
};
const ROLES = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button' };
const INPUT_ROLES = { submit: 'button', button: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox' };
const roleOf = (el) => {
  const given = (el.getAttribute('role') ?? '').trim().split(/\s+/)[0];
  if (given) return given.toLowerCase();
  if (el.tagName === 'INPUT') return INPUT_ROLES[el.type] ?? 'textbox';
  if (el.isContentEditable) return 'textbox';
  return ROLES[el.tagName] ?? 'button';
};
const SECRET_WORDS = /pass.?(word|code|phrase|key)|passwd|\bpwd\b|\bpin\b|pin.?(code|number)|cvv|cvc|card.?(number|num|no|holder|exp)|credit.?card|debit.?card|cc.?(num|exp|name|csc)|security.?code|expir(y|ation)|\botp\b|one.?time|(verification|auth\w*|2fa|mfa|login|sms).?code|two.?factor|iban|swift|routing|account.?(number|num|no)\b|sort.?code|\bupi\b|\bssn\b|social.?security|aadhaa?r|passport|\bpan\b.?(card|number|no)?|national.?id|driv\w+.?licen|secret|api.?key|access.?token|seed.?phrase|private.?key|recovery.?(code|phrase)/i;
const secretKind = (el) => {
  if (!el.matches('input,textarea,[contenteditable]')) return null;
  if (el.type === 'password') return 'password';
  if (['submit', 'button', 'reset', 'image', 'checkbox', 'radio'].includes(el.type)) return null;
  const auto = (el.getAttribute('autocomplete') ?? '').toLowerCase();
  if (/\bcc-/.test(auto)) return 'payment';
  if (/password|one-time-code/.test(auto)) return 'password';
  const hidden = getComputedStyle(el).webkitTextSecurity;
  if (hidden && hidden !== 'none') return 'secret';
  const words = [el.name, el.id, el.getAttribute('placeholder'), nameOf(el), el.getAttribute('aria-describedby') ? '' : el.title]
    .map((s) => String(s ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')).join(' | ');
  return SECRET_WORDS.test(words) ? 'secret' : null;
};
const formOf = (el) => el.form ?? el.closest?.('form') ?? null;
const describe = (el) => {
  const form = formOf(el);
  let target = '';
  if (form) { try { target = new URL(form.getAttribute('action') || location.href, document.baseURI).href; } catch {} }
  const type = (el.type && typeof el.type === 'string' ? el.type : '').toLowerCase();
  const href = el.tagName === 'A' && el.hasAttribute('href') ? el.href : '';
  return {
    tag: el.tagName.toLowerCase(), type, role: roleOf(el), name: nameOf(el), href,
    placeholder: clean(el.getAttribute('placeholder'), 100),
    secret: secretKind(el),
    submits: !!form && (el.matches('input[type=submit],input[type=image]') || el.tagName === 'BUTTON' && type === 'submit'),
    inForm: !!form, formTarget: target, formMethod: form ? (form.getAttribute('method') || 'get').toLowerCase() : '',
    formHasSecret: !!form && [...form.elements].some((f) => f.type === 'password' || f.matches?.('input[autocomplete^="cc-"]')),
    disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true', readOnly: !!el.readOnly,
    expands: el.hasAttribute('aria-expanded') || el.tagName === 'SUMMARY',
    scripted: ['data-method', 'data-confirm', 'data-turbo-method', 'data-remote', 'hx-post', 'hx-delete', 'hx-put', 'hx-patch'].some((a) => el.hasAttribute(a)),
    editable: el.matches('textarea,select') || el.isContentEditable || el.tagName === 'INPUT' && !['submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file', 'hidden', 'range', 'color'].includes(type),
  };
};
const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=""],[contenteditable="true"],' +
  ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton'].map((r) => '[role=' + r + ']').join(',') + ',[onclick]';
const everything = (root, selector, out, max) => {
  for (const el of root.querySelectorAll('*')) {
    if (out.length >= max) return out;
    if (el.matches(selector)) out.push(el);
    if (el.shadowRoot) everything(el.shadowRoot, selector, out, max);
  }
  return out;
};
const cssPath = (el) => {
  const parts = [];
  for (let n = el; n && n.nodeType === 1 && parts.length < 40; n = n.parentElement) {
    const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [];
    parts.unshift(n.tagName.toLowerCase() + (same.length > 1 ? ':nth-of-type(' + (same.indexOf(n) + 1) + ')' : ''));
  }
  return parts.join(' > ');
};
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'SELECT', 'OPTION', 'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'INPUT', 'HEAD']);
const readText = (root, max) => {
  let out = '', nodes = 0, cut = false;
  const walk = (node) => {
    if (cut) return;
    if (++nodes > 30000 || out.length > max) { cut = true; return; }
    if (node.nodeType === 3) {
      const t = clean(node.data, max + 1);
      if (t && node.parentElement && visible(node.parentElement)) out += (out && !out.endsWith('\n') ? ' ' : '') + t;
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    let block = false;
    if (node.nodeType === 1) {
      if (SKIP.has(node.tagName.toUpperCase())) return;
      if (node.matches('[contenteditable=""],[contenteditable="true"]') && secretKind(node)) return;
      const display = getComputedStyle(node).display;
      if (display === 'none') return;
      block = !display.startsWith('inline') && display !== 'contents';
      if (block && out && !out.endsWith('\n')) out += '\n';
    }
    const children = node.tagName === 'SLOT' && node.assignedNodes().length ? node.assignedNodes()
      : node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
    for (const child of children) walk(child);
    if (block && out && !out.endsWith('\n')) out += '\n';
  };
  walk(root);
  return { text: out.slice(0, max).trim(), truncated: cut || out.length > max };
};
const mainOf = () => {
  for (const el of document.querySelectorAll('main,[role=main],article')) if (visible(el) && (el.innerText ?? '').length > 200) return el;
  return document.body ?? document.documentElement;
};
const linksOf = (max) => {
  const seen = new Set(), links = [];
  let more = false;
  for (const el of everything(document, 'a[href]', [], 3000)) {
    if (!/^https?:/.test(el.href) || seen.has(el.href) || !visible(el)) continue;
    const text = nameOf(el);
    if (!text) continue;
    if (links.length >= max) { more = true; break; }
    seen.add(el.href);
    links.push({ text, url: el.href });
  }
  return { links, truncated: more };
};
`;

const make = (param: string, body: string) => new Function(param, `${LIB}\n${body}`) as (...args: any[]) => any;

const EXTRACT_BODY = String.raw`
  const found = everything(document, INTERACTIVE, [], 2000).filter(visible);
  // What the user is looking at first; otherwise page order.
  const order = [...found.filter(onScreen), ...found.filter((el) => !onScreen(el))].slice(0, limits.elements);
  const nodes = found.filter((el) => order.includes(el));
  const info = nodes.map((el) => {
    const d = describe(el);
    const filled = el.matches('input,textarea') ? String(el.value ?? '') !== '' : el.isContentEditable ? (el.innerText ?? '').trim() !== '' : undefined;
    return { ...d, path: cssPath(el), onScreen: onScreen(el),
      ...(d.editable && el.tagName !== 'SELECT' ? { filled } : {}),
      ...(el.tagName === 'SELECT' ? { selected: clean(el.selectedOptions[0]?.label, 60), options: [...el.options].slice(0, 20).map((o) => clean(o.label, 40)) } : {}),
      ...(['checkbox', 'radio', 'switch'].includes(d.role) ? { checked: el.checked ?? el.getAttribute('aria-checked') === 'true' } : {}),
    };
  });
  return { nodes, info: { ...readText(mainOf(), limits.text), ...((l) => ({ links: l.links, moreLinks: l.truncated }))(linksOf(limits.links)),
    elements: info, moreElements: found.length > nodes.length, challenge: !!document.querySelector('iframe[src*="captcha" i],iframe[src*="challenges.cloudflare"],#challenge-form,.g-recaptcha,.h-captcha'),
    scroll: { at: Math.round(scrollY), height: Math.round(document.documentElement.scrollHeight), screen: innerHeight } } };`;

/** The page's text, links and interactive elements; `nodes` are the elements themselves, in order. */
export const EXTRACT = make("limits", EXTRACT_BODY);

export const READ_TEXT = make("max", "return readText(mainOf(), max);");
export const READ_ELEMENT = new Function("el", "max", `${LIB}\nreturn secretKind(el) || el.matches('input,textarea,select') ? null : readText(el, max);`) as (...args: any[]) => any;
export const READ_LINKS = make("max", "return linksOf(max);");
/** One element as it is right now, or null if it has left the page. */
export const DESCRIBE = make("el", "return el.isConnected ? describe(el) : null;");
export const IS_SAME = new Function("el", "other", "return el === other;") as (...args: any[]) => any;
export const SCROLL_BY = new Function("screens", "scrollBy({ top: screens * innerHeight * 0.85, behavior: 'instant' }); return { at: Math.round(scrollY), height: Math.round(document.documentElement.scrollHeight), screen: innerHeight };") as (...args: any[]) => any;

/**
 * The same functions for the extension, which must ship its own copy. They run in its isolated world,
 * where the page can't see or change them. Written to the extension by scripts/extension-page.ts.
 */
export const EXTENSION_PAGE = `// Generated from apps/server/src/browser/page-script.ts. Do not edit: run
//   pnpm --filter @voicemate/server extension-page
(() => {
if (globalThis.__voicemate) return;
${LIB}
const extract = (limits) => {${EXTRACT_BODY}
};
let named = new Map(), pendingNodes = [];
const get = (ref) => { const el = named.get(ref)?.deref(); return el?.isConnected ? el : null; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (code, message) => ({ error: { code, message } });
const GONE = fail('stale_ref', 'That element is no longer on the page. Call read_page again.');
const CHANGED = fail('stale_ref', 'That element changed, so nothing was done. Call read_page again.');
// Compared key by key: on its way here Chrome reorders an object's keys and drops its nulls.
const matches = (el, expect) => { const now = describe(el); return !!expect && Object.keys(now).every((k) => now[k] === (expect[k] ?? null)); };
globalThis.__voicemate = {
  info: () => ({ url: location.href, title: document.title, ready: document.readyState, status: performance.getEntriesByType('navigation')[0]?.responseStatus || null }),
  snapshot: (limits) => { const { nodes, info } = extract(limits); pendingNodes = nodes; return info; },
  name: (refs) => { named = new Map(refs.map((ref, i) => [ref, new WeakRef(pendingNodes[i])])); pendingNodes = []; return true; },
  text: (max) => readText(mainOf(), max),
  links: (max) => linksOf(max),
  scroll: (screens) => { scrollBy({ top: screens * innerHeight * 0.85, behavior: 'instant' }); return { at: Math.round(scrollY), height: Math.round(document.documentElement.scrollHeight), screen: innerHeight }; },
  textOf: (ref, max) => { const el = get(ref); if (!el) return GONE; return { value: secretKind(el) || el.matches('input,textarea,select') ? null : readText(el, max) }; },
  describe: (ref) => { const el = get(ref); return el ? describe(el) : null; },
  // Where to click, once the element holds still and nothing covers it, and only if it is still exactly what was expected.
  async point(ref, expect, ms) {
    const until = Date.now() + ms;
    let last = null, why = 'It is not visible.';
    for (let first = true; first || Date.now() < until; first = false) {
      const el = get(ref);
      if (!el) return GONE;
      if (!matches(el, expect)) return CHANGED;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getClientRects()[0];
      if (r && r.width >= 1 && r.height >= 1) {
        const x = Math.round(Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1)), y = Math.round(Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1));
        let hit = document.elementFromPoint(x, y);
        while (hit?.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
        const within = (node) => { for (let n = node; n; n = n.parentNode ?? n.host) if (n === el) return true; return false; };
        if (last && Math.abs(last.x - x) < 2 && Math.abs(last.y - y) < 2) {
          if (hit && (within(hit) || hit.closest?.('label')?.control === el)) return { value: { x, y } };
          why = 'Something else on the page is covering it.';
        } else why = 'It keeps moving.';
        last = { x, y };
      }
      await sleep(60);
    }
    return fail('timeout', 'The action timed out. ' + why);
  },
  // Ready for text to be typed over what is there. Refuses a private field whatever the server says.
  focus(ref, expect) {
    const el = get(ref);
    if (!el) return GONE;
    if (!matches(el, expect)) return CHANGED;
    if (secretKind(el)) return fail('sensitive', 'That is a private field. VoiceMate never fills these in.');
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    el.focus({ preventScroll: true });
    if (el.select) el.select();
    else { const range = document.createRange(); range.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(range); }
    return this.focused(ref) ? { value: true } : fail('unsupported', 'That element cannot be typed into.');
  },
  focused(ref) {
    const el = get(ref);
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return !!el && (active === el || el.isContentEditable && el.contains(active)) && !secretKind(el);
  },
  choose(ref, expect, label) {
    const el = get(ref);
    if (!el) return GONE;
    if (!matches(el, expect)) return CHANGED;
    const option = [...el.options].find((o) => clean(o.label, 200) === clean(label, 200) && !o.disabled);
    if (!option) return fail('unsupported', 'There is no such choice.');
    el.value = option.value;
    for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
    return { value: true };
  },
  // What text and Enter would go to, right before they are sent.
  ready(ref, expect) { const el = get(ref); return !el ? GONE : !matches(el, expect) ? CHANGED : this.focused(ref) ? { value: true } : fail('stale_ref', 'The field lost focus, so nothing was done. Call read_page again.'); },
};
})();
`;
