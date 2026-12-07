// Settlement check on a PRIVATE fork you run yourself (never the shared demo fork: it rewrites the stake pool account).
// Fresh wallet: deposit 76 JitoSOL + open $150, onboard (fork-only stand-in), fund, long 2 SOL, close. Then simulate
// reward growth ONLY by raising the Jito stake pool's total_lamports (the rate the vault reads): settle is refused one
// lamport before the target, then settles at about 7 months of 4.8% growth. No time skip; Phoenix, the oracle and the
// vault are not touched. Prints one JSON report.
// Needs a fork with the setup from docs/RUNNING.md (Phoenix, the vault, its pool, an oracle sidecar and a market maker).
// Stop the sidecar before the settle step if you can: it may copy the pool account from mainnet at an epoch change.
// Environment:
//   FORK_RPC_URL       the private fork's RPC URL (required; no default)
//   FORK_WS_URL        its WebSocket URL (required)
//   ONBOARDER_KEYPAIR  path to the fork onboarder's keypair file (fork-only stand-in for Phoenix's onboarding; required)
//   VAULT_PROGRAM_ID   optional; defaults to the vault program ID in the README
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import { RpcChain } from "../rpc-chain.ts";
import * as V from "../client.ts";

const need = (k: string) => { const v = process.env[k]; if (!v) { console.error(`${k} is required`); process.exit(2); } return v; };
const RPC = need("FORK_RPC_URL"), WS = need("FORK_WS_URL"), ONBOARDER = need("ONBOARDER_KEYPAIR");
if (/trest-api\./.test(RPC)) { console.error("refusing to run against the shared demo fork"); process.exit(2); }
const programId = new PublicKey(process.env.VAULT_PROGRAM_ID ?? "5ACzNshMjY5EAUC66kmAjtUuKgbh8rAs8vmk3neYmASq");
const chain = new RpcChain(RPC, false, WS); chain.quiet = true;
const rpc = async (method: string, params: unknown[]) => { const r = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json() as any; if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`); return r.result; };
const rows: any[] = [];
const rec = (step: string, r: V.TxResult, expect: "ok" | "reject", note = "") => {
  const why = r.ok ? undefined : (r.logs.find((l) => /Error|error|failed|not met/.test(l)) ?? r.err ?? "").slice(0, 200);
  rows.push({ step, expect, result: r.ok ? "ok" : "rejected", pass: expect === "ok" ? r.ok : !r.ok, sig: r.sig, error: why, note: note || undefined });
  console.error(`${(expect === "ok") === r.ok ? "PASS" : "FAIL"} ${step}: ${r.sig ?? why}`);
  return r;
};
const done = (code = 0): never => { console.log(JSON.stringify({ programId: programId.toBase58(), rows }, null, 2)); process.exit(code); };
const sol = (l: bigint) => (Number(l) / 1e9).toFixed(9);

// ---- trade phase
const user = Keypair.generate(), a = V.addresses(programId, user.publicKey);
const must = async (step: string, ixs: any[], signers: Keypair[] = [user]) => { const r = rec(step, await chain.send(step, ixs, signers), "ok"); if (!r.ok) done(1); return r; };
await rpc("surfnet_setAccount", [user.publicKey.toBase58(), { lamports: 500_000_000 }]);
await rpc("surfnet_setTokenAccount", [user.publicKey.toBase58(), V.JITOSOL.toBase58(), { amount: 80_000_000_000 }]);
rows.push({ step: "provision (fork cheatcode, same amounts as the gateway)", result: "ok", note: "0.5 SOL, 80 JitoSOL" });
await must("prepare accounts", V.prepareIxs(a));
await must("deposit 76 JitoSOL + open $150 advance (vault open)", [await V.openIx(chain, a, 76_000_000_000n, 150_000_000n)]);
const onboarder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(ONBOARDER, "utf8"))));
await must("onboard (fork-only stand-in)", await V.onboardIx(chain, a, onboarder.publicKey), [onboarder]);
await must("fund the advance (vault fund)", [await V.fundIx(chain, a, 150_000_000n)]);
const c = await V.collateralOf(chain, a);
rows[rows.length - 1].note = `isolated delegate = user: ${c.delegate.equals(user.publicKey)}; collateral $${Number(c.total) / 1e6}`;
const od = (await chain.getAccount(V.ORACLE))!.data;
const mark = Number(od.readBigUInt64LE(88) * od.readBigUInt64LE(1000) * 100n) / 1e6;
await must("long 2 SOL (Phoenix, user as delegate)", await V.delegateMarketOrderIxs(chain, a, "buy", "2", mark * 1.01));
await must("close long 2 SOL (Phoenix)", await V.delegateMarketOrderIxs(chain, a, "sell", "2", mark * 0.99));

// ---- settle phase: simulated reward growth on the stake pool's total_lamports only
const keeper = Keypair.generate();
await rpc("surfnet_setAccount", [keeper.publicKey.toBase58(), { lamports: 100_000_000 }]);
const v = (await V.vaultState(chain, a))!;
const poolAcc = (await chain.getAccount(V.STAKE_POOL))!;
const tl0 = poolAcc.data.readBigUInt64LE(258), s = poolAcc.data.readBigUInt64LE(266);
const ceil = (x: bigint, y: bigint) => (x + y - 1n) / y;
const settles = (tl: bigint) => { const p = ceil(v.target * s, tl); if (p > v.jitosol) return false; return ((v.jitosol - p) * tl) / s >= v.depositValue; }; // settle_split, lib.rs:353-359
let lo = tl0, hi = tl0 * 2n; while (hi - lo > 1n) { const m = (lo + hi) / 2n; if (settles(m)) hi = m; else lo = m; }
const tlStar = hi; // smallest total_lamports at which settlement passes
const tl7 = BigInt(Math.round(Number(tl0) * Math.pow(1.048, 7 / 12)));
const setTl = async (tl: bigint) => {
  const d = Buffer.from(poolAcc.data); d.writeBigUInt64LE(tl, 258);
  await rpc("surfnet_setAccount", [V.STAKE_POOL.toBase58(), { lamports: poolAcc.lamports, owner: new PublicKey(poolAcc.owner).toBase58(), executable: false, data: d.toString("hex") }]);
  const back = (await chain.getAccount(V.STAKE_POOL))!.data;
  if (back.readBigUInt64LE(258) !== tl || !back.subarray(0, 258).equals(poolAcc.data.subarray(0, 258)) || !back.subarray(266).equals(poolAcc.data.subarray(266))) throw new Error("pool write changed more than total_lamports");
};
const rate = (tl: bigint) => (Number(tl) / Number(s)).toFixed(9);
rows.push({ step: "stake pool before", result: "ok", note: `total_lamports ${tl0}, supply ${s}, rate ${rate(tl0)}; escrow ${sol(v.jitosol)} JitoSOL; deposit value ${sol(v.depositValue)} SOL; target ${sol(v.target)} SOL; threshold ${tlStar} (rate ${rate(tlStar)}); 7 months at 4.8%: ${tl7} (rate ${rate(tl7)}, +${((Number(tl7) / Number(tl0) - 1) * 100).toFixed(3)}%)` });
if (tl7 < tlStar) { rows.push({ step: "7-month rate is below the threshold", result: "stop" }); done(1); }

await setTl(tlStar - 1n);
rec("REJECT: unwind(settle) one lamport of pool growth before the target", await chain.send("unwind settle early", [await V.unwindIx(chain, a, keeper.publicKey, "settle")], [keeper]), "reject", `total_lamports ${tlStar - 1n}`);
await setTl(tl7);
const poolJ0 = await V.balanceOf(chain, a.poolJito), userJ0 = await V.balanceOf(chain, a.userJito), userU0 = await V.balanceOf(chain, a.userUsdc);
await must("unwind(settle) by a keeper (vault unwind mode 1)", [await V.unwindIx(chain, a, keeper.publicKey, "settle")], [keeper]);
await must("settle by a keeper (vault settle)", [V.settleIx(a, keeper.publicKey)], [keeper]);
const toPool = (await V.balanceOf(chain, a.poolJito)) - poolJ0, toUser = (await V.balanceOf(chain, a.userJito)) - userJ0, usdcUser = (await V.balanceOf(chain, a.userUsdc)) - userU0;
const poolVal = (toPool * tl7) / s, userVal = (toUser * tl7) / s;
rows[rows.length - 1].note = `pool got ${sol(toPool)} JitoSOL = ${sol(poolVal)} SOL (target ${sol(v.target)}: ${poolVal >= v.target}); user got ${sol(toUser)} JitoSOL = ${sol(userVal)} SOL (deposit value ${sol(v.depositValue)}: ${userVal >= v.depositValue}) + $${Number(usdcUser) / 1e6} USDC; sum ${sol(toPool + toUser)} = escrow ${sol(v.jitosol)}; vault status ${(await V.vaultState(chain, a))!.status}`;
done(0);
