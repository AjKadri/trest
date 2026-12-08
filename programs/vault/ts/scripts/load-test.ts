// Load test against a live gateway: N virtual users at once, each running the app's full flow with its own fresh test
// wallet (provision, deposit + advance, onboard, fund, long 2 SOL, close, early exit with the app's re-quote rule).
// All users share one connection (one WebSocket), like one browser tab each would not; the gateway's per-IP limits
// still apply to every request. /health is polled every 5 s to watch the market maker.
// Usage: tsx scripts/load-test.ts [gateway URL] --users 10 [--label name]
//   The gateway URL comes from the first argument or GATEWAY_URL; the public demo gateway is the only default.
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { RpcChain } from "../rpc-chain.ts";
import * as V from "../client.ts";

const BASE = ((process.argv[2]?.startsWith("http") ? process.argv[2] : undefined) ?? process.env.GATEWAY_URL ?? "https://trest-api.ajkadri.dev").replace(/\/$/, "");
const opt = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const USERS = Number(opt("users", "10")), LABEL = opt("label", `${USERS}-users`);
// --pause 3-5: think time in seconds between steps, like a person reading the screen (default none).
const [PAUSE_MIN, PAUSE_MAX] = opt("pause", "0-0").split("-").map(Number);
const think = () => new Promise((r) => setTimeout(r, (PAUSE_MIN + Math.random() * (PAUSE_MAX - PAUSE_MIN)) * 1000));
const DEPOSIT = 76_000_000_000n, ADVANCE = 150_000_000n, SIZE = "2";
const health = async () => (await (await fetch(`${BASE}/health`)).json()) as any;
const post = async (p: string, b: unknown) => { const r = await fetch(`${BASE}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }); return { status: r.status, body: (await r.json().catch(() => ({}))) as any }; };
const programId = new PublicKey((await health()).vault.programId);
const chain = new RpcChain(BASE, false, BASE.replace(/^http/, "ws")); chain.quiet = true;
// Same 429 policy as the app (app/src/lib.ts): retry after 0.5 s, 1 s and 2 s, then give up. Every retry is counted,
// and so is every 429 that survived all three retries.
const RETRY_429_MS = [500, 1000, 2000];
let rate429 = 0, rate429GaveUp = 0, unhandled = 0;
let lastMark: number | undefined;
const baseFetch = globalThis.fetch.bind(globalThis);
async function fetchRetry429(input: any, init?: any): Promise<Response> {
  for (let i = 0; ; i++) {
    const r = await baseFetch(input, init);
    if (r.status !== 429) return r;
    if (i >= RETRY_429_MS.length) { rate429GaveUp++; return r; }
    rate429++;
    await new Promise((res) => setTimeout(res, RETRY_429_MS[i]));
  }
}
// As in the app, the Phoenix SDK's own RPC calls (global fetch to the gateway root) get the same retry.
const isRpc = (input: any) => String(typeof input === "string" ? input : input?.href ?? input?.url).replace(/\/$/, "") === BASE.replace(/\/$/, "");
globalThis.fetch = ((input: any, init?: any) => (isRpc(input) ? fetchRetry429(input, init) : baseFetch(input, init))) as typeof fetch;
(chain as any).conn = new Connection(BASE, { commitment: "confirmed", wsEndpoint: BASE.replace(/^http/, "ws"), fetch: fetchRetry429 as any, disableRetryOnRateLimit: true });
process.on("unhandledRejection", (e) => { unhandled++; if (/429/.test(String(e))) rate429GaveUp++; });
const t0 = Date.now();
const steps: { user: number; step: string; ms: number; ok: boolean; error?: string }[] = [];

async function step(user: number, name: string, fn: () => Promise<{ ok: boolean; error?: string }>) {
  const s = Date.now();
  let r: { ok: boolean; error?: string };
  try { r = await fn(); } catch (e: any) { r = { ok: false, error: String(e?.message ?? e).slice(0, 400) }; }
  steps.push({ user, step: name, ms: Date.now() - s, ...r });
  if (!r.ok) throw new Error(`${name}: ${r.error}`);
  await think();
}
// A confirmation timeout says nothing about the outcome: look the signature up, as the app does, before counting it.
let timeoutsResolved = 0;
async function resolveTimeout(err: string): Promise<{ ok: boolean; error?: string } | null> {
  const sig = err.match(/signature ([1-9A-HJ-NP-Za-km-z]{80,90})/)?.[1];
  if (!sig) return null;
  for (let t = 0; t < 45; t++) {
    const st = (await chain.conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) { timeoutsResolved++; return st.err ? { ok: false, error: JSON.stringify(st.err) } : { ok: true }; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { ok: false, error: `not confirmed after 120 s: ${sig}` };
}
const tx = async (ixs: any[], kp: Keypair) => { const r0 = await chain.send("", ixs, [kp]);
  if (!r0.ok && /not confirmed in/.test(r0.err ?? "")) { const v = await resolveTimeout(r0.err!); if (v) return v; }
  const r = r0; return { ok: r.ok, error: r.ok ? undefined : (r.logs.find((l) => /Error|error|failed|insufficient/.test(l)) ?? r.err ?? "").slice(0, 160) }; };
const http = (r: { status: number; body: any }) => ({ ok: r.status === 200, error: r.status === 200 ? undefined : `http ${r.status} ${r.body?.error ?? ""}` });

async function user(i: number) {
  const kp = Keypair.generate(), a = V.addresses(programId, kp.publicKey);
  const s = Date.now();
  try {
    await step(i, "provision", async () => http(await post("/api/provision", { pubkey: kp.publicKey.toBase58() })));
    await step(i, "prepare", async () => tx(V.prepareIxs(a), kp));
    await step(i, "deposit + open advance", async () => tx([await V.openIx(chain, a, DEPOSIT, ADVANCE)], kp));
    await step(i, "onboard", async () => http(await post("/api/onboard", { pubkey: kp.publicKey.toBase58() })));
    await step(i, "fund", async () => tx([await V.fundIx(chain, a, ADVANCE)], kp));
    const mark = lastMark ?? Number((await health()).marketMaker.mark); // /health allows 2 calls/s per IP: reuse the monitor's
    await step(i, "long 2 SOL", async () => tx(await V.delegateMarketOrderIxs(chain, a, "buy", SIZE, mark * 1.01), kp));
    await step(i, "close 2 SOL", async () => tx(await V.delegateMarketOrderIxs(chain, a, "sell", SIZE, mark * 0.99), kp));
    let minBack = 0n;
    await step(i, "unwind for exit (re-quote up to 3x)", async () => {
      let last: { ok: boolean; error?: string } = { ok: false };
      for (let t = 0; t < 3 && !last.ok; t++) {
        const q = await V.exitQuote(chain, a, kp);
        minBack = q.jitosolToUser - (q.jitosolToUser * 2n) / 10_000n;
        last = await tx([await V.unwindIx(chain, a, kp.publicKey, "exit", minBack)], kp);
      }
      return last;
    });
    await step(i, "exit", async () => tx([V.exitIx(a, minBack)], kp));
    return { user: i, wallet: kp.publicKey.toBase58(), ok: true, ms: Date.now() - s };
  } catch (e: any) { return { user: i, wallet: kp.publicKey.toBase58(), ok: false, ms: Date.now() - s, error: String(e.message).slice(0, 400) }; }
}

// Health monitor: market maker and trading check every 5 s while the users run.
const samples: any[] = [];
let running = true;
const monitor = (async () => {
  while (running) {
    try { const h = await health(); if (h.marketMaker?.mark) lastMark = Number(h.marketMaker.mark); samples.push({ t: Math.round((Date.now() - t0) / 1000), ok: h.ok, tradingOk: h.checks?.tradingOk, mmQuoting: h.checks?.marketMakerQuoting, mark: h.marketMaker?.mark, bid: h.marketMaker?.bid, ask: h.marketMaker?.ask, mmErrors: h.marketMaker?.errors, inventory: h.marketMaker?.inventorySol, pinned: h.marketMaker?.pinned }); }
    catch (e) { samples.push({ t: Math.round((Date.now() - t0) / 1000), error: String(e).slice(0, 80) }); }
    await new Promise((r) => setTimeout(r, 5000));
  }
})();

const results = await Promise.all(Array.from({ length: USERS }, (_, i) => user(i + 1)));
running = false; await monitor;

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null; };
const byStep: Record<string, any> = {};
for (const st of steps) {
  const b = (byStep[st.step] ??= { n: 0, failed: 0, ms: [] as number[], errors: [] as string[] });
  b.n++; b.ms.push(st.ms); if (!st.ok) { b.failed++; b.errors.push(st.error); }
}
const stepSummary = Object.fromEntries(Object.entries(byStep).map(([k, b]: any) => [k, { n: b.n, failed: b.failed, p50ms: pct(b.ms, 50), p95ms: pct(b.ms, 95), maxMs: Math.max(...b.ms), errors: [...new Set(b.errors)].slice(0, 3) }]));
const summary = {
  label: LABEL, gateway: BASE, users: USERS, completed: results.filter((r) => r.ok).length, http429Retries: rate429, http429GaveUp: rate429GaveUp, confirmTimeoutsResolved: timeoutsResolved, pauseSeconds: `${PAUSE_MIN}-${PAUSE_MAX}`, unhandledRejections: unhandled,
  wallSeconds: Math.round((Date.now() - t0) / 1000), flowSeconds: { p50: pct(results.map((r) => r.ms), 50)! / 1000, max: Math.max(...results.map((r) => r.ms)) / 1000 },
  failures: results.filter((r) => !r.ok),
  steps: stepSummary,
  health: { samples: samples.length, notOk: samples.filter((s) => s.ok === false || s.tradingOk === false || s.mmQuoting === false || s.error).length, mmErrorsStart: samples[0]?.mmErrors, mmErrorsEnd: samples.at(-1)?.mmErrors, pinnedSeen: samples.some((s) => s.pinned), inventoryRange: [Math.min(...samples.map((s) => s.inventory ?? 0)), Math.max(...samples.map((s) => s.inventory ?? 0))] },
  healthSamples: samples,
};
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
