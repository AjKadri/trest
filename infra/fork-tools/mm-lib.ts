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
      // Post-only with slide: an order that would cross a resting order is moved to the best price instead of
      // trading. Without this, bids filled against copied mainnet asks left below a rising mark (and asks against
      // copied bids), and inventory grew by up to 50 SOL a requote (2,010 SOL long on 8 Dec 2026).
      const lim = await px.orderPackets.buildLimitOrderPacket({ symbol: "SOL", side: q.side, priceUsd: (q.ticks / 100).toFixed(2), baseUnits: String(q.size) });
      const packet = { side: lim.side, priceInTicks: lim.priceInTicks, numBaseLots: lim.numBaseLots, clientOrderId: 0n, slide: true, lastValidSlot: null, orderFlags: lim.orderFlags, cancelExisting: false };
      out.push(...(await w3(px.ixs.buildPlacePostOnlyOrder({ authority: A, symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 }))));
    }
    return out;
  }
  // Cancel all our quotes, then an immediate-or-cancel market order that stops at `limitTicks`: buys copied asks up to
  // that price (side Bid) or sells into copied bids down to it (side Ask). One transaction, so no gap without quotes.
  // No minimum fill: it takes what it can and removes unfillable copied orders it passes (a reduce-only ask whose maker
  // holds nothing). With the default all-or-nothing minimum one such order failed every sweep.
  async function sweepIxs(side: any, size: number, limitTicks: number) {
    const packet = await px.orderPackets.buildMarketOrderPacket({ symbol: "SOL", side, baseUnits: size.toFixed(2), priceLimitUsd: (limitTicks / 100).toFixed(2) });
    packet.minBaseLotsToFill = 0n;
    packet.minQuoteLotsToFill = 0n;
    return [...(await cancelIxs()), ...(await w3(px.ixs.buildPlaceMarketOrder({ authority: A, symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 })))];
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
  return { A, px, traderAddr, cancelIxs, placeIxs, sweepIxs, simulate, findPoison };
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
// Both sides are always quoted. Past `shrinkAt` SOL of inventory, the side that would add to it is quoted at half
// size (prices already lean against inventory, see midFor in mm.ts); mm.ts rotates to a fresh account long before
// inventory could matter.
export function buildOrders(mid: number, inv: number, poison: Poison, shrinkAt: number, sizeFactor = 1) {
  let m = mid;
  if (m + 1 >= poison.ask) m = poison.ask - 2;
  if (m - 1 <= poison.bid) m = poison.bid + 2;
  const orders: Order[] = [];
  for (const [off, size] of LEVELS) {
    const sz = (k: number) => Math.max(0.1, Math.round(size * sizeFactor * k * 100) / 100);
    orders.push({ side: Side.Bid, ticks: Math.max(Math.min(m - off, poison.ask - 1), poison.bid + 1), size: sz(inv > shrinkAt ? 0.5 : 1) });
    orders.push({ side: Side.Ask, ticks: Math.min(Math.max(m + off, poison.bid + 1), poison.ask - 1), size: sz(inv < -shrinkAt ? 0.5 : 1) });
  }
  return { orders, pinned: m !== mid };
}

// The real book near the mark, read from chain: depth (SOL) within 1% and 3% of the mark on each side.
export async function bookNear(markTicks: number) {
  const b: any = decodeOrderbook(new Uint8Array((await fetchRaw(MARKET)).data));
  const lv = (xs: any[]) => xs.map((x) => ({ t: Number(x.orderId.priceInTicks), sol: Number(x.order?.numBaseLotsRemaining ?? 0) / 100 }));
  const bids = lv(b.bids), asks = lv(b.asks);
  const sum = (xs: { t: number; sol: number }[], f: (t: number) => boolean) => +xs.filter((x) => f(x.t)).reduce((s, x) => s + x.sol, 0).toFixed(2);
  const bestBid = bids.length ? Math.max(...bids.map((x) => x.t)) : null, bestAsk = asks.length ? Math.min(...asks.map((x) => x.t)) : null;
  return {
    bestBid: bestBid != null ? bestBid / 100 : null, bestAsk: bestAsk != null ? bestAsk / 100 : null,
    spreadBps: bestBid != null && bestAsk != null ? +(((bestAsk - bestBid) / markTicks) * 1e4).toFixed(1) : null,
    bidSol1pct: sum(bids, (t) => t >= markTicks * 0.99), askSol1pct: sum(asks, (t) => t <= markTicks * 1.01),
    bidSol3pct: sum(bids, (t) => t >= markTicks * 0.97), askSol3pct: sum(asks, (t) => t <= markTicks * 1.03),
  };
}

// Copied orders that sit on the wrong side of our quotes: asks at or below our best bid, bids at or above our best ask.
// Post-only quotes slide behind them (they never cross), so a stale ask below a rising mark pins every bid under it
// (9 Dec 2026: one 0.4 SOL ask at $60.84 held the bids at $60.83 once the mark passed $61.44, and closes failed).
// `own` are the quotes we last placed: they are still resting in the book and are not stale. Returns SOL per side and
// the price (ticks) the sweep should stop at.
export async function staleOrders(own: Order[], topBid: number, topAsk: number) {
  const b: any = decodeOrderbook(new Uint8Array((await fetchRaw(MARKET)).data));
  const level = (xs: any[], side: any) => {
    const m = new Map<number, number>();
    for (const x of xs) { const t = Number(x.orderId.priceInTicks); m.set(t, (m.get(t) ?? 0) + Number(x.order?.numBaseLotsRemaining ?? 0) / 100); }
    for (const q of own) if (q.side === side) m.set(q.ticks, Math.max(0, (m.get(q.ticks) ?? 0) - q.size));
    return m;
  };
  const sum = (m: Map<number, number>, f: (t: number) => boolean) => +[...m].filter(([t]) => f(t)).reduce((s, [, v]) => s + v, 0).toFixed(2);
  const asks = level(b.asks, Side.Ask), bids = level(b.bids, Side.Bid);
  // askAt / bidAt: the stale order a sweep meets first (it identifies "the same order" across sweeps).
  const at = (m: Map<number, number>, f: (t: number) => boolean) => [...m].filter(([t, v]) => f(t) && v >= 0.005).map(([t]) => t);
  // asks / bids: the stale levels as [ticks, SOL], in the order a sweep meets them.
  const lv = (m: Map<number, number>, f: (t: number) => boolean, dir: number) => [...m].filter(([t, v]) => f(t) && v >= 0.005).sort((x, y) => dir * (x[0] - y[0]));
  return { asks: lv(asks, (t) => t <= topBid, 1), bids: lv(bids, (t) => t >= topAsk, -1), askSol: sum(asks, (t) => t <= topBid), bidSol: sum(bids, (t) => t >= topAsk), askAt: Math.min(...at(asks, (t) => t <= topBid)), bidAt: Math.max(...at(bids, (t) => t >= topAsk)) };
}

// Failed sweeps in a row, per order. The 2nd failure marks the order unsweepable, the 3rd raises one alert, later ones
// are silent. A sweep that works clears the order.
export function sweepFailures() {
  const n = new Map<string, number>();
  return {
    fail(key: string): "failed" | "unsweepable" | "alert" | "quiet" {
      const c = (n.get(key) ?? 0) + 1;
      n.set(key, c);
      return c === 1 ? "failed" : c === 2 ? "unsweepable" : c === 3 ? "alert" : "quiet";
    },
    ok(key: string) { n.delete(key); },
  };
}

// Which copied order makes Phoenix panic? `levels` are the stale levels in matching order; for each, try an
// immediate-or-cancel order just 0.01 SOL past the depth in front of it (always fillable). Returns its ticks, or null.
export async function findPanic(levels: [number, number][], panics: (limitTicks: number, size: number) => Promise<boolean>, max = 25) {
  let before = 0;
  for (const [t, sol] of levels.slice(0, max)) {
    if (await panics(t, Math.round((before + 0.01) * 100) / 100)) return t;
    before += sol;
  }
  return null;
}
