// FORK-ONLY DEMO LIQUIDITY. On mainnet, Phoenix's own market makers provide liquidity.
//
// The copied mainnet order book on the fork is frozen at boot (thin, wide, and eaten by demo trades). This bot
// keeps a tight two-sided SOL-PERP book around the live oracle mark price that the sidecar copies from mainnet:
// every MM_MS it cancels its old quotes and places new ones in one transaction. If the oracle goes stale it pulls
// all quotes (so trading pauses instead of filling at old prices). Runs as sh-mm.service, started by boot.sh.
//
// Self-healing when requotes keep failing, whatever the cause (every step is logged to mm.log):
//   1. after MM_HEAL_AFTER failures in a row: cancel all, re-read state, look for a copied order that makes
//      Phoenix panic (see mm-lib.ts) and keep quotes clear of it; re-place at half size, keeping only orders that
//      pass a local simulation. Unless a poison order explained it, stay in that safe mode for 10 minutes;
//   2. still failing 2 minutes after the first failure: exit, and systemd restarts the bot;
//   3. still failing after 10 minutes: mm-rotate.ts funds a fresh market maker account, then restart;
//   4. still failing after 15 minutes: one ntfy alert (and one when it recovers).
import { Side } from "@ellipsis-labs/rise";
import { Keypair } from "@solana/web3.js";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { loadOrCreateKey, localRpc, send, STATE_DIR } from "./lib.ts";
import { bookNear, buildOrders, mmContext, oracle, staleOrders, sweepFailures, findPanic, LEVELS, type Order, type Poison } from "./mm-lib.ts";

const EVERY_MS = Number(process.env.MM_MS ?? 3000);
const STALE_MS = Number(process.env.MM_STALE_MS ?? 30_000);
// Both sides are always quoted. Past SHRINK_AT SOL the side that adds to inventory is quoted at half size; past
// ROTATE_INVENTORY SOL (about $60k, 1.2% of the account's 5M fork USDC) or with either side of the real book empty
// near the mark for SIDE_EMPTY_MS, the bot cancels its quotes and moves to a fresh, flat account (mm-rotate.ts).
const SHRINK_AT = Number(process.env.MM_SHRINK_AT ?? 500);
const ROTATE_INVENTORY = Number(process.env.MM_ROTATE_INVENTORY ?? 1000);
const SIDE_EMPTY_MS = Number(process.env.MM_SIDE_EMPTY_MS ?? 30_000);
// Copied orders on the wrong side of our quotes (stale asks below a rising mark, stale bids above a falling one) are
// taken out with an immediate-or-cancel order, at most SWEEP_MAX_SOL per sweep and one sweep per SWEEP_EVERY_MS; the
// inventory this adds is bounded by the rotation above. SWEEP_MAX_INVENTORY must stay above ROTATE_INVENTORY: at 800 the
// sweeps stopped before the rotation could fire and a 2,000 SOL copied bid kept the asks away (10 Dec 2026).
const SWEEP_MAX_SOL = Number(process.env.MM_SWEEP_MAX_SOL ?? 100);
const SWEEP_EVERY_MS = Number(process.env.MM_SWEEP_EVERY_MS ?? 15_000);
const SWEEP_MAX_INVENTORY = Number(process.env.MM_SWEEP_MAX_INVENTORY ?? 1100);
const ROTATE_COOLDOWN_MS = 5 * 60_000; // never rotate twice within 5 minutes
const HEAL_AFTER = Number(process.env.MM_HEAL_AFTER ?? 3);
const SAFE_MODE_MS = Number(process.env.MM_SAFE_MODE_MS ?? 600_000);
const RESTART_AFTER_MS = Number(process.env.MM_RESTART_AFTER_MS ?? 120_000);
const ROTATE_AFTER_MS = Number(process.env.MM_ROTATE_AFTER_MS ?? 600_000);
const ALERT_AFTER_MS = Number(process.env.MM_ALERT_AFTER_MS ?? 900_000);

