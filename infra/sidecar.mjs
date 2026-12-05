// Oracle sidecar: copy Phoenix's PerpAssetMap (oracle + mark prices) from mainnet into the fork every SIDECAR_MS.
// Dependency-free Node (no tsx) to keep memory low. Upstream URL comes from the environment and is never logged.
// Writes $STATE_DIR/status/sidecar.json after every successful copy; /health reads it.
import { writeFileSync, renameSync } from "node:fs";

const UPSTREAM = process.env.HELIUS_RPC_URL;
if (!UPSTREAM) { console.error("HELIUS_RPC_URL not set"); process.exit(1); }
const FORK = `http://127.0.0.1:${process.env.FORK_PORT ?? 8899}`;
const STATUS = `${process.env.STATE_DIR ?? "/var/lib/solana-hack"}/status/sidecar.json`;
const ACCOUNTS = (process.env.SIDECAR_ACCOUNTS ?? "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC").split(",");
const EVERY_MS = Number(process.env.SIDECAR_MS ?? 3000);

// Never let the upstream URL (it carries the key) reach a log line.
const scrub = (s) => String(s).split(UPSTREAM).join("<upstream>").replace(/api-key=[^&\s"']+/gi, "api-key=<redacted>");

async function call(url, method, params) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

let n = 0, errors = 0, stopping = false;
process.on("SIGTERM", () => { stopping = true; });
process.on("SIGINT", () => { stopping = true; });

while (!stopping) {
  const t0 = Date.now();
  try {
    const res = await call(UPSTREAM, "getMultipleAccounts", [ACCOUNTS, { encoding: "base64", commitment: "confirmed" }]);
    for (let i = 0; i < ACCOUNTS.length; i++) {
      const v = res.value[i];
      if (!v) continue;
      await call(FORK, "surfnet_setAccount", [ACCOUNTS[i], {
        lamports: v.lamports, owner: v.owner, executable: v.executable,
        data: Buffer.from(v.data[0], "base64").toString("hex"),
      }]);
    }
    n++;
    const tmp = `${STATUS}.tmp`;
    writeFileSync(tmp, JSON.stringify({ lastCopyAt: new Date().toISOString(), mainnetSlot: res.context.slot, copies: n, errors, pid: process.pid }));
    renameSync(tmp, STATUS);
    if (n === 1 || n % 100 === 0) console.log(`${new Date().toISOString()} copy#${n} mainnet_slot=${res.context.slot} ms=${Date.now() - t0}`);
  } catch (e) {
    errors++;
    console.log(`${new Date().toISOString()} ERROR ${scrub(e?.cause?.message ?? e).slice(0, 200)}`);
  }
  await new Promise((r) => setTimeout(r, Math.max(0, EVERY_MS - (Date.now() - t0))));
}
console.log(`${new Date().toISOString()} stopped after ${n} copies`);
