// Copy check: all visible landing text (+ title/meta/alt), searched for other product or company names.
// Usage: node copy-check.mjs <url> [proof.json]
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
const VPS = process.env.TREST_VPS ?? "trest-api.ajkadri.dev"; // the server behind the old trest.ajkadri.dev names
const [url, proof] = process.argv.slice(2);
const b = await chromium.launch({ channel: "chrome", headless: true, args: [`--host-resolver-rules=MAP trest.ajkadri.dev ${VPS}, MAP rpc.trest.ajkadri.dev ${VPS}`] });
const p = await b.newPage();
if (proof) await p.route("**/api/proof", (r) => r.fulfill({ contentType: "application/json", body: readFileSync(proof, "utf8") }));
await p.goto(url, { waitUntil: "networkidle" });
await p.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
const text = await p.evaluate(() => [document.body.innerText, document.title, ...[...document.querySelectorAll("meta[content], [alt], [aria-label], [title]")].map((e) => e.getAttribute("content") ?? e.getAttribute("alt") ?? e.getAttribute("aria-label") ?? e.getAttribute("title"))].join("\n"));
await b.close();
const names = ["Jupiter", "Drift", "Marinade", "Kamino", "Sanctum", "Helius", "OrbitFlare", "Surfpool", "LiteSVM", "DeFiLlama", "Llama", "Binance", "Coinbase", "Hyperliquid", "dYdX", "GMX", "Lido", "EigenLayer", "Ethereum", "Bitcoin", "Phantom", "Solflare", "Backpack", "Raydium", "Orca", "Meteora", "Pyth", "Switchboard", "Chainlink", "Google", "Apple", "Telegram", "ntfy", "Cloudflare", "Caddy", "React", "Vite", "Anthropic", "Claude", "OpenAI", "GitHub", "Mango", "Zeta", "Parcl", "Adrena", "Bybit", "OKX", "Kraken", "Ellipsis", "Squads", "Tensor", "Magic Eden", "Wormhole", "Circle", "Tether", "Aave", "Compound", "Uniswap", "Robinhood", "Revolut", "Framer", "OperatorX", "decker", "Lido", "Blaze", "Marginfi", "Solend", "Save", "Loopscale", "Validators.app", "Solana Beach", "Solscan", "Explorer", "Hackathon"];
const hits = names.map((n) => [n, (text.match(new RegExp(`\\b${n.replace(/[.]/g, "\\.")}\\b`, "gi")) ?? []).length]).filter(([, c]) => c > 0);
const allowed = ["Phoenix", "Solana", "Jito", "JitoSOL", "Ember"].map((n) => [n, (text.match(new RegExp(`\\b${n}\\b`, "g")) ?? []).length]);
const caps = [...new Set(text.match(/\b[A-Z][a-zA-Z0-9]+(?:[A-Z][a-z0-9]+)*\b/g) ?? [])].sort();
console.log("allowed names (count):", allowed.map(([n, c]) => `${n}=${c}`).join(" "));
console.log("other product/company names found:", hits.length ? hits.map(([n, c]) => `${n}=${c}`).join(" ") : "none");
console.log("all capitalised words on the page (for a manual look):", caps.join(" "));
