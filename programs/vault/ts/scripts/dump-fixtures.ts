// Build offline test fixtures from the live fork (server-side, localhost RPC, cheatcodes allowed):
// run the full vault flow once (open, fund, trade, unwind, exit) plus one market-maker limit order,
// collect every account those transactions touched, and save the shared ones (Phoenix, Ember, Jito,
// mints, oracle, programs incl. their ELF) to fixtures/mainnet-accounts.json.gz.
// Usage: tsx scripts/dump-fixtures.ts
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { Side } from "@ellipsis-labs/rise";
import { gzipSync } from "node:zlib";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { RpcChain } from "../chain.ts";
import * as V from "../client.ts";

const STATE = process.env.STATE_DIR ?? "/var/lib/solana-hack";
const RPC = `http://127.0.0.1:${process.env.FORK_PORT ?? 8899}`;
const programId = new PublicKey(process.env.VAULT_PROGRAM_ID!);
const chain = new RpcChain(RPC);
const cheat = async (method: string, params: unknown[]) => {
  const r: any = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
};
const onboarder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(`${STATE}/keys/fork-onboarder.json`, "utf8"))));
const sigs: string[] = [];
const run = async (label: string, ixs: any[], signers: Keypair[]) => { const r = await chain.send(label, ixs, signers); if (!r.ok) throw new Error(label); sigs.push(r.sig!); return r; };

// 1. Vault flow with a throwaway user.
const user = Keypair.generate();
const a = V.addresses(programId, user.publicKey);
await cheat("surfnet_setAccount", [user.publicKey.toBase58(), { lamports: 1_000_000_000 }]);
await cheat("surfnet_setTokenAccount", [user.publicKey.toBase58(), V.JITOSOL.toBase58(), { amount: 20_000_000_000 }]);
await run("prepare", V.prepareIxs(a), [user]);
await run("open", [await V.openIx(chain, a, 20_000_000_000n, 30_000_000n)], [user]);
await run("onboard", await V.onboardIx(chain, a, onboarder.publicKey), [onboarder]);
await run("fund", [await V.fundIx(chain, a, 30_000_000n)], [user]);
await run("buy", await V.delegateMarketOrderIxs(chain, a, "buy", "0.1"), [user]);
await run("sell", await V.delegateMarketOrderIxs(chain, a, "sell", "0.1"), [user]);
console.log("quote before exit", JSON.stringify(Object.fromEntries(Object.entries(await V.exitQuote(chain, a, user)).map(([k, v]) => [k, String(v)]))));
await run("unwind_exit", [await V.unwindIx(chain, a, user.publicKey, "exit")], [user]);
await run("exit", [V.exitIx(a)], [user]);
console.log("after exit: user USDC", await V.balanceOf(chain, a.userUsdc), "JitoSOL", await V.balanceOf(chain, a.userJito), "vault", JSON.stringify((await V.vaultState(chain, a))!.status));

// 2. A market maker's small limit order (fills immediately, rests nothing) for the limit-order accounts.
const mm = Keypair.generate();
const M = mm.publicKey.toBase58() as any;
await cheat("surfnet_setAccount", [M, { lamports: 1_000_000_000 }]);
await cheat("surfnet_setTokenAccount", [M, V.USDC.toBase58(), { amount: 100_000_000 }]);
const px = V.phoenix(chain);
const w3 = async (p: any) => V.flatIxs(await p).map(V.toWeb3);
await run("mm_register", await w3(px.ixs.buildRegisterTrader({ authority: M, payer: M, traderPdaIndex: 0, traderSubaccountIndex: 0, maxPositions: 128 })), [mm]);
await run("mm_onboard", await w3(px.ixs.buildOnboardTraderDelegated({ authority: onboarder.publicKey.toBase58(), traderAuthority: M, permissionAccount: PublicKey.findProgramAddressSync([Buffer.from("permission"), V.RISK_AUTHORITY.toBuffer(), onboarder.publicKey.toBuffer()], V.PHOENIX)[0].toBase58(), traderPdaIndex: 0, traderSubaccountIndex: 0 })), [onboarder]);
await run("mm_deposit", await w3(px.ixs.buildDepositIxs({ authority: M, traderPdaIndex: 0, traderSubaccountIndex: 0, amount: 100_000_000n })), [mm]);
const packet = await px.orderPackets.buildLimitOrderPacket({ symbol: "SOL", side: Side.Bid, priceUsd: "1000", baseUnits: "0.01" });
await run("mm_limit_buy_crossing", await w3(px.ixs.buildPlaceLimitOrder({ authority: M, symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 })), [mm]);
const close = await px.orderPackets.buildMarketOrderPacket({ symbol: "SOL", side: Side.Ask, baseUnits: "0.01" });
await run("mm_close", await w3(px.ixs.buildPlaceMarketOrder({ authority: M, symbol: "SOL", orderPacket: close, traderPdaIndex: 0, traderSubaccountIndex: 0 })), [mm]);

