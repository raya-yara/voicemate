// Placing an order is the one thing Adral can do that spends money the instant it lands, so the
// decision is not left to the model's judgement on the day: the product owns it. The agent reads
// the broker's form and proposes an order; this module checks it against limits the user set,
// refuses anything outside them, and writes down what happened. The numbers that reach the page
// are the checked ones -- `place_order` types them itself, so "0.01 lots" cannot become "1.0"
// because a model misread a chart.
//
// Off by default, and on a demo account until the user changes both. Nothing here trusts the model:
// every limit is checked against the user's own settings and against their own last message.

/** What is allowed before the user changes anything: nothing, on a demo account. */
export const TRADING_DEFAULTS = {
  /** The tool is not offered to the model at all until this is on. */
  enabled: false,
  /** "demo" | "live". Checked against the account label the agent reads off the page. */
  mode: "demo",
  /** Symbols the agent may trade. Empty means none: an allowlist, never a blocklist. */
  instruments: [],
  /** Largest single order. Lots, as the broker counts them. */
  maxVolumeLots: 0.01,
  /** An order with no stop-loss is refused. */
  requireStopLoss: true,
  /** Orders per day, counted across tasks and schedules. */
  maxOrdersPerDay: 10,
  /** Money the user accepts losing in a day; live trading is refused until it is set. */
  dailyLossCapUsd: 0,
  /** The user's own last message must be a yes before each order. */
  confirmEveryOrder: true,
};

const SIDES = new Set(["buy", "sell"]);
/** Kept small: an audit trail nobody can read is not one. */
const MAX_LOG = 200;

export function normalizeSettings(raw = {}) {
  const merged = { ...TRADING_DEFAULTS, ...raw };
  return {
    ...merged,
    mode: merged.mode === "live" ? "live" : "demo",
    instruments: Array.isArray(merged.instruments)
      ? merged.instruments.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim().toUpperCase())
      : [],
    maxVolumeLots: Number(merged.maxVolumeLots) > 0 ? Number(merged.maxVolumeLots) : 0,
    maxOrdersPerDay: Number.isFinite(Number(merged.maxOrdersPerDay)) ? Number(merged.maxOrdersPerDay) : 0,
    dailyLossCapUsd: Number(merged.dailyLossCapUsd) > 0 ? Number(merged.dailyLossCapUsd) : 0,
    enabled: merged.enabled === true,
    requireStopLoss: merged.requireStopLoss !== false,
    confirmEveryOrder: merged.confirmEveryOrder !== false,
  };
}

/** The day an order counts against, in the user's own timezone. */
export const dayKey = (now = new Date()) =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

/**
 * Is the user's own last message a yes to what was just proposed?
 *
 * Checked against the message the user actually typed, not against the model's account of it: a
 * model that says "you approved this" has not thereby been approved. Deliberately strict -- a
 * sentence that merely contains "ok" somewhere is not a confirmation.
 */
export function isAffirmative(text) {
  if (typeof text !== "string") return false;
  const cleaned = text.trim().toLowerCase().replace(/[.!\s]+$/, "");
  if (cleaned.length > 40) return false;
  return /^(y|ok|okay|yes|yep|yeah|sure|confirm(ed)?|approved?|go ahead|do it|place it|send it|proceed)\b/.test(cleaned);
}

const near = (a, b) => Math.abs(a - b) < 1e-9;

/**
 * Check one proposed order against the user's limits and today's activity.
 *
 * Returns `{ ok: true, order }` with the numbers to type, or `{ ok: false, reason }` -- a sentence
 * written for the model, saying what would have to change.
 */
