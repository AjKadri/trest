// FORK-ONLY DEMO LIQUIDITY. On mainnet, Phoenix's own market makers provide liquidity.
//
// The copied mainnet order book on the fork is frozen at boot (thin, wide, and eaten by demo trades). This bot
// keeps a tight two-sided SOL-PERP book around the live oracle mark price that the sidecar copies from mainnet:
// every MM_MS it cancels its old quotes and places new ones in one transaction. If the oracle goes stale it pulls
// all quotes (so trading pauses instead of filling at old prices). Runs as sh-mm.service, started by boot.sh.
import { createPhoenixClient, Side } from "@ellipsis-labs/rise";
import { Keypair, PublicKey } from "@solana/web3.js";
import { writeFileSync, renameSync } from "node:fs";
import { flatIxs, loadOrCreateKey, localRpc, send, toWeb3, LOCAL_RPC, STATE_DIR, PHOENIX } from "./lib.ts";

const EVERY_MS = Number(process.env.MM_MS ?? 3000);
const STALE_MS = Number(process.env.MM_STALE_MS ?? 30_000);
// Levels: [ticks from mid, SOL]. 1 tick = $0.01 (~1.8 bps at $56), so the best quotes sit ~2 bps each side.
const LEVELS: [number, number][] = [[1, 10], [3, 15], [6, 25]];
const MAX_INVENTORY_SOL = Number(process.env.MM_MAX_INVENTORY ?? 150);
const FLATTEN_SOL = Number(process.env.MM_FLATTEN_SOL ?? 100);
const ORACLE = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC";

const mm: Keypair = loadOrCreateKey("fork-mm");
const A = mm.publicKey.toBase58() as any;
const px: any = createPhoenixClient({ rpcUrl: LOCAL_RPC, ws: false, exchangeMetadata: { stream: false } } as any);
const traderAddr = PublicKey.findProgramAddressSync([Buffer.from("trader"), mm.publicKey.toBuffer(), Buffer.from([0]), Buffer.from([0])], new PublicKey(PHOENIX))[0].toBase58();
const w3 = async (p: any) => flatIxs(await p).map(toWeb3);

async function oracle() {
  const r: any = await localRpc("getAccountInfo", [ORACLE, { encoding: "base64", dataSlice: { offset: 0, length: 1048 } }]);
  const d = Buffer.from(r.value.data[0], "base64");
  let ts = 0n; for (let i = 0; i < 5; i++) { const t = d.readBigUInt64LE(912 + 8 * i); if (t > ts) ts = t; }
  return { ticks: Number(d.readBigUInt64LE(88)), ageMs: Date.now() - Number(ts) };
}
async function inventorySol() {
  const r: any = await localRpc("getAccountInfo", [traderAddr, { encoding: "base64" }]);
  const d = Buffer.from(r.value.data[0], "base64");
  const len = Number(d.readBigUInt64LE(224));
  for (let i = 0; i < len; i++) { const o = 240 + 40 * i; if ((d.readBigUInt64LE(o) & 0xffffffffn) === 0n) return Number(d.readBigInt64LE(o + 8)) / 100; }
  return 0;
}
const status = (v: object) => { const p = `${STATE_DIR}/status/mm.json`; writeFileSync(`${p}.tmp`, JSON.stringify(v)); renameSync(`${p}.tmp`, p); };

