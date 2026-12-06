// Reduced-motion check on the landing page: no running animations, hero tokens hidden, final numbers shown.
import { chromium } from "playwright-core";
const b = await chromium.launch({ channel: "chrome", headless: true });
for (const motion of ["no-preference", "reduce"]) {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: motion });
  const p = await ctx.newPage();
  await p.goto("https://trest-finance.vercel.app/", { waitUntil: "networkidle" });
  const out = {};
  for (const n of ["1", "2", "3"]) {
    await p.evaluate((n) => document.querySelector(`.howstep[data-step="${n}"]`).scrollIntoView({ block: "center" }), n);
    await p.waitForTimeout(1500);
    out["step" + n + "_runningAnimations"] = await p.evaluate((n) => document.getAnimations().filter((a) => a.playState === "running" && document.querySelector(`.hv[data-hv="${n}"]`)?.contains(a.effect?.target)).length, n);
  }
  await p.evaluate(() => scrollTo(0, 0)); await p.waitForTimeout(1200);
  out.heroTokensDisplay = await p.evaluate(() => getComputedStyle(document.querySelector(".hpath .tokens")).display);
  out.heroLivePulse = await p.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length);
  out.heroBalance = await p.locator("#hbal").innerText();
  out.step2Balance = await p.locator("#v2bal").innerText();
  console.log(motion, JSON.stringify(out));
  await ctx.close();
}
await b.close();
