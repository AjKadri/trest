// Live profit hunt through the PUBLIC gateway only, following the live oracle (nothing is moved or forced).
// Each run: fresh test wallet -> deposit + advance -> open a small position -> hold until its unrealised P&L clears a
// small threshold (or a hold timeout) -> close -> if the account is above the advance, withdraw the profit.
// Usage: tsx scripts/profit-run.ts https://<host> buy|sell <size_sol> <deadline_minutes> <out.jsonl>
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { appendFileSync } from "node:fs";
import { RpcChain } from "../chain.ts";
import * as V from "../client.ts";

const BASE = process.argv[2].replace(/\/$/, ""), SIDE = process.argv[3] as "buy" | "sell", SIZE = process.argv[4] ?? "0.1";
const DEADLINE = Date.now() + Number(process.argv[5] ?? "85") * 60_000, OUT = process.argv[6] ?? "runs.jsonl";
const ADVANCE = 40_000_000n, THRESH = 0.015, HOLD_MS = 12 * 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const health = async () => (await (await fetch(`${BASE}/health`)).json()) as any;
const mark = async () => Number((await health()).marketMaker.mark);
const post = async (path: string, body: unknown) => {
  const r = await fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), SIDE, ...a);
const programId = new PublicKey((await health()).vault.programId);
const chain = new RpcChain(BASE, false, BASE.replace(/^http/, "ws"));

async function oneRun(n: number): Promise<boolean> {
  const user = Keypair.generate(), a = V.addresses(programId, user.publicKey), sigs: Record<string, string | null> = {};
  const step = async (label: string, ixs: TransactionInstruction[]) => { const r = await chain.send(label, ixs, [user]); sigs[label] = r.sig; return r; };
  const prov = await post("/api/provision", { pubkey: user.publicKey.toBase58() });
  if (prov.status !== 200) { log("provision failed", prov.status, JSON.stringify(prov.body)); await sleep(60_000); return false; }
  if (!(await step("prepare", V.prepareIxs(a))).ok) return false;
  const jito = await V.balanceOf(chain, a.userJito);
  if (!(await step("deposit_20_jitosol", [await V.openIx(chain, a, jito, ADVANCE)])).ok) return false;
  const onb = await post("/api/onboard", { pubkey: user.publicKey.toBase58() });
  sigs.onboard_fork_only = onb.body.signature ?? null;
  if (onb.status !== 200) return false;
  if (!(await step("advance", [await V.fundIx(chain, a, ADVANCE)])).ok) return false;
  const m0 = await mark();
  const open = await step(`open_${SIDE}`, await V.delegateMarketOrderIxs(chain, a, SIDE, SIZE, SIDE === "buy" ? m0 * 1.01 : m0 * 0.99));
  if (!open.ok) { log("open failed", open.err); return false; }
  let c = await V.collateralOf(chain, a);
  const base = Number(c.baseLots) * 0.01, entry = Math.abs(Number(c.virtualQuote) / 1e6 / base), t0 = Date.now();
  log(`run ${n}: wallet ${user.publicKey.toBase58()} opened ${SIDE} ${SIZE} SOL, entry $${entry.toFixed(4)}, mark $${m0}`);
  let est = 0;
  while (Date.now() - t0 < HOLD_MS && Date.now() < DEADLINE) {
    await sleep(6000);
    try { const mk = await mark(); c = await V.collateralOf(chain, a); est = base * mk + Number(c.virtualQuote) / 1e6; } catch { continue; }
    if (est >= THRESH) break;
  }
  const closeSide = SIDE === "buy" ? "sell" : "buy", m1 = await mark();
  const close = await step(`close_${closeSide}`, await V.delegateMarketOrderIxs(chain, a, closeSide, SIZE, closeSide === "sell" ? m1 * 0.99 : m1 * 1.01));
  if (!close.ok) { log("close failed", close.err); return false; }
  c = await V.collateralOf(chain, a);
  const pnl = Number(c.total - ADVANCE) / 1e6, exit = SIDE === "buy" ? entry + pnl / Number(SIZE) : entry - pnl / Number(SIZE);
  const row: any = {
    at: new Date().toISOString(), run: n, direction: SIDE === "buy" ? "long" : "short", sizeSol: SIZE, wallet: user.publicKey.toBase58(),
    entryUsd: +entry.toFixed(4), exitUsdApprox: +exit.toFixed(4), markAtClose: m1, heldSec: Math.round((Date.now() - t0) / 1000),
    unrealisedBeforeClose: +est.toFixed(4), pnlUsd: pnl, withdrawnUsd: 0, sigs,
  };
  if (c.total > ADVANCE) {
    const before = await V.balanceOf(chain, a.userUsdc);
    const w = await step("withdraw_profit", [await V.withdrawProfitIx(chain, a, c.total - ADVANCE, ADVANCE)]);
    row.withdrawnUsd = Number((await V.balanceOf(chain, a.userUsdc)) - before) / 1e6;
    row.withdrawOk = w.ok;
  }
  appendFileSync(OUT, JSON.stringify(row) + "\n");
  log(`run ${n} done: P&L $${pnl.toFixed(6)} withdrawn $${row.withdrawnUsd}`);
  return row.withdrawnUsd > 0;
}
let n = 0;
while (Date.now() < DEADLINE) {
  n++;
  try { if (await oneRun(n)) { log("PROFIT WITHDRAWN, stopping"); break; } } catch (e: any) { log("run error", String(e?.message ?? e).slice(0, 200)); await sleep(15_000); }
}
log("finished");
process.exit(0);
