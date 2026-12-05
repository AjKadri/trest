// Vault client: PDAs, instruction builders and the Phoenix "inner instruction" encoding.
// Works against any Chain (live RPC or LiteSVM, see chain.ts). Phoenix instructions come from the Phoenix SDK.
import {
  PublicKey, TransactionInstruction, SystemProgram, Keypair,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} from "@solana/spl-token";
import { createPhoenixClient, MarginType, Side } from "@ellipsis-labs/rise";

export const PHOENIX = new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
export const EMBER = new PublicKey("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
export const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const PHUSD = new PublicKey("PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A");
export const JITOSOL = new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");
export const STAKE_POOL = new PublicKey("Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb");
export const STAKE_POOL_PROGRAM = new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");
export const ORACLE = new PublicKey("2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC");
export const RISK_AUTHORITY = new PublicKey("8wTcJdg4Xw3wnvmBu7Sokn3c2UnnHUhuB5g9sfeCMidR");
export const BPF_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

export const ST = { IDLE: 0, DEPOSITED: 1, ACTIVE: 2, UNWOUND_SETTLE: 3, UNWOUND_EXIT: 4 } as const;

export type Account = { data: Buffer; owner: PublicKey; lamports: number };
export type TxResult = { ok: boolean; sig: string | null; logs: string[]; err?: string; returnData?: Buffer };
export interface Chain {
  rpcUrl: string; // for the Phoenix SDK (a LiteSVM-backed shim in tests)
  getAccount(pk: PublicKey): Promise<Account | null>;
  send(label: string, ixs: TransactionInstruction[], signers: Keypair[]): Promise<TxResult>;
  simulate(ixs: TransactionInstruction[], payer: Keypair): Promise<TxResult>;
}

// ------------------------------------------------------------------ PDAs and addresses
const pda = (seeds: (Buffer | Uint8Array)[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];
export function traderAddress(authority: PublicKey, sub: number) {
  return pda([Buffer.from("trader"), authority.toBuffer(), Buffer.from([0]), Buffer.from([sub])], PHOENIX);
}
export function addresses(programId: PublicKey, user: PublicKey) {
  const vault = pda([Buffer.from("vault"), user.toBuffer()], programId);
  const authority = pda([Buffer.from("authority"), user.toBuffer()], programId);
  const pool = pda([Buffer.from("pool")], programId);
  const ata = (owner: PublicKey, mint: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true);
  return {
    programId, user, vault, authority, pool,
    config: pda([Buffer.from("config")], programId),
    programData: pda([programId.toBuffer()], BPF_UPGRADEABLE),
    escrow: ata(vault, JITOSOL),
    authUsdc: ata(authority, USDC), authPhusd: ata(authority, PHUSD),
    poolUsdc: ata(pool, USDC), poolJito: ata(pool, JITOSOL),
    userUsdc: ata(user, USDC), userJito: ata(user, JITOSOL),
    sub0: traderAddress(authority, 0), sub1: traderAddress(authority, 1),
  };
}
export type Addrs = ReturnType<typeof addresses>;

// ------------------------------------------------------------------ decoding
export const u64 = (b: Buffer, o: number) => b.readBigUInt64LE(o);
export function decodeVault(d: Buffer) {
  return {
    user: new PublicKey(d.subarray(8, 40)), status: d[40], jitosol: u64(d, 48), depositValue: u64(d, 56),
    advanceUsdc: u64(d, 64), price: u64(d, 72), target: u64(d, 80), openedAt: d.readBigInt64LE(88),
    usdcReleased: u64(d, 96), advances: u64(d, 104),
  };
}
export function decodeTrader(d: Buffer) {
  const len = Number(u64(d, 224));
  let base = 0n, vquote = 0n;
  for (let i = 0; i < len; i++) { const o = 240 + 40 * i; if ((u64(d, o) & 0xffffffffn) < 0xff000000n) { base += d.readBigInt64LE(o + 8); vquote += d.readBigInt64LE(o + 16); } }
  // baseLots: 1 lot = 0.01 SOL. virtualQuote: micro-USD; entry price = -virtualQuote / base, P&L = base * mark + virtualQuote.
  return { collateral: d.readBigInt64LE(88), flags: d.readUInt32LE(96), positionAuthority: new PublicKey(d.subarray(120, 152)), baseLots: base, virtualQuote: vquote };
}
export const tokenAmount = (d: Buffer) => u64(d, 64);
export async function balanceOf(chain: Chain, ata: PublicKey) { const a = await chain.getAccount(ata); return a ? tokenAmount(a.data) : 0n; }
export async function stakeRate(chain: Chain) { const d = (await chain.getAccount(STAKE_POOL))!.data; return { tl: u64(d, 258), supply: u64(d, 266) }; }
export function decodeExitSplit(b: Buffer) {
  const k = ["usdc", "usdcToPool", "usdcToUser", "jitosolToPool", "jitosolToUser", "debtLamports", "unpaidLamports", "growthLamports", "principalTakenLamports", "price"] as const;
  return Object.fromEntries(k.map((n, i) => [n, b.readBigUInt64LE(8 * i)])) as Record<(typeof k)[number], bigint>;
}

// ------------------------------------------------------------------ Phoenix SDK glue
export function flatIxs(x: any): any[] {
  if (Array.isArray(x)) return x.flatMap(flatIxs);
  if (x?.instructions && Array.isArray(x.instructions)) return x.instructions.flatMap(flatIxs);
  if (x?.ixs && Array.isArray(x.ixs)) return x.ixs.flatMap(flatIxs);
  return [x];
}
export function toWeb3(ix: any): TransactionInstruction {
  if (ix instanceof TransactionInstruction) return ix;
  const inner = ix?.programAddress ? ix : ix?.instruction ?? (typeof ix?.toInstruction === "function" ? ix.toInstruction() : ix);
  if (!inner?.programAddress) throw new Error(`cannot convert ix: keys=${Object.keys(ix ?? {}).join(",")}`);
  return new TransactionInstruction({
    programId: new PublicKey(inner.programAddress),
    keys: (inner.accounts ?? []).map((a: any) => ({ pubkey: new PublicKey(a.address), isSigner: a.role >= 2, isWritable: a.role === 1 || a.role === 3 })),
    data: Buffer.from(inner.data ?? []),
  });
}
const web3 = async (p: any) => flatIxs(await p).map(toWeb3);
const notAta = (ixs: TransactionInstruction[]) => ixs.filter((ix) => !ix.programId.equals(ATA_PROGRAM));

export function phoenix(chain: Chain) {
  return createPhoenixClient({ rpcUrl: chain.rpcUrl, ws: false, exchangeMetadata: { stream: false } } as any) as any;
}

// ------------------------------------------------------------------ inner instruction encoding
/** Encode inner instructions for the vault and return the extra ("rest") accounts they need. */
export function encodeInner(ixs: TransactionInstruction[], signers: PublicKey[] = []) {
  const order: PublicKey[] = [];
  const meta = new Map<string, { pubkey: PublicKey; isWritable: boolean; isSigner: boolean }>();
  const idx = (pk: PublicKey, w = false) => {
    const k = pk.toBase58();
    if (!meta.has(k)) { meta.set(k, { pubkey: pk, isWritable: false, isSigner: signers.some((s) => s.equals(pk)) }); order.push(pk); }
    if (w) meta.get(k)!.isWritable = true;
    return order.findIndex((p) => p.equals(pk));
  };
  const parts: Buffer[] = [Buffer.from([ixs.length])];
  for (const ix of ixs) {
    const head = [idx(ix.programId), ix.keys.length];
    for (const k of ix.keys) head.push(idx(k.pubkey, k.isWritable), (k.isWritable ? 1 : 0) | (k.isSigner ? 2 : 0));
    const len = Buffer.alloc(2); len.writeUInt16LE(ix.data.length);
    parts.push(Buffer.from(head), len, Buffer.from(ix.data));
  }
  if (order.length > 255) throw new Error("too many inner accounts");
  return { data: Buffer.concat(parts), rest: order.map((p) => meta.get(p.toBase58())!) };
}

const u16b = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u64b = (v: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const s = (pubkey: PublicKey, writable = true) => ({ pubkey, isSigner: true, isWritable: writable });

// ------------------------------------------------------------------ vault instructions
export function initConfigIx(programId: PublicKey, admin: PublicKey, p: { apyBps: number; feeBps: number; capBps: number; maxAgeMs: number }) {
  const a = addresses(programId, admin);
  return new TransactionInstruction({ programId, keys: [s(admin), w(a.config), r(a.programData), r(SystemProgram.programId)],
    data: Buffer.concat([Buffer.from([0]), u16b(p.apyBps), u16b(p.feeBps), u16b(p.capBps), u64b(p.maxAgeMs)]) });
}
export function setConfigIx(programId: PublicKey, admin: PublicKey, p: { apyBps: number; feeBps: number; capBps: number; maxAgeMs: number; paused: boolean }) {
  const a = addresses(programId, admin);
  return new TransactionInstruction({ programId, keys: [s(admin, false), w(a.config)],
    data: Buffer.concat([Buffer.from([1]), u16b(p.apyBps), u16b(p.feeBps), u16b(p.capBps), u64b(p.maxAgeMs), Buffer.from([p.paused ? 1 : 0])]) });
}

/** Token accounts the flow needs, created idempotently by the user (top-level, user pays). */
export function prepareIxs(a: Addrs) {
  const c = (ata: PublicKey, owner: PublicKey, mint: PublicKey) => createAssociatedTokenAccountIdempotentInstruction(a.user, ata, owner, mint);
  return [c(a.escrow, a.vault, JITOSOL), c(a.authUsdc, a.authority, USDC), c(a.authPhusd, a.authority, PHUSD), c(a.userUsdc, a.user, USDC), c(a.userJito, a.user, JITOSOL)];
}

export const RENT_TOPUP_LAMPORTS = 20_000_000n; // Phoenix trader accounts rent (~0.0105 SOL), paid by the authority PDA

export async function openIx(chain: Chain, a: Addrs, jitosol: bigint, advanceUsdc: bigint) {
  const px = phoenix(chain);
  const auth = a.authority.toBase58() as any;
  const inner: TransactionInstruction[] = [];
  if (!(await chain.getAccount(a.sub0))) inner.push(...(await web3(px.ixs.buildRegisterTrader({ authority: auth, payer: auth, traderPdaIndex: 0, traderSubaccountIndex: 0, maxPositions: 128 }))));
  if (!(await chain.getAccount(a.sub1))) inner.push(...(await web3(px.ixs.buildRegisterTrader({ authority: auth, payer: auth, traderPdaIndex: 0, traderSubaccountIndex: 1, marginType: MarginType.Isolated, maxPositions: 1 }))));
  const authLamports = (await chain.getAccount(a.authority))?.lamports ?? 0;
  const topup = inner.length && BigInt(authLamports) < RENT_TOPUP_LAMPORTS ? RENT_TOPUP_LAMPORTS - BigInt(authLamports) : 0n;
  const enc = encodeInner(inner, [a.user]);
  return new TransactionInstruction({
    programId: a.programId,
    keys: [s(a.user), r(a.config), w(a.vault), w(a.authority), w(a.userJito), w(a.escrow), r(STAKE_POOL), r(ORACLE), r(TOKEN), r(SystemProgram.programId), ...enc.rest],
    data: Buffer.concat([Buffer.from([2]), u64b(jitosol), u64b(advanceUsdc), u64b(topup), enc.data]),
  });
}

/** FORK-ONLY: Phoenix onboarding, signed by our fork onboarder key (on mainnet Phoenix onboards traders). */
export async function onboardIx(chain: Chain, a: Addrs, onboarder: PublicKey) {
  const permission = pda([Buffer.from("permission"), RISK_AUTHORITY.toBuffer(), onboarder.toBuffer()], PHOENIX);
  return web3(phoenix(chain).ixs.buildOnboardTraderDelegated({ authority: onboarder.toBase58(), traderAuthority: a.authority.toBase58(), permissionAccount: permission.toBase58(), traderPdaIndex: 0, traderSubaccountIndex: 0 }));
}
export async function isOnboarded(chain: Chain, a: Addrs) {
  const t = await chain.getAccount(a.sub0);
  return !!t && (decodeTrader(t.data).flags & 0b111000) === 0b111000; // registration: 0b000110, onboarded: 0b111110
}

export async function fundIx(chain: Chain, a: Addrs, advanceUsdc: bigint) {
  const px = phoenix(chain);
  const auth = a.authority.toBase58() as any;
  const inner = [
    ...notAta(await web3(px.ixs.buildDepositIxs({ authority: auth, traderPdaIndex: 0, traderSubaccountIndex: 0, amount: advanceUsdc }))),
    ...(await web3(px.ixs.buildSyncParentToChild({ traderWallet: auth, traderPdaIndex: 0, traderSubaccountIndex: 1 }))),
    ...(await web3(px.ixs.buildTransferCollateral({ authority: auth, traderPdaIndex: 0, srcSubaccountIndex: 0, dstSubaccountIndex: 1, amount: advanceUsdc }))),
    ...(await web3(px.ixs.buildDelegateTrader({ traderWallet: auth, traderPdaIndex: 0, traderSubaccountIndex: 1, newPositionAuthority: a.user.toBase58() }))),
  ];
  const enc = encodeInner(inner, [a.user]);
  return new TransactionInstruction({
    programId: a.programId,
    keys: [s(a.user, false), r(a.config), w(a.vault), w(a.authority), r(a.pool), w(a.poolUsdc), w(a.authUsdc), r(a.sub0), r(a.sub1), r(TOKEN), ...enc.rest],
    data: Buffer.concat([Buffer.from([3]), enc.data]),
  });
}

/** The user (trading delegate) places a market order on the vault's isolated subaccount. */
/** priceLimitUsd: worst acceptable price (slippage protection). The order fills fully within it or not at all. */
export async function delegateMarketOrderIxs(chain: Chain, a: Addrs, side: "buy" | "sell", sol: string, priceLimitUsd?: number) {
  const px = phoenix(chain);
  const packet = await px.orderPackets.buildMarketOrderPacket({ symbol: "SOL", side: side === "buy" ? Side.Bid : Side.Ask, baseUnits: sol, ...(priceLimitUsd ? { priceLimitUsd: priceLimitUsd.toFixed(2) } : {}) });
  return web3(px.ixs.buildPlaceMarketOrder({ authority: a.authority.toBase58(), positionAuthority: a.user.toBase58(), symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 1 }));
}

async function withdrawAllInner(chain: Chain, a: Addrs, amount: bigint) {
  const px = phoenix(chain);
  const auth = a.authority.toBase58() as any;
  const ixs = [...(await web3(px.ixs.buildTransferCollateralChildToParent({ authority: auth, traderPdaIndex: 0, childSubaccountIndex: 1, srcSubaccountIndex: 1, dstSubaccountIndex: 0 })))];
  if (amount > 0n) ixs.push(...notAta(await web3(px.ixs.buildWithdrawIxs({ authority: auth, traderPdaIndex: 0, traderSubaccountIndex: 0, amount }))));
  return ixs;
}

export async function collateralOf(chain: Chain, a: Addrs) {
  const t0 = decodeTrader((await chain.getAccount(a.sub0))!.data), t1 = decodeTrader((await chain.getAccount(a.sub1))!.data);
  return { c0: t0.collateral, c1: t1.collateral, total: (t0.collateral > 0n ? t0.collateral : 0n) + (t1.collateral > 0n ? t1.collateral : 0n), baseLots: t1.baseLots + t0.baseLots, virtualQuote: t1.virtualQuote + t0.virtualQuote, delegate: t1.positionAuthority };
}

export async function withdrawProfitIx(chain: Chain, a: Addrs, profit: bigint, advanceUsdc: bigint) {
  const px = phoenix(chain);
  const auth = a.authority.toBase58() as any;
  const inner = [
    ...(await withdrawAllInner(chain, a, profit)),
    ...(await web3(px.ixs.buildTransferCollateral({ authority: auth, traderPdaIndex: 0, srcSubaccountIndex: 0, dstSubaccountIndex: 1, amount: advanceUsdc }))),
  ];
  const enc = encodeInner(inner, [a.user]);
  return new TransactionInstruction({
    programId: a.programId,
    keys: [s(a.user, false), w(a.vault), w(a.authority), w(a.authUsdc), w(a.userUsdc), r(a.sub0), r(a.sub1), r(TOKEN), ...enc.rest],
    data: Buffer.concat([Buffer.from([4]), enc.data]),
  });
}

/** minJitosolBack (exit only): binding minimum from the confirmed quote; the program refuses before anything moves. */
export async function unwindIx(chain: Chain, a: Addrs, caller: PublicKey, mode: "settle" | "exit", minJitosolBack = 0n) {
  const px = phoenix(chain);
  const auth = a.authority.toBase58() as any;
  const { total } = await collateralOf(chain, a);
  const inner = [
    ...(await withdrawAllInner(chain, a, total)),
    ...(await web3(px.ixs.buildDelegateTrader({ traderWallet: auth, traderPdaIndex: 0, traderSubaccountIndex: 1, newPositionAuthority: auth }))),
  ];
  const enc = encodeInner(inner, [caller]);
  return new TransactionInstruction({
    programId: a.programId,
    keys: [s(caller, false), w(a.vault), w(a.authority), w(a.authUsdc), r(a.sub0), r(a.sub1), r(STAKE_POOL), r(a.config), r(ORACLE), ...enc.rest],
    data: Buffer.concat([Buffer.from([5, mode === "settle" ? 1 : 2]), u64b(minJitosolBack), enc.data]),
  });
}

export function settleIx(a: Addrs, caller: PublicKey) {
  return new TransactionInstruction({ programId: a.programId,
    keys: [s(caller, false), w(a.vault), r(a.authority), w(a.authUsdc), w(a.userUsdc), w(a.escrow), w(a.userJito), w(a.poolJito), r(STAKE_POOL), r(TOKEN)],
    data: Buffer.from([6]) });
}
export function exitIx(a: Addrs, minJitosolBack = 0n) {
  return new TransactionInstruction({ programId: a.programId,
    keys: [s(a.user, false), r(a.config), w(a.vault), r(a.authority), w(a.authUsdc), w(a.userUsdc), w(a.poolUsdc), w(a.escrow), w(a.userJito), w(a.poolJito), r(STAKE_POOL), r(ORACLE), r(TOKEN)],
    data: Buffer.concat([Buffer.from([7]), u64b(minJitosolBack)]) });
}
export function exitQuoteIx(a: Addrs) {
  return new TransactionInstruction({ programId: a.programId,
    keys: [r(a.config), r(a.vault), r(a.authUsdc), r(a.sub0), r(a.sub1), r(STAKE_POOL), r(ORACLE)],
    data: Buffer.from([8]) });
}
export async function exitQuote(chain: Chain, a: Addrs, payer: Keypair) {
  const res = await chain.simulate([exitQuoteIx(a)], payer);
  if (!res.ok || !res.returnData) throw new Error(`exit quote failed: ${res.err} ${res.logs.slice(-3).join(" | ")}`);
  return decodeExitSplit(res.returnData);
}
export async function vaultState(chain: Chain, a: Addrs) { const v = await chain.getAccount(a.vault); return v ? decodeVault(v.data) : null; }