const keyFile = `${STATE_DIR}/keys/mm-current`;
const KEY = existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "fork-mm";
const mm: Keypair = loadOrCreateKey(KEY);
const { A, traderAddr, cancelIxs, placeIxs, sweepIxs, simulate, findPoison } = mmContext(mm);
const log = (s: string) => console.log(`${new Date().toISOString()} mm: ${s}`);
const atomic = (p: string, v: unknown) => { writeFileSync(`${p}.tmp`, JSON.stringify(v)); renameSync(`${p}.tmp`, p); };
const status = (v: object) => atomic(`${STATE_DIR}/status/mm.json`, v);

async function inventorySol() {
  const r: any = await localRpc("getAccountInfo", [traderAddr, { encoding: "base64" }]);
  const d = Buffer.from(r.value.data[0], "base64");
  const len = Number(d.readBigUInt64LE(224));
  for (let i = 0; i < len; i++) { const o = 240 + 40 * i; if ((d.readBigUInt64LE(o) & 0xffffffffn) === 0n) return Number(d.readBigInt64LE(o + 8)) / 100; }
  return 0;
}

// Healing state and known poison orders survive restarts; boot.sh removes both files at each reset (new book copy).
type Heal = { failingSince: number | null; restarted: boolean; rotated: boolean; alerted: boolean };
const healFile = `${STATE_DIR}/status/mm-heal.json`, poisonFile = `${STATE_DIR}/status/mm-poison.json`;
const fresh = (): Heal => ({ failingSince: null, restarted: false, rotated: false, alerted: false });
let heal: Heal = existsSync(healFile) ? { ...fresh(), ...JSON.parse(readFileSync(healFile, "utf8")) } : fresh();
const saveHeal = () => atomic(healFile, heal);
const poison: Poison = { ask: Infinity, bid: -Infinity };
if (existsSync(poisonFile)) { const p = JSON.parse(readFileSync(poisonFile, "utf8")); poison.ask = p.askTicks ?? Infinity; poison.bid = p.bidTicks ?? -Infinity; }
const poisonInfo = () => ({ ask: Number.isFinite(poison.ask) ? poison.ask / 100 : null, bid: Number.isFinite(poison.bid) ? poison.bid / 100 : null });
const savePoison = () => atomic(poisonFile, { askTicks: Number.isFinite(poison.ask) ? poison.ask : null, bidTicks: Number.isFinite(poison.bid) ? poison.bid : null, foundAt: new Date().toISOString() });

async function ntfy(title: string, body: string) {
  const topic = process.env.ALERT_NTFY_TOPIC;
  if (!topic) { log(`ntfy skipped (no ALERT_NTFY_TOPIC): ${title}`); return; }
  try {
    await fetch(`https://ntfy.sh/${topic}`, { method: "POST", headers: { Title: title, Priority: "high", Tags: "warning" }, body, signal: AbortSignal.timeout(15_000) });
    log(`ntfy sent: ${title}`);
  } catch (e) { log(`ntfy failed: ${String(e).slice(0, 120)}`); }
}

