// Vault integration tests: LiteSVM + the real Phoenix, Ember and Jito stake pool programs, accounts cloned from a
// mainnet fork. Trading profits and losses are real fills on Phoenix against the cloned book and a test market maker.
// "Time passing" is SIMULATED in the test environment only, by raising (or lowering) the Jito stake pool's
// total_lamports, i.e. the SOL-per-JitoSOL rate; the test names say so.
// Run: npm test   (needs ../target/deploy/advance_vault.so from cargo-build-sbf)
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, TransactionInstruction } from "@solana/web3.js";
import * as V from "../client.ts";
import { makeEnv, newUser, openAndFund, trade, flatten, unwindAndSettle, marketMaker, markUsd, usd, sol, PROGRAM_ID, CONFIG, type Env } from "./testkit.ts";

const ADVANCE = 40_000_000n;       // $40
const DEPOSIT = 20_000_000_000n;   // 20 JitoSOL
const E = { Paused: 6000, AdvanceActive: 6001, OverCap: 6003, OracleStale: 6004, TargetNotMet: 6008, InnerNotAllowed: 6009, NoProfit: 6011, Unauthorized: 6012, BelowMinimum: 6016 };
const failedWith = (r: V.TxResult, code: number) => !r.ok && (r.err ?? "").includes(`code: ${code}`);
const bal = (env: Env, ata: any) => V.balanceOf(env.chain, ata);
const value = (jito: bigint, r: { tl: bigint; supply: bigint }) => (jito * r.tl) / r.supply;
const log = (...a: unknown[]) => console.log("    ", ...a);

async function profitableRoundTrip(env: Env, u: Awaited<ReturnType<typeof newUser>>, size = "2", up = 1.02) {
  const m = await marketMaker(env);
  const mk = await markUsd(env);
  await m.quote("ask", mk, size);
  assert.ok((await trade(env, u, "buy", size)).ok, "buy");
  await m.quote("bid", mk * up, size);
  assert.ok((await trade(env, u, "sell", size)).ok, "sell");
  return m;
}
async function losingRoundTrip(env: Env, u: Awaited<ReturnType<typeof newUser>>, size = "1") {
  const m = await marketMaker(env);
  const mk = await markUsd(env);
  await m.quote("ask", mk * 1.02, "50"); // buys fill above the mark
  await m.quote("bid", mk * 0.97, "50"); // sells run through the cloned bids, then the market maker
  assert.ok((await trade(env, u, "buy", size)).ok, "buy");
  assert.ok((await trade(env, u, "sell", size)).ok, "sell");
  return m;
}
async function settleKeeper(env: Env) { const k = Keypair.generate(); env.fund(k.publicKey, 1); return k; }

