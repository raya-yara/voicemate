// The acceptance test, against a running VoiceMate. Needs Node 22 or newer and nothing else.
//   node docker/ci/acceptance.mjs no-key     the app as a judge gets it
//   node docker/ci/acceptance.mjs browser    with compose.test.yml: real navigation, approval, Stop
//   node docker/ci/acceptance.mjs reconnect  after the browser container was killed and started again
import { randomBytes } from "node:crypto";

const BASE = process.env.VOICEMATE_URL ?? "http://localhost:5173";
const NO_KEY = "Adral API key not configured. Add your key to enable AI features.";
const KEY = randomBytes(32).toString("hex");
const ID = `ci-${randomBytes(6).toString("hex")}`;
// Public pages meant for testing. The form's service only echoes what it is sent.
const PAGE = "https://example.com/";
const LINKS = "https://www.selenium.dev/selenium/web/xhtmlTest.html", LINK = "click me";
const FORMS = ["https://httpbin.org", "https://httpbingo.org"];
const FORM_FIELD = "Customer name:", FORM_BUTTON = "Submit order";

let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(what, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok || !detail ? "" : `  (${String(detail).slice(0, 400)})`}`);
  if (!ok) failed++;
}
async function until(work, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve().then(work).catch(() => null);
    if (value || Date.now() > end) return value;
    await sleep(500);
  }
}
const call = (path, { method = "GET", body } = {}) => fetch(`${BASE}/api${path}`, {
  method, headers: { origin: BASE, "x-voicemate-session": KEY, ...(body ? { "content-type": "application/json" } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(120_000),
});
const browsers = async () => (await call("/browsers")).json();
const connected = (ms) => until(async () => (await browsers()).docker?.state === "connected", ms);
const post = (text) => call("/chat", { method: "POST", body: { conversationId: ID, text, browser: "docker" } });
async function run(steps) {
  const response = await post(JSON.stringify(steps));
  if (!response.ok) return { events: [], results: [], last: {}, text: await response.text() };
  const events = (await response.text()).split("\n\n").filter((e) => e.startsWith("data:")).map((e) => JSON.parse(e.slice(5)));
  const text = events.filter((e) => e.type === "text").map((e) => e.delta).join("");
  let results = [];
  try {
    results = JSON.parse(text);
  } catch {}
  return { events, results, last: events.at(-1) ?? {}, text };
}
function panel() {
  const ws = new WebSocket(`${BASE.replace("http", "ws")}/api/live`, { headers: { origin: BASE } });
  const p = { ws, approvals: [], frames: 0, state: null, badFrames: 0 };
  ws.binaryType = "arraybuffer";
  ws.onopen = () => ws.send(JSON.stringify({ type: "auth", conversationId: ID, key: KEY, browser: "docker" }));
  ws.onmessage = ({ data }) => {
    if (typeof data !== "string") {
      p.frames++;
      const b = new Uint8Array(data);
      if (b[0] !== 0xff || b[1] !== 0xd8) p.badFrames++;
      return;
    }
    const m = JSON.parse(data);
    if (m.type === "state") p.state = m.state;
    if (m.type === "approval") p.approvals.push(m.approval);
  };
  return p;
}
const decide = (id, decision) => call(`/approvals/${id}`, { method: "POST", body: { conversationId: ID, decision } });

const tests = {
  async "no-key"() {
    const page = await until(async () => { const r = await fetch(BASE); return r.ok && (await r.text()); }, 60_000);
    check("the main page loads", page?.includes("<title>Adral VoiceMate</title>") && page.includes('id="root"'), page);
    check("it is not a default server page", !/Welcome to nginx|Index of|It works/i.test(page ?? ""));
    const health = await until(async () => (await call("/health")).json(), 30_000);
    check("the backend runs without a key", health?.service === "voicemate-server" && health.config.missing.includes("ADRAL_API_KEY"), JSON.stringify(health));
    const reply = await post("hello");
    const body = await reply.json();
    check("asking the AI explains that no key is set", reply.status === 503 && body.error?.message === NO_KEY, JSON.stringify(body));
    check("no answer is made up", !/"type":"text"/.test(JSON.stringify(body)));
    check("the backend is still running afterwards", (await call("/health")).ok);
    const list = await browsers();
    check("the Docker Browser is the only browser", JSON.stringify(list.modes) === '["docker"]', JSON.stringify(list));
    check("the extension loads and connects by itself", await connected(180_000), JSON.stringify(await browsers()));
    check("no secret is in any answer", !/[0-9a-f]{64}/.test(JSON.stringify([health, list, await browsers(), await (await call("/bridge")).json()])));
  },

  async browser() {
    check("the Docker Browser is connected", await connected(180_000), JSON.stringify(await browsers()));
    const p = panel();
    check("the panel's live connection opens", await until(() => p.state, 10_000));

    let r = await run([["navigate", { url: PAGE }], ["read_page"], ["take_screenshot"]]);
    check("it opens a public website", r.results[0]?.status === "ok" && r.results[0].url === PAGE, r.text);
    check("it reads the page", /Example Domain/.test(JSON.stringify(r.results[1] ?? "")), r.text);
    check("it takes a screenshot", r.results[2]?.status === "ok", r.text);
    check("the panel shows the real address and title", await until(() => p.state?.url === PAGE && p.state.title === "Example Domain", 10_000), JSON.stringify(p.state));
    check("the panel receives a live picture", await until(() => p.frames > 0, 15_000) && p.badFrames === 0, `${p.frames} frames`);

    r = await run([["navigate", { url: LINKS }], ["read_page"], ["click", { on: LINK }]]);
    check("it clicks a link", r.results[2]?.status === "ok" && r.results[2].page_changed, r.text);
    r = await run([["search", { query: "Chennai" }]]);
    check("it searches", r.results[0]?.status === "ok" && /wikipedia\.org/.test(r.results[0].url), r.text);

    for (const url of ["http://127.0.0.1:3001/health", "http://server:3001/health", "http://169.254.169.254/", "http://10.0.0.1/", "file:///etc/passwd"]) {
      r = await run([["navigate", { url }]]);
      check(`it refuses ${url}`, r.events.some((e) => e.type === "tool" && e.state === "refused"), JSON.stringify(r.events));
    }

    let site = null;
    for (const s of FORMS) if (!site && (await fetch(`${s}/forms/post`, { signal: AbortSignal.timeout(15_000) }).then((x) => x.ok, () => false))) site = s;
    check("a public test form is reachable", site);
    const done = () => new URL(p.state?.url || "about:blank").pathname === "/post";
    const submit = () => run([["navigate", { url: `${site}/forms/post` }], ["read_page"], ["type", { on: FORM_FIELD, text: "VoiceMate test" }], ["click", { on: FORM_BUTTON }]]);
    const card = async () => until(() => p.approvals.at(-1), 60_000);
    for (const [decision, wanted] of [["reject", false], ["approve", true]]) {
      p.approvals.length = 0;
      const running = submit();
      const c = await card();
      check(`submitting a form asks first (${decision})`, c?.title === `Click “${FORM_BUTTON}”` && c.site === new URL(site).host, JSON.stringify(c));
      await sleep(1000);
      check(`nothing is submitted while waiting (${decision})`, !done(), p.state?.url);
      if (c) await decide(c.id, decision);
      r = await running;
      check(`it fills the form (${decision})`, r.results[2]?.status === "ok", r.text);
      check(wanted ? "Approve carries it out" : "Reject prevents it",
        wanted ? r.results[3]?.status === "ok" && new URL(r.results[3].url).pathname === "/post" : r.results[3]?.code === "rejected" && !done(), r.text);
    }

    const long = run(Array.from({ length: 20 }, (_, i) => ["navigate", { url: i % 2 ? PAGE : LINKS }]));
    await sleep(3000);
    const began = Date.now();
    await call(`/chat/${ID}/cancel`, { method: "POST" });
    const stopped = await long;
    const did = stopped.events.filter((e) => e.state === "done").length;
    check("Stop interrupts work that was under way", did > 0 && did < 20, `${did} of 20 done`);
    check("Stop ends the work", stopped.last.reason === "cancelled" && Date.now() - began < 10_000, JSON.stringify(stopped.last));
    p.ws.close();
  },

  async disconnected() {
    check("losing the browser is reported", await until(async () => ["disconnected", "error"].includes((await browsers()).docker.state), 60_000), JSON.stringify(await browsers()));
    const reply = await post("[]");
    check("and work is refused with a clear message", reply.status === 409 && /Docker browser/.test((await reply.json()).error?.message ?? ""));
  },

  async reconnect() {
    check("the browser reconnects after a restart", await connected(180_000), JSON.stringify(await browsers()));
    const p = panel();
    await until(() => p.state, 10_000);
    const r = await run([["navigate", { url: PAGE }], ["read_page"]]);
    check("and works again", /Example Domain/.test(JSON.stringify(r.results[1] ?? "")), r.text);
    p.ws.close();
  },
};

const name = process.argv[2];
if (!tests[name]) throw new Error(`Choose one of: ${Object.keys(tests).join(", ")}`);
await tests[name]();
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
