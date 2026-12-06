import { fileURLToPath } from "node:url";
// Test environment: LiteSVM loaded with the real Phoenix, Ember and Jito stake pool programs and the
// accounts they need, cloned from a mainnet fork (fixtures/mainnet-accounts.json.gz, see scripts/dump-fixtures.ts).
// Everything here is test-only: token balances, the forged onboarding permission and the stake pool rate are
// written directly into the LiteSVM state.
import { Keypair, PublicKey } from "@solana/web3.js";
import { address, lamports } from "@solana/kit";
import { Clock, LiteSVM } from "litesvm";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { Side, fetchGlobalConfiguration } from "@ellipsis-labs/rise";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { SvmChain } from "../chain.ts";
import * as V from "../client.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const FIXTURES = JSON.parse(gunzipSync(readFileSync(`${here}../fixtures/mainnet-accounts.json.gz`)).toString());
const VAULT_SO = readFileSync(`${here}../../target/deploy/advance_vault.so`);
export const PROGRAM_ID = new PublicKey("5ACzNshMjY5EAUC66kmAjtUuKgbh8rAs8vmk3neYmASq");
const REAL_ONBOARDER_PERMISSION = "6UCimUpRW2CGh3ESJm3S59c4WcCaVLYcpPPbbrfX2nzr";
export const CONFIG = { apyBps: 480, feeBps: 300, capBps: 8000, maxAgeMs: 60_000 };

export type Env = Awaited<ReturnType<typeof makeEnv>>;

function packToken(mint: PublicKey, owner: PublicKey, amount: bigint) {
  const d = Buffer.alloc(165);
  mint.toBuffer().copy(d, 0); owner.toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1; // initialized
  return d;
}

