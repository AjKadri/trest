// Screenshots of every landing section (and optional full-scroll recording) at a given width.
// Usage: node landing-shots.mjs --url <site url> --width 1280|375 --out <dir> [--record] [--proof <json file>] [--resolve]
import { chromium } from "playwright-core";
import { mkdirSync, readFileSync, readdirSync, renameSync } from "node:fs";
const VPS = process.env.TREST_VPS ?? "trest-api.ajkadri.dev"; // the server behind the old trest.ajkadri.dev names
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const URL = arg("url"), WIDTH = Number(arg("width", 1280)), OUT = arg("out", "out"), RECORD = process.argv.includes("--record"), PROOF = arg("proof");
const mobile = WIDTH < 600, size = mobile ? { width: 375, height: 812 } : { width: 1280, height: 860 };
mkdirSync(OUT, { recursive: true });
const args = process.argv.includes("--resolve") ? [`--host-resolver-rules=MAP trest.ajkadri.dev ${VPS}, MAP rpc.trest.ajkadri.dev ${VPS}`] : [];
const b = await chromium.launch({ channel: "chrome", headless: true, args });
const ctx = await b.newContext({ viewport: size, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile, ...(RECORD ? { recordVideo: { dir: OUT, size } } : {}) });
const page = await ctx.newPage();
if (PROOF) await page.route("**/api/proof", (r) => r.fulfill({ contentType: "application/json", body: readFileSync(PROOF, "utf8") }));
await page.goto(URL, { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
const tag = `landing-${WIDTH}px`;
await page.screenshot({ path: `${OUT}/${tag}-1-hero.png` });
const sections = [["2-problem", ".band"], ["3-how-1", '.howstep[data-step="1"]'], ["3-how-2", '.howstep[data-step="2"]'], ["3-how-3", '.howstep[data-step="3"]'], ["4-promise", "#promise"], ["5-features", ".bento-sec"], ["6-proof", "#proof"], ["7-developers", "#source"], ["8-faq", "#faq"], ["9-cta-footer", ".cta"]];
for (const [name, sel] of sections) {
  const el = page.locator(sel).first();
  await el.scrollIntoViewIfNeeded();
  if (name.startsWith("3-how")) await page.evaluate((s) => { const e = document.querySelector(s); window.scrollTo(0, e.getBoundingClientRect().top + window.scrollY - window.innerHeight / 2 + e.clientHeight / 2); }, sel);
  else await page.evaluate((s) => { const e = document.querySelector(s); window.scrollTo(0, e.getBoundingClientRect().top + window.scrollY - 70); }, sel);
  await page.waitForTimeout(RECORD ? 2200 : 1300);
  await page.screenshot({ path: `${OUT}/${tag}-${name}.png` });
}
await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
await page.waitForTimeout(1200);
await page.screenshot({ path: `${OUT}/${tag}-9b-footer.png` });
if (RECORD) { // smooth scroll back to the top, then click into the app
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await page.waitForTimeout(2500);
  await page.getByRole("link", { name: /Open app/ }).first().click();
  await page.waitForURL(/\/app\//);
  await page.getByRole("button", { name: /Try without a wallet|Hold to/ }).first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${OUT}/${tag}-10-into-app.png` });
}
await ctx.close(); await b.close();
if (RECORD) { const v = readdirSync(OUT).find((f) => f.endsWith(".webm") && !f.startsWith("trest-")); if (v) renameSync(`${OUT}/${v}`, `${OUT}/trest-landing-${WIDTH}px.webm`); }
console.log("done", tag);
