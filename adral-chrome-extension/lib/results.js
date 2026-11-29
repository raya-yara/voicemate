// Turning engine results (MCP content blocks) into what the agent and the transcript show. Pure,
// so it's unit-tested without a browser.

const clip = (value, max) => {
  const flat = String(value ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * One line for the transcript: what a finished tool call did. `text` is the engine's result,
 * which names the element a ref pointed at ('Clicked button "Join" at (x, y)').
 */
export function summarize(name, args = {}, text = "") {
  const named = /^(?:Clicked|Right-clicked|Double-clicked|Triple-clicked|Hovered) (.+) at \(/.exec(text)?.[1];
  const where = named ?? args.ref ?? (Array.isArray(args.coordinate) ? `(${args.coordinate.join(", ")})` : "");
  switch (name) {
    case "tabs_context_mcp": return "Checked its tabs";
    case "tabs_create_mcp": return "Opened a new tab";
    case "tabs_close_mcp": return "Closed a tab";
    case "navigate":
      if (args.url === "back" || args.url === "forward") return `Went ${args.url}`;
      try {
        return `Opened ${new URL(/^https?:/i.test(args.url) ? args.url : `https://${args.url}`).host}`;
      } catch {
        return `Opened ${clip(args.url, 40)}`;
      }
    case "read_page": return "Read the page";
    case "get_page_text": return "Read the page text";
    case "find": return `Looked for "${clip(args.query, 40)}"`;
    case "form_input": return `Set ${args.ref} to "${clip(args.value, 30)}"`;
    case "read_console_messages": return "Read the console";
    case "read_network_requests": return "Read network requests";
    case "computer":
      switch (args.action) {
        case "left_click": return `Clicked ${where}`;
        case "right_click": return `Right-clicked ${where}`;
        case "double_click": return `Double-clicked ${where}`;
        case "triple_click": return `Triple-clicked ${where}`;
        case "hover": return `Hovered ${where}`;
        case "type": return `Typed "${clip(args.text, 40)}"`;
        case "key": return `Pressed ${clip(args.text, 30)}`;
        case "screenshot": return "Took a screenshot";
        case "zoom": return "Zoomed in";
        case "scroll": return `Scrolled ${args.scroll_direction ?? "down"}`;
        case "scroll_to": return `Scrolled to ${where}`;
        case "left_click_drag": return "Dragged";
        case "wait": return `Waited ${args.duration ?? 1}s`;
        default: return clip(args.action, 30);
      }
    default:
      return name;
  }
}

/** Split an MCP result into the text the model reads and the first image, as a data URL. */
export function unpackResult(result) {
  const text = (result.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");
  const image = (result.content ?? []).find((block) => block.type === "image");
  return { text, image: image ? `data:${image.mimeType};base64,${image.data}` : undefined };
}
