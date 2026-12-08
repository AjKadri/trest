// Landing check 4: prefers-reduced-motion turns animation off; keyboard-only navigation works (skip link, nav,
// FAQ toggles, Open app). Usage: node landing-a11y.mjs <site url> [--resolve]
import { chromium } from "playwright-core";
const VPS = process.env.TREST_VPS ?? "trest-api.ajkadri.dev"; // the server behind the old trest.ajkadri.dev names
const url = process.argv[2];
const args = process.argv.includes("--resolve") ? [`--host-resolver-rules=MAP trest.ajkadri.dev ${VPS}, MAP rpc.trest.ajkadri.dev ${VPS}`] : [];
const b = await chromium.launch({ channel: "chrome", headless: true, args });
const out = {};
for (const motion of ["no-preference", "reduce"]) {
  const p = await (await b.newContext({ reducedMotion: motion, viewport: { width: 1280, height: 860 } })).newPage();
  await p.goto(url, { waitUntil: "networkidle" });
  out[motion] = await p.evaluate(() => ({
    runningDropAnimations: document.getAnimations().filter((a) => a.effect?.target?.classList?.contains("bdrop") && a.playState === "running").length,
    dropDisplay: getComputedStyle(document.querySelector(".bdrop")).display,
    belowFoldRevealOpacity: getComputedStyle(document.querySelector(".bento .tile")).opacity,
    smoothScroll: getComputedStyle(document.documentElement).scrollBehavior,
  }));
  await p.context().close();
}
console.log("motion:", JSON.stringify(out));

const p = await (await b.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
await p.goto(url, { waitUntil: "networkidle" });
const focused = () => p.evaluate(() => { const e = document.activeElement; const r = e.getBoundingClientRect(); return { text: (e.textContent || "").trim().slice(0, 40), tag: e.tagName, visible: r.width > 0 && r.top >= -5 && r.top < innerHeight, outline: getComputedStyle(e).outlineStyle }; });
const seq = [];
for (let i = 0; i < 9; i++) { await p.keyboard.press("Tab"); seq.push(await focused()); }
console.log("tab order:", seq.map((f) => `${f.tag}:${f.text}${f.visible ? "" : "(offscreen)"}${f.outline === "none" ? "(no outline!)" : ""}`).join(" → "));
await p.keyboard.press("Shift+Tab"); // back to the skip link path check below
await p.goto(url, { waitUntil: "networkidle" });
await p.keyboard.press("Tab"); await p.keyboard.press("Enter");
console.log("skip link → focus/scroll lands at main:", await p.evaluate(() => location.hash === "#main"));
// FAQ toggles with keyboard
const sum = p.locator("#faq summary").first();
await sum.focus(); await p.keyboard.press("Enter");
console.log("FAQ opens with Enter:", await p.locator("#faq details").first().evaluate((d) => d.open));
// Open app with keyboard
await p.locator(".hero a.btn-primary").focus(); await p.keyboard.press("Enter");
await p.waitForURL(/\/app\//, { timeout: 15_000 }).then(() => console.log("Open app via keyboard →", p.url())).catch(() => console.log("Open app via keyboard: no navigation"));
await b.close();
