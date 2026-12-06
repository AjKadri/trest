// The app's "Network is down" state: the browser can't reach the API host (requests aborted), then it comes back.
import { chromium } from "playwright-core";
const OUT = process.argv[2] || "out";
const b = await chromium.launch({ channel: "chrome", headless: true });
const p = await (await b.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
let blocked = true;
await p.route("https://trest-api.ajkadri.dev/**", (r) => (blocked ? r.abort("internetdisconnected") : r.continue()));
await p.goto("https://trest-finance.vercel.app/app/");
await p.getByRole("button", { name: "Try without a wallet" }).click();
await p.getByText("Network is down, back shortly.").waitFor({ timeout: 30_000 });
console.log("API unreachable -> app shows:", (await p.locator('[role="alert"]').allInnerTexts()).map((t) => t.replace(/\s+/g, " ")).join(" | "));
await p.screenshot({ path: `${OUT}/app-network-down.png` });
blocked = false;
await p.getByText("How much do you want to trade with?").waitFor({ timeout: 60_000 });
await p.waitForFunction(() => /25\.500/.test(document.querySelector(".balances")?.textContent ?? ""), null, { timeout: 60_000 });
console.log("API reachable again -> recovered on its own; test wallet funded:", (await p.locator(".balances").innerText()).replace(/\s+/g, " ").slice(0, 60));
await b.close();
