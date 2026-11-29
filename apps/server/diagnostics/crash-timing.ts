// TEMPORARY DIAGNOSTIC. Not for raya or main.
// Times page-crash recovery, one case per process. No network, no key, no .env.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

interface Case { path: "voicemate" | "raw"; how: "cdp" | "goto" | "both" | "SIGSEGV" | "SIGKILL"; sandbox?: boolean; start?: "page" | "blank"; args?: boolean; route?: boolean; observe?: boolean; protocol?: boolean; channel?: string; wait?: number }
const linux = process.platform === "linux";
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const short = (error: unknown) => String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 110);
const limit = async <T>(p: Promise<T>, ms: number) => {
  const t = Date.now();
  const r = await Promise.race([p.then((v) => `ok ${JSON.stringify(v)?.slice(0, 60) ?? ""}`, (e) => `failed: ${short(e)}`), wait(ms).then(() => "NO ANSWER")]);
  return `${r} (${Date.now() - t}ms)`;
};
const ps = () => {
  if (!linux) return [];
  const out = execFileSync("ps", ["-eo", "pid,ppid,stat,wchan:22,etimes,comm,args", "--cols", "400"], { encoding: "utf8" });
  return out.split("\n").filter((l) => /chrome|headless_shell|apport|coredump|crashpad/i.test(l) && !/crash-timing|\bps\b/.test(l));
};
const kind = (l: string) => `${l.trim().split(/\s+/).slice(0, 6).join(" ")} ${/--type=([\w-]+)/.exec(l)?.[1] ?? ""}`;

if (process.argv[2] === "--one") {
  const c: Case = JSON.parse(process.argv[3]!);
  const { note, browser: _, ...trace } = await import("./trace.js").then((m) => ({ ...m }));
  const live = await import("./trace.js");
  const { chromium } = await import("playwright-core");
  let page: any, state: () => string | null = () => null, stop: () => Promise<unknown>;
  if (c.path === "voicemate") {
    const { BrowserManager } = await import("../src/browser/manager.js");
    const { BrowserActions } = await import("../src/browser/actions.js");
    const { Approvals } = await import("../src/browser/approvals.js");
    const { fakeInternet, OPTIONS } = await import("../test/fake-internet.js");
    const net = await fakeInternet();
    const manager = new BrowserManager({ ...OPTIONS, noSandbox: c.sandbox === false }, net.network);
    const actions = new BrowserActions(manager, new Approvals());
    net.pages.set("shop.example.com/", net.html("Shop", "x", ""));
    const r = await actions.execute({ conversationId: "a", step: 1, name: "navigate", args: { url: c.start === "blank" ? "http://shop.example.com/" : "http://shop.example.com" }, summary: "", signal: new AbortController().signal, onState: () => {} } as any);
    note(`navigate: ${r.result.status}`);
    const session = manager.get("a")!;
    page = session.page();
    state = () => session.state.error;
    stop = async () => { await manager.stop(); await net.stop(); };
  } else {
    const browser = await chromium.launch({ channel: c.channel, chromiumSandbox: c.sandbox !== false, args: c.args ? ["--renderer-process-limit=4", "--disable-background-networking", "--js-flags=--max-old-space-size=512", "--disable-quic"] : [] });
    const context = await browser.newContext();
    if (c.route) await context.route("**/*", (route) => (/^https?:/.test(route.request().url()) ? route.continue() : route.abort("blockedbyclient")));
    page = await context.newPage();
    if (c.start === "page") await page.setContent("<h1>x</h1>");
    let error: string | null = null;
    page.on("crash", async () => { await page.close().catch(() => {}); await context.newPage().catch(() => {}); error = "crashed"; note("raw recovery finished"); });
    state = () => error;
    stop = () => browser.close();
  }
  const context = page.context();
  note(`renderers before: ${ps().filter((l) => /type=renderer/.test(l)).length}`);
  note(`>>> crash: ${c.how}`);
  process.stderr.write("@@MARK\n");
  const t = Date.now();
  if (c.how === "goto" || c.how === "both") void page.goto("chrome://crash").catch(() => {});
  if (c.how === "cdp" || c.how === "both") context.newCDPSession(page).then((cdp: any) => cdp.send("Page.crash")).catch(() => {});
  if (c.how === "SIGSEGV" || c.how === "SIGKILL") for (const l of ps()) if (/type=renderer/.test(l)) try { process.kill(Number(l.trim().split(/\s+/)[0]), c.how); } catch { /* gone */ }
  const most = c.wait ?? 15_000;
  let last = "", nextPs = 0, poked = false;
  while (Date.now() - t < most && !state()) {
    if (linux && Date.now() >= nextPs) {
      nextPs = Date.now() + 500;
      const now = ps().map(kind).filter((l) => /renderer|apport|coredump|crashpad/.test(l)).map((l) => l.replace(/ +/g, " ")).join(" | ");
      const key = now.replace(/ \d+ (chrome|headless)/g, " $1");
      if (key !== last) { last = key; note(`processes: ${now}`); }
    }
    if (!poked && Date.now() - t > 6000) {
      poked = true; // it has not recovered in time: find out what still answers
      note(`page.isClosed()=${page.isClosed()} url=${page.url()}`);
      note(`ask the page for 1+1: ${await limit(page.evaluate("1+1"), 2000)}`);
      if (live.observer) {
        note(`ask Chromium its version: ${await limit(live.observer.send("Browser.getVersion").then(() => 1), 2000)}`);
        note(`ask Chromium for its targets: ${await limit(live.observer.send("Target.getTargets").then((r: any) => r.targetInfos.filter((i: any) => i.type === "page").map((i: any) => `${i.targetId.slice(0, 6)} ${i.url}`)), 2000)}`);
      }
      note(`a page in a NEW context: ${await limit(live.browser!.newContext().then((x) => x.newPage()).then(() => 1), 4000)}`);
      note(`a page in the SAME context: ${await limit(context.newPage().then(() => 1), 4000)}`);
      if (live.observer) {
        const { targetInfos } = (await live.observer.send("Target.getTargets")) as any;
        for (const i of targetInfos.filter((i: any) => i.type === "page" && !/^about:/.test(i.url))) note(`Target.closeTarget ${i.targetId.slice(0, 6)}: ${await limit(live.observer.send("Target.closeTarget", { targetId: i.targetId }), 3000)}`);
      }
      await wait(500);
    }
    await wait(10);
  }
  note(state() ? `RECOVERED after ${Date.now() - t}ms` : `NOT RECOVERED after ${Date.now() - t}ms`);
  await wait(300);
  await Promise.race([stop().catch(() => {}), wait(4000)]);
  console.log(trace.lines.join("\n"));
  process.exit(0);
}

