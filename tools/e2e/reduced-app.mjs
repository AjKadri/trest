import { chromium } from "playwright-core";
const b = await chromium.launch({ channel: "chrome", headless: true });
for (const motion of ["no-preference", "reduce"]) {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: motion });
  const p = await ctx.newPage();
  await p.goto("https://trest-finance.vercel.app/app/"); await p.getByRole("button", { name: "Try without a wallet" }).click();
  await p.locator(".drop").first().waitFor({ state: "attached" }); await p.waitForTimeout(1500);
  const r = await p.evaluate(() => ({ running: document.getAnimations().filter((a) => a.playState === "running" && !(a.effect?.target?.classList?.contains("sk"))).length, dropsDisplay: getComputedStyle(document.querySelector(".drop")).display }));
  console.log(motion, JSON.stringify(r)); await ctx.close();
}
// proof links: a real row opens the tx view; a pre-reset signature explains itself
const ctx = await b.newContext({ viewport: { width: 1280, height: 860 } }); const p = await ctx.newPage();
await p.goto("https://trest-finance.vercel.app/", { waitUntil: "networkidle" });
await p.waitForSelector("#txs li a"); const href = await p.locator("#txs li a").first().getAttribute("href"); console.log("first proof row ->", href.slice(0, 40) + "…", "| copy buttons:", await p.locator(".copysig").count());
await p.locator("#txs li a").first().click(); await p.getByText("Confirmed").waitFor({ timeout: 20000 }); console.log("row opens in-app view: Confirmed");
await p.goto("https://trest-finance.vercel.app/app/?tx=" + "1".repeat(64)); await p.getByText(/before the last daily reset/).waitFor({ timeout: 30000 }); console.log("stale signature message shown");
await b.close();
