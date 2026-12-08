// FORK-ONLY, read-only: how many RPC reads a second the fork serves before latency climbs. Sends a mix like the app's
// polling (latest blockhash, oracle slice, balance, multiple accounts) straight to the local fork at stepped rates, and
// prints p50/p95 latency and errors per step. Used to size the gateway's global RPC ceiling. Never sends a transaction.
// Usage: node rpc-probe.mjs [rate1,rate2,...] [secondsPerStep]
const RPC = `http://127.0.0.1:${process.env.FORK_PORT ?? 8899}`;
const ORACLE = process.env.PROBE_ORACLE ?? "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC";
const RATES = (process.argv[2] ?? "60,120,200,300").split(",").map(Number);
const SECS = Number(process.argv[3] ?? 15);
const calls = [
  { method: "getLatestBlockhash", params: [{ commitment: "confirmed" }] },
  { method: "getAccountInfo", params: [ORACLE, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 1048 } }] },
  { method: "getBalance", params: [ORACLE, { commitment: "confirmed" }] },
  { method: "getMultipleAccounts", params: [[ORACLE, ORACLE, ORACLE], { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 64 } }] },
];
const pct = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : null;
for (const rate of RATES) {
  const lat = [], inflight = []; let errs = 0, i = 0;
  const end = Date.now() + SECS * 1000;
  while (Date.now() < end) {
    const tick = Date.now();
    for (let k = 0; k < rate / 10; k++) {
      const c = calls[i++ % calls.length]; const t = performance.now();
      inflight.push(fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: i, ...c }), signal: AbortSignal.timeout(10_000) })
        .then((r) => r.json()).then((j) => { if (j.error) errs++; lat.push(performance.now() - t); }).catch(() => errs++));
    }
    await new Promise((r) => setTimeout(r, Math.max(0, 100 - (Date.now() - tick))));
  }
  await Promise.all(inflight);
  lat.sort((a, b) => a - b);
  console.log(JSON.stringify({ ratePerSec: rate, sent: inflight.length, errors: errs, p50ms: Math.round(pct(lat, 0.5)), p95ms: Math.round(pct(lat, 0.95)), maxMs: Math.round(lat.at(-1) ?? 0) }));
  await new Promise((r) => setTimeout(r, 5000));
}
