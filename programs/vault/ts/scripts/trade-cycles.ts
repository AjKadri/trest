// Open/close cycles against a live gateway, with the app's exact orders: a market order that fills within 1% of the
// mark (3% when closing) or not at all, retried up to 3 times 2 s apart only when it was rejected before sending for
// lack of liquidity (as app/src/App.tsx does). One fresh test wallet: provision, deposit + advance, onboard, fund,
// then N cycles each of: long 2 SOL, short 2 SOL, long max, short max (max = 3x the trading balance, as in the app),
// then early exit. Every close is checked on chain: the position must be flat afterwards.
// Usage: tsx scripts/trade-cycles.ts [gateway URL] --cycles 10
import { Keypair, PublicKey } from "@solana/web3.js";
import { RpcChain } from "../rpc-chain.ts";
import * as V from "../client.ts";

const BASE = ((process.argv[2]?.startsWith("http") ? process.argv[2] : undefined) ?? process.env.GATEWAY_URL ?? "https://trest-api.ajkadri.dev").replace(/\/$/, "");
const opt = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const CYCLES = Number(opt("cycles", "10"));
const DEPOSIT = 76_000_000_000n, ADVANCE = 150_000_000n, MAX_LEVERAGE = 3;
const health = async () => (await (await fetch(`${BASE}/health`)).json()) as any;
const post = async (p: string, b: unknown) => { const r = await fetch(`${BASE}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }); if (r.status !== 200) throw new Error(`${p}: http ${r.status} ${await r.text()}`); return r.json(); };
const programId = new PublicKey((await health()).vault.programId);
const chain = new RpcChain(BASE, false, BASE.replace(/^http/, "ws")); chain.quiet = true;
const kp = Keypair.generate(), a = V.addresses(programId, kp.publicKey);
const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);
log(`wallet ${kp.publicKey.toBase58()} gateway ${BASE}`);

async function tx(label: string, ixs: any[]) {
  const r = await chain.send(label, ixs, [kp]);
  if (!r.ok) throw new Error(`${label}: ${(r.logs.find((l) => /Error|error|failed/.test(l)) ?? r.err ?? "").slice(0, 200)}`);
  return r;
}
let retriesUsed = 0, ordersSent = 0;
async function order(label: string, side: "buy" | "sell", size: string, close: boolean) {
  const mark = Number((await health()).marketMaker.mark), band = close ? 0.03 : 0.01;
  const limit = side === "buy" ? mark * (1 + band) : mark * (1 - band);
  const ixs = await V.delegateMarketOrderIxs(chain, a, side, size, limit);
  let r = await chain.send(label, ixs, [kp]); ordersSent++;
  for (let i = 0; i < 3 && !r.ok && !r.sig && /OrderIocMinimumNotMet/.test(`${r.err ?? ""} ${r.logs.join(" ")}`); i++) {
    retriesUsed++; log(`  ${label}: no liquidity, retry ${i + 1}`);
    await new Promise((res) => setTimeout(res, 2000));
    r = await chain.send(label, ixs, [kp]);
  }
  if (!r.ok) throw new Error(`${label} FAILED: ${(r.logs.find((l) => /Error|error|failed/.test(l)) ?? r.err ?? "").slice(0, 200)}`);
  return { sig: r.sig!, mark };
}

await post("/api/provision", { pubkey: kp.publicKey.toBase58() });
await tx("prepare", V.prepareIxs(a));
await tx("deposit + open", [await V.openIx(chain, a, DEPOSIT, ADVANCE)]);
await post("/api/onboard", { pubkey: kp.publicKey.toBase58() });
await tx("fund", [await V.fundIx(chain, a, ADVANCE)]);
log("vault active, $150 advance funded");

const results: Record<string, { ok: number; failed: number; sizes: string[] }> = {};
for (let c = 1; c <= CYCLES; c++) {
  for (const [kind, side] of [["2 SOL", "buy"], ["2 SOL", "sell"], ["max", "buy"], ["max", "sell"]] as const) {
    const name = `${kind} ${side === "buy" ? "long" : "short"}`;
    const res = (results[name] ??= { ok: 0, failed: 0, sizes: [] });
    try {
      const col = await V.collateralOf(chain, a);
      const mark = Number((await health()).marketMaker.mark);
      const size = kind === "max" ? (Math.floor(((Number(col.total) / 1e6) * MAX_LEVERAGE / mark) * 100) / 100).toFixed(2) : "2.00";
      await order(`open ${name} ${size}`, side, size, false);
      const opened = await V.collateralOf(chain, a);
      if (opened.baseLots === 0n) throw new Error("open left no position");
      const back = side === "buy" ? "sell" : "buy";
      const closed = await order(`close ${name} ${size}`, back, (Math.abs(Number(opened.baseLots)) / 100).toFixed(2), true);
      const after = await V.collateralOf(chain, a);
      if (after.baseLots !== 0n) throw new Error(`close left ${after.baseLots} lots open`);
      res.ok++; res.sizes.push(size);
      log(`cycle ${c} ${name} ${size} SOL ok (close ${closed.sig.slice(0, 10)}…, balance $${(Number(after.total) / 1e6).toFixed(2)})`);
    } catch (e: any) { res.failed++; log(`cycle ${c} ${name} FAILED ${String(e.message).slice(0, 300)}`); }
  }
}

let minBack = 0n;
for (let t = 0; t < 3; t++) {
  const q = await V.exitQuote(chain, a, kp);
  minBack = q.jitosolToUser - (q.jitosolToUser * 2n) / 10_000n;
  const r = await chain.send("unwind", [await V.unwindIx(chain, a, kp.publicKey, "exit", minBack)], [kp]);
  if (r.ok) break;
}
await tx("exit", [V.exitIx(a, minBack)]);
log("exited");
console.log(JSON.stringify({ wallet: kp.publicKey.toBase58(), cycles: CYCLES, ordersSent, noLiquidityRetriesUsed: retriesUsed, results: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { ok: v.ok, failed: v.failed, sizes: [...new Set(v.sizes)] }])) }, null, 2));
process.exit(0);
