// Early exit when the price has moved past the app's 0.02% tolerance: what does the user see on error 6016, and can they
// recover? The real price can't be moved on the shared fork, so for ONE attempt this test raises the quote the app shows
// by 0.1% inside this browser only (the RPC simulation result for exit_quote). The app then asks the vault for a minimum
// the vault can't pay, and the vault refuses on-chain with 6016, as it would after a real price move. The interception
// is then removed and the test checks the exit panel stays open with the message and a fresh quote, then exits in one hold.
// Usage: node exit-moved.mjs --out <dir> [--width 1280|375] [--url https://trest-finance.vercel.app/app/]
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const OUT = arg("out", "out"), WIDTH = Number(arg("width", 1280)), URL = arg("url", "https://trest-finance.vercel.app/app/");
mkdirSync(OUT, { recursive: true });
const mobile = WIDTH < 600, t0 = Date.now(), log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`, ...a);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const size = mobile ? { width: 375, height: 812 } : { width: 1280, height: 860 };
const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
const page = await ctx.newPage();
const out = { width: WIDTH };
const shot = async (n) => { await page.screenshot({ path: `${OUT}/${WIDTH}-${n}.png` }); log("screenshot", n); };
async function hold(locator, ms = 1700) {
  await locator.scrollIntoViewIfNeeded();
  const b = await locator.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down(); await page.waitForTimeout(ms); await page.mouse.up();
}
let inflate = false, inflated = 0;
await page.route("**/*", async (route) => {
  const req = route.request();
  if (!inflate || req.method() !== "POST" || !(req.postData() ?? "").includes("simulateTransaction")) return route.continue();
  const res = await route.fetch(); const j = await res.json();
  const rd = j?.result?.value?.returnData;
  if (rd?.data?.[0]) {
    const b = Buffer.from(rd.data[0], "base64");
    if (b.length >= 80) { const v = b.readBigUInt64LE(32); b.writeBigUInt64LE(v + v / 1000n, 32); rd.data[0] = b.toString("base64"); inflated++; } // jitosolToUser +0.1%
  }
  return route.fulfill({ response: res, json: j });
});
try {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Try without a wallet" }).click();
  await page.getByText("How much do you want to trade with?").waitFor({ timeout: 60_000 });
  await hold(page.getByRole("button", { name: /Hold to take/ }));
  await page.locator(".toast", { hasText: /ready to trade/ }).first().waitFor({ timeout: 90_000 });
  log("advance ready");
  await page.getByRole("tab", { name: "Your advance" }).click();
  await page.getByRole("button", { name: "See what exiting now would return" }).click();
  await page.getByRole("button", { name: /Hold to exit early/ }).waitFor({ timeout: 30_000 });
  inflate = true;
  await page.waitForTimeout(5000); // next quote refresh (every 4 s) comes back raised by 0.1%
  out.quoteShown = await page.locator(".worst").first().innerText();
  await shot("1-quote-before-hold");
  await hold(page.getByRole("button", { name: /Hold to exit early/ }));
  inflate = false; out.inflatedResponses = inflated;
  // Expected: the exit panel stays open, says the price moved, loads a fresh quote, and the hold button is ready.
  const moved = page.locator(".note", { hasText: "The SOL price moved since your quote" }).first();
  await moved.waitFor({ timeout: 60_000 });
  out.inlineMessage = (await moved.innerText()).replace(/\s+/g, " ");
  await page.locator(".worst").first().waitFor({ timeout: 30_000 }); // fresh quote loaded
  await page.waitForTimeout(800);
  await shot("2-after-refusal");
  out.freshQuote = await page.locator(".worst").first().innerText();
  out.holdButtonReady = await page.getByRole("button", { name: /Hold to exit early/ }).isEnabled();
  out.toastsAfterRefusal = (await page.locator(".toast").allInnerTexts()).map((t) => t.replace(/\s+/g, " "));
  out.releasingLineShown = out.toastsAfterRefusal.some((t) => /Releasing from Phoenix/.test(t));
  out.vaultStillActive = await page.getByText("Your rewards are repaying the advance").isVisible();
  // Recovery: one hold on the fresh quote, no other tap.
  await hold(page.getByRole("button", { name: /Hold to exit early/ }));
  await page.getByText("Early exit done.").waitFor({ timeout: 90_000 });
  out.recovered = (await page.getByText("Early exit done.").locator("..").innerText()).replace(/\s+/g, " ");
  await shot("3-exit-done");
} catch (e) { out.error = String(e).split("\n")[0]; await shot("error").catch(() => {}); }
writeFileSync(`${OUT}/${WIDTH}-result.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await browser.close();
