// Read-only: what happened in one test wallet on the fork (profit withdrawn, signatures by label). Usage: tsx scripts/wallet-report.ts <host> <wallet>
import { PublicKey } from "@solana/web3.js";
import { RpcChain } from "../chain.ts";
import * as V from "../client.ts";
const BASE = process.argv[2].replace(/\/$/, ""), user = new PublicKey(process.argv[3]);
const health: any = await (await fetch(`${BASE}/health`)).json();
const chain = new RpcChain(BASE, false, BASE.replace(/^http/, "ws"));
const a = V.addresses(new PublicKey(health.vault.programId), user);
const rpc = async (m: string, p: unknown[]) => (await (await fetch(BASE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) })).json()).result;
console.log("USDC in the wallet (profit withdrawn):", Number(await V.balanceOf(chain, a.userUsdc)) / 1e6);
const c = await V.collateralOf(chain, a); console.log("Phoenix collateral left:", Number(c.total) / 1e6, "base lots:", String(c.baseLots));
const sigs = (await rpc("getSignaturesForAddress", [user.toBase58(), { limit: 40 }])).reverse();
for (const x of sigs) {
  const t = await rpc("getTransaction", [x.signature, { encoding: "json", maxSupportedTransactionVersion: 0 }]);
  const logs: string[] = t?.meta?.logMessages ?? [];
  const what = logs.some((l) => /DepositSol/.test(l)) ? "stake SOL->JitoSOL" : (logs.map((l) => l.match(/Program log: (open|fund|unwind\(exit\)|exit|withdraw_profit)|(Place Market Order)/)).filter(Boolean).map((m: any) => m[1] || m[2])[0] ?? "other");
  console.log(what.padEnd(20), x.signature, x.err ? "ERR" : "");
}
process.exit(0);