// 3. Collect accounts.
const keys = new Set<string>();
for (const sig of sigs) {
  const tx: any = await chain.conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  for (const k of tx.transaction.message.staticAccountKeys ?? tx.transaction.message.accountKeys) keys.add(k.toBase58());
}
[V.STAKE_POOL, V.ORACLE, V.USDC, V.PHUSD, V.JITOSOL, V.STAKE_POOL_PROGRAM, new PublicKey("6UCimUpRW2CGh3ESJm3S59c4WcCaVLYcpPPbbrfX2nzr")].forEach((k) => keys.add(k.toBase58()));
const mmA = V.traderAddress(mm.publicKey, 0);
const exclude = new Set([user.publicKey, mm.publicKey, onboarder.publicKey, a.vault, a.authority, a.pool, a.config, a.escrow, a.authUsdc, a.authPhusd, a.poolUsdc, a.poolJito, a.userUsdc, a.userJito, a.sub0, a.sub1, mmA, programId, a.programData,
  V.TOKEN, V.ATA_PROGRAM, SystemProgram.programId, new PublicKey("ComputeBudget111111111111111111111111111111")].map((k) => k.toBase58()));
const out: any[] = [];
const skipped: string[] = [];
for (const k of keys) {
  if (exclude.has(k) || k.startsWith("Sysvar")) continue;
  const info = await chain.conn.getAccountInfo(new PublicKey(k));
  if (!info) { skipped.push(k); continue; }
  // Skip accounts owned by a test wallet (its token accounts) and the forged permission PDA (tests forge their own).
  if (info.owner.equals(V.TOKEN) && info.data.length >= 64) { const owner = new PublicKey(info.data.subarray(32, 64)); if ([user.publicKey, mm.publicKey, a.authority, a.vault, a.pool].some((x) => x.equals(owner))) continue; }
  const entry: any = { pubkey: k, owner: info.owner.toBase58(), lamports: info.lamports, executable: info.executable, data: Buffer.from(info.data).toString("base64") };
  if (info.executable && info.owner.equals(V.BPF_UPGRADEABLE)) {
    const pd = new PublicKey(info.data.subarray(4, 36));
    const pdi = (await chain.conn.getAccountInfo(pd))!;
    entry.elf = Buffer.from(pdi.data.subarray(45)).toString("base64");
  }
  out.push(entry);
}
const clock = { slot: await chain.conn.getSlot(), unixTimestamp: Math.floor(Date.now() / 1000) };
mkdirSync("fixtures", { recursive: true });
const gz = gzipSync(Buffer.from(JSON.stringify({ dumpedAt: new Date().toISOString(), source: "mainnet fork (Surfpool, Helius upstream)", clock, accounts: out })));
writeFileSync("fixtures/mainnet-accounts.json.gz", gz);
console.log(`fixtures: ${out.length} accounts (${out.filter((x) => x.elf).length} programs), ${(gz.length / 1e6).toFixed(1)} MB gz; skipped missing: ${skipped.join(",") || "none"}`);
out.sort((x, y) => y.data.length - x.data.length).slice(0, 8).forEach((x) => console.log(`  ${x.pubkey} owner=${x.owner.slice(0, 6)} bytes=${Buffer.from(x.data, "base64").length}${x.elf ? " elf=" + Buffer.from(x.elf, "base64").length : ""}`));
