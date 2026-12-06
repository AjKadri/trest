// Disclaimer placements in the app at one width: first screen, header modal, countdown, trade ticket D4, exit D9,
// projection D7, 30-minute reset toast (health faked to 23:35Z), reset screen. Usage: node placements.mjs <app url> <width> <outdir>
import { chromium } from "playwright-core";
const [URL, W, OUT] = process.argv.slice(2); const mobile = Number(W) < 600;
const b = await chromium.launch({ channel: "chrome", headless: true });
const ctx = await b.newContext({ viewport: mobile ? { width: 375, height: 812 } : { width: 1280, height: 860 }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
const page = await ctx.newPage();
const shot = (n) => page.screenshot({ path: `${OUT}/placement-app-${W}px-${n}.png` });
const hold = async (loc, ms = 1700) => { await loc.scrollIntoViewIfNeeded(); const r = await loc.boundingBox(); await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2); await page.mouse.down(); await page.waitForTimeout(ms); await page.mouse.up(); };
await page.goto(URL); await page.getByRole("button", { name: "Try without a wallet" }).waitFor();
await page.locator(".balances .num").first().waitFor({ timeout: 30000 }); await page.waitForTimeout(800);
await shot("1-first-screen");
await page.locator("button.netbadge").click(); await page.waitForTimeout(400); await shot("2-header-badge-modal"); await page.keyboard.press("Escape");
const cd = await page.locator(".countdown").innerText(); console.log(W, "countdown shown:", cd.replace(/\n/g, " "), "| browser UTC:", new Date().toISOString());
await page.getByRole("button", { name: "Try without a wallet" }).click();
await page.getByText("How much do you want to trade with?").waitFor();
await hold(page.getByRole("button", { name: /Hold to take/ }));
await page.locator(".toast", { hasText: /ready to trade/ }).waitFor({ timeout: 90000 });
await page.getByRole("button", { name: /Hold to go long/ }).waitFor(); await page.waitForTimeout(1500);
await page.getByRole("button", { name: /Hold to go long/ }).scrollIntoViewIfNeeded(); await shot("3-trade-ticket-D4");
await page.getByRole("tab", { name: "Projection" }).click(); await page.locator(".chart").waitFor({ timeout: 30000 }); await shot("4-projection-D7");
await page.getByRole("tab", { name: "Your advance" }).click();
await page.getByRole("button", { name: "See what exiting now would return" }).click();
await page.getByText(/You'll receive at least/).waitFor({ timeout: 30000 });
await page.getByRole("button", { name: "Hold to exit early" }).scrollIntoViewIfNeeded();
await page.getByText(/Close your position first/).count();
const loc = page.getByRole("button", { name: "Hold to exit early" }); const bb = await loc.boundingBox();
await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2); await page.mouse.down(); await page.waitForTimeout(900); await shot("5-exit-D9-holding"); await page.mouse.up();
// 30-minute warning: fake /health.checkedAt to 23:35Z today
await page.route("**/health", async (r) => { const res = await r.fetch(); const j = await res.json(); const d = new Date(); d.setUTCHours(23, 35, 0, 0); j.checkedAt = d.toISOString(); r.fulfill({ json: j }); });
await page.waitForTimeout(12000); await page.evaluate(() => scrollTo(0, 0)); await shot("6-reset-warning-toast");
console.log(W, "toast:", await page.locator(".toast").first().innerText().catch(() => "none"));
await page.unroute("**/health");
// reset screen: pretend the wallet predates the fork
await page.evaluate(() => { const k = Object.keys(localStorage).find((x) => x.startsWith("advance.testWallet")); const w = JSON.parse(localStorage[k]); w.createdAt = "2020-01-01T00:00:00Z"; localStorage[k] = JSON.stringify(w); });
await page.reload(); await page.getByText("The demo network resets daily at 00:00 UTC.").waitFor({ timeout: 30000 }); await shot("7-after-reset");
await b.close();
