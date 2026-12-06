// M3 checks 4 + paused screenshot: reduced motion turns the animation off; keyboard-only press-and-hold works;
// stopping the oracle sidecar shows the calm "prices paused" state. Usage: node checks.mjs --out <dir>
import { chromium } from "playwright-core";
import { execSync } from "node:child_process";
import { mkdirSync } from "node:fs";

const OUT = process.argv[process.argv.indexOf("--out") + 1] || "out";
mkdirSync(OUT, { recursive: true });
const URL = process.argv[process.argv.indexOf("--url") + 1]?.startsWith("http") ? process.argv[process.argv.indexOf("--url") + 1] : "https://trest-finance.vercel.app/app/";
const browser = await chromium.launch({ channel: "chrome", headless: true });
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`, ...a);
const result = {};

// ---- A. reduced motion vs normal: count running animations on the reward drops
for (const motion of ["no-preference", "reduce"]) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: motion });
  const page = await ctx.newPage();
  await page.goto(URL);
  await page.getByRole("button", { name: "Try without a wallet" }).click();
  await page.locator(".drop").first().waitFor({ state: "attached" });
  const r = await page.evaluate(() => ({
    dropsDisplay: getComputedStyle(document.querySelector(".drop")).display,
    runningDropAnimations: document.getAnimations().filter((a) => a.effect?.target?.classList?.contains("drop") && a.playState === "running").length,
    staticArrow: getComputedStyle(document.querySelector(".stream"), "::after").content,
  }));
  result[`motion_${motion}`] = r;
  log(`prefers-reduced-motion: ${motion} ->`, JSON.stringify(r));
  await page.screenshot({ path: `${OUT}/reduced-motion-${motion}.png`, clip: await page.locator(".flow").boundingBox().then((b) => ({ x: b.x - 10, y: b.y - 10, width: b.width + 20, height: b.height + 50 })) });
  await ctx.close();
}

// ---- B. keyboard only: Tab to controls, hold Enter / Space for press-and-hold
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce" });
const page = await ctx.newPage();
const tabTo = async (re, max = 40) => {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press("Tab");
    const t = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
    if (re.test(t)) return t;
  }
  throw new Error(`could not Tab to ${re}`);
};
const holdKey = async (key, ms = 1700) => { await page.keyboard.down(key); await page.waitForTimeout(ms); await page.keyboard.up(key); };
await page.goto(URL);
await page.getByRole("button", { name: "Try without a wallet" }).waitFor();
await page.locator(".balances .num").first().waitFor({ timeout: 30_000 });
log("keyboard: focused", await tabTo(/^Try without a wallet$/));
await page.keyboard.press("Enter");
await page.getByText("How much do you want to trade with?").waitFor();
log("keyboard: focused", await tabTo(/^Hold to take/));
await page.screenshot({ path: `${OUT}/keyboard-focus-ring.png` });
await page.keyboard.down("Enter"); await page.waitForTimeout(800);
result.warnWhileHoldingKey = await page.locator(".holdwarn .worst").innerText().catch(() => null);
await page.waitForTimeout(900); await page.keyboard.up("Enter");
log("keyboard: held Enter on 'Hold to take'; worst case shown while holding:", !!result.warnWhileHoldingKey);
await page.locator(".toast", { hasText: /ready to trade/ }).waitFor({ timeout: 90_000 });
log("keyboard: advance ready");
await page.getByRole("button", { name: /Hold to go long/ }).waitFor();
log("keyboard: focused", await tabTo(/^Hold to go long/));
await holdKey("Space");
await page.getByText("Your position").waitFor({ timeout: 60_000 });
log("keyboard: held Space on 'Hold to go long' -> position open");
// early release cancels: hold Enter for 400 ms on close, nothing should happen
log("keyboard: focused", await tabTo(/^Hold to close/));
await holdKey("Enter", 400);
await page.waitForTimeout(2500);
result.earlyReleaseCancelled = await page.getByText("Your position").isVisible();
log("keyboard: released after 400 ms -> still open (cancelled):", result.earlyReleaseCancelled);

// ---- C. prices paused: stop the oracle sidecar, wait for the app to show it calmly, restart
log("stopping sidecar on the server");
execSync(`ssh myvps 'systemctl stop sh-sidecar'`);
await page.locator(".note.paused").first().waitFor({ timeout: 150_000 });
result.pausedAfterS = (Date.now() - t0) / 1000;
await page.waitForTimeout(1500);
await page.evaluate(() => window.scrollTo(0, 0));
await page.screenshot({ path: `${OUT}/prices-paused.png` });
result.pausedText = await page.locator(".note.paused").first().innerText();
result.closeDisabledWhilePaused = await page.getByRole("button", { name: /Hold to close/ }).isDisabled();
log("paused shown:", result.pausedText, "| close disabled:", result.closeDisabledWhilePaused);
execSync(`ssh myvps 'systemctl start sh-sidecar'`);
log("sidecar restarted");
await page.locator(".note.paused").first().waitFor({ state: "detached", timeout: 120_000 });
log("paused cleared");
await page.getByRole("button", { name: /Hold to close/ }).waitFor();
await page.waitForFunction(() => !document.querySelector("button.hold")?.disabled, null, { timeout: 60_000 });
log("keyboard: focused", await tabTo(/^Hold to close/));
await holdKey("Enter", 1200);
await page.getByText("Open a trade").waitFor({ timeout: 60_000 });
log("keyboard: held Enter on 'Hold to close' -> closed");
result.keyboardOnlyFlow = "pass";
await ctx.close();
await browser.close();
console.log(JSON.stringify(result, null, 2));