test("1. happy path: deposit 20 JitoSOL, advance, profitable trade, withdraw profit, rate grows past target (simulated time: stake pool +3% in test env), settle", async () => {
  const env = await makeEnv();
  try {
    const u = await newUser(env, DEPOSIT);
    const pool = V.addresses(PROGRAM_ID, env.admin.publicKey);
    const pool0 = await bal(env, pool.poolUsdc);
    await openAndFund(env, u, ADVANCE);
    const v0 = (await V.vaultState(env.chain, u.a))!;
    assert.equal(v0.status, V.ST.ACTIVE);
    assert.equal(pool0 - (await bal(env, pool.poolUsdc)), ADVANCE, "pool paid the advance");
    assert.ok((await V.collateralOf(env.chain, u.a)).delegate.equals(u.user.publicKey), "user is the trading delegate");
    log(`deposit value ${sol(v0.depositValue)} SOL, advance $${usd(v0.advanceUsdc)} at $${usd(v0.price)}/SOL, target ${sol(v0.target)} SOL`);

    await profitableRoundTrip(env, u);
    const c = await V.collateralOf(env.chain, u.a);
    const profit = c.total - ADVANCE;
    assert.ok(profit > 0n, `profit ${usd(profit)}`);
    const usdc0 = await bal(env, u.a.userUsdc);
    await env.mustSend("withdraw_profit", [await V.withdrawProfitIx(env.chain, u.a, profit, ADVANCE)], [u.user]);
    const got = (await bal(env, u.a.userUsdc)) - usdc0;
    assert.equal(got, profit, "user received exactly the profit");
    const c2 = await V.collateralOf(env.chain, u.a);
    assert.equal(c2.total, ADVANCE, "advance stays in the subaccount");
    assert.ok(c2.delegate.equals(u.user.publicKey));
    log(`profit withdrawn $${usd(got)}; $${usd(c2.total)} stays tradeable`);

    const keeper = await settleKeeper(env);
    const early = await env.send("unwind(settle) before target", [await V.unwindIx(env.chain, u.a, keeper.publicKey, "settle")], [keeper]);
    assert.ok(failedWith(early, E.TargetNotMet), "settle refused before the target");

    await env.growRate(300n);
    const r = await env.stakeRate();
    const ju0 = await bal(env, u.a.userJito), uu0 = await bal(env, u.a.userUsdc);
    await unwindAndSettle(env, u, keeper);
    const toUser = (await bal(env, u.a.userJito)) - ju0;
    const toPool = await bal(env, pool.poolJito);
    assert.equal(toUser + toPool, DEPOSIT);
    assert.ok(value(toPool, r) >= v0.target, `pool got ${sol(value(toPool, r))} SOL >= target ${sol(v0.target)}`);
    assert.ok(value(toUser, r) >= v0.depositValue, `user got ${sol(value(toUser, r))} SOL >= deposit ${sol(v0.depositValue)}`);
    assert.equal((await bal(env, u.a.userUsdc)) - uu0, ADVANCE, "USDC left in the subaccount goes to the user at settle");
    assert.equal((await V.vaultState(env.chain, u.a))!.status, V.ST.IDLE);
    log(`settle: pool ${sol(toPool)} JitoSOL (${sol(value(toPool, r))} SOL), user ${sol(toUser)} JitoSOL (${sol(value(toUser, r))} SOL) + $${usd(ADVANCE)}`);
  } finally { env.close(); }
});

test("2. total loss: subaccount driven to ~0 by losing trades, then time passes (simulated: stake pool +3% in test env), settle returns the full deposit value", async () => {
  const env = await makeEnv();
  try {
    const u = await newUser(env, DEPOSIT);
    await openAndFund(env, u, ADVANCE);
    const v0 = (await V.vaultState(env.chain, u.a))!;
    const m = await marketMaker(env);
    const mk = await markUsd(env);
    await m.quote("ask", mk * 1.03, "5000");
    await m.quote("bid", mk * 0.97, "5000");
    let rounds = 0;
    for (; rounds < 80; rounds++) {
      const { total } = await V.collateralOf(env.chain, u.a);
      if (total < 500_000n) break; // < $0.50
      let size = Math.floor((usd(total) * 4 / mk) * 100) / 100;
      while (size >= 0.01 && !(await trade(env, u, "buy", size.toFixed(2))).ok) size = Math.floor(size * 50) / 100;
      if (size < 0.01) break;
      await flatten(env, u);
    }
    const left = (await V.collateralOf(env.chain, u.a)).total;
    log(`after ${rounds} losing round trips: $${usd(left)} of $${usd(ADVANCE)} left`);
    assert.ok(left < 1_000_000n, "subaccount is ~0 (< $1)");

    await env.growRate(300n);
    const r = await env.stakeRate();
    const pool = V.addresses(PROGRAM_ID, env.admin.publicKey);
    const ju0 = await bal(env, u.a.userJito);
    await unwindAndSettle(env, u, await settleKeeper(env));
    const toUser = (await bal(env, u.a.userJito)) - ju0, toPool = await bal(env, pool.poolJito);
    const growth = value(DEPOSIT, r) - v0.depositValue;
    assert.ok(value(toPool, r) >= v0.target, "pool repaid its target");
    assert.ok(value(toUser, r) >= v0.depositValue, "user keeps the full deposit value");
    const expected = v0.depositValue + growth - v0.target;
    assert.ok(value(toUser, r) >= expected - 2n && value(toUser, r) <= expected, `user = deposit + leftover growth (${sol(value(toUser, r))} vs ${sol(expected)})`);
    log(`user ${sol(value(toUser, r))} SOL = deposit ${sol(v0.depositValue)} + leftover growth ${sol(growth - v0.target)}; pool ${sol(value(toPool, r))} SOL (target ${sol(v0.target)})`);
  } finally { env.close(); }
});

