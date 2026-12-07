// FORK-ONLY: give the demo market maker a fresh, funded Phoenix account. Run by mm.ts as its last healing step
// (requotes still failing 10 minutes after the first failure). Writes the new key name to keys/mm-current, which
// mm.ts reads at start; setup.ts removes it at the next reset. Usage: tsx mm-rotate.ts
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { forkTrader, loadOrCreateKey, STATE_DIR } from "./lib.ts";

const onb = JSON.parse(readFileSync(`${STATE_DIR}/status/onboarder.json`, "utf8"));
const name = `fork-mm-r${Math.floor(Date.now() / 1000)}`;
const A = await forkTrader(name, 5_000_000_000_000n, loadOrCreateKey("fork-onboarder"), onb.permission);
const p = `${STATE_DIR}/keys/mm-current`;
writeFileSync(`${p}.tmp`, name + "\n", { mode: 0o600 });
renameSync(`${p}.tmp`, p);
console.log(`${new Date().toISOString()} mm-rotate: fresh market maker account ${A} (${name}) funded with 5,000,000 fork USDC`);