export function validateOrder(proposed = {}, { settings, today = {}, lastUserText = "", now = new Date() } = {}) {
  const limits = normalizeSettings(settings);
  const refuse = (reason) => ({ ok: false, reason });

  if (!limits.enabled) return refuse("Trading is switched off in VoiceMate's settings. The user turns it on themselves.");

  const instrument = String(proposed.instrument ?? "").trim().toUpperCase();
  if (!instrument) return refuse("Say which instrument to trade.");
  if (!limits.instruments.includes(instrument)) {
    return refuse(limits.instruments.length
      ? `${instrument} is not on the allowed list (${limits.instruments.join(", ")}).`
      : "No instruments are allowed yet; the user adds them in VoiceMate's settings.");
  }

  const side = String(proposed.side ?? "").trim().toLowerCase();
  if (!SIDES.has(side)) return refuse('Side must be "buy" or "sell".');

  const volume = Number(proposed.volume);
  if (!(volume > 0)) return refuse("Volume must be a positive number of lots.");
  if (volume > limits.maxVolumeLots) {
    return refuse(`${volume} lots is over the ${limits.maxVolumeLots} limit for one order. Propose ${limits.maxVolumeLots} or less.`);
  }

  // The account the page says it is, not the one the model assumes: a demo-only setting is worth
  // nothing if nobody checks which account is open.
  const accountLabel = String(proposed.accountLabel ?? "").trim();
  if (!accountLabel) return refuse("Read the account name shown on the page and pass it as accountLabel, so the demo/live setting can be checked.");
  const looksDemo = /\bdemo\b|\bpractice\b|\bpaper\b/i.test(accountLabel);
  if (limits.mode === "demo" && !looksDemo) {
    return refuse(`VoiceMate is set to demo trading and "${accountLabel}" is not a demo account. Switch the broker to its demo account, or the user changes the mode.`);
  }
  if (limits.mode === "live" && looksDemo) {
    return refuse(`VoiceMate is set to live trading but "${accountLabel}" is a demo account. Switch accounts or set the mode to demo.`);
  }

  const price = Number(proposed.price);
  const stopLoss = Number(proposed.stopLoss);
  if (limits.requireStopLoss || Number.isFinite(stopLoss)) {
    if (!(stopLoss > 0)) return refuse("Every order needs a stop-loss. Give stopLoss as a price.");
    if (!(price > 0)) return refuse("Pass the current price so the stop-loss can be checked against it.");
    if (near(stopLoss, price)) return refuse("The stop-loss is the current price; it would close immediately.");
    if (side === "buy" && stopLoss > price) return refuse("On a buy the stop-loss goes below the price.");
    if (side === "sell" && stopLoss < price) return refuse("On a sell the stop-loss goes above the price.");
  }

  if (limits.mode === "live" && !(limits.dailyLossCapUsd > 0)) {
    return refuse("Live trading needs a daily loss cap in VoiceMate's settings. Until it is set, only demo orders go through.");
  }

  const count = Number(today.count) || 0;
  if (limits.maxOrdersPerDay > 0 && count >= limits.maxOrdersPerDay) {
    return refuse(`That is order ${count + 1} today and the limit is ${limits.maxOrdersPerDay}. Nothing more goes out until tomorrow.`);
  }

  // What this order puts at risk if the stop is hit, in the money the cap is written in.
  const riskUsd = Number(proposed.riskUsd);
  if (limits.dailyLossCapUsd > 0) {
    const spent = Number(today.riskUsd) || 0;
    if (!Number.isFinite(riskUsd) || riskUsd < 0) {
      return refuse("Pass riskUsd: what this order loses if the stop-loss is hit, so it can be counted against the daily cap.");
    }
    if (spent + riskUsd > limits.dailyLossCapUsd) {
      return refuse(`This risks $${riskUsd} on top of $${spent} already risked today, over the $${limits.dailyLossCapUsd} cap.`);
    }
  }

  if (limits.confirmEveryOrder && !isAffirmative(lastUserText)) {
    return refuse("Ask the user to confirm this exact order in chat -- instrument, side, volume, stop-loss -- and place it only after they reply yes.");
  }

  return {
    ok: true,
    order: {
      instrument, side, volume,
      stopLoss: Number.isFinite(stopLoss) && stopLoss > 0 ? stopLoss : null,
      price: Number.isFinite(price) && price > 0 ? price : null,
      riskUsd: Number.isFinite(riskUsd) ? riskUsd : null,
      accountLabel, mode: limits.mode, at: now.toISOString(),
    },
  };
}

/** Today's tally after an order goes out. */
export function countOrder(today = {}, order, now = new Date()) {
  const key = dayKey(now);
  const current = today.day === key ? today : { day: key, count: 0, riskUsd: 0 };
  return {
    day: key,
    count: (Number(current.count) || 0) + 1,
    riskUsd: (Number(current.riskUsd) || 0) + (Number(order.riskUsd) || 0),
  };
}

/** One line for the audit log, and for the user to read back later. */
export function describeOrder(order) {
  const stop = order.stopLoss ? `, stop ${order.stopLoss}` : "";
  const risk = order.riskUsd ? `, risking $${order.riskUsd}` : "";
  return `${order.side} ${order.volume} ${order.instrument}${stop}${risk} (${order.mode}, ${order.accountLabel})`;
}

export function appendToLog(log = [], entry) {
  return [...log, entry].slice(-MAX_LOG);
}
