// App data layer: test wallet, gateway API, chain state, error messages, and the vault's math mirrored for display.
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { decodeWithdrawQueueHeader } from "@ellipsis-labs/rise";
import bs58 from "bs58";
import { RpcChain } from "@vault/rpc-chain.ts";
import * as V from "@vault/client.ts";

export { V };
// The gateway (fork RPC + WebSocket at /, plus /health and /api/*) lives on the VPS. Set at build time with
// VITE_API_URL (e.g. https://trest-api.ajkadri.dev for the Vercel build); without it, the page's own origin is used
// (the old temporary host served both from one place).
export const API_URL = (import.meta.env.VITE_API_URL || location.origin).replace(/\/$/, "");
export const RPC_URL = API_URL;
export const chain = new RpcChain(RPC_URL);
// A 429 from the gateway is refused before it reaches the chain, so retrying is safe (nothing is sent twice).
// Retry after 0.5 s, 1 s and 2 s; only if all three retries are refused does the caller see the 429. Every RPC call
// goes through this, including the Phoenix SDK's own (it uses the global fetch); /api/* calls are not retried.
const RETRY_429_MS = [500, 1000, 2000];
const baseFetch = globalThis.fetch.bind(globalThis);
async function fetchRetry429(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  for (let i = 0; ; i++) {
    const r = await baseFetch(input, init);
    if (r.status !== 429 || i >= RETRY_429_MS.length) return r;
    await new Promise((res) => setTimeout(res, RETRY_429_MS[i]));
  }
}
const isRpc = (input: RequestInfo | URL) => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url).replace(/\/$/, "") === RPC_URL;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => (isRpc(input) ? fetchRetry429(input, init) : baseFetch(input, init))) as typeof fetch;
chain.conn = new Connection(RPC_URL, { commitment: "confirmed", fetch: fetchRetry429, disableRetryOnRateLimit: true });
chain.quiet = true;
export const EXPLORER = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=custom&customUrl=${encodeURIComponent(RPC_URL)}`;
const WITHDRAW_QUEUE = new PublicKey("3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K");

// ------------------------------------------------------------------ test wallet (browser-made, stays in the browser)
const KEY = "advance.testWallet.v1";
let memoryStore: string | null = null;
const store = {
  get: () => { try { return localStorage.getItem(KEY); } catch { return memoryStore; } },
  set: (v: string) => { try { localStorage.setItem(KEY, v); } catch { memoryStore = v; } },
  clear: () => { try { localStorage.removeItem(KEY); } catch { /* ignore */ } memoryStore = null; },
};
export type Wallet = { kp: Keypair; createdAt: string; provisioned: boolean };
export function loadWallet(): Wallet | null {
  try {
    const raw = store.get();
    if (!raw) return null;
    const j = JSON.parse(raw);
    return { kp: Keypair.fromSecretKey(bs58.decode(j.secret)), createdAt: j.createdAt, provisioned: !!j.provisioned };
  } catch { return null; }
}
export function saveWallet(w: Wallet) { store.set(JSON.stringify({ secret: bs58.encode(w.kp.secretKey), createdAt: w.createdAt, provisioned: w.provisioned })); }
export function newWallet(): Wallet { const w = { kp: Keypair.generate(), createdAt: new Date().toISOString(), provisioned: false }; saveWallet(w); return w; }
export function clearWallet() { store.clear(); }
export const exportKey = (w: Wallet) => bs58.encode(w.kp.secretKey);

// ------------------------------------------------------------------ errors
export class AppError extends Error { constructor(public kind: "paused" | "reset" | "rate" | "balance" | "rule" | "network" | "other", msg: string, public code?: number) { super(msg); } }
export const PAUSED = "Prices paused, try again in a minute.";
const VAULT_ERRORS: Record<number, [AppError["kind"], string]> = {
  6000: ["rule", "New advances are paused by the admin."], 6001: ["rule", "You already have an advance open."],
  6002: ["rule", "That step doesn't apply to your advance right now. Refresh."], 6003: ["rule", "That advance is above the cap. Lower it."],
  6004: ["paused", PAUSED], 6005: ["paused", PAUSED], 6007: ["rule", "Close your position first."],
  6008: ["rule", "The repayment target isn't met yet."], 6011: ["rule", "There's no profit to withdraw."],
  6013: ["rule", "The quote expired (10 minutes). Exit and open again."],
  6016: ["rule", "The SOL price moved against you since the quote, so the exit was refused and nothing changed. Check the new quote."],
};
export function explain(r: { ok: boolean; err?: string; logs: string[] }): AppError {
  const text = `${r.err ?? ""} ${r.logs.join(" ")}`;
  const custom = text.match(/custom program error: 0x([0-9a-f]+)/i);
  const code = custom ? parseInt(custom[1], 16) : null;
  if (code && VAULT_ERRORS[code]) return new AppError(...VAULT_ERRORS[code], code);
  if (/Failed to fetch|NetworkError|fetch failed|ERR_INTERNET|ECONNREFUSED/i.test(text)) return new AppError("network", NETWORK_DOWN);
  if (/429|Too Many Requests|rate limited/i.test(text)) return new AppError("rate", "Too many requests from your network. Wait a moment and try again.");
  if (/insufficient (funds|lamports)|0x1\b|Attempt to debit an account but found no record/i.test(text)) return new AppError("balance", "Not enough balance for this.");
  if (/AccountNotFound|could not find account|account not found/i.test(text)) return new AppError("reset", "Some of your accounts are missing.");
  if (/OrderIocMinimumNotMet/.test(text)) return new AppError("paused", "Not enough liquidity near the live price right now, so nothing was traded. Try again in a moment.");
  if (/EtrnLz|Phoenix|PANICKED|TraderCapability|Simulation failed/i.test(text)) return new AppError("paused", PAUSED);
  return new AppError("other", (r.err ?? "Transaction failed").slice(0, 160));
}

// ------------------------------------------------------------------ gateway API
export const NETWORK_DOWN = "Network is down, back shortly.";
export async function api(path: string, body?: unknown) {
  // A failed fetch means the gateway can't be reached: say so plainly instead of "Failed to fetch".
  const r = await fetch(`${API_URL}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => { throw new AppError("network", NETWORK_DOWN); });
  const j = await r.json().catch(() => ({}));
  if (r.status === 429) throw new AppError("rate", j.error ?? "Too many requests. Wait a moment and try again.");
  if (!r.ok && path !== "/health") throw new AppError(r.status >= 500 ? "paused" : "other", j.error ?? `HTTP ${r.status}`);
  return j;
}

