// Fork-only diagnostic for the demo market maker. Read-only: prints the order book around the mark, the MM's trader
// account, and simulates (never sends) one cancel+place per price to find which orders Phoenix refuses.
// Usage: tsx mm-diag.ts [fromUsd toUsd stepUsd]
import { createPhoenixClient, decodeOrderbook, Side } from "@ellipsis-labs/rise";
import { PublicKey, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import { fetchRaw, flatIxs, loadOrCreateKey, localConn, toWeb3, LOCAL_RPC, PHOENIX } from "./lib.ts";

const MARKET = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";
const ORACLE = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC";
const mm = loadOrCreateKey("fork-mm");
const A = mm.publicKey.toBase58() as any;
const px: any = createPhoenixClient({ rpcUrl: LOCAL_RPC, ws: false, exchangeMetadata: { stream: false } } as any);
const w3 = async (p: any) => flatIxs(await p).map(toWeb3);
const trader = PublicKey.findProgramAddressSync([Buffer.from("trader"), mm.publicKey.toBuffer(), Buffer.from([0]), Buffer.from([0])], new PublicKey(PHOENIX))[0];

const od = (await fetchRaw(ORACLE)).data;
const mark = Number(od.readBigUInt64LE(88)) / 100;
const td = (await fetchRaw(trader.toBase58())).data;
console.log(JSON.stringify({ mark, mmTrader: trader.toBase58(), collateralUsd: Number(td.readBigInt64LE(88)) / 1e6 }));

const b: any = decodeOrderbook(new Uint8Array((await fetchRaw(MARKET)).data));
const lvl = (o: any) => ({ px: Number(o.orderId.priceInTicks) / 100, sol: Number(o.order?.numBaseLotsRemaining ?? 0) / 100, trader: String(o.order?.traderIndex ?? o.order?.trader ?? "?") });
console.log("bids", JSON.stringify(b.bids.slice(0, 8).map(lvl)));
console.log("asks", JSON.stringify(b.asks.slice(0, 8).map(lvl)));
console.log("counts", b.bids.length, b.asks.length);

const [from, to, step] = process.argv.slice(2).map(Number);
if (from) {
  const cancel = await w3(px.ixs.buildCancelAll({ authority: A, symbol: "SOL", traderPdaIndex: 0, traderSubaccountIndex: 0 }));
  for (const side of [Side.Bid, Side.Ask]) {
    const out: string[] = [];
    for (let p = from; p <= to + 1e-9; p += step) {
      const packet = await px.orderPackets.buildLimitOrderPacket({ symbol: "SOL", side, priceUsd: p.toFixed(2), baseUnits: "10" });
      const place = await w3(px.ixs.buildPlaceLimitOrder({ authority: A, symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 }));
      const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...cancel, ...place);
      tx.feePayer = mm.publicKey;
      tx.recentBlockhash = (await localConn.getLatestBlockhash()).blockhash;
      tx.sign(mm);
      const r = await localConn.simulateTransaction(tx);
      const logs = r.value.logs ?? [];
      const why = r.value.err ? (logs.find((l) => /PANICKED|Error|error/.test(l)) ?? JSON.stringify(r.value.err)) : "ok";
      const where = logs.find((l) => l.includes(".rs")) ?? "";
      out.push(`${p.toFixed(2)} ${why.includes("PANICKED") ? "PANIC " + where.replace("Program log: ", "") : why}`);
    }
    console.log(side === Side.Bid ? "BID 10 SOL" : "ASK 10 SOL");
    out.forEach((l) => console.log("  " + l));
  }
}
