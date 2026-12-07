// FORK-ONLY market maker helpers shared by mm.ts (the bot) and mm-plan.ts (simulation-only check).
//
// Poison orders: the fork copies the SOL-PERP book from mainnet once, at boot. Hours later a few copied orders no
// longer match their maker's state on the fork, and any order that crosses one makes Phoenix panic
// (program-core/math/src/quantities/types.rs). On 7 Dec 2026 it was one 65.44 SOL ask at $61.55 (Phoenix trader
// 265): every requote failed while SOL traded above it. Such orders can't be cancelled (we don't hold the maker's
// key) or filled, so the bot finds them by simulation and keeps its quotes on the near side of them.
import { createPhoenixClient, decodeOrderbook, Side } from "@ellipsis-labs/rise";
import { Keypair, PublicKey, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import { fetchRaw, flatIxs, localConn, localRpc, toWeb3, LOCAL_RPC, PHOENIX } from "./lib.ts";

export const ORACLE = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC";
export const MARKET = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";
// Levels: [ticks from mid, SOL]. 1 tick = $0.01 (~1.8 bps at $56), so the best quotes sit ~2 bps each side.
export const LEVELS: [number, number][] = [[1, 10], [3, 15], [6, 25]];
export type Order = { side: any; ticks: number; size: number };
export type Poison = { ask: number; bid: number }; // lowest poison ask, highest poison bid (ticks); ±Infinity if none

export function mmContext(mm: Keypair) {
  const A = mm.publicKey.toBase58() as any;
  const px: any = createPhoenixClient({ rpcUrl: LOCAL_RPC, ws: false, exchangeMetadata: { stream: false } } as any);
  const traderAddr = PublicKey.findProgramAddressSync([Buffer.from("trader"), mm.publicKey.toBuffer(), Buffer.from([0]), Buffer.from([0])], new PublicKey(PHOENIX))[0].toBase58();
  const w3 = async (p: any) => flatIxs(await p).map(toWeb3);
  const cancelIxs = () => w3(px.ixs.buildCancelAll({ authority: A, symbol: "SOL", traderPdaIndex: 0, traderSubaccountIndex: 0 }));
  async function placeIxs(orders: Order[]) {
    const out = [];
    for (const q of orders) {
      const packet = await px.orderPackets.buildLimitOrderPacket({ symbol: "SOL", side: q.side, priceUsd: (q.ticks / 100).toFixed(2), baseUnits: String(q.size) });
      out.push(...(await w3(px.ixs.buildPlaceLimitOrder({ authority: A, symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 }))));
    }
    return out;
  }
  // Local simulation only: never changes the fork.
  async function simulate(ixs: any[]) {
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs);
    tx.feePayer = mm.publicKey;
    tx.recentBlockhash = (await localConn.getLatestBlockhash()).blockhash;
    tx.sign(mm);
    const r = await localConn.simulateTransaction(tx);
    const logs = r.value.logs ?? [];
    const panic = logs.some((l) => l.includes("PANICKED"));
    const why = r.value.err ? (panic ? `Phoenix panicked (${(logs.find((l) => l.includes(".rs")) ?? "").replace("Program log: ", "")})` : (logs.find((l) => /insufficient|Error|error/i.test(l) && !l.includes("invoke")) ?? JSON.stringify(r.value.err)).replace("Program log: ", "")) : "";
    return { ok: !r.value.err, panic, why };
  }
  // Find the copied order that panics when crossed by `side` up to `upTo` ticks: try each opposite-side price level
  // nearest first, with a size that reaches it. Returns its price in ticks, or null.
  async function findPoison(side: any, upTo: number, max = 25) {
    const b: any = decodeOrderbook(new Uint8Array((await fetchRaw(MARKET)).data));
    const opp: any[] = side === Side.Bid ? b.asks : b.bids;
    const levels = new Map<number, number>();
    for (const o of opp) {
      const t = Number(o.orderId.priceInTicks);
      if (side === Side.Bid ? t > upTo : t < upTo) continue;
      levels.set(t, (levels.get(t) ?? 0) + Number(o.order?.numBaseLotsRemaining ?? 0) / 100);
    }
    const prices = [...levels.keys()].sort((a, b) => (side === Side.Bid ? a - b : b - a)).slice(0, max);
    const cancel = await cancelIxs();
    let reach = 0;
    for (const t of prices) {
      reach += levels.get(t)!;
      const s = await simulate([...cancel, ...(await placeIxs([{ side, ticks: t, size: Math.ceil(reach + 1) }]))]);
      if (s.panic) return t;
    }
    return null;
  }
  return { A, px, traderAddr, cancelIxs, placeIxs, simulate, findPoison };
}

export async function oracle() {
  const r: any = await localRpc("getAccountInfo", [ORACLE, { encoding: "base64", dataSlice: { offset: 0, length: 1048 } }]);
  const d = Buffer.from(r.value.data[0], "base64");
  let ts = 0n; for (let i = 0; i < 5; i++) { const t = d.readBigUInt64LE(912 + 8 * i); if (t > ts) ts = t; }
  return { ticks: Number(d.readBigUInt64LE(88)), ageMs: Date.now() - Number(ts) };
}

// Quotes around `mid`, kept on the near side of poison orders. If the mark is past a poison ask, every quote is
// pinned just below it (and above a poison bid), so a buyer meets our asks before the poison order: trading keeps
// working, at prices up to (mark - poison) away from the mark, until the price comes back or the daily reset.
export function buildOrders(mid: number, inv: number, poison: Poison, maxInv: number, sizeFactor = 1) {
  let m = mid;
  if (m + 1 >= poison.ask) m = poison.ask - 2;
  if (m - 1 <= poison.bid) m = poison.bid + 2;
  const orders: Order[] = [];
  for (const [off, size] of LEVELS) {
    const s = Math.max(0.1, Math.round(size * sizeFactor * 100) / 100);
    if (inv < maxInv) orders.push({ side: Side.Bid, ticks: Math.max(Math.min(m - off, poison.ask - 1), poison.bid + 1), size: s });
    if (inv > -maxInv) orders.push({ side: Side.Ask, ticks: Math.min(Math.max(m + off, poison.bid + 1), poison.ask - 1), size: s });
  }
  return { orders, pinned: m !== mid };
}
