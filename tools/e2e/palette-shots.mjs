// Design pass: render the hero + the promise section at 1280 px in each palette option.
// Usage: node palette-shots.mjs <url> <outdir> [A B C]
import { chromium } from "playwright-core";
const [url, out, ...ids] = process.argv.slice(2);
const browser = await chromium.launch({ channel: "chrome", headless: true });
for (const id of ids.length ? ids : ["A", "B", "C"]) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });

  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: "networkidle" });
  await page.evaluate((p) => document.documentElement.setAttribute("data-palette", p), id);
  await page.waitForTimeout(6800);
  await page.evaluate(() => {
    document.querySelectorAll("main > section").forEach((s) => { if (!s.classList.contains("hero") && s.id !== "promise") s.style.display = "none"; });
    document.querySelectorAll(".reveal").forEach((e) => e.classList.add("in"));
    document.querySelector(".foot").style.display = "none";
  });
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${out}/palette-${id}-hero-promise-1280.png`, fullPage: true });
  console.log("palette", id, "done");
  await ctx.close();
}
await browser.close();
