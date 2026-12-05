// Live fork, end to end, through the PUBLIC proxy only (no cheatcodes, no server keys):
// new wallet -> /api/provision -> open (escrow 20 JitoSOL) -> /api/onboard (fork-only) -> fund advance ->
// delegate opens + closes 0.1 SOL -> withdraw profit (or show none) -> delegate withdrawal attempt rejected ->
// early-exit quote. Usage: tsx scripts/e2e-live.ts https://<public-host> [advance_usd]
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { writeFileSync } from "node:fs";
import { RpcChain } from "../chain.ts";
import * as V from "../client.ts";

const BASE = (process.argv[2] ?? "").replace(/\/$/, "");
if (!/^https:\/\/|^http:\/\/127\.0\.0\.1:/.test(BASE)) { console.error("usage: e2e-live.ts https://<public-host>|http://127.0.0.1:<port> [advance_usd]"); process.exit(2); }
const ADVANCE = BigInt(Math.round(Number(process.argv[3] ?? "40") * 1e6));
const health: any = await (await fetch(`${BASE}/health`)).json();
const programId = new PublicKey(health.vault.programId);
const chain = new RpcChain(BASE, false, BASE.replace(/^http/, "ws")); // explicit WS: same host and port as the RPC
const user = Keypair.generate();
const a = V.addresses(programId, user.publicKey);
const sigs: Record<string, string | null> = {};
const step = async (label: string, ixs: TransactionInstruction[], signers = [user]) => {
  const r = await chain.send(label, ixs, signers); sigs[label] = r.sig; return r;
};
const post = async (path: string, body: unknown) => { const r = await fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
const must = (ok: boolean, what: string) => { if (!ok) { console.log(`FAIL: ${what}`); writeOut(false); process.exit(1); } };
const writeOut = (pass: boolean) => writeFileSync(`e2e-live-${user.publicKey.toBase58().slice(0, 8)}.json`, JSON.stringify({ pass, rpc: BASE, programId: programId.toBase58(), user: user.publicKey.toBase58(), vault: a.vault.toBase58(), authority: a.authority.toBase58(), sigs }, null, 2));

console.log(`rpc ${BASE} program ${programId.toBase58()} user ${user.publicKey.toBase58()}`);
console.log(`vault ${a.vault.toBase58()} authority(Phoenix owner) ${a.authority.toBase58()} isolated ${a.sub1.toBase58()}`);

const prov = await post("/api/provision", { pubkey: user.publicKey.toBase58() });
console.log("provision", prov.status, JSON.stringify(prov.body.balances));
must(prov.status === 200, "provision");

must((await step("prepare_token_accounts", V.prepareIxs(a))).ok, "prepare");
const jito = await V.balanceOf(chain, a.userJito);
must((await step("open_escrow_20_jitosol", [await V.openIx(chain, a, jito, ADVANCE)])).ok, "open");
let v = (await V.vaultState(chain, a))!;
console.log("vault", JSON.stringify({ status: v.status, jitosol: String(v.jitosol), depositValueSol: Number(v.depositValue) / 1e9, advanceUsd: Number(v.advanceUsdc) / 1e6, priceUsd: Number(v.price) / 1e6, targetSol: Number(v.target) / 1e9 }));

const onb = await post("/api/onboard", { pubkey: user.publicKey.toBase58() });
console.log("onboard (fork-only)", onb.status, JSON.stringify(onb.body));
sigs.onboard_fork_only = onb.body.signature ?? null;
must(onb.status === 200, "onboard");

const poolBefore = await V.balanceOf(chain, V.addresses(programId, user.publicKey).poolUsdc);
must((await step("fund_advance", [await V.fundIx(chain, a, ADVANCE)])).ok, "fund");
let c = await V.collateralOf(chain, a);
console.log("funded", JSON.stringify({ isolatedUsd: Number(c.c1) / 1e6, crossUsd: Number(c.c0) / 1e6, delegate: c.delegate.toBase58(), delegateIsUser: c.delegate.equals(user.publicKey), poolUsdcDelta: Number(poolBefore - (await V.balanceOf(chain, a.poolUsdc))) / 1e6 }));

must((await step("delegate_open_long_0.1_SOL", await V.delegateMarketOrderIxs(chain, a, "buy", "0.1"))).ok, "open position");
c = await V.collateralOf(chain, a);
console.log("position", JSON.stringify({ baseLots: String(c.baseLots), isolatedUsd: Number(c.c1) / 1e6 }));
must((await step("delegate_close_0.1_SOL", await V.delegateMarketOrderIxs(chain, a, "sell", "0.1"))).ok, "close position");
c = await V.collateralOf(chain, a);
const pnl = c.total - ADVANCE;
console.log("closed", JSON.stringify({ baseLots: String(c.baseLots), collateralUsd: Number(c.total) / 1e6, pnlUsd: Number(pnl) / 1e6 }));

if (pnl > 0n) {
  must((await step("withdraw_profit", [await V.withdrawProfitIx(chain, a, pnl, ADVANCE)])).ok, "withdraw profit");
} else {
  const r = await step("withdraw_profit_attempt_no_profit", [await V.withdrawProfitIx(chain, a, 1n, ADVANCE)]);
  console.log(`no profit to withdraw (P&L ${Number(pnl) / 1e6} USD): vault refused as expected: ${!r.ok}`);
  must(!r.ok, "withdraw with no profit must be refused");
}

// Delegate tries to withdraw the advance straight from Phoenix, signing in place of the vault PDA.
const px = V.phoenix(chain);
const wd = V.flatIxs(await px.ixs.buildWithdrawIxs({ authority: a.authority.toBase58(), traderPdaIndex: 0, traderSubaccountIndex: 1, amount: 10_000_000n })).map(V.toWeb3)
  .filter((ix) => ix.programId.equals(V.PHOENIX))
  .map((ix) => new TransactionInstruction({ programId: ix.programId, data: ix.data, keys: ix.keys.map((k) => k.pubkey.equals(a.authority) ? { pubkey: user.publicKey, isSigner: true, isWritable: k.isWritable } : k) }));
const neg = await step("NEG_delegate_withdraw_advance", wd);
console.log(`delegate withdrawal rejected by Phoenix: ${!neg.ok} (${(neg.logs.find((l) => /failed|Error|authority/i.test(l)) ?? neg.err ?? "").slice(0, 120)})`);
must(!neg.ok, "delegate withdrawal must be rejected");
const negRe = await step("NEG_delegate_redelegate", V.flatIxs(await px.ixs.buildDelegateTrader({ traderWallet: a.authority.toBase58(), traderPdaIndex: 0, traderSubaccountIndex: 1, newPositionAuthority: Keypair.generate().publicKey.toBase58() })).map(V.toWeb3)
  .map((ix) => new TransactionInstruction({ programId: ix.programId, data: ix.data, keys: ix.keys.map((k) => k.pubkey.equals(a.authority) && k.isSigner ? { pubkey: user.publicKey, isSigner: true, isWritable: k.isWritable } : k) })));
console.log(`delegate re-delegation rejected by Phoenix: ${!negRe.ok}`);
must(!negRe.ok, "re-delegation must be rejected");

const q = await V.exitQuote(chain, a, user);
v = (await V.vaultState(chain, a))!;
console.log("early-exit quote (view):", JSON.stringify(Object.fromEntries(Object.entries(q).map(([k, x]) => [k, String(x)]))));
console.log(`  = USDC ${Number(q.usdc) / 1e6}: ${Number(q.usdcToPool) / 1e6} repays the pool, ${Number(q.usdcToUser) / 1e6} to the user; ` +
  `JitoSOL ${Number(q.jitosolToPool) / 1e9} to the pool, ${Number(q.jitosolToUser) / 1e9} back to the user (of ${Number(v.jitosol) / 1e9}); ` +
  `principal taken ${Number(q.principalTakenLamports) / 1e9} SOL at $${Number(q.price) / 1e6}/SOL`);
writeOut(true);
console.log("PASS", JSON.stringify(sigs, null, 1));
