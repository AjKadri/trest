// FORK-ONLY: give the demo market maker a fresh, funded Phoenix account. Run by mm.ts as its last healing step
// (requotes still failing 10 minutes after the first failure). Writes the new key name to keys/mm-current, which
// mm.ts reads at start; setup.ts removes it at the next reset. Usage: tsx mm-rotate.ts
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { forkTrader, loadOrCreateKey, send, STATE_DIR } from "./lib.ts";
import { mmContext } from "./mm-lib.ts";

// First cancel every quote of the current account, so none rests at an old price after the switch.
const cur = existsSync(`${STATE_DIR}/keys/mm-current`) ? readFileSync(`${STATE_DIR}/keys/mm-current`, "utf8").trim() : "fork-mm";
const old = loadOrCreateKey(cur);
const c = await send("mm_rotate_cancel_old", await mmContext(old).cancelIxs(), [old], 1_400_000, true);
console.log(`${new Date().toISOString()} mm-rotate: cancel all quotes of ${cur} ${c.ok ? "ok" : "FAILED"}`);

const onb = JSON.parse(readFileSync(`${STATE_DIR}/status/onboarder.json`, "utf8"));
const name = `fork-mm-r${Math.floor(Date.now() / 1000)}`;
const A = await forkTrader(name, 5_000_000_000_000n, loadOrCreateKey("fork-onboarder"), onb.permission);
const p = `${STATE_DIR}/keys/mm-current`;
writeFileSync(`${p}.tmp`, name + "\n", { mode: 0o600 });
renameSync(`${p}.tmp`, p);
console.log(`${new Date().toISOString()} mm-rotate: fresh market maker account ${A} (${name}) funded with 5,000,000 fork USDC`);