test("3. partial loss: the remainder stays tradeable and is released to the user at settle (simulated time: stake pool +3% in test env)", async () => {
  const env = await makeEnv();
  try {
    const u = await newUser(env, DEPOSIT);
    await openAndFund(env, u, ADVANCE);
    await losingRoundTrip(env, u, "1");
    const left = (await V.collateralOf(env.chain, u.a)).total;
    assert.ok(left < ADVANCE && left > ADVANCE / 2n, `partial loss: $${usd(left)} left`);
    const noProfit = await env.send("withdraw_profit with a loss", [await V.withdrawProfitIx(env.chain, u.a, 1n, ADVANCE)], [u.user]);
    assert.ok(failedWith(noProfit, E.NoProfit), "no profit to withdraw");
    assert.ok((await trade(env, u, "buy", "0.1")).ok, "remainder still tradeable");
    await flatten(env, u);
    const remainder = (await V.collateralOf(env.chain, u.a)).total;
    await env.growRate(300n);
    const uu0 = await bal(env, u.a.userUsdc);
    await unwindAndSettle(env, u, await settleKeeper(env));
    assert.equal((await bal(env, u.a.userUsdc)) - uu0, remainder, "remainder released to the user");
    log(`loss $${usd(ADVANCE - left)}; remainder $${usd(remainder)} released at settle`);
  } finally { env.close(); }
});

test("4. early exit after a loss: the amount taken from escrow matches the exit-quote view exactly", async () => {
  const env = await makeEnv();
  try {
    const u = await newUser(env, DEPOSIT);
    await openAndFund(env, u, ADVANCE);
    await losingRoundTrip(env, u, "1");
    const q = await V.exitQuote(env.chain, u.a, u.user);
    const pool = V.addresses(PROGRAM_ID, env.admin.publicKey);
    const before = { pj: await bal(env, pool.poolJito), pu: await bal(env, pool.poolUsdc), uj: await bal(env, u.a.userJito), uu: await bal(env, u.a.userUsdc) };
    await env.mustSend("unwind(exit)", [await V.unwindIx(env.chain, u.a, u.user.publicKey, "exit")], [u.user]);
    await env.mustSend("exit", [V.exitIx(u.a)], [u.user]);
    const after = { pj: await bal(env, pool.poolJito), pu: await bal(env, pool.poolUsdc), uj: await bal(env, u.a.userJito), uu: await bal(env, u.a.userUsdc) };
    assert.equal(after.pj - before.pj, q.jitosolToPool, "JitoSOL taken from escrow == quote");
    assert.equal(after.uj - before.uj, q.jitosolToUser, "JitoSOL returned == quote");
    assert.equal(after.pu - before.pu, q.usdcToPool, "USDC to pool == quote");
    assert.equal(after.uu - before.uu, q.usdcToUser, "USDC to user == quote");
    assert.ok(q.jitosolToPool > 0n && q.principalTakenLamports > 0n, "the unpaid debt came out of the deposit");
    assert.equal(q.usdcToUser, 0n, "all USDC went to the pool first");
    log(`quote = actual: USDC $${usd(q.usdcToPool)} to pool; ${sol(q.jitosolToPool)} JitoSOL to pool (principal taken ${sol(q.principalTakenLamports)} SOL); ${sol(q.jitosolToUser)} JitoSOL back`);
  } finally { env.close(); }
});