export async function makeEnv() {
  const svm = new LiteSVM();
  const set = (pk: PublicKey | string, data: Buffer, owner: PublicKey | string, lam?: number) =>
    svm.setAccount({ address: address(String(pk)), data: new Uint8Array(data), executable: false, lamports: lamports(BigInt(lam ?? Number(svm.minimumBalanceForRentExemption(BigInt(data.length))))), programAddress: address(String(owner)), space: BigInt(data.length) } as any);

  for (const a of FIXTURES.accounts) {
    if (a.elf) svm.addProgram(address(a.pubkey), new Uint8Array(Buffer.from(a.elf, "base64")));
    else set(a.pubkey, Buffer.from(a.data, "base64"), a.owner, a.lamports);
  }
  svm.addProgram(address(PROGRAM_ID.toBase58()), new Uint8Array(VAULT_SO));
  // Phoenix refuses to act unless the cluster's LastRestartSlot sysvar matches the restart it acknowledged.
  const gcRaw = FIXTURES.accounts.find((x: any) => x.pubkey === "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ");
  const gc: any = await fetchGlobalConfiguration({ client: { fetchAccount: async () => ({ data: new Uint8Array(Buffer.from(gcRaw.data, "base64")) }) } as any, address: address(gcRaw.pubkey) });
  svm.setLastRestartSlot(BigInt(gc.acknowledgedRestartSlot));
  // Clock: the fixture's slot and wall time, so the cloned oracle is fresh (Phoenix and the vault check it).
  const pam = Buffer.from(FIXTURES.accounts.find((x: any) => x.pubkey === V.ORACLE.toBase58()).data, "base64");
  let oracleMs = 0n; for (let i = 0; i < 5; i++) { const t = pam.readBigUInt64LE(912 + 8 * i); if (t > oracleMs) oracleMs = t; }
  const slot = BigInt(FIXTURES.clock.slot);
  const baseTs = oracleMs / 1000n + 2n;
  const setTime = (unixTs: bigint) => svm.setClock(new Clock(slot, unixTs - 3600n, slot / 432_000n, slot / 432_000n + 1n, unixTs));
  setTime(baseTs);

  const chain = new SvmChain(svm);
  chain.quiet = !process.env.VERBOSE;
  await chain.startShim();

  const fund = (pk: PublicKey, sol = 10) => svm.airdrop(address(pk.toBase58()), lamports(BigInt(sol * 1e9)));
  const setToken = (mint: PublicKey, owner: PublicKey, amount: bigint) => { const ata = getAssociatedTokenAddressSync(mint, owner, true); set(ata, packToken(mint, owner, amount), V.TOKEN); return ata; };
  const setTokenAt = (ata: PublicKey, mint: PublicKey, owner: PublicKey, amount: bigint) => set(ata, packToken(mint, owner, amount), V.TOKEN);

  // Vault program as deployed: upgrade authority = admin (program data account written directly).
  const admin = Keypair.generate(); fund(admin.publicKey, 100);
  const adminA = V.addresses(PROGRAM_ID, admin.publicKey);
  const pd = Buffer.alloc(45); pd.writeUInt32LE(3, 0); pd[12] = 1; admin.publicKey.toBuffer().copy(pd, 13);
  set(adminA.programData, pd, V.BPF_UPGRADEABLE);
  const send = async (label: string, ixs: any[], signers: Keypair[]) => chain.send(label, ixs, signers);
  const mustSend = async (label: string, ixs: any[], signers: Keypair[]) => { const r = await send(label, ixs, signers); if (!r.ok) throw new Error(`${label} failed: ${r.err}\n${r.logs.slice(-6).join("\n")}`); return r; };
  await mustSend("init_config", [V.initConfigIx(PROGRAM_ID, admin.publicKey, CONFIG)], [admin]);
  // Advance pool: 100,000 test USDC.
  setTokenAt(adminA.poolUsdc, V.USDC, adminA.pool, 100_000_000_000n);
  setTokenAt(adminA.poolJito, V.JITOSOL, adminA.pool, 0n);

  // FORK/TEST-ONLY onboarding: copy Phoenix's onboarder permission record to our own onboarder key.
  const onboarder = Keypair.generate(); fund(onboarder.publicKey);
  {
    const real = Buffer.from(FIXTURES.accounts.find((x: any) => x.pubkey === REAL_ONBOARDER_PERMISSION).data, "base64");
    const [perm, bump] = PublicKey.findProgramAddressSync([Buffer.from("permission"), V.RISK_AUTHORITY.toBuffer(), onboarder.publicKey.toBuffer()], V.PHOENIX);
    onboarder.publicKey.toBuffer().copy(real, 40); real[72] = bump;
    set(perm, real, V.PHOENIX);
  }

  // Stake pool rate control (test env only): "time passes" = staking rewards raise total_lamports.
  const stakeRate = async () => V.stakeRate(chain);
  const setStakeTotal = (total: bigint) => {
    const a = svm.getAccount(address(V.STAKE_POOL.toBase58())) as any;
    const d = Buffer.from(a.data); d.writeBigUInt64LE(total, 258);
    set(V.STAKE_POOL, d, V.STAKE_POOL_PROGRAM, Number(a.lamports));
  };
  /** Simulate staking rewards: grow the pool's SOL-per-JitoSOL rate by `bps` basis points. */
  const growRate = async (bps: bigint) => { const { tl } = await stakeRate(); setStakeTotal(tl + (tl * bps) / 10_000n); };

  /** Simulate a SOL price move (test env only): scale the cloned oracle's SOL mark price. */
  const markTicks = () => Buffer.from((svm.getAccount(address(V.ORACLE.toBase58())) as any).data).readBigUInt64LE(88);
  const setMarkTicks = (ticks: bigint) => {
    const a = svm.getAccount(address(V.ORACLE.toBase58())) as any;
    const d = Buffer.from(a.data);
    d.writeBigUInt64LE(ticks, 88);
    set(V.ORACLE, d, V.PHOENIX, Number(a.lamports));
  };
  const moveMark = (factor: number) => setMarkTicks(BigInt(Math.round(Number(markTicks()) * factor)));

  const env = { svm, chain, admin, onboarder, fund, setToken, setTokenAt, send, mustSend, setTime, baseTs, stakeRate, setStakeTotal, growRate, moveMark, markTicks, setMarkTicks, slot,
    close: () => chain.stopShim() };
  return env;
}