// ------------------------------------------------------------------ chain state
export type Config = { apyBps: number; feeBps: number; capBps: number; maxAgeMs: number; paused: boolean };
export type State = Awaited<ReturnType<typeof readState>>;
const tokenBal = (d?: Buffer | null) => (d && d.length >= 72 ? d.readBigUInt64LE(64) : 0n);
export async function readState(programId: PublicKey, user: PublicKey) {
  const a = V.addresses(programId, user);
  const keys = [a.config, a.vault, a.sub0, a.sub1, a.userJito, a.userUsdc, V.STAKE_POOL, a.authUsdc];
  const [infos, sol, oracle] = await Promise.all([
    chain.conn.getMultipleAccountsInfo(keys, "confirmed"),
    chain.conn.getBalance(user, "confirmed"),
    chain.conn.getAccountInfo(V.ORACLE, { commitment: "confirmed", dataSlice: { offset: 0, length: 1048 } }),
  ]);
  const [cfg, vault, sub0, sub1, jito, usdc, sp] = infos.map((i) => (i ? Buffer.from(i.data) : null));
  const config: Config | null = cfg ? { apyBps: cfg.readUInt16LE(40), feeBps: cfg.readUInt16LE(42), capBps: cfg.readUInt16LE(44), paused: cfg[46] !== 0, maxAgeMs: Number(cfg.readBigUInt64LE(48)) } : null;
  const od = oracle ? Buffer.from(oracle.data) : null;
  let oracleMs = 0n; if (od) for (let i = 0; i < 5; i++) { const t = od.readBigUInt64LE(912 + 8 * i); if (t > oracleMs) oracleMs = t; }
  const price = od ? od.readBigUInt64LE(88) * od.readBigUInt64LE(1000) * 100n : 0n; // micro-USD per SOL
  const rate = sp ? { tl: sp.readBigUInt64LE(258), supply: sp.readBigUInt64LE(266) } : null;
  const t0 = sub0 ? V.decodeTrader(sub0) : null, t1 = sub1 ? V.decodeTrader(sub1) : null;
  const pos = (t: ReturnType<typeof V.decodeTrader> | null) => t ?? { collateral: 0n, baseLots: 0n, virtualQuote: 0n, flags: 0, positionAuthority: PublicKey.default };
  const p0 = pos(t0), p1 = pos(t1);
  return {
    a, config, sol: BigInt(sol), jitosol: tokenBal(jito), usdc: tokenBal(usdc), hasJitoAta: !!jito,
    vault: vault ? V.decodeVault(vault) : null, rate, price, oracleAgeMs: Date.now() - Number(oracleMs),
    collateral: (p0.collateral > 0n ? p0.collateral : 0n) + (p1.collateral > 0n ? p1.collateral : 0n),
    baseLots: p0.baseLots + p1.baseLots, virtualQuote: p0.virtualQuote + p1.virtualQuote, delegate: p1.positionAuthority, readAt: Date.now(),
  };
}
export async function withdrawalFeeUsd() {
  try { const i = await chain.conn.getAccountInfo(WITHDRAW_QUEUE); return i ? Number((decodeWithdrawQueueHeader(new Uint8Array(i.data)) as any).withdrawalFee) / 1e6 : null; } catch { return null; }
}

