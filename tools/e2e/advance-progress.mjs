// Advance flow: while its transactions are in flight the app must show progress ("…, step N of 3"), never the
// "Finish taking your advance" recovery banner. The banner must show only after a real failure.
//  1. normal: take an advance, sampling the screen every 150 ms until it is funded.
//  2. failure: on a second wallet the funding transaction is rejected here (the gateway answers with an error, nothing
//     is forwarded). Expected: the recovery banner, then "Continue" funds the advance.
// Usage: node advance-progress.mjs --out <dir> [--width 1280|375] [--url https://trest-finance.vercel.app/app/]
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const OUT = arg("out", "out"), WIDTH = Number(arg("width", 1280)), URL = arg("url", "https://trest-finance.vercel.app/app/");
mkdirSync(OUT, { recursive: true });
const mobile = WIDTH < 600, t0 = Date.now(), log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`, ...a);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const size = mobile ? { width: 375, height: 812 } : { width: 1280, height: 860 };
const out = { width: WIDTH };
async function hold(page, locator, ms = 1700) {
  await locator.scrollIntoViewIfNeeded();
  const b = await locator.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down(); await page.waitForTimeout(ms); await page.mouse.up();
}
async function run(name, failFund) {
  const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  const page = await ctx.newPage();
  let sends = 0, failed = 0, failArmed = failFund;
  await page.route("**/*", async (route) => {
    const req = route.request(), body = req.postData() ?? "";
    if (req.method() !== "POST" || !body.includes("sendTransaction")) return route.continue();
    sends++;
    // New wallet: send 1 prepares accounts, send 2 locks the deposit, send 3 funds the advance.
    if (failArmed && sends === 3) { failArmed = false; failed++; const j = JSON.parse(body);
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ jsonrpc: "2.0", id: j.id, error: { code: -32002, message: "Transaction simulation failed: forced by test" } }) }); }
    return route.continue();
  });
  const r = { progressSeen: [], bannerWhileInFlight: 0 };
  try {
    await page.goto(URL, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Try without a wallet" }).click();
    await page.getByText("How much do you want to trade with?").waitFor({ timeout: 60_000 });
    await hold(page, page.getByRole("button", { name: /Hold to take/ }));
    const start = Date.now();
    let shot2 = false;
    while (Date.now() - start < 120_000) {
      const progress = await page.locator("[role=status]", { hasText: /step \d of 3/ }).allInnerTexts().catch(() => []);
      for (const p of progress) if (!r.progressSeen.includes(p)) { r.progressSeen.push(p); log(name, "progress:", p); if (!shot2 && /step 2/.test(p)) { shot2 = true; await page.screenshot({ path: `${OUT}/${WIDTH}-${name}-progress.png` }); } }
      const banner = await page.getByText("Finish taking your advance").isVisible().catch(() => false);
      const funded = await page.locator(".toast", { hasText: /ready to trade/ }).count();
      const failToast = await page.locator(".toast.fail").count();
      if (banner && !failToast) r.bannerWhileInFlight++;
      if (funded || (failFund && banner && failToast)) break;
      await page.waitForTimeout(150);
    }
    r.seconds = Math.round((Date.now() - start) / 1000);
    if (failFund) {
      r.forcedFailures = failed;
      r.bannerAfterFailure = await page.getByText("Finish taking your advance").isVisible();
      r.failToast = (await page.locator(".toast.fail").allInnerTexts()).map((t) => t.replace(/\s+/g, " "));
      await page.screenshot({ path: `${OUT}/${WIDTH}-${name}-banner.png` });
      await page.getByRole("button", { name: "Continue" }).click();
      await page.locator(".toast", { hasText: /ready to trade/ }).first().waitFor({ timeout: 90_000 });
      r.recoveredByContinue = true;
    }
    await page.waitForTimeout(1500);
    r.fundedScreen = await page.getByRole("tab", { name: "Trade" }).isVisible();
    r.bannerAtEnd = await page.getByText("Finish taking your advance").isVisible();
    await page.screenshot({ path: `${OUT}/${WIDTH}-${name}-done.png` });
  } catch (e) { r.error = String(e).split("\n")[0]; await page.screenshot({ path: `${OUT}/${WIDTH}-${name}-error.png` }).catch(() => {}); }
  await ctx.close();
  return r;
}
out.normal = await run("normal", false);
out.failure = await run("failure", true);
writeFileSync(`${OUT}/${WIDTH}-result.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await browser.close();