// ------------------------------------------------------------------ users and the advance flow
export async function newUser(env: Env, jitosol = 20_000_000_000n) {
  const user = Keypair.generate();
  env.fund(user.publicKey, 1);
  const a = V.addresses(PROGRAM_ID, user.publicKey);
  env.setToken(V.JITOSOL, user.publicKey, jitosol);
  await env.mustSend("prepare", V.prepareIxs(a), [user]);
  return { user, a };
}
export async function openAndFund(env: Env, u: { user: Keypair; a: V.Addrs }, advance: bigint, jitosol = 20_000_000_000n) {
  await env.mustSend("open", [await V.openIx(env.chain, u.a, jitosol, advance)], [u.user]);
  if (!(await V.isOnboarded(env.chain, u.a))) await env.mustSend("onboard (test-only onboarder)", await V.onboardIx(env.chain, u.a, env.onboarder.publicKey), [env.onboarder]);
  await env.mustSend("fund", [await V.fundIx(env.chain, u.a, advance)], [u.user]);
}
export async function trade(env: Env, u: { user: Keypair; a: V.Addrs }, side: "buy" | "sell", sol: string) {
  return env.send(`delegate_${side}_${sol}`, await V.delegateMarketOrderIxs(env.chain, u.a, side, sol), [u.user]);
}
/** Close whatever position the isolated subaccount holds. */
export async function flatten(env: Env, u: { user: Keypair; a: V.Addrs }) {
  const { baseLots } = await V.collateralOf(env.chain, u.a);
  if (baseLots === 0n) return;
  const size = (Number(baseLots < 0n ? -baseLots : baseLots) / 100).toFixed(2);
  const r = await trade(env, u, baseLots > 0n ? "sell" : "buy", size);
  if (!r.ok) throw new Error(`flatten failed: ${r.logs.slice(-4).join(" | ")}`);
}
export async function unwindAndSettle(env: Env, u: { user: Keypair; a: V.Addrs }, keeper: Keypair) {
  await env.mustSend("unwind(settle) by keeper", [await V.unwindIx(env.chain, u.a, keeper.publicKey, "settle")], [keeper]);
  await env.mustSend("settle by keeper", [V.settleIx(u.a, keeper.publicKey)], [keeper]);
}

// ------------------------------------------------------------------ test market maker (real Phoenix orders)
export async function marketMaker(env: Env) {
  const mm = Keypair.generate(); env.fund(mm.publicKey, 10);
  const M = mm.publicKey.toBase58() as any;
  const px = V.phoenix(env.chain);
  const w3 = async (p: any) => V.flatIxs(await p).map(V.toWeb3);
  const usdcAta = V.addresses(PROGRAM_ID, mm.publicKey).userUsdc;
  env.setTokenAt(usdcAta, V.USDC, mm.publicKey, 1_000_000_000_000n);
  await env.mustSend("mm_register", await w3(px.ixs.buildRegisterTrader({ authority: M, payer: M, traderPdaIndex: 0, traderSubaccountIndex: 0, maxPositions: 128 })), [mm]);
  await env.mustSend("mm_onboard", await w3(px.ixs.buildOnboardTraderDelegated({ authority: env.onboarder.publicKey.toBase58(), traderAuthority: M, permissionAccount: PublicKey.findProgramAddressSync([Buffer.from("permission"), V.RISK_AUTHORITY.toBuffer(), env.onboarder.publicKey.toBuffer()], V.PHOENIX)[0].toBase58(), traderPdaIndex: 0, traderSubaccountIndex: 0 })), [env.onboarder]);
  await env.mustSend("mm_deposit", await w3(px.ixs.buildDepositIxs({ authority: M, traderPdaIndex: 0, traderSubaccountIndex: 0, amount: 100_000_000_000n })), [mm]);
  const quote = async (side: "bid" | "ask", priceUsd: number, sol: string) => {
    const packet = await px.orderPackets.buildLimitOrderPacket({ symbol: "SOL", side: side === "bid" ? Side.Bid : Side.Ask, priceUsd: priceUsd.toFixed(2), baseUnits: sol });
    return env.mustSend(`mm_${side}_${sol}@${priceUsd.toFixed(2)}`, await w3(px.ixs.buildPlaceLimitOrder({ authority: M, symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 })), [mm]);
  };
  return { mm, quote };
}
/** SOL mark price in USD from the cloned oracle. */
export async function markUsd(env: Env) {
  const d = (await env.chain.getAccount(V.ORACLE))!.data;
  return Number(d.readBigUInt64LE(88)) * Number(d.readBigUInt64LE(1000)) * 100 / 1e6;
}
export const usd = (micro: bigint) => Number(micro) / 1e6;
export const sol = (lamports: bigint) => Number(lamports) / 1e9;
