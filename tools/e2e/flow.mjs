// Full app flow in a fresh Chrome profile (like incognito), recorded to video, with screenshots and timings.
// Usage: node flow.mjs --width 1280|375 --asset jitosol|sol --pace human|fast --out <dir>
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync, renameSync, readdirSync } from "node:fs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const WIDTH = Number(arg("width", 1280)), ASSET = arg("asset", "jitosol"), PACE = arg("pace", "human"), OUT = arg("out", "out");
const URL = arg("url", "https://trest-finance.vercel.app/app/");
const mobile = WIDTH < 600;
mkdirSync(OUT, { recursive: true });
const tag = `${WIDTH}px-${ASSET}`;
const pause = (ms) => new Promise((r) => setTimeout(r, PACE === "human" ? ms : Math.min(ms, 300)));
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`, ...a);

const browser = await chromium.launch({ channel: "chrome", headless: true });
const size = mobile ? { width: 375, height: 812 } : { width: 1280, height: 860 };
const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile, recordVideo: { dir: OUT, size } });
const page = await ctx.newPage();
const t0 = Date.now();
const marks = {};
const shot = async (name) => { await page.screenshot({ path: `${OUT}/${tag}-${name}.png`, fullPage: false }); log("screenshot", name); };
/** Press and hold a button for `ms` (real pointer down/up), optionally screenshotting mid-hold. */
async function hold(locator, ms = 1700, midShot) {
  await locator.scrollIntoViewIfNeeded();
  const b = await locator.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(Math.min(800, ms - 200));
  if (midShot) await shot(midShot);
  await page.waitForTimeout(ms - Math.min(800, ms - 200));
  await page.mouse.up();
}
const toast = (re, timeout = 90_000) => page.locator(".toast", { hasText: re }).first().waitFor({ timeout });

try {
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  log("opened /app");
  await page.getByRole("button", { name: "Try without a wallet" }).waitFor();
  await page.locator(".balances .num").first().waitFor({ timeout: 30_000 });
  await pause(4000); // reads the intro
  await shot("1-intro");
  await page.getByRole("button", { name: "Try without a wallet" }).click();
  log("intro done");

  await page.getByText("How much do you want to trade with?").waitFor();
  if (ASSET === "sol") {
    await page.getByRole("button", { name: "SOL", exact: true }).click();
    await page.waitForTimeout(500);
  }
  await pause(3500); // reads the deposit and advance
  const holdTake = page.getByRole("button", { name: /Hold to take/ });
  await holdTake.scrollIntoViewIfNeeded();
  await pause(2500);
  await shot("2-advance");
  await hold(holdTake, 1700, "3-advance-holding");
  log("held to take the advance");
  await toast(/ready to trade/);
  marks.advanceReady = (Date.now() - t0) / 1000;
  log("advance ready");

  await page.getByRole("button", { name: /Hold to go long/ }).waitFor();
  await pause(3000); // looks at the trade screen
  await hold(page.getByRole("button", { name: /Hold to go long/ }), 1700, "4-trade-holding");
  await page.getByText("Your position").waitFor({ timeout: 60_000 });
  marks.tradeOpen = (Date.now() - t0) / 1000;
  log(`TRADE OPEN at ${marks.tradeOpen}s`);
  await page.waitForTimeout(2500);
  await page.getByText("Your position").scrollIntoViewIfNeeded();
  await shot("5-trade-open-position");
  await pause(3000);
  await hold(page.getByRole("button", { name: /Hold to close/ }), 1200);
  await page.getByText("Open a trade").waitFor({ timeout: 60_000 });
  log("position closed");

  await pause(1500);
  await page.getByRole("tab", { name: "Your advance" }).click();
  await page.getByText("Your rewards are repaying the advance").waitFor();
  await pause(2500);
  await shot("6-status");
  const withdraw = page.getByRole("button", { name: "Withdraw profit" });
  if (await withdraw.isEnabled()) { await withdraw.click(); await toast(/Profit of/); log("profit withdrawn"); } else log("no profit to withdraw (button disabled)");

  await page.getByRole("tab", { name: "Projection" }).click();
  await page.getByText("When would this advance be repaid?").waitFor();
  await page.locator(".chart").waitFor({ timeout: 30_000 });
  await pause(3000);
  await shot("7-projection");

  await page.getByRole("tab", { name: "Your advance" }).click();
  await page.getByRole("button", { name: "See what exiting now would return" }).click();
  await page.getByText(/You'll receive at least/).waitFor({ timeout: 30_000 });
  await pause(3500); // reads the quote
  await page.getByText(/You'll receive at least/).scrollIntoViewIfNeeded();
  await shot("8-exit-quote");
  await hold(page.getByRole("button", { name: "Hold to exit early" }), 1700, "9-exit-holding");
  await page.getByText("Early exit done.").waitFor({ timeout: 90_000 });
  log("early exit done");
  await page.getByText("Early exit done.").scrollIntoViewIfNeeded();
  await pause(2500);
  await shot("10-exit-done");
  marks.exitText = await page.locator(".note.ok").innerText();

  // Signatures for this wallet, from the fork's RPC.
  const wallet = await page.evaluate(() => JSON.parse(localStorage.getItem("advance.testWallet.v1")));
  marks.sigs = await page.evaluate(async (API) => {
    const pk = document.querySelector(".chip")?.getAttribute("title");
    const rpc = (m, p) => fetch(`${API}/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) }).then((r) => r.json()).then((j) => j.result);
    const sigs = (await rpc("getSignaturesForAddress", [pk, { limit: 30 }])).reverse();
    const out = [];
    for (const x of sigs) {
      const t = await rpc("getTransaction", [x.signature, { encoding: "json", maxSupportedTransactionVersion: 0 }]);
      const logs = t?.meta?.logMessages ?? [];
      const what = logs.some((l) => /DepositSol/.test(l)) ? "stake SOL->JitoSOL" : (logs.map((l) => l.match(/Program log: (open|fund|unwind\(exit\)|exit|withdraw_profit)|(Place Market Order)|(CreateIdempotent)/)).filter(Boolean).map((m) => m[1] || m[2] || m[3])[0] ?? "other");
      out.push(`${what.padEnd(22)} ${x.signature}${x.err ? " ERR" : ""}`);
    }
    return { wallet: pk, sigs: out };
  }, arg("api", "https://trest-api.ajkadri.dev"));
  void wallet;
  log("signatures collected");
} catch (e) {
  log("FAILED", String(e).split("\n")[0]);
  await shot("error").catch(() => {});
  marks.error = String(e).split("\n")[0];
} finally {
  await ctx.close();
  await browser.close();
  const vid = readdirSync(OUT).find((f) => f.endsWith(".webm") && !f.startsWith("trest-"));
  if (vid) renameSync(`${OUT}/${vid}`, `${OUT}/trest-flow-${tag}.webm`);
  writeFileSync(`${OUT}/${tag}-result.json`, JSON.stringify(marks, null, 2));
  console.log(JSON.stringify(marks, null, 2));
}
