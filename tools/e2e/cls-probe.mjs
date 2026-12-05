import { chromium } from "playwright-core";
const HOST = "fork.2-29-11-26.sslip.io";
const b = await chromium.launch({ channel: "chrome", headless: true, args: [`--host-resolver-rules=MAP ${HOST} 2.29.11.26`] });
const ctx = await b.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, deviceScaleFactor: 2 });
const p = await ctx.newPage();
await p.addInitScript(() => { window.__ls = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__ls.push({ t: Math.round(e.startTime), v: +e.value.toFixed(4), src: e.sources.map((s) => ({ n: (s.node?.outerHTML || "").slice(0, 80), from: [s.previousRect.y, s.previousRect.height], to: [s.currentRect.y, s.currentRect.height] })) }); }).observe({ type: "layout-shift", buffered: true }); });
await p.goto(`https://${HOST}/app/`); await p.waitForTimeout(6000);
console.log(JSON.stringify(await p.evaluate(() => window.__ls), null, 1));
await b.close();
