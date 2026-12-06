// Every band boundary on the landing page: measure the gap between neighbours and screenshot each seam.
import { chromium } from "playwright-core";
const [URL, OUT] = process.argv.slice(2);
const b = await chromium.launch({ channel: "chrome", headless: true });
for (const [w, h, m] of [[1280, 860, false], [375, 812, true]]) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: m ? 2 : 1, isMobile: m, hasTouch: m });
  const p = await ctx.newPage(); await p.goto(URL, { waitUntil: "networkidle" });
  await p.addStyleTag({ content: "*{transition:none!important}" }); await p.evaluate(() => document.querySelectorAll(".reveal").forEach((e) => e.classList.add("in"))); await p.waitForTimeout(300);
  const seams = await p.evaluate(() => {
    const els = [...document.querySelectorAll("main > section, footer.foot")];
    return els.slice(1).map((el, i) => { const prev = els[i], a = prev.getBoundingClientRect(), c = el.getBoundingClientRect(); return { name: `${prev.id || prev.className.split(" ")[0] || "hero"}→${el.id || el.className.split(" ")[0]}`, gap: Math.round(c.top - a.bottom), y: Math.round(c.top + scrollY), prevBg: getComputedStyle(prev).backgroundColor, bg: getComputedStyle(el).backgroundColor }; });
  });
  let i = 0;
  for (const s of seams) {
    i++; await p.evaluate((y) => scrollTo(0, y - 300), s.y); await p.waitForTimeout(250);
    await p.screenshot({ path: `${OUT}/seam-${w}px-${String(i).padStart(2, "0")}-${s.name.replace(/[^\w→-]/g, "")}.png`, clip: { x: 0, y: 0, width: w, height: 520 } });
    console.log(w, s.name.padEnd(28), "gap", s.gap + "px", s.gap !== 0 ? "<-- GAP" : "", s.prevBg === s.bg ? "(same bg)" : "");
  }
  await ctx.close();
}
await b.close();
