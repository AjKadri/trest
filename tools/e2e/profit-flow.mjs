// One clean recorded run at 1280 px on production, ending in profit: landing -> Open app -> Try without a wallet ->
// deposit -> advance -> trade -> close in profit -> withdraw profit -> status / repayment meter.
// The trade is held until the live P&L has cleared a small threshold (it follows the live oracle; nothing is forced).
// Usage: node profit-flow.mjs --out <dir> [--url https://trest-finance.vercel.app/] [--side long|short] [--min 0.02] [--max-min 30]
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync, renameSync, readdirSync } from "node:fs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const OUT = arg("out", "out"), URL = arg("url", "https://trest-finance.vercel.app/"), SIDE = arg("side", "long");
const MIN_PNL = Number(arg("min", "0.02")), MAX_MS = Number(arg("max-min", "30")) * 60_000;
mkdirSync(OUT, { recursive: true });
const t0 = Date.now(), log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...a);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ channel: "chrome", headless: true });
const size = { width: 1280, height: 860 };
const ctx = await browser.newContext({ viewport: size, recordVideo: { dir: OUT, size } });
const page = await ctx.newPage();
const marks = { side: SIDE };
async function hold(locator, ms = 1700) {
  await locator.scrollIntoViewIfNeeded();
  const b = await locator.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await page.mouse.down(); await page.waitForTimeout(ms); await page.mouse.up();
}
const toast = (re, timeout = 90_000) => page.locator(".toast", { hasText: re }).first().waitFor({ timeout });
const pnl = async () => {
  const t = await page.locator(".stat", { hasText: "Live P&L" }).locator(".value").innerText();
  return Number(t.replace(/[^0-9.\-+−]/g, "").replace("−", "-"));
};
try {
  await page.goto(URL, { waitUntil: "networkidle" });
  await pause(3500);
  await page.mouse.wheel(0, 500); await pause(1500); await page.mouse.wheel(0, -500); await pause(1200);
  await page.getByRole("link", { name: /Open app/ }).first().click();
  await page.getByRole("button", { name: "Try without a wallet" }).waitFor();
  await page.locator(".balances .num").first().waitFor({ timeout: 30_000 });
  await pause(4000);
  await page.getByRole("button", { name: "Try without a wallet" }).click();
  await page.getByText("How much do you want to trade with?").waitFor();
  await pause(4000);
  await hold(page.getByRole("button", { name: /Hold to take/ }), 1700);
  await toast(/ready to trade/);
  marks.advanceReadyS = (Date.now() - t0) / 1000;
  const goBtn = page.getByRole("button", { name: SIDE === "long" ? /Hold to go long/ : /Hold to go short/ });
  if (SIDE === "short") { await page.getByRole("button", { name: "Short", exact: true }).click(); }
  await goBtn.waitFor(); await pause(3000);
  const entryPrice = await page.locator(".big").first().innerText();
  await hold(goBtn, 1700);
  await page.getByText("Your position").waitFor({ timeout: 60_000 });
  marks.tradeOpenS = (Date.now() - t0) / 1000; marks.markAtEntry = entryPrice;
  log("position open; waiting for a real profit, entry mark", entryPrice);
  await pause(2500);
  await page.getByText("Your position").scrollIntoViewIfNeeded();
  let p = await pnl(); const wait0 = Date.now();
  while (p < MIN_PNL && Date.now() - wait0 < MAX_MS) { await pause(4000); p = await pnl().catch(() => p); }
  marks.pnlBeforeClose = p; marks.waitedS = Math.round((Date.now() - wait0) / 1000);
  log(`live P&L ${p} after ${marks.waitedS}s`);
  await pause(1500);
  await hold(page.getByRole("button", { name: /Hold to close/ }), 1400);
  await page.getByText("Open a trade").waitFor({ timeout: 60_000 });
  marks.closedS = (Date.now() - t0) / 1000;
  await pause(2000);
  await page.getByRole("tab", { name: "Your advance" }).click();
  await page.getByText("Your rewards are repaying the advance").waitFor();
  await pause(2500);
  const withdraw = page.getByRole("button", { name: "Withdraw profit" });
  marks.withdrawEnabled = await withdraw.isEnabled();
  if (marks.withdrawEnabled) {
    await withdraw.scrollIntoViewIfNeeded(); await pause(1500);
    await withdraw.click();
    await toast(/Profit of/, 60_000);
    marks.withdrawToast = await page.locator(".toast", { hasText: /Profit of/ }).first().innerText();
    log("profit withdrawn:", marks.withdrawToast.replace(/\n/g, " "));
    await pause(3500);
  } else log("NO PROFIT to withdraw (button disabled)");
  await page.locator(".meter").scrollIntoViewIfNeeded();
  await pause(5000);
  marks.wallet = await page.evaluate(() => document.querySelector(".chip")?.getAttribute("title"));
  log("done");
} catch (e) {
  marks.error = String(e).split("\n")[0]; log("FAILED", marks.error);
} finally {
  await ctx.close(); await browser.close();
  const vid = readdirSync(OUT).find((f) => f.endsWith(".webm") && !f.startsWith("full-flow"));
  if (vid) renameSync(`${OUT}/${vid}`, `${OUT}/full-flow-1280-raw.webm`);
  writeFileSync(`${OUT}/full-flow-1280-result.json`, JSON.stringify(marks, null, 2));
  console.log(JSON.stringify(marks, null, 2));
}
