// Opens VoiceMate as a judge would, without an API key, and checks what is on the screen.
// Used by the Docker acceptance test. Usage: node scripts/screen-check.mjs [screenshot.png]
import { chromium } from "playwright-core";

const BASE = process.env.VOICEMATE_URL ?? "http://localhost:5173";
const NO_KEY = "Adral API key not configured. Add your key to enable AI features.";
let failed = 0;
const check = (what, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok || !detail ? "" : `  (${String(detail).slice(0, 300)})`}`);
  if (!ok) failed++;
};
const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(BASE);
const visible = (selector) => page.locator(selector).first().waitFor({ state: "visible", timeout: 20_000 }).then(() => true, () => false);
check("the Adral VoiceMate heading is on screen", await visible("h1:text-is('Adral VoiceMate')"));
check("the chat panel is on the left and the browser panel on the right", await visible(".panel.chat") && await visible(".panel.browser")
  && (await page.locator(".panel.chat").boundingBox()).x < (await page.locator(".panel.browser").boundingBox()).x);
check("there is a text input", await visible("textarea"));
check("the voice controls are there", await visible(".mic") && await visible(".badge") && await visible("button:has-text('Stop speaking')"));
check("the browser's status is shown", await visible(".link-state"));
check("the panel says Docker Browser", (await page.locator(".which").innerText()).includes("Docker Browser"));
check("the missing key is explained in the chat", await visible(`.chat >> text="${NO_KEY}"`));
check("and in the browser panel", await visible(`.browser >> text="${NO_KEY}"`));
const status = await page.locator(".link-state[data-state=connected]").waitFor({ timeout: 180_000 }).then(() => "Connected", () => page.locator(".link-state").innerText());
check("the status becomes Connected, with nobody doing anything", status === "Connected", status);
if (process.argv[2]) await page.screenshot({ path: process.argv[2] });
await page.fill("textarea", "Hello, are you there?");
await page.click("button[aria-label=Send]");
check("asking anyway gets the same friendly message", await page.locator(`.messages li[data-role=notice]:has-text("${NO_KEY}")`).waitFor({ timeout: 10_000 }).then(() => true, () => false));
check("and no made-up reply", await page.locator(".messages li[data-role=assistant]").count() === 0);
check("the status does not say Error", !(await page.locator(".badge").innerText()).includes("Error"));
check("the input can be used again", await page.locator("textarea").isEnabled());
const text = await page.locator("body").innerText();
check("no raw error is shown", !/Internal Server Error|Cannot read|undefined|\{"|stack|at \w+ \(/.test(text), text);
check("the page has no script errors", errors.length === 0, errors.join(" | "));
if (process.argv[2]) await page.screenshot({ path: process.argv[2].replace(".png", "-asked.png") });
await browser.close();
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