test("5. early exit after a win: USDC repays the pool first, the surplus goes to the user, the deposit is untouched", async () => {
  const env = await makeEnv();
  try {
    const u = await newUser(env, DEPOSIT);
    await openAndFund(env, u, ADVANCE);
    await profitableRoundTrip(env, u, "3", 1.025);
    const v0 = (await V.vaultState(env.chain, u.a))!;
    const q = await V.exitQuote(env.chain, u.a, u.user);
    const debtUsd = (v0.target * q.price + 999_999_999n) / 1_000_000_000n;
    assert.ok(q.usdc > debtUsd, `collateral $${usd(q.usdc)} covers the debt $${usd(debtUsd)}`);
    assert.equal(q.usdcToPool, debtUsd);
    assert.equal(q.usdcToUser, q.usdc - debtUsd);
    assert.equal(q.jitosolToPool, 0n);
    const pool = V.addresses(PROGRAM_ID, env.admin.publicKey);
    const pu0 = await bal(env, pool.poolUsdc), uu0 = await bal(env, u.a.userUsdc), uj0 = await bal(env, u.a.userJito);
    await env.mustSend("unwind(exit)", [await V.unwindIx(env.chain, u.a, u.user.publicKey, "exit")], [u.user]);
    await env.mustSend("exit", [V.exitIx(u.a)], [u.user]);
    assert.equal((await bal(env, pool.poolUsdc)) - pu0, debtUsd, "pool repaid in USDC");
    assert.equal((await bal(env, u.a.userUsdc)) - uu0, q.usdcToUser, "surplus to user");
    assert.equal((await bal(env, u.a.userJito)) - uj0, DEPOSIT, "all 20 JitoSOL back");
    log(`collateral $${usd(q.usdc)}: $${usd(debtUsd)} repays the pool, $${usd(q.usdcToUser)} to the user, 20 JitoSOL returned`);
  } finally { env.close(); }
});

test("6. rate drop (simulated: stake pool total_lamports -1% in test env): settle is refused, principal untouched; the term just extends", async () => {
  const env = await makeEnv();
  try {
    const u = await newUser(env, DEPOSIT);
    await openAndFund(env, u, ADVANCE);
    const { tl } = await env.stakeRate();
    env.setStakeTotal((tl * 99n) / 100n);
    const keeper = await settleKeeper(env);
    const r1 = await env.send("unwind(settle) after rate drop", [await V.unwindIx(env.chain, u.a, keeper.publicKey, "settle")], [keeper]);
    assert.ok(failedWith(r1, E.TargetNotMet));
    env.setStakeTotal((tl * 102n) / 100n); // +2%: some growth, still short of the ~2.9% target
    const r2 = await env.send("unwind(settle) below target", [await V.unwindIx(env.chain, u.a, keeper.publicKey, "settle")], [keeper]);
    assert.ok(failedWith(r2, E.TargetNotMet));
    assert.equal(await bal(env, u.a.escrow), DEPOSIT, "escrow untouched");
    assert.equal((await V.vaultState(env.chain, u.a))!.status, V.ST.ACTIVE, "advance still active, nothing forced");
    env.setStakeTotal((tl * 1035n) / 1000n); // later: +3.5%
    const r = await env.stakeRate();
    const v0 = (await V.vaultState(env.chain, u.a))!;
    const ju0 = await bal(env, u.a.userJito);
    await unwindAndSettle(env, u, keeper);
    assert.ok(value((await bal(env, u.a.userJito)) - ju0, r) >= v0.depositValue);
    log("rate -1%: refused; +2%: refused; +3.5%: settled with the full deposit value back");
  } finally { env.close(); }
});

test("7. a second advance while one is active is rejected", async () => {
  const env = await makeEnv();
  try {
    const u = await newUser(env, DEPOSIT);
    await openAndFund(env, u, ADVANCE);
    env.setToken(V.JITOSOL, u.user.publicKey, DEPOSIT);
    const r = await env.send("second open", [await V.openIx(env.chain, u.a, DEPOSIT, 10_000_000n)], [u.user]);
    assert.ok(failedWith(r, E.AdvanceActive), r.err);
    await env.mustSend("unwind(exit)", [await V.unwindIx(env.chain, u.a, u.user.publicKey, "exit")], [u.user]);
    await env.mustSend("exit", [V.exitIx(u.a)], [u.user]);
    await openAndFund(env, u, 10_000_000n, DEPOSIT);
    assert.equal((await V.vaultState(env.chain, u.a))!.advances, 2n, "a new advance is allowed after exit");
    log("second open refused (AdvanceActive); allowed again after exit");
  } finally { env.close(); }
});