// ------------------------------------------------------------------ math (mirrors programs/vault/src/lib.rs)
export const solValue = (jito: bigint, r: { tl: bigint; supply: bigint }) => (jito * r.tl) / r.supply;
export function advanceCap(depositValue: bigint, c: Config, price: bigint) {
  return ((((depositValue * BigInt(c.apyBps)) / 10_000n) * BigInt(c.capBps)) / 10_000n) * price / 1_000_000_000n;
}
export function target(advance: bigint, price: bigint, feeBps: number) {
  const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
  return ceil(ceil(advance * 1_000_000_000n, price) * BigInt(10_000 + feeBps), 10_000n);
}
/**
 * Term estimate with a falling reward rate (not a flat APY). Staking rewards follow Solana's inflation, which falls every
 * year. Assumption (conservative): the yearly cut is 30% (SGP-0002, https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0550-double-disinflation.md)
 * from today, until inflation reaches its 1.5% floor; yield scales with inflation. Inflation now 3.524% (getInflationRate,
 * epoch 1107, 6 Dec 2026). Rewards compound each epoch. Returns months and the end date; display to the month only.
 */
const INFLATION_NOW = 0.03524, INFLATION_FLOOR = 0.015, YEARLY_CUT = 0.3;
export function termModel(depositValue: bigint, remaining: bigint, apy0: number) {
  const floor = apy0 * (INFLATION_FLOOR / INFLATION_NOW);
  const apyAt = (t: number) => Math.max(floor, apy0 * Math.pow(1 - YEARLY_CUT, t));
  const growth = (years: number) => { // SOL of growth after `years`, compounding
    const n = 600, h = years / n; let s = 0;
    for (let i = 0; i < n; i++) s += Math.log(1 + apyAt((i + 0.5) * h)) * h;
    return Number(depositValue) * (Math.exp(s) - 1);
  };
  const need = Number(remaining);
  let years = 0;
  if (need > 0) { let lo = 0, hi = 40; for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (growth(mid) < need) lo = mid; else hi = mid; } years = hi; }
  return { months: years * 12, end: new Date(Date.now() + years * 365.25 * 86_400_000) };
}
/** Estimate for an advance: months of rewards the repayment target equals, and the estimated end month. */
export function term(depositValue: bigint, tgt: bigint, apyBps: number, alreadyGrown = 0n) {
  return termModel(depositValue, tgt > alreadyGrown ? tgt - alreadyGrown : 0n, apyBps / 10_000);
}
export function settleReady(v: NonNullable<State["vault"]>, r: { tl: bigint; supply: bigint }) {
  const pool = (v.target * r.supply + r.tl - 1n) / r.tl;
  if (pool > v.jitosol) return false;
  return solValue(v.jitosol - pool, r) >= v.depositValue;
}
export const fmtUsd = (micro: bigint | number, dp = 2) => `$${(Number(micro) / 1e6).toLocaleString(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
export const fmtSol = (lamports: bigint | number, dp = 4) => (Number(lamports) / 1e9).toLocaleString(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp });
export const fmtMonth = (d: Date) => d.toLocaleDateString(undefined, { year: "numeric", month: "long" }); // month-level only: rewards land once per epoch

export { Transaction };
