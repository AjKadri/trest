// Renders the favicon PNGs and the 1200x630 link-preview image with the installed Chrome.
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
const root = fileURLToPath(new URL("../../", import.meta.url));
const b = await chromium.launch({ channel: "chrome", headless: true });
const svg = readFileSync(`${root}site/public/favicon.svg`, "utf8");
for (const [name, size] of [["favicon-32.png", 32], ["favicon-48.png", 48], ["apple-touch-icon.png", 180], ["icon-512.png", 512]]) {
  const p = await b.newPage({ viewport: { width: size, height: size } });
  await p.setContent(`<html><body style="margin:0;background:transparent">${svg.replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`);
  await p.screenshot({ path: `${root}site/public/${name}`, omitBackground: true });
  if (name === "favicon-32.png" || name === "apple-touch-icon.png") await p.screenshot({ path: `${root}app/public/${name}`, omitBackground: true });
  await p.close();
}
const og = await b.newPage({ viewport: { width: 1200, height: 630 } });
await og.goto(pathToFileURL(`${root}tools/e2e/og.html`).href);
await og.waitForTimeout(500);
await og.screenshot({ path: `${root}site/public/og.png` });
await b.close();
console.log("brand assets rendered");