test("8. an advance above the cap is rejected; a stale oracle is rejected", async () => {
  const env = await makeEnv();
  try {
    const u = await newUser(env, DEPOSIT);
    const { tl, supply } = await env.stakeRate();
    const depositValue = (DEPOSIT * tl) / supply;
    const d = (await env.chain.getAccount(V.ORACLE))!.data;
    const price = d.readBigUInt64LE(88) * d.readBigUInt64LE(1000) * 100n;
    const cap = ((((depositValue * BigInt(CONFIG.apyBps)) / 10_000n) * BigInt(CONFIG.capBps)) / 10_000n) * price / 1_000_000_000n;
    const over = await env.send("open over cap", [await V.openIx(env.chain, u.a, DEPOSIT, cap + 1n)], [u.user]);
    assert.ok(failedWith(over, E.OverCap), over.err);
    env.setTime(env.baseTs + 120n); // oracle now 2 minutes old
    const stale = await env.send("open with stale oracle", [await V.openIx(env.chain, u.a, DEPOSIT, 10_000_000n)], [u.user]);
    assert.ok(failedWith(stale, E.OracleStale), stale.err);
    env.setTime(env.baseTs);
    await env.mustSend("open at exactly the cap", [await V.openIx(env.chain, u.a, DEPOSIT, cap)], [u.user]);
    log(`cap $${usd(cap)} (80% of 12 months at ${CONFIG.apyBps / 100}% APY): cap+1 refused, cap accepted; 120 s old oracle refused`);
  } finally { env.close(); }
});

test("9. the delegate cannot withdraw or re-delegate (Phoenix rejects it), nor slip extra Phoenix calls through the vault", async () => {
  const env = await makeEnv();
  try {
    const u = await newUser(env, DEPOSIT);
    await openAndFund(env, u, ADVANCE);
    const px = V.phoenix(env.chain);
    const asDelegate = (ixs: TransactionInstruction[]) => ixs.filter((ix) => ix.programId.equals(V.PHOENIX) || ix.programId.equals(V.EMBER)).map((ix) => new TransactionInstruction({
      programId: ix.programId, data: ix.data, keys: ix.keys.map((k) => k.pubkey.equals(u.a.authority) && k.isSigner ? { pubkey: u.user.publicKey, isSigner: true, isWritable: k.isWritable } : k) }));
    for (const sub of [0, 1]) {
      const wd = asDelegate(V.flatIxs(await px.ixs.buildWithdrawIxs({ authority: u.a.authority.toBase58(), traderPdaIndex: 0, traderSubaccountIndex: sub, amount: 10_000_000n })).map(V.toWeb3));
      const r = await env.send(`delegate withdraw sub${sub}`, wd, [u.user]);
      assert.ok(!r.ok && r.logs.some((l) => /Incorrect authority|failed/.test(l)), `withdraw sub${sub} rejected`);
    }
    const re = asDelegate(V.flatIxs(await px.ixs.buildDelegateTrader({ traderWallet: u.a.authority.toBase58(), traderPdaIndex: 0, traderSubaccountIndex: 1, newPositionAuthority: Keypair.generate().publicKey.toBase58() })).map(V.toWeb3));
    assert.ok(!(await env.send("delegate re-delegate", re, [u.user])).ok, "re-delegation rejected");
    // Through the vault: withdraw_profit's allowlist has no DelegateTrader, so it cannot be smuggled in.
    const evil = V.flatIxs(await px.ixs.buildDelegateTrader({ traderWallet: u.a.authority.toBase58(), traderPdaIndex: 0, traderSubaccountIndex: 1, newPositionAuthority: Keypair.generate().publicKey.toBase58() })).map(V.toWeb3);
    const enc = V.encodeInner(evil, [u.user.publicKey]);
    const ix = new TransactionInstruction({ programId: PROGRAM_ID, data: Buffer.concat([Buffer.from([4]), enc.data]), keys: [
      { pubkey: u.user.publicKey, isSigner: true, isWritable: false }, { pubkey: u.a.vault, isSigner: false, isWritable: true }, { pubkey: u.a.authority, isSigner: false, isWritable: true },
      { pubkey: u.a.authUsdc, isSigner: false, isWritable: true }, { pubkey: u.a.userUsdc, isSigner: false, isWritable: true }, { pubkey: u.a.sub0, isSigner: false, isWritable: false },
      { pubkey: u.a.sub1, isSigner: false, isWritable: false }, { pubkey: V.TOKEN, isSigner: false, isWritable: false }, ...enc.rest] });
    await profitableRoundTrip(env, u, "1", 1.02);
    assert.ok(failedWith(await env.send("vault withdraw_profit carrying a re-delegation", [ix], [u.user]), E.InnerNotAllowed));
    const c = await V.collateralOf(env.chain, u.a);
    assert.ok(c.delegate.equals(u.user.publicKey) && c.total > ADVANCE, "nothing moved");
    log("Phoenix rejected: delegate withdraw (cross + isolated), re-delegation; vault rejected a smuggled DelegateTrader");
  } finally { env.close(); }
});

