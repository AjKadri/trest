// FORK-ONLY TEST TOOL, never for the demo fork: empty the market maker wallet's SOL with a fork cheatcode, so every
// requote fails (no fee), to prove mm.ts heals itself (it should end up on a fresh account from mm-rotate.ts).
// Refuses to run against port 8899 (the demo fork). Usage: FORK_PORT=<private port> STATE_DIR=<private state> tsx mm-drain.ts
import { existsSync, readFileSync } from "node:fs";
import { cheat, loadOrCreateKey, localRpc, STATE_DIR } from "./lib.ts";

if ((process.env.FORK_PORT ?? "8899") === "8899") { console.error("refusing: this breaks the market maker; use a private test fork"); process.exit(1); }
const keyFile = `${STATE_DIR}/keys/mm-current`;
const A = loadOrCreateKey(existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "fork-mm").publicKey.toBase58();
const bal = async () => ((await localRpc("getBalance", [A])) as any).value / 1e9;
const before = await bal();
await cheat("surfnet_setAccount", [A, { lamports: 0 }]);
console.log(`${new Date().toISOString()} mm-drain: market maker wallet ${A} SOL ${before} -> ${await bal()}`);
