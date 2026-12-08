// Early exit when confirmation is slow: the app must show the true result, never a false failure, never send twice.
// All WebSocket messages to this browser are held back while the exit runs, so the app's 30 s confirmation wait runs
// out (as on a congested network). Two cases on one test wallet:
//  1. never sent: the exit's sendTransaction is answered here with the transaction's own signature but NOT forwarded,
//     so it can never land. Expected: "nothing changed" message, vault still active (state re-read from chain).
//  2. sent: the real transactions go through; only their confirmations are held back. Expected: "Early exit done.",
//     no failure toast, and exactly 2 transactions sent (unwind + exit), no resend.
// Usage: node exit-timeout.mjs --out <dir> [--width 1280|375] [--url http://localhost:4173/app/]
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const OUT = arg("out", "out"), WIDTH = Number(arg("width", 1280)), URL = arg("url", "https://trest-finance.vercel.app/app/");
mkdirSync(OUT, { recursive: true });
const mobile = WIDTH < 600, t0 = Date.now(), log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`, ...a);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (buf) => { let n = BigInt("0x" + Buffer.from(buf).toString("hex")), s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; } for (const b of buf) { if (b) break; s = "1" + s; } return s; };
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
let holdWs = false, fakeSend = false, sent = [], faked = [];
await page.routeWebSocket(/.*/, (ws) => {
  const server = ws.connectToServer();
  server.onMessage((m) => { if (!holdWs) ws.send(m); });
  ws.onMessage((m) => server.send(m));
});
await page.route("**/*", async (route) => {
  const req = route.request(), body = req.postData() ?? "";
  if (req.method() !== "POST" || !body.includes("sendTransaction")) return route.continue();
  const j = JSON.parse(body);
  const sig = b58(Buffer.from(j.params[0], "base64").subarray(1, 65));
  if (fakeSend) { faked.push(sig); return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ jsonrpc: "2.0", id: j.id, result: sig }) }); }
  sent.push(sig); return route.continue();
});
const toasts = async () => (await page.locator(".toast").allInnerTexts()).map((t) => t.replace(/\s+/g, " "));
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

  // Case 1: never sent.
  sent = []; holdWs = true; fakeSend = true;
  const c1 = Date.now();
  await hold(page.getByRole("button", { name: /Hold to exit early/ }));
  const expired = page.locator(".toast", { hasText: "nothing changed" }).first();
  await expired.waitFor({ timeout: 150_000 });
  out.case1 = { seconds: Math.round((Date.now() - c1) / 1000), fakedSends: faked.length, realSends: sent.length, toasts: await toasts() };
  await page.waitForTimeout(4000); // state re-read
  out.case1.vaultStillActive = await page.getByText("Your rewards are repaying the advance").isVisible();
  out.case1.exitDoneShown = await page.getByText("Early exit done.").isVisible();
  await shot("1-never-sent");
  log("case 1", JSON.stringify(out.case1));

  // Case 2: sent, confirmations held back.
  fakeSend = false; sent = [];
  await page.locator(".toast button[aria-label=Dismiss]").evaluateAll((bs) => bs.forEach((b) => b.click()));
  if (!(await page.getByRole("button", { name: /Hold to exit early/ }).isVisible())) await page.getByRole("button", { name: "See what exiting now would return" }).click();
  await page.getByRole("button", { name: /Hold to exit early/ }).waitFor({ timeout: 30_000 });
  const c2 = Date.now();
  await hold(page.getByRole("button", { name: /Hold to exit early/ }));
  await page.getByText("Early exit done.").waitFor({ timeout: 200_000 });
  holdWs = false;
  out.case2 = { seconds: Math.round((Date.now() - c2) / 1000), realSends: sent.length, uniqueSigs: new Set(sent).size, toasts: await toasts() };
  out.case2.failToasts = (await page.locator(".toast.fail").count());
  out.case2.result = (await page.getByText("Early exit done.").locator("..").innerText()).replace(/\s+/g, " ");
  await shot("2-sent-slow-confirm");
} catch (e) { out.error = String(e).split("\n")[0]; await shot("error").catch(() => {}); }
writeFileSync(`${OUT}/${WIDTH}-result.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await browser.close();