test("10. paused config blocks new opens; settle and exit still work (simulated time: stake pool +3% in test env)", async () => {
  const env = await makeEnv();
  try {
    const a = await newUser(env, DEPOSIT), b = await newUser(env, DEPOSIT), c = await newUser(env, DEPOSIT);
    await openAndFund(env, a, ADVANCE);
    await openAndFund(env, b, ADVANCE);
    const stranger = Keypair.generate(); env.fund(stranger.publicKey, 1);
    assert.ok(failedWith(await env.send("set_config by non-admin", [V.setConfigIx(PROGRAM_ID, stranger.publicKey, { ...CONFIG, paused: true })], [stranger]), E.Unauthorized));
    await env.mustSend("admin pauses", [V.setConfigIx(PROGRAM_ID, env.admin.publicKey, { ...CONFIG, paused: true })], [env.admin]);
    assert.ok(failedWith(await env.send("open while paused", [await V.openIx(env.chain, c.a, DEPOSIT, ADVANCE)], [c.user]), E.Paused));
    await env.mustSend("unwind(exit) while paused", [await V.unwindIx(env.chain, a.a, a.user.publicKey, "exit")], [a.user]);
    await env.mustSend("exit while paused", [V.exitIx(a.a)], [a.user]);
    await env.growRate(300n);
    await unwindAndSettle(env, b, await settleKeeper(env));
    assert.equal((await V.vaultState(env.chain, a.a))!.status, V.ST.IDLE);
    assert.equal((await V.vaultState(env.chain, b.a))!.status, V.ST.IDLE);
    await env.mustSend("admin unpauses", [V.setConfigIx(PROGRAM_ID, env.admin.publicKey, { ...CONFIG, paused: false })], [env.admin]);
    await openAndFund(env, c, ADVANCE);
    log("paused: open refused, non-admin config refused, exit + settle worked; unpaused: open works");
  } finally { env.close(); }
});

test("11. binding exit quote: if the SOL price moves against the user (simulated: oracle mark +3% in test env), unwind and exit refuse to go below the confirmed minimum and nothing changes", async () => {
  const env = await makeEnv();
  try {
    const u = await newUser(env, DEPOSIT);
    await openAndFund(env, u, ADVANCE);
    await losingRoundTrip(env, u, "1"); // USDC alone no longer covers the debt, so the split depends on the price
    const q = await V.exitQuote(env.chain, u.a, u.user);
    const minBack = q.jitosolToUser; // the user confirms exactly this quote
    const snapshot = async () => JSON.stringify({ v: await V.vaultState(env.chain, u.a), c: await V.collateralOf(env.chain, u.a), e: await bal(env, u.a.escrow), uj: await bal(env, u.a.userJito), uu: await bal(env, u.a.userUsdc) }, (_k, x) => (typeof x === "bigint" ? String(x) : x));

    const quotedTicks = env.markTicks();
    env.moveMark(1.03); // SOL up 3%: the USDC buys back less SOL, so more JitoSOL would go to the pool
    const q2 = await V.exitQuote(env.chain, u.a, u.user);
    assert.ok(q2.jitosolToUser < minBack, "the move is against the user");
    const before = await snapshot();
    const r1 = await env.send("unwind(exit) below minimum", [await V.unwindIx(env.chain, u.a, u.user.publicKey, "exit", minBack)], [u.user]);
    assert.ok(failedWith(r1, E.BelowMinimum), r1.err);
    assert.equal(await snapshot(), before, "unwind refused: nothing changed (still in Phoenix, delegate intact)");

    // Even if unwound at a good price, the payout re-checks the minimum.
    env.setMarkTicks(quotedTicks);
    await env.mustSend("unwind(exit) at the quoted price", [await V.unwindIx(env.chain, u.a, u.user.publicKey, "exit", minBack)], [u.user]);
    env.moveMark(1.03);
    const before2 = await snapshot();
    const r2 = await env.send("exit below minimum", [V.exitIx(u.a, minBack)], [u.user]);
    assert.ok(failedWith(r2, E.BelowMinimum), r2.err);
    assert.equal(await snapshot(), before2, "exit refused: nothing changed");

    env.setMarkTicks(quotedTicks); // price back: the confirmed minimum is met
    const uj0 = await bal(env, u.a.userJito);
    await env.mustSend("exit at the quoted price", [V.exitIx(u.a, minBack)], [u.user]);
    assert.ok((await bal(env, u.a.userJito)) - uj0 >= minBack, "received at least the confirmed minimum");
    log(`confirmed min ${sol(minBack)} JitoSOL; after +3%: quote ${sol(q2.jitosolToUser)} -> unwind and exit refused, state unchanged; back at the quoted price: exit paid >= min`);
  } finally { env.close(); }
});

