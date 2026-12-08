import { chromium } from "playwright-core";
const HOST = process.env.TREST_APP_HOST ?? "trest-finance.vercel.app";
const b = await chromium.launch({ channel: "chrome", headless: true });
const ctx = await b.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, deviceScaleFactor: 2 });
const p = await ctx.newPage();
await p.addInitScript(() => { window.__ls = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__ls.push({ t: Math.round(e.startTime), v: +e.value.toFixed(4), src: e.sources.map((s) => ({ n: (s.node?.outerHTML || "").slice(0, 80), from: [s.previousRect.y, s.previousRect.height], to: [s.currentRect.y, s.currentRect.height] })) }); }).observe({ type: "layout-shift", buffered: true }); });
await p.goto(`https://${HOST}/app/`); await p.waitForTimeout(6000);
console.log(JSON.stringify(await p.evaluate(() => window.__ls), null, 1));
await b.close();
