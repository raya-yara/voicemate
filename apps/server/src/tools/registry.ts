// The only browser actions the model may ask for. A call is untrusted text until validate() accepts
// it. Nothing here performs an action: this phase reports validated intentions only.

import { z } from "zod";
import type { ToolCall, ToolDefinition } from "../llm/types.js";
import { checkDestination, type Lookup } from "./url-guard.js";

const MAX_ARGUMENTS = 16_000;

const ref = z.string().regex(/^e[0-9]{1,6}$/, "must be an element ref from read_page, such as e12");
const line = (max: number) =>
  z.string().max(max).refine((s) => s.trim() !== "", "must not be blank")
    .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s), "must not contain control characters");
const typed = z.string().min(1).max(5000)
  .refine((s) => !/[\p{Cc}]/u.test(s.replace(/[\n\t]/g, "")), "must not contain control characters");

function tool<T extends z.ZodType>(description: string, schema: T, summarize: (args: z.output<T>) => string) {
  return { description, schema, summarize: summarize as (args: any) => string };
}

const TOOLS = {
  navigate: tool("Open a public http or https web page.",
    z.strictObject({ url: z.string().min(1).max(2048).describe("Complete URL, including https://") }),
    ({ url }) => `Open ${url}`),
  search: tool("Search the web.",
    z.strictObject({ query: line(300) }),
    ({ query }) => `Search for “${query}”`),
  click: tool("Click an element found with read_page.",
    z.strictObject({ ref }),
    ({ ref }) => `Click element ${ref}`),
  type: tool("Type text into a field found with read_page. Never use this for passwords, payment details or government IDs.",
    z.strictObject({ ref, text: typed, submit: z.boolean().optional().describe("Press Enter afterwards") }),
    // The text itself may be private and this is shown on screen, so only its length is.
    ({ ref, text, submit }) => `Type ${text.length} characters into ${ref}${submit ? " and submit" : ""}`),
  scroll: tool("Scroll the page.",
    z.strictObject({ direction: z.enum(["up", "down"]), amount: z.int().min(1).max(10).optional().describe("Screens, default 1") }),
    ({ direction, amount }) => `Scroll ${direction}${amount && amount > 1 ? ` ${amount} screens` : ""}`),
  read_page: tool("List the page's content and its interactive elements with refs.",
    z.strictObject({}), () => "Read the page"),
  extract_links: tool("List the links on the page.",
    z.strictObject({ limit: z.int().min(1).max(200).optional() }), () => "Collect the page's links"),
  extract_text: tool("Get the text of the page, or of one element.",
    z.strictObject({ ref: ref.optional() }), ({ ref }) => (ref ? `Get the text of ${ref}` : "Get the page's text")),
  take_screenshot: tool("Take a picture of the page.",
    z.strictObject({ full_page: z.boolean().optional() }),
    ({ full_page }) => (full_page ? "Take a full-page screenshot" : "Take a screenshot")),
};

export type ToolName = keyof typeof TOOLS;
export const TOOL_NAMES = Object.keys(TOOLS) as ToolName[];

/** The registry as the model sees it. */
export const TOOL_DEFINITIONS: ToolDefinition[] = TOOL_NAMES.map((name) => {
  const { $schema: _, ...parameters } = z.toJSONSchema(TOOLS[name].schema) as Record<string, unknown>;
  return { type: "function", function: { name, description: TOOLS[name].description, parameters } };
});

export type ToolCheck =
  | { ok: true; name: ToolName; args: Record<string, unknown>; summary: string }
  | { ok: false; name: string; reason: string };

/** Safe to put on screen: one line, no control or direction-changing characters, bounded. */
export function displayText(text: string, max = 160): string {
  const clean = text.replace(/[\p{Cf}]/gu, "").replace(/[\s\p{Cc}]+/gu, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export async function validateCall(call: ToolCall, lookup?: Lookup): Promise<ToolCheck> {
  const name = call.function.name;
  const refuse = (reason: string): ToolCheck => ({ ok: false, name: displayText(name, 40) || "unnamed", reason });

  // Object.hasOwn: "constructor" and "__proto__" are not tools.
  if (!Object.hasOwn(TOOLS, name)) return refuse("There is no such tool.");
  const spec = TOOLS[name as ToolName];
  if (call.function.arguments.length > MAX_ARGUMENTS) return refuse("The arguments are too long.");
  let raw: unknown;
  try {
    raw = JSON.parse(call.function.arguments || "{}");
  } catch {
    return refuse("The arguments are not valid JSON.");
  }
  const parsed = spec.schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join(".");
    return refuse(displayText(`Invalid arguments: ${where ? `${where}: ` : ""}${issue?.message ?? "unknown"}`));
  }
  let args = parsed.data as Record<string, unknown>;
  if (name === "navigate") {
    const check = await checkDestination(args.url as string, lookup);
    if (!check.ok) return refuse(check.reason);
    args = { url: check.url.href }; // the normalised form is what is shown and what would be opened
  }
  return { ok: true, name: name as ToolName, args, summary: displayText(spec.summarize(args)) };
}