test("12. the delegate can move collateral from the isolated subaccount to the parent (both owned by the vault's PDA) but still can't withdraw it; withdraw_profit can't pay out the advance; exit and settle count both accounts (simulated time: stake pool +3% in test env)", async () => {
  const env = await makeEnv();
  try {
    type U = Awaited<ReturnType<typeof newUser>>;
    const px = V.phoenix(env.chain);
    const asDelegate = (u: U, ixs: TransactionInstruction[]) => ixs.filter((ix) => ix.programId.equals(V.PHOENIX)).map((ix) => new TransactionInstruction({
      programId: ix.programId, data: ix.data, keys: ix.keys.map((k) => k.pubkey.equals(u.a.authority) && k.isSigner ? { pubkey: u.user.publicKey, isSigner: true, isWritable: k.isWritable } : k) }));
    const toParent = async (u: U) => {
      const c0 = await V.collateralOf(env.chain, u.a);
      const ixs = asDelegate(u, V.flatIxs(await px.ixs.buildTransferCollateralChildToParent({ authority: u.a.authority.toBase58() as any, traderPdaIndex: 0, childSubaccountIndex: 1, srcSubaccountIndex: 1, dstSubaccountIndex: 0 })).map(V.toWeb3));
      await env.mustSend("delegate: isolated -> parent", ixs, [u.user]);
      const c1 = await V.collateralOf(env.chain, u.a);
      assert.equal(c1.c1, 0n, "isolated subaccount emptied");
      assert.equal(c1.c0, c0.c0 + c0.c1, "parent holds it all");
      assert.equal(c1.total, c0.total, "total unchanged");
      assert.ok(c1.delegate.equals(u.user.publicKey), "delegate unchanged");
      return c1;
    };

    // A: profit, delegate moves everything to the parent, then tries to take it out.
    const u = await newUser(env, DEPOSIT);
    await openAndFund(env, u, ADVANCE);
    await profitableRoundTrip(env, u, "1", 1.02);
    const moved = await toParent(u);
    const profit = moved.total - ADVANCE;
    assert.ok(profit > 0n, "profitable");
    log(`delegate moved collateral isolated -> parent: sub0 $${usd(moved.c0)}, sub1 $${usd(moved.c1)} (total $${usd(moved.total)})`);

    for (const sub of [0, 1]) {
      const wd = asDelegate(u, V.flatIxs(await px.ixs.buildWithdrawIxs({ authority: u.a.authority.toBase58(), traderPdaIndex: 0, traderSubaccountIndex: sub, amount: 1_000_000n })).map(V.toWeb3));
      assert.ok(!(await env.send(`delegate withdraw sub${sub} after the move`, wd, [u.user])).ok, `withdraw sub${sub} rejected`);
    }
    assert.equal((await V.collateralOf(env.chain, u.a)).total, moved.total, "nothing left Phoenix");

    // withdraw_profit asking for the profit + $1 (would leave $1 less than the advance): refused, nothing moves.
    const greedy = await env.send("withdraw_profit: profit + $1", [await V.withdrawProfitIx(env.chain, u.a, profit + 1_000_000n, ADVANCE - 1_000_000n)], [u.user]);
    assert.ok(failedWith(greedy, 6010), greedy.err);
    assert.equal((await V.collateralOf(env.chain, u.a)).total, moved.total);
    const usdc0 = await bal(env, u.a.userUsdc);
    await env.mustSend("withdraw_profit: exactly the profit", [await V.withdrawProfitIx(env.chain, u.a, profit, ADVANCE)], [u.user]);
    assert.equal((await bal(env, u.a.userUsdc)) - usdc0, profit);
    const afterW = await V.collateralOf(env.chain, u.a);
    assert.equal(afterW.total, ADVANCE, "the advance stays in Phoenix");
    log(`delegate withdraw from sub0 and sub1 rejected; withdraw_profit of profit + $1 refused (post-check, total would fall below the advance); exact profit $${usd(profit)} paid, $${usd(afterW.total)} stays`);

    // Can the delegate move it back (parent -> isolated)?
    await toParent(u);
    const back = asDelegate(u, V.flatIxs(await px.ixs.buildTransferCollateral({ authority: u.a.authority.toBase58() as any, traderPdaIndex: 0, srcSubaccountIndex: 0, dstSubaccountIndex: 1, amount: 10_000_000n })).map(V.toWeb3));
    const rb = await env.send("delegate: parent -> isolated", back, [u.user]);
    const cb = await V.collateralOf(env.chain, u.a);
    assert.equal(cb.total, ADVANCE, "total unchanged either way");
    if (rb.ok) { assert.equal(cb.c1, 10_000_000n); log(`delegate moved $10 back parent -> isolated: sub0 $${usd(cb.c0)}, sub1 $${usd(cb.c1)}`); }
    else log(`delegate could NOT move parent -> isolated: ${(rb.logs.find((l) => /rror|uthority|failed/.test(l)) ?? rb.err ?? "").slice(0, 140)}`);

    // Exit with collateral in the parent: the quote counts both accounts; exit pays the quote; all USDC accounted for.
    if (cb.c1 > 0n) await toParent(u);
    const q = await V.exitQuote(env.chain, u.a, u.user);
    assert.equal(q.usdc, ADVANCE, "exit quote counts the parent's collateral");
    const pool = V.addresses(PROGRAM_ID, env.admin.publicKey);
    const pu0 = await bal(env, pool.poolUsdc), uu0 = await bal(env, u.a.userUsdc), uj0 = await bal(env, u.a.userJito);
    await env.mustSend("unwind(exit)", [await V.unwindIx(env.chain, u.a, u.user.publicKey, "exit", q.jitosolToUser)], [u.user]);
    await env.mustSend("exit", [V.exitIx(u.a, q.jitosolToUser)], [u.user]);
    const toPool = (await bal(env, pool.poolUsdc)) - pu0, toUser = (await bal(env, u.a.userUsdc)) - uu0;
    assert.equal(toPool + toUser, ADVANCE, "all USDC from both accounts paid out");
    assert.equal(toPool, q.usdcToPool);
    assert.ok((await bal(env, u.a.userJito)) - uj0 >= q.jitosolToUser);
    log(`exit with collateral in the parent: quote counted $${usd(q.usdc)}; pool got $${usd(toPool)}, user $${usd(toUser)}; JitoSOL back >= quote ${sol(q.jitosolToUser)}`);

    // B: settle with collateral in the parent.
    const b = await newUser(env, DEPOSIT);
    await openAndFund(env, b, ADVANCE);
    const mb = await toParent(b);
    await env.growRate(300n);
    const r = await env.stakeRate();
    const v = (await V.vaultState(env.chain, b.a))!;
    const bu0 = await bal(env, b.a.userUsdc), bj0 = await bal(env, b.a.userJito);
    await unwindAndSettle(env, b, await settleKeeper(env));
    assert.equal((await bal(env, b.a.userUsdc)) - bu0, mb.total, "settle returns the parent's collateral to the user");
    assert.ok(value((await bal(env, b.a.userJito)) - bj0, r) >= v.depositValue, "user's JitoSOL worth >= deposit");
    log(`settle with collateral in the parent: user got $${usd(mb.total)} USDC and JitoSOL worth >= the deposit value`);
  } finally { env.close(); }
});
