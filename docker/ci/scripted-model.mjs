// TEST ONLY. Stands in for the Adral API so the browser can be tested without a key. It is in no image
// and no compose file but compose.test.yml. It has no answers of its own: the test's message is a JSON
// script of tool calls, and this replays them one by one. {"on": "Label"} means the element with that
// name on the page last read.
import { createServer } from "node:http";

// Results as they first arrive: the server shortens older ones in what it sends later.
const seen = new Map();
let calls = 0;
const result = ({ tool_call_id: id, content }) => {
  if (!seen.has(id)) {
    try {
      seen.set(id, JSON.parse(content));
    } catch {
      seen.set(id, { unreadable: true });
    }
  }
  return seen.get(id);
};

createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
  const { messages } = JSON.parse(body);
  const at = messages.findLastIndex((m) => m.role === "user");
  const results = messages.slice(at + 1).filter((m) => m.role === "tool").map(result);
  const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream" });
  let steps = [];
  try {
    steps = JSON.parse(messages[at].content);
  } catch {}
  const step = steps[results.length];
  if (step) {
    const [name, { on, ...args } = {}] = step;
    if (on) args.ref = results.findLast((r) => r.untrusted_page)?.untrusted_page.elements.find((e) => e.name === on)?.ref ?? "e999999";
    chunk({ tool_calls: [{ index: 0, id: `call_${++calls}`, function: { name, arguments: JSON.stringify(args) } }] });
    chunk({}, "tool_calls");
  } else {
    // The results themselves, so the test can see what the browser really returned.
    chunk({ content: JSON.stringify(results) });
    chunk({}, "stop");
  }
  res.end("data: [DONE]\n\n");
}).listen(9000, "127.0.0.1", () => console.log("scripted model ready"));
