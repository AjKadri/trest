// Fresh visitor: the app's first screen at 1280 and 375 (fork notice + single sign-in choice).
import { chromium } from "playwright-core";
const [url, out] = process.argv.slice(2);
const b = await chromium.launch({ channel: "chrome", headless: true });
for (const [w, h, m] of [[1280, 860, false], [375, 812, true]]) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: m ? 2 : 1, isMobile: m, hasTouch: m });
  const p = await ctx.newPage();
  await p.goto(url); await p.getByRole("button", { name: "Try without a wallet" }).waitFor();
  await p.waitForTimeout(1500);
  console.log(w, "notice:", await p.locator(".firstnotice").innerText());
  await p.screenshot({ path: `${out}/app-first-screen-${w}px.png` });
  await ctx.close();
}
await b.close();