const all: Case[] = [];
for (let i = 0; i < 3; i++) for (const how of ["both", "cdp", "goto"] as const) all.push({ path: "voicemate", how, wait: i === 0 ? 40_000 : 15_000 });
all.push({ path: "voicemate", how: "both", observe: false }, { path: "voicemate", how: "both", sandbox: false });
if (linux) all.push({ path: "voicemate", how: "SIGSEGV" }, { path: "voicemate", how: "SIGKILL" });
for (const how of ["both", "cdp", "goto"] as const) all.push({ path: "voicemate", how, protocol: true }, { path: "raw", how, start: "page" });
all.push({ path: "raw", how: "cdp" }, { path: "raw", how: "cdp", args: true }, { path: "raw", how: "cdp", route: true, start: "page" }, { path: "raw", how: "cdp", sandbox: false }, { path: "raw", how: "cdp", channel: "chromium" }, { path: "raw", how: "goto", channel: "chromium" });

const only = process.argv[2] ? Number(process.argv[2]) : all.length;
if (linux) for (const f of ["/proc/sys/kernel/core_pattern", "/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "/proc/self/limits"]) try { console.log(f, "=", f.endsWith("limits") ? /Max core file size.*/.exec(readFileSync(f, "utf8"))?.[0] : readFileSync(f, "utf8").trim()); } catch { /* absent */ }
const self = fileURLToPath(import.meta.url);
const summary: string[] = [];
for (const [n, c] of all.slice(0, only).entries()) {
  const label = `#${n} ${JSON.stringify(c)}`;
  console.log(`\n=== ${label}`);
  const child = spawn(process.execPath, ["--import", "tsx", self, "--one", JSON.stringify(c)], {
    env: { ...process.env, TRACE_FILE: "", OBSERVE: c.observe === false ? "0" : "1", ...(c.protocol ? { DEBUG: "pw:protocol,pw:browser" } : {}) },
  });
  let out = "", errText = "", mark = 0;
  const wire: string[] = [];
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => {
    errText += d;
    for (let i; (i = errText.indexOf("\n")) >= 0; errText = errText.slice(i + 1)) {
      const l = errText.slice(0, i);
      if (l.includes("@@MARK")) mark = Date.now();
      else if (!c.protocol) { if (l.trim()) wire.push(l.slice(0, 200)); }
      else if (mark && /crash|Crash|closeTarget|createTarget|detachedFromTarget|targetDestroyed|attachedToTarget|\[pid=/.test(l) && wire.length < 60) wire.push(`+${Date.now() - mark}ms ${l.replace(/^\S+ pw:/, "pw:").slice(0, 260)}`);
    }
  });
  const guard = setTimeout(() => child.kill("SIGKILL"), 90_000);
  await new Promise((r) => child.on("close", r));
  clearTimeout(guard);
  console.log(out.trim());
  if (wire.length) console.log("--- wire\n" + wire.slice(0, 60).join("\n"));
  summary.push(`${(/(NOT RECOVERED|RECOVERED) after \d+ms/.exec(out)?.[0] ?? "PROBE FAILED").padEnd(30)} crash event ${/"crash" event/.test(out) ? "yes" : "NO "}  Chromium crash ${/says targetCrashed/.test(out) ? "yes" : "NO "}  ${label}`);
}
console.log("\n=== SUMMARY\n" + summary.join("\n"));