// Cancel all quotes, fund a fresh flat account (mm-rotate.ts), and exit so systemd restarts the bot on it.
const rotatedFile = `${STATE_DIR}/status/mm-rotated-at`;
const lastRotate = () => (existsSync(rotatedFile) ? Number(readFileSync(rotatedFile, "utf8")) || 0 : 0);
function rotate(label: string, why: string): never {
  log(`${label}: ${why}, cancelling quotes and moving to a fresh market maker account`);
  writeFileSync(rotatedFile, String(Date.now()));
  const here = (f: string) => new URL(f, import.meta.url).pathname;
  const r = spawnSync(here("./node_modules/.bin/tsx"), [here("./mm-rotate.ts")], { encoding: "utf8", timeout: 120_000 });
  `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").filter(Boolean).forEach((l) => log(`${label}: ${l}`));
  log(`${label}: ${r.status === 0 ? "fresh account ready" : `mm-rotate exited ${r.status}`}, restarting`);
  process.exit(75);
}
let emptySince: number | null = null, book: Awaited<ReturnType<typeof bookNear>> | null = null, bookAt = 0;

const midFor = (ticks: number, inv: number) => ticks - Math.max(-3, Math.min(3, Math.round(inv / 40))); // lean against inventory, 1 tick per 40 SOL, max 3 ticks

// Heal step 1 (and every requote while in safe mode). Returns { mid, inv, foundPoison } or false.
async function safeRequote(label: string) {
  log(`${label}: cancel all, re-read state, re-place at half size (only orders that pass simulation)`);
  const c = await send("mm_heal_cancel_all", await cancelIxs(), [mm], 1_400_000, true);
  log(`${label}: cancel all ${c.ok ? "ok" : "failed"}`);
  const o = await oracle();
  const inv = await inventorySol();
  const mid = midFor(o.ticks, inv);
  log(`${label}: mark ${o.ticks / 100}, oracle age ${Math.round(o.ageMs / 1000)}s, inventory ${inv} SOL`);
  let foundPoison = false;
  let keep: any[] = [];
  for (let pass = 0; pass < 2; pass++) {
    keep = [];
    let retry = false;
    for (const q of buildOrders(mid, inv, avoid(), SHRINK_AT, 0.5).orders) {
      const ixs = await placeIxs([q]);
      const s = await simulate(ixs);
      if (s.ok) { keep.push(...ixs); continue; }
      log(`${label}: ${q.side === Side.Bid ? "bid" : "ask"} ${q.size} SOL at ${q.ticks / 100} fails in simulation: ${s.why.slice(0, 140)}`);
      if (s.panic && pass === 0) {
        const t = await findPoison(q.side, q.ticks);
        if (t != null) {
          if (q.side === Side.Bid) poison.ask = Math.min(poison.ask, t); else poison.bid = Math.max(poison.bid, t);
          savePoison();
          log(`${label}: the copied ${q.side === Side.Bid ? "ask" : "bid"} at ${t / 100} makes Phoenix panic when crossed; quotes now stay clear of it`);
          foundPoison = retry = true;
          break;
        }
      }
    }
    if (!retry) break;
  }
  if (!keep.length) { log(`${label}: no order passes simulation`); return false; }
  const r = await send("mm_heal_requote", keep, [mm], 1_400_000, true);
  log(`${label}: placed ${keep.length} order(s) ${r.ok ? "ok" : "FAILED"}`);
  return r.ok ? { mid, inv, foundPoison } : false;
}

const REFRESH_MS = Number(process.env.MM_REFRESH_MS ?? 30_000);
// Requote when the mid moves this many ticks (2 ticks ≈ 3.6 bps): quotes stay within ~5 bps of the mark with
// about half the transactions of requoting on every tick.
const REQUOTE_TICKS = Number(process.env.MM_REQUOTE_TICKS ?? 2);
let n = 0, errors = 0, skipped = 0, consecutive = 0, quoting = false, stopping = false, safeUntil = 0, wasPinned = false;
let last = { mid: 0, inv: 0, at: 0 };
let placed: Order[] = [], lastSweep = 0, sweptSol = 0;
const failures = sweepFailures();
// Copied orders a sweep found to make Phoenix panic: quotes are pinned clear of them (buildOrders), like the poison
// orders above, but only in memory, so a restart or the daily reset forgets them. Also cleared once the order is gone.
const panicked: Poison = { ask: Infinity, bid: -Infinity };
const avoid = (): Poison => ({ ask: Math.min(poison.ask, panicked.ask), bid: Math.max(poison.bid, panicked.bid) });
const panicInfo = () => [Number.isFinite(panicked.ask) ? `panic-order: ask ${panicked.ask / 100}` : "", Number.isFinite(panicked.bid) ? `panic-order: bid ${panicked.bid / 100}` : ""].filter(Boolean).join(", ");
async function clearGonePanic() {
  if (!Number.isFinite(panicked.ask) && !Number.isFinite(panicked.bid)) return;
  const all = await staleOrders([], Infinity, -Infinity);
  if (Number.isFinite(panicked.ask) && !all.asks.some(([t]) => t === panicked.ask)) { log(`panic-order: ask ${panicked.ask / 100} is gone, no longer pinned`); panicked.ask = Infinity; }
  if (Number.isFinite(panicked.bid) && !all.bids.some(([t]) => t === panicked.bid)) { log(`panic-order: bid ${panicked.bid / 100} is gone, no longer pinned`); panicked.bid = -Infinity; }
}
// Take out copied orders that would make our post-only quotes slide. A failure (for example a copied order Phoenix
// panics on) is logged and ignored: the normal requote that follows still quotes behind it.
async function sweepStale(orders: Order[], inv: number) {
  // Until the first requote we don't know which resting orders are ours (a restart leaves the old quotes up).
  if (!placed.length || Date.now() - lastSweep < SWEEP_EVERY_MS) return;
  lastSweep = Date.now();
  const topBid = Math.max(...orders.filter((q) => q.side === Side.Bid).map((q) => q.ticks));
  const topAsk = Math.min(...orders.filter((q) => q.side === Side.Ask).map((q) => q.ticks));
  const st = await staleOrders(placed, topBid, topAsk);
  const side = st.askSol >= 0.01 && inv < SWEEP_MAX_INVENTORY ? Side.Bid : st.bidSol >= 0.01 && inv > -SWEEP_MAX_INVENTORY ? Side.Ask : null;
  if (side == null) return;
  // Never ask for more than the stale depth; the order may fill only part of it (see sweepIxs).
  const size = Math.floor(Math.min(SWEEP_MAX_SOL, side === Side.Bid ? st.askSol : st.bidSol) * 100) / 100;
  if (size < 0.01) return;
  const buy = side === Side.Bid;
  const key = `copied ${buy ? "ask" : "bid"} at ${(buy ? st.askAt : st.bidAt) / 100}`;
  const what = `${buy ? `buy ${size} SOL of copied asks at or below ${topBid / 100}` : `sell ${size} SOL into copied bids at or above ${topAsk / 100}`} (stale ${buy ? st.askSol : st.bidSol} SOL, first ${key})`;
  // Simulated first, so a sweep that cannot work (a copied order Phoenix panics on) is never sent.
  const ixs = await sweepIxs(side, size, buy ? topBid : topAsk);
  const sim = await simulate(ixs);
  const sent = sim.ok && (await send("mm_sweep_stale", ixs, [mm], 1_400_000, true)).ok;
  // A partial sweep succeeds even if it takes nothing, so it counts only if stale depth left the book.
  const after = sent ? await staleOrders([], topBid, topAsk) : null;
  const cleared = after ? +((buy ? st.askSol - after.askSol : st.bidSol - after.bidSol)).toFixed(2) : 0;
  if (cleared > 0) {
    failures.ok(key);
    sweptSol += cleared;
    log(`sweep: ${what}: ok, ${cleared} SOL cleared, ${sweptSol.toFixed(2)} SOL since start`);
    return;
  }
  if (!sim.ok && sim.panic) {
    const t = await findPanic(buy ? st.asks : st.bids, async (limit, sol) => (await simulate(await sweepIxs(side, sol, limit))).panic);
    if (t != null) {
      if (buy) panicked.ask = Math.min(panicked.ask, t); else panicked.bid = Math.max(panicked.bid, t);
      const name = `panic-order: ${buy ? "ask" : "bid"} ${t / 100}`;
      log(`${name} (${sim.why.slice(0, 140)}), quotes pinned clear of it`);
      last.at = 0; // requote now, pinned
      await ntfy("Trest market maker: sweep stuck", `${name}. A sweep would make Phoenix panic on it; quotes are now pinned just clear of it. See mm.log.`);
      return true;
    }
  }
  const why = (sim.ok ? (sent ? "nothing left the book" : "transaction failed") : sim.why).slice(0, 140);
  const stage = failures.fail(key);
  if (stage === "failed") log(`sweep: ${what}: FAILED (${why}), quoting behind it`);
  else if (stage === "unsweepable") log(`sweep: ${key} failed twice, marked unsweepable: only simulated from now on (${why})`);
  else if (stage === "alert") {
    log(`sweep: ${key} failed 3 sweeps in a row (${why})`);
    await ntfy("Trest market maker: sweep stuck", `${key} failed 3 sweeps in a row: ${why}. ${panicInfo()} Quotes sit behind it; ${buy ? "closing shorts and opening longs" : "closing longs and opening shorts"} may fail. See mm.log.`);
  }
}
process.on("SIGTERM", () => { stopping = true; });
log(`fork-only demo liquidity, key ${KEY}, trader ${A}, levels ${JSON.stringify(LEVELS)}, poison ${JSON.stringify(poisonInfo())}${heal.failingSince ? `, failing since ${new Date(heal.failingSince).toISOString()}` : ""}`);

function healed(step: string) {
  if (heal.failingSince) {
    log(`healed by ${step} after ${Math.round((Date.now() - heal.failingSince) / 1000)}s of failures`);
    if (heal.alerted) void ntfy("Trest market maker recovered", `Requotes work again (${step}).`);
    heal = fresh(); saveHeal();
  }
  consecutive = 0;
}
async function onFailure() {
  consecutive++;
  if (!heal.failingSince) { heal.failingSince = Date.now(); saveHeal(); }
  const age = Date.now() - heal.failingSince;
  if (age >= ALERT_AFTER_MS && heal.rotated && !heal.alerted) {
    heal.alerted = true; saveHeal();
    log(`healing failed: requotes still failing ${Math.round(age / 60_000)} min after the first failure, after a restart and a fresh account`);
    await ntfy("Trest market maker: healing failed", `Requotes failing for ${Math.round(age / 60_000)} min after safe requote, restart and fresh account. See mm.log on the server.`);
  } else if (age >= ROTATE_AFTER_MS && !heal.rotated) {
    heal.rotated = true; saveHeal();
    rotate("heal step 3", `still failing after ${Math.round(age / 1000)}s`);
  } else if (age >= RESTART_AFTER_MS && !heal.restarted) {
    heal.restarted = true; saveHeal();
    log(`heal step 2: still failing after ${Math.round(age / 1000)}s, restarting the market maker`);
    process.exit(75);
  } else if (consecutive % HEAL_AFTER === 0) {
    const r = await safeRequote("heal step 1").catch((e) => { log(`heal step 1: ${String(e).slice(0, 160)}`); return false as const; });
    if (r) {
      quoting = true; last = { mid: r.mid, inv: r.inv, at: Date.now() };
      if (!r.foundPoison) safeUntil = Date.now() + SAFE_MODE_MS;
      healed(r.foundPoison ? "step 1 (found and avoided a poison order)" : "step 1 (safe requote; safe mode for 10 min)");
    }
  }
}

while (!stopping) {
  const t0 = Date.now();
  try {
    const o = await oracle();
    const cancel = await cancelIxs();
    if (o.ageMs > STALE_MS) {
      if (quoting) { await send("mm_pull_quotes_oracle_stale", cancel, [mm]); quoting = false; log(`oracle ${Math.round(o.ageMs / 1000)}s old, quotes pulled`); }
      status({ at: new Date().toISOString(), quoting, reason: "oracle stale", oracleAgeMs: o.ageMs, errors });
    } else {
      const inv = await inventorySol();
      if (Date.now() - bookAt >= 5000) {
        book = await bookNear(o.ticks).catch(() => book); bookAt = Date.now();
        await clearGonePanic().catch((e) => log(`panic-order check: ${String(e).slice(0, 160)}`));
        const empty = !book || book.bidSol3pct < 1 || book.askSol3pct < 1;
        emptySince = empty ? (emptySince ?? Date.now()) : null;
      }
      const canRotate = Date.now() - lastRotate() > ROTATE_COOLDOWN_MS;
      if (canRotate && Math.abs(inv) > ROTATE_INVENTORY) rotate("rotate", `inventory ${inv} SOL is past ${ROTATE_INVENTORY}`);
      if (canRotate && emptySince && Date.now() - emptySince > SIDE_EMPTY_MS) rotate("rotate", `a side of the book has been empty near the mark for ${Math.round((Date.now() - emptySince) / 1000)}s ${JSON.stringify(book)}`);
      const mid = midFor(o.ticks, inv);
      const { orders, pinned } = buildOrders(mid, inv, avoid(), SHRINK_AT);
      const bestBid = Math.max(...orders.filter((q) => q.side === Side.Bid).map((q) => q.ticks)) / 100;
      const bestAsk = Math.min(...orders.filter((q) => q.side === Side.Ask).map((q) => q.ticks)) / 100;
      const info = { bid: bestBid, ask: bestAsk, mark: o.ticks / 100, spreadBpsEachSide: +((LEVELS[0][0] / o.ticks) * 1e4).toFixed(2), inventorySol: inv, depthSolEachSide: LEVELS.reduce((s, l) => s + l[1], 0), oracleAgeMs: o.ageMs, book: book ? { ...book, at: new Date(bookAt).toISOString() } : null, emptySince: emptySince ? new Date(emptySince).toISOString() : null, errors, safeMode: Date.now() < safeUntil, pinned, poison: poisonInfo(), failingSince: heal.failingSince ? new Date(heal.failingSince).toISOString() : null };
      // Requote only when something changed: the mid moved, we were filled, or the quotes are 30 s old.
      // Every requote is a transaction the fork keeps in memory, so this keeps the fork small.
      if (quoting && Math.abs(mid - last.mid) < REQUOTE_TICKS && inv === last.inv && Date.now() - last.at < REFRESH_MS) {
        status({ at: new Date().toISOString(), quoting, ...info, requotes: n, skipped: ++skipped });
        await new Promise((r) => setTimeout(r, Math.max(0, EVERY_MS - (Date.now() - t0))));
        continue;
      }
      if (pinned !== wasPinned) { wasPinned = pinned; log(pinned ? `mark ${o.ticks / 100} is past a poison order ${JSON.stringify(poisonInfo())} ${panicInfo()}: quotes pinned on the near side (${bestBid}/${bestAsk})` : `mark ${o.ticks / 100} is clear of poison orders: quoting around the mark`); }
      if (Date.now() < safeUntil) {
        if (!(await safeRequote("safe mode"))) throw new Error("safe requote failed");
      } else {
        // No flattening: inventory comes from our quotes crossing orders in the copied mainnet book, is harmless on
        // the fork (5M fork USDC behind it), and is handled by leaning prices (skew above).
        // A newly found panic order: skip this requote and quote again, pinned, on the next round.
        if (await sweepStale(orders, inv).catch((e) => { log(`sweep: ${String(e).slice(0, 160)}`); return false; })) continue;
        const r = await send(n % 100 === 0 ? `mm_requote#${n}` : "", [...cancel, ...(await placeIxs(orders))], [mm], 1_400_000, n % 100 !== 0);
        if (!r.ok) throw new Error("requote failed");
      }
      quoting = true;
      last = { mid, inv, at: Date.now() };
      placed = orders;
      healed("a normal requote");
      status({ at: new Date().toISOString(), quoting, ...info, requotes: n });
      if (n % 100 === 0) log(`mark ${info.mark} quotes ${bestBid}/${bestAsk} inventory ${inv} SOL`);
    }
    n++;
  } catch (e) {
    errors++;
    log(`ERROR ${String(e).slice(0, 200)}`);
    // A failed requote is one transaction (cancel + place), so the old quotes are still up and at most a few seconds
    // old: keep them so traders always find liquidity. Pull them only if the next requote fails too.
    if (quoting && consecutive >= 1) {
      try {
        const r = await send("mm_pull_quotes_after_error", await cancelIxs(), [mm], 1_400_000, true);
        if (r.ok) { quoting = false; last = { mid: 0, inv: 0, at: 0 }; }
      } catch { /* retried next round */ }
    }
    await onFailure();
  }
  await new Promise((r) => setTimeout(r, Math.max(0, EVERY_MS - (Date.now() - t0))));
}
log("stopped");
