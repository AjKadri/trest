// Favicon options A (aqua dot on the baseline right after the "r", as thick as the strokes) and B (white "Tr" only):
// 16/32/180 px renders and a mock tab strip on a dark and a light browser theme next to generic favicons.
import { chromium } from "playwright-core";
import { readFileSync, writeFileSync } from "node:fs";
const root = new URL("../../", import.meta.url).pathname.replace(/%20/g, " ");
const tr = JSON.parse(readFileSync(process.argv[2], "utf8")); // { d, bb } from the Bricolage Grotesque 800 glyph outlines
const S = 0.44, base = 46, tx = 6.4 - tr.bb.x1 * S, stem = 16.2 * S, dr = stem / 2;
const dotCx = tx + (tr.bb.x2 + 3) * S + dr, dotCy = base - dr;
const A = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#213A58"/><path transform="translate(${tx.toFixed(2)} ${base}) scale(${S})" d="${tr.d}" fill="#fff"/><circle cx="${dotCx.toFixed(2)}" cy="${dotCy.toFixed(2)}" r="${dr.toFixed(2)}" fill="#09D1C7"/></svg>`;
const SB = 0.52, wB = (tr.bb.x2 - tr.bb.x1) * SB, txB = (64 - wB) / 2 - tr.bb.x1 * SB, baseB = 64 / 2 + (66 * SB) / 2;
const B = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#213A58"/><path transform="translate(${txB.toFixed(2)} ${baseB.toFixed(2)}) scale(${SB})" d="${tr.d}" fill="#fff"/></svg>`;
writeFileSync(`${root}review/m9/favicon-A.svg`, A); writeFileSync(`${root}review/m9/favicon-B.svg`, B);
// generic stand-ins for other sites' favicons (no real brands)
const others = [
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#e8453c"/><rect x="20" y="28" width="24" height="8" fill="#fff"/></svg>`,
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="10" fill="#1f9d55"/><path d="M18 46V18l28 28V18" stroke="#fff" stroke-width="7" fill="none"/></svg>`,
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="none" stroke="#7a7f87" stroke-width="5"/><ellipse cx="32" cy="32" rx="12" ry="28" fill="none" stroke="#7a7f87" stroke-width="4"/><line x1="4" y1="32" x2="60" y2="32" stroke="#7a7f87" stroke-width="4"/></svg>`,
];
const uri = (s) => `data:image/svg+xml;utf8,${encodeURIComponent(s)}`;
const tab = (icon, title, active, dark) => `<div class="tab ${active ? "active" : ""}"><img src="${uri(icon)}" width="16" height="16"><span>${title}</span></div>`;
const strip = (icon, label, dark) => `<div class="strip ${dark ? "dark" : "light"}"><div class="lab">${label} · ${dark ? "dark" : "light"} theme</div><div class="bar">${tab(others[2], "New Tab", false, dark)}${tab(icon, "Trest · Trade with your staking rewards", true, dark)}${tab(others[0], "Inbox (3)", false, dark)}${tab(others[1], "Notes", false, dark)}</div></div>`;
const sizes = (svg, name) => `<div class="sizes"><b>${name}</b>${[16, 32, 180].map((n) => `<figure><img src="${uri(svg)}" width="${n}" height="${n}"><figcaption>${n} px</figcaption></figure>`).join("")}</div>`;
const html = `<html><body style="margin:0;padding:28px;font:14px system-ui;background:#fff;width:1180px">
<style>
.strip{margin:10px 0 18px}.lab{font-size:13px;margin-bottom:5px;color:#333}
.bar{display:flex;gap:2px;padding:8px 8px 0;border-radius:10px 10px 0 0;zoom:2}
.dark .bar{background:#202124}.light .bar{background:#dee1e6}
.tab{display:flex;align-items:center;gap:7px;width:190px;height:32px;padding:0 10px;border-radius:8px 8px 0 0;font-size:12px;white-space:nowrap;overflow:hidden}
.dark .tab{color:#bdc1c6}.dark .tab.active{background:#35363a;color:#e8eaed}
.light .tab{color:#5f6368}.light .tab.active{background:#fff;color:#202124}
.sizes{display:flex;align-items:flex-end;gap:24px;margin:10px 0 20px}.sizes b{width:60px;font-size:20px}
figure{margin:0;text-align:center}figcaption{font-size:12px;color:#555;margin-top:4px}
.sizes figure img{background:#fff;outline:1px solid #ddd}
h2{margin:22px 0 4px;font-size:18px}
</style>
<h2>Sizes</h2>${sizes(A, "A")}${sizes(B, "B")}
<h2>A: dot on the baseline after the r</h2>${strip(A, "A", true)}${strip(A, "A", false)}
<h2>B: no dot</h2>${strip(B, "B", true)}${strip(B, "B", false)}
</body></html>`;
const b = await chromium.launch({ channel: "chrome", headless: true });
const p = await b.newPage({ viewport: { width: 1236, height: 900 }, deviceScaleFactor: 2 });
await p.setContent(html); await p.waitForTimeout(500);
await p.screenshot({ path: `${root}review/m9/favicon-compare.png`, fullPage: true });
await b.close(); console.log("rendered");