const REFRESH_MS = Number(process.env.MM_REFRESH_MS ?? 30_000);
// Requote when the mid moves this many ticks (2 ticks ≈ 3.6 bps): quotes stay within ~5 bps of the mark with
// about half the transactions of requoting on every tick.
const REQUOTE_TICKS = Number(process.env.MM_REQUOTE_TICKS ?? 2);
let n = 0, errors = 0, skipped = 0, quoting = false, stopping = false;
let last = { mid: 0, inv: 0, at: 0 };
process.on("SIGTERM", () => { stopping = true; });
console.log(`${new Date().toISOString()} mm: fork-only demo liquidity, trader ${A}, levels ${JSON.stringify(LEVELS)}`);
while (!stopping) {
  const t0 = Date.now();
  try {
    const o = await oracle();
    const cancel = await w3(px.ixs.buildCancelAll({ authority: A, symbol: "SOL", traderPdaIndex: 0, traderSubaccountIndex: 0 }));
    if (o.ageMs > STALE_MS) {
      if (quoting) { await send("mm_pull_quotes_oracle_stale", cancel, [mm]); quoting = false; console.log(`${new Date().toISOString()} mm: oracle ${Math.round(o.ageMs / 1000)}s old, quotes pulled`); }
      status({ at: new Date().toISOString(), quoting, reason: "oracle stale", oracleAgeMs: o.ageMs, errors });
    } else {
      const inv = await inventorySol();
      const skew = -Math.max(-5, Math.min(5, Math.round(inv / 20))); // lean against inventory, 1 tick per 20 SOL
      const mid = o.ticks + skew;
      // Requote only when something changed: the mid moved, we were filled, or the quotes are 30 s old.
      // Every requote is a transaction the fork keeps in memory, so this keeps the fork small.
      if (quoting && Math.abs(mid - last.mid) < REQUOTE_TICKS && inv === last.inv && Date.now() - last.at < REFRESH_MS) {
        status({ at: new Date().toISOString(), quoting, bid: (mid - LEVELS[0][0]) / 100, ask: (mid + LEVELS[0][0]) / 100, mark: o.ticks / 100, spreadBpsEachSide: +((LEVELS[0][0] / o.ticks) * 1e4).toFixed(2), inventorySol: inv, depthSolEachSide: LEVELS.reduce((s, l) => s + l[1], 0), oracleAgeMs: o.ageMs, requotes: n, skipped: ++skipped, errors });
        await new Promise((r) => setTimeout(r, Math.max(0, EVERY_MS - (Date.now() - t0))));
        continue;
      }
      const orders: any[] = [];
      for (const [off, size] of LEVELS) {
        if (inv < MAX_INVENTORY_SOL) orders.push({ side: Side.Bid, ticks: mid - off, size });
        if (inv > -MAX_INVENTORY_SOL) orders.push({ side: Side.Ask, ticks: mid + off, size });
      }
      const place = [];
      // Inventory builds up when our quotes cross stale orders left in the copied mainnet book. Above
      // FLATTEN_SOL, work it back toward zero with a market order (after cancelling our own quotes, so no self-trade).
      if (Math.abs(inv) > FLATTEN_SOL) {
        const size = Math.min(50, Math.abs(inv)).toFixed(2);
        const packet = await px.orderPackets.buildMarketOrderPacket({ symbol: "SOL", side: inv > 0 ? Side.Ask : Side.Bid, baseUnits: size });
        place.push(...(await w3(px.ixs.buildPlaceMarketOrder({ authority: A, symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 }))));
        console.log(`${new Date().toISOString()} mm: inventory ${inv} SOL, flattening ${size} SOL`);
      }
      for (const q of orders) {
        const packet = await px.orderPackets.buildLimitOrderPacket({ symbol: "SOL", side: q.side, priceUsd: (q.ticks / 100).toFixed(2), baseUnits: String(q.size) });
        place.push(...(await w3(px.ixs.buildPlaceLimitOrder({ authority: A, symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 }))));
      }
      const r = await send(n % 100 === 0 ? `mm_requote#${n}` : "", [...cancel, ...place], [mm], 1_400_000, n % 100 !== 0);
      if (!r.ok) throw new Error("requote failed");
      quoting = true;
      last = { mid, inv, at: Date.now() };
      const best = { bid: (mid - LEVELS[0][0]) / 100, ask: (mid + LEVELS[0][0]) / 100, mark: o.ticks / 100 };
      status({ at: new Date().toISOString(), quoting, ...best, spreadBpsEachSide: +((LEVELS[0][0] / o.ticks) * 1e4).toFixed(2), inventorySol: inv, depthSolEachSide: LEVELS.reduce((s, l) => s + l[1], 0), oracleAgeMs: o.ageMs, requotes: n, errors });
      if (n % 100 === 0) console.log(`${new Date().toISOString()} mm: mark ${best.mark} quotes ${best.bid}/${best.ask} inventory ${inv} SOL`);
    }
    n++;
  } catch (e) {
    errors++;
    console.log(`${new Date().toISOString()} mm: ERROR ${String(e).slice(0, 200)}`);
    // A failed requote leaves the old quotes up: try to pull them so nothing rests at an outdated price.
    if (quoting) {
      try {
        const r = await send("mm_pull_quotes_after_error", await w3(px.ixs.buildCancelAll({ authority: A, symbol: "SOL", traderPdaIndex: 0, traderSubaccountIndex: 0 })), [mm], 1_400_000, true);
        if (r.ok) { quoting = false; last = { mid: 0, inv: 0, at: 0 }; }
      } catch { /* retried next round */ }
    }
  }
  await new Promise((r) => setTimeout(r, Math.max(0, EVERY_MS - (Date.now() - t0))));
}
console.log(`${new Date().toISOString()} mm: stopped`);
