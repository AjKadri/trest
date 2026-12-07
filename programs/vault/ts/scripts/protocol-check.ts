// Protocol end-to-end check against a live gateway, as a judge would: fresh test wallet, every vault instruction, real
// signatures, plus the expected rejections. Prints one JSON report.
// Usage: tsx scripts/protocol-check.ts [gateway URL] [--profit-wait-min 30]
//   The gateway URL comes from the first argument or GATEWAY_URL; the public demo gateway is the only default.
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { RpcChain } from "../rpc-chain.ts";
import * as V from "../client.ts";

const BASE = ((process.argv[2]?.startsWith("http") ? process.argv[2] : undefined) ?? process.env.GATEWAY_URL ?? "https://trest-api.ajkadri.dev").replace(/\/$/, "");
const opt = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const WAIT_MS = Number(opt("profit-wait-min", "30")) * 60_000;
const DEPOSIT = 76_000_000_000n, ADVANCE = 150_000_000n, SIZE = "2";
const health = async () => (await (await fetch(`${BASE}/health`)).json()) as any;
const post = async (p: string, b: unknown) => { const r = await fetch(`${BASE}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }); return { status: r.status, body: (await r.json()) as any }; };
const programId = new PublicKey((await health()).vault.programId);
const chain = new RpcChain(BASE, false, BASE.replace(/^http/, "ws")); chain.quiet = true;
const user = Keypair.generate(), a = V.addresses(programId, user.publicKey);
const rows: any[] = [];
const t0 = Date.now(); const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const rec = (step: string, r: V.TxResult, expect: "ok" | "reject", note = "") => {
  const pass = expect === "ok" ? r.ok : !r.ok;
  const why = r.ok ? "" : (r.logs.find((l) => /Error|error|failed|Incorrect|insufficient/.test(l)) ?? r.err ?? "").slice(0, 200);
  rows.push({ step, expect, result: r.ok ? "ok" : "rejected", pass, sig: r.sig, error: why || undefined, note: note || undefined, at: at() });
  console.error(`[${at()}] ${pass ? "PASS" : "FAIL"} ${step}: ${r.ok ? r.sig : why}${note ? " | " + note : ""}`);
  return r;
};
const must = async (step: string, ixs: TransactionInstruction[], note = "") => { const r = rec(step, await chain.send(step, ixs, [user]), "ok", note); if (!r.ok) finish(1); return r; };
function finish(code = 0): never {
  console.log(JSON.stringify({ gateway: BASE, programId: programId.toBase58(), wallet: user.publicKey.toBase58(), vault: a.vault.toBase58(), authority: a.authority.toBase58(), sub0: a.sub0.toBase58(), sub1: a.sub1.toBase58(), rows }, null, 2));
  process.exit(code);
}

// Provision (gateway) and prepare accounts.
const prov = await post("/api/provision", { pubkey: user.publicKey.toBase58() });
rows.push({ step: "provision (gateway)", result: prov.status === 200 ? "ok" : `http ${prov.status}`, sig: prov.body?.signature ?? null, note: `SOL ${(await chain.conn.getBalance(user.publicKey)) / 1e9}, JitoSOL ${Number(await V.balanceOf(chain, a.userJito)) / 1e9}`, at: at() });
await must("prepare accounts", V.prepareIxs(a));

// Deposit 76 JitoSOL and open the $150 advance (one vault instruction: open).
const r0 = await V.stakeRate(chain);
await must("deposit 76 JitoSOL + open $150 advance (vault open)", [await V.openIx(chain, a, DEPOSIT, ADVANCE)]);
const v0 = (await V.vaultState(chain, a))!;
rows[rows.length - 1].note = `escrow ${Number(await V.balanceOf(chain, a.escrow)) / 1e9} JitoSOL; deposit value ${Number(v0.depositValue) / 1e9} SOL; target ${Number(v0.target) / 1e9} SOL; status ${v0.status}; rate ${Number(r0.tl) / Number(r0.supply)}`;

// Fork-only onboarding stand-in, then fund.
const ob = await post("/api/onboard", { pubkey: user.publicKey.toBase58() });
rows.push({ step: "onboard (fork-only stand-in, gateway)", result: ob.status === 200 ? "ok" : `http ${ob.status}`, sig: ob.body?.signature ?? null, at: at() });
await must("fund the advance (vault fund)", [await V.fundIx(chain, a, ADVANCE)]);
const s0 = (await chain.getAccount(a.sub0))!, s1 = (await chain.getAccount(a.sub1))!;
const c0 = await V.collateralOf(chain, a);
const authBytes = a.authority.toBuffer();
const holdsAuth = (d: Buffer) => { for (let o = 0; o + 32 <= d.length; o++) if (d.subarray(o, o + 32).equals(authBytes)) return o; return -1; };
rows[rows.length - 1].note = `sub0/sub1 owner ${new PublicKey(s0.owner).toBase58()} / ${new PublicKey(s1.owner).toBase58()}; trader authority = vault PDA ${a.authority.toBase58()} (on curve: ${PublicKey.isOnCurve(a.authority.toBytes())}; found in sub0 at byte ${holdsAuth(s0.data)}, sub1 at byte ${holdsAuth(s1.data)}); isolated delegate ${c0.delegate.toBase58()} = user: ${c0.delegate.equals(user.publicKey)}; collateral sub0 $${Number(c0.c0) / 1e6} sub1 $${Number(c0.c1) / 1e6}`;

// Rejection 1: a second advance while one is open.
rec("REJECT: second advance while one is open", await chain.send("second open", [await V.openIx(chain, a, 1_000_000_000n, 10_000_000n)], [user]), "reject");
// Rejection 2: the delegate withdraws from the isolated account directly on Phoenix.
const px = V.phoenix(chain);
const wd = V.flatIxs(await px.ixs.buildWithdrawIxs({ authority: a.authority.toBase58(), traderPdaIndex: 0, traderSubaccountIndex: 1, amount: 10_000_000n })).map(V.toWeb3)
  .filter((ix: TransactionInstruction) => ix.programId.equals(V.PHOENIX))
  .map((ix: TransactionInstruction) => new TransactionInstruction({ programId: ix.programId, data: ix.data, keys: ix.keys.map((k) => k.pubkey.equals(a.authority) && k.isSigner ? { pubkey: user.publicKey, isSigner: true, isWritable: k.isWritable } : k) }));
rec("REJECT: delegate withdraws $10 from the isolated account (Phoenix)", await chain.send("delegate withdraw", wd, [user]), "reject");

// Long 2 SOL; hold until the mark has moved enough to close in profit, up to WAIT_MS.
const m0 = Number((await health()).marketMaker.mark);
await must("long 2 SOL (Phoenix market order, user as delegate)", await V.delegateMarketOrderIxs(chain, a, "buy", SIZE, m0 * 1.01));
let c = await V.collateralOf(chain, a);
const base = Number(c.baseLots) * 0.01, entry = Math.abs(Number(c.virtualQuote) / 1e6 / base);
rows[rows.length - 1].note = `filled ${base} SOL at $${entry.toFixed(4)}`;
const w0 = Date.now(); let mark = m0, pnl = -1;
while (Date.now() - w0 < WAIT_MS) {
  mark = Number((await health()).marketMaker.mark);
  pnl = Number(c.total) / 1e6 + base * mark * 0.9993 + Number(c.virtualQuote) / 1e6 - Number(ADVANCE) / 1e6; // close fills just under the mark, minus the taker fee
  if (pnl > 0.05) break;
  await new Promise((r) => setTimeout(r, 10_000));
}
const waited = Math.round((Date.now() - w0) / 1000);
await must("close long 2 SOL (Phoenix market order)", await V.delegateMarketOrderIxs(chain, a, "sell", SIZE, mark * 0.99), `waited ${waited}s for profit; mark ${mark}`);
c = await V.collateralOf(chain, a);
const profit = c.total - ADVANCE;
rows[rows.length - 1].note += `; collateral after close $${Number(c.total) / 1e6} (sub0 $${Number(c.c0) / 1e6}, sub1 $${Number(c.c1) / 1e6})`;
if (profit > 0n) {
  const u0 = await V.balanceOf(chain, a.userUsdc);
  await must("withdraw profit (vault withdraw_profit)", [await V.withdrawProfitIx(chain, a, profit, ADVANCE)]);
  rows[rows.length - 1].note = `received $${Number((await V.balanceOf(chain, a.userUsdc)) - u0) / 1e6}; $${Number((await V.collateralOf(chain, a)).total) / 1e6} stays`;
} else rows.push({ step: "withdraw profit", result: "skipped", note: `no profit within ${WAIT_MS / 60_000} min (P&L after close $${Number(profit) / 1e6})`, at: at() });

// Early exit with the quote.
const q = await V.exitQuote(chain, a, user);
rows.push({ step: "exit quote (vault exit_quote, simulated)", result: "ok", note: `JitoSOL back ${Number(q.jitosolToUser) / 1e9}; USDC $${Number(q.usdc) / 1e6} -> pool $${Number(q.usdcToPool) / 1e6}, user $${Number(q.usdcToUser) / 1e6}; JitoSOL to pool ${Number(q.jitosolToPool) / 1e9}`, at: at() });
// First try with the minimum at exactly the quote: if the price moves in the seconds before the transaction, the vault
// refuses (6016) and nothing changes. Then do what the app does: re-quote, minimum = quote - 0.02%, up to 3 tries.
const strict = await chain.send("unwind exit at exactly the quote", [await V.unwindIx(chain, a, user.publicKey, "exit", q.jitosolToUser)], [user]);
rec("unwind for exit, minimum = exactly the quote (refusal is fine: binding quote)", strict, strict.ok ? "ok" : "reject");
let quote = q, minBack = q.jitosolToUser, unwound = strict.ok;
for (let i = 1; !unwound && i <= 3; i++) {
  quote = await V.exitQuote(chain, a, user);
  minBack = quote.jitosolToUser - (quote.jitosolToUser * 2n) / 10_000n;
  const u = rec(`unwind for exit, try ${i} (minimum = new quote - 0.02%, as the app does)`, await chain.send("unwind exit", [await V.unwindIx(chain, a, user.publicKey, "exit", minBack)], [user]), "ok");
  unwound = u.ok;
}
if (!unwound) finish(1);
const j0 = await V.balanceOf(chain, a.userJito);
await must("early exit (vault exit)", [V.exitIx(a, minBack)]);
const got = (await V.balanceOf(chain, a.userJito)) - j0;
rows[rows.length - 1].note = `received ${Number(got) / 1e9} JitoSOL; quote ${Number(quote.jitosolToUser) / 1e9}; >= quote: ${got >= quote.jitosolToUser}; >= minimum ${Number(minBack) / 1e9}: ${got >= minBack}; vault status ${(await V.vaultState(chain, a))!.status}`;

// Rejection 3 (on-chain side): deposit more JitoSOL than the wallet holds.
const have = await V.balanceOf(chain, a.userJito);
rec("REJECT: deposit above the wallet balance (vault open)", await chain.send("open over balance", [await V.openIx(chain, a, have + 1_000_000_000n, 10_000_000n)], [user]), "reject", `wallet has ${Number(have) / 1e9} JitoSOL, tried ${Number(have + 1_000_000_000n) / 1e9}`);
finish(0);
