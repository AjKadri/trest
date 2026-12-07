// FORK-ONLY, simulation only (never changes the fork): while the market maker is pinned below a poison order, does
// its ask depth absorb a user's buy before the poison order? One simulated transaction holds the pinned requote and
// a market buy from the health-check trader (a separate Phoenix trader). Crossing the poison order would panic.
// Usage: tsx mm-depth.ts <markUsd> <sizeSol> [<sizeSol> ...]
import { Side, createPhoenixClient } from "@ellipsis-labs/rise";
import { PublicKey, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import { existsSync, readFileSync } from "node:fs";
import { flatIxs, loadOrCreateKey, localConn, toWeb3, LOCAL_RPC, STATE_DIR } from "./lib.ts";
import { buildOrders, mmContext } from "./mm-lib.ts";

const keyFile = `${STATE_DIR}/keys/mm-current`;
const mm = loadOrCreateKey(existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "fork-mm");
const taker = loadOrCreateKey("health-trader");
const { cancelIxs, placeIxs, findPoison } = mmContext(mm);
const px: any = createPhoenixClient({ rpcUrl: LOCAL_RPC, ws: false, exchangeMetadata: { stream: false } } as any);
const [markUsd, ...sizes] = process.argv.slice(2).map(Number);
const mid = Math.round(markUsd * 100);
const pa = await findPoison(Side.Bid, mid + 6);
const { orders, pinned } = buildOrders(mid, 0, { ask: pa ?? Infinity, bid: -Infinity }, 2000);
const asks = orders.filter((q) => q.side === Side.Ask);
console.log(`mark ${markUsd}: poison ask ${pa == null ? "none" : pa / 100}; ${pinned ? "pinned" : "not pinned"}; MM asks ${asks.map((q) => `${q.size}@${q.ticks / 100}`).join(" ")} = ${asks.reduce((s, q) => s + q.size, 0)} SOL in front of the poison order`);
const mmIxs = [...(await cancelIxs()), ...(await placeIxs(orders))];
for (const size of sizes) {
  const packet = await px.orderPackets.buildMarketOrderPacket({ symbol: "SOL", side: Side.Bid, baseUnits: String(size) });
  const buy = flatIxs(await px.ixs.buildPlaceMarketOrder({ authority: taker.publicKey.toBase58(), symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 })).map(toWeb3);
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...mmIxs, ...buy);
  tx.feePayer = mm.publicKey;
  tx.recentBlockhash = (await localConn.getLatestBlockhash()).blockhash;
  tx.sign(mm, taker);
  const r = await localConn.simulateTransaction(tx);
  const logs = r.value.logs ?? [];
  const why = logs.some((l) => l.includes("PANICKED")) ? "Phoenix panicked (reached the poison order)" : (logs.find((l) => /insufficient|Error|error|rejected/i.test(l) && !l.includes("invoke")) ?? JSON.stringify(r.value.err));
  console.log(`  market buy ${size} SOL -> ${r.value.err ? `FAIL: ${why.replace("Program log: ", "").slice(0, 140)}` : "ok, filled in front of the poison order"}`);
}
