// Key names the model writes ("Enter", "cmd+a", "shift+Tab") -> CDP Input.dispatchKeyEvent fields.
// Pure, so it is unit-tested without a browser.

const NAMED = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
};
const ALIASES = {
  return: "enter", esc: "escape", del: "delete", up: "arrowup", down: "arrowdown",
  left: "arrowleft", right: "arrowright", pgup: "pageup", pgdn: "pagedown", spacebar: "space",
};
for (let n = 1; n <= 12; n++) NAMED[`f${n}`] = { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };

// CDP modifier bits.
const ALT = 1, CTRL = 2, META = 4, SHIFT = 8;
const MODIFIERS = {
  alt: ALT, option: ALT, opt: ALT,
  ctrl: CTRL, control: CTRL,
  meta: META, cmd: META, command: META, super: META, win: META,
  shift: SHIFT,
};

const PUNCTUATION = {
  ";": [186, "Semicolon"], "=": [187, "Equal"], ",": [188, "Comma"], "-": [189, "Minus"],
  ".": [190, "Period"], "/": [191, "Slash"], "`": [192, "Backquote"], "[": [219, "BracketLeft"],
  "\\": [220, "Backslash"], "]": [221, "BracketRight"], "'": [222, "Quote"],
};

// Shortcuts whose effect is an editor command, not a key a page listens for. Synthetic key events
// don't trigger the browser's own editing commands, so CDP needs them named explicitly.
const EDIT_COMMANDS = { a: "selectAll", c: "copy", x: "cut", v: "paste", z: "undo", y: "redo" };

/**
 * One combo like "cmd+shift+z" -> { key, code, keyCode, text?, modifiers, commands? }.
 * "mod" means the platform's primary modifier (Cmd on macOS, Ctrl elsewhere).
 */
export function parseKeyCombo(combo, isMac = false) {
  const raw = String(combo).trim();
  if (!raw) throw new Error("Empty key.");
  // A trailing "+" is the plus key itself ("ctrl++").
  const parts = raw.endsWith("++") ? [...raw.slice(0, -2).split("+"), "+"] : raw.split("+");
  const keyName = parts.pop();
  let modifiers = 0;
  for (const part of parts) {
    const name = part.trim().toLowerCase();
    const bit = name === "mod" ? (isMac ? META : CTRL) : MODIFIERS[name];
    if (!bit) throw new Error(`Unknown modifier "${part}" in "${raw}".`);
    modifiers |= bit;
  }

  const lower = keyName.toLowerCase();
  const named = NAMED[ALIASES[lower] ?? lower];
  let spec;
  if (named) {
    spec = { ...named };
  } else if ([...keyName].length === 1) {
    const ch = keyName;
    if (/[a-z]/i.test(ch)) {
      const upper = ch.toUpperCase();
      const shifted = (modifiers & SHIFT) !== 0 || ch === upper;
      spec = { key: shifted ? upper : ch.toLowerCase(), code: `Key${upper}`, keyCode: upper.charCodeAt(0) };
    } else if (/[0-9]/.test(ch)) {
      spec = { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0) };
    } else if (PUNCTUATION[ch]) {
      const [keyCode, code] = PUNCTUATION[ch];
      spec = { key: ch, code, keyCode };
    } else {
      spec = { key: ch, code: "", keyCode: 0 };
    }
    spec.text = spec.key;
  } else {
    throw new Error(`Unknown key "${keyName}".`);
  }

  // A chord with Ctrl/Cmd/Alt types nothing.
  if (modifiers & (CTRL | META | ALT)) delete spec.text;
  spec.modifiers = modifiers;

  if (modifiers & (CTRL | META)) {
    let command = EDIT_COMMANDS[spec.key.toLowerCase()];
    if (command === "undo" && modifiers & SHIFT) command = "redo";
    if (command) spec.commands = [command];
  }
  return spec;
}

/**
 * One printable character as a key event, or null when it needs Input.insertText instead
 * (emoji, accented letters, anything outside printable ASCII).
 *
 * Typing with real key events matters: widgets that drive autocomplete, shortcuts, or counters
 * from keydown/keyup see nothing from insertText, which only fires beforeinput/input.
 */
export function keySpecForChar(char) {
  if ([...String(char)].length !== 1) return null;
  const code = char.codePointAt(0);
  if (code < 0x20 || code > 0x7e) return null;
  if (char === " ") return { key: " ", code: "Space", keyCode: 32, text: " " };
  if (/[a-z]/i.test(char)) {
    const upper = char.toUpperCase();
    return { key: char, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: char };
  }
  if (/[0-9]/.test(char)) return { key: char, code: `Digit${char}`, keyCode: char.charCodeAt(0), text: char };
  const punctuation = PUNCTUATION[char];
  if (punctuation) return { key: char, code: punctuation[1], keyCode: punctuation[0], text: char };
  return { key: char, code: "", keyCode: 0, text: char };
}

/** "ctrl+a Backspace Enter" -> one spec per whitespace-separated combo. */
export function parseKeySequence(sequence, isMac = false) {
  const combos = String(sequence).trim().split(/\s+/).filter(Boolean);
  if (combos.length === 0) throw new Error("No keys given.");
  return combos.map((combo) => parseKeyCombo(combo, isMac));
}
