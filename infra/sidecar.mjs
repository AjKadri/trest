// Oracle sidecar: copy Phoenix's PerpAssetMap (oracle + mark prices) from mainnet into the fork every SIDECAR_MS.
// Dependency-free Node (no tsx) to keep memory low. Upstream URL comes from the environment and is never logged.
// Writes $STATE_DIR/status/sidecar.json after every successful copy; /health reads it.
//
// Slot rebasing: Surfpool produces slots a little slower than mainnet, so minutes after boot the fork's
// clock is behind the mainnet slots stored in the oracle (lastUpdateSlot etc.). Phoenix then sees an
// oracle "from the future" and panics on the negative age. Before writing, every u64 in the account that
// is a recent mainnet slot is shifted into the fork's slot frame (slot - (mainnet_slot - fork_slot)).
// Prices and millisecond timestamps are untouched. Fork-only.
import { writeFileSync, renameSync } from "node:fs";

const UPSTREAM = process.env.HELIUS_RPC_URL;
if (!UPSTREAM) { console.error("HELIUS_RPC_URL not set"); process.exit(1); }
const FORK = `http://127.0.0.1:${process.env.FORK_PORT ?? 8899}`;
const STATUS = `${process.env.STATE_DIR ?? "/var/lib/solana-hack"}/status/sidecar.json`;
const ACCOUNTS = (process.env.SIDECAR_ACCOUNTS ?? "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC").split(",");
const EVERY_MS = Number(process.env.SIDECAR_MS ?? 3000);

// Never let the upstream URL (it carries the key) reach a log line.
const scrub = (s) => String(s).split(UPSTREAM).join("<upstream>").replace(/api-key=[^&\s"']+/gi, "api-key=<redacted>");

const SLOT_WINDOW_BACK = 2_000_000n; // ~9 days of slots
function rebaseSlots(buf, mainnetSlot, forkSlot) {
  const delta = BigInt(mainnetSlot) - BigInt(forkSlot);
  if (delta === 0n) return 0;
  const lo = BigInt(mainnetSlot) - SLOT_WINDOW_BACK, hi = BigInt(mainnetSlot) + 1000n;
  let n = 0;
  for (let o = 0; o + 8 <= buf.length; o += 8) {
    const v = buf.readBigUInt64LE(o);
    if (v >= lo && v <= hi) { let r = v - delta; if (r > BigInt(forkSlot)) r = BigInt(forkSlot); buf.writeBigUInt64LE(r, o); n++; }
  }
  return n;
}

async function call(url, method, params, timeoutMs = 10_000) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

// Every 5 minutes: keep the Jito stake pool account on the fork in step with mainnet. The vault values deposits and
// measures reward growth from this account's rate (total_lamports / pool_token_supply, read by stake_rate). Without a
// refresh, the fork would keep the rate it cloned at boot all day; with it, JitoSOL's rate on the fork follows mainnet's
// once per epoch (as the app and docs say). We copy the mainnet account only when mainnet's last_update_epoch is newer
// than the fork's, so it happens about once per epoch.
const POOL = "Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb", POOL_EPOCH_OFFSET = 274;
let poolAt = 0, poolCopies = 0;
async function refreshPool() {
  if (Date.now() - poolAt < 300_000) return;
  poolAt = Date.now();
  try {
    const [m, f] = await Promise.all([
      call(UPSTREAM, "getAccountInfo", [POOL, { encoding: "base64", commitment: "confirmed" }]),
      call(FORK, "getAccountInfo", [POOL, { encoding: "base64", commitment: "confirmed" }]),
    ]);
    if (!m?.value || !f?.value) return;
    const md = Buffer.from(m.value.data[0], "base64"), fd = Buffer.from(f.value.data[0], "base64");
    if (md.readBigUInt64LE(POOL_EPOCH_OFFSET) <= fd.readBigUInt64LE(POOL_EPOCH_OFFSET)) return;
    await call(FORK, "surfnet_setAccount", [POOL, { lamports: m.value.lamports, owner: m.value.owner, executable: m.value.executable, data: md.toString("hex") }]);
    poolCopies++;
    console.log(`${new Date().toISOString()} stake pool refreshed on the fork: last_update_epoch ${fd.readBigUInt64LE(POOL_EPOCH_OFFSET)} -> ${md.readBigUInt64LE(POOL_EPOCH_OFFSET)} (copy ${poolCopies})`);
  } catch (e) { console.log(`${new Date().toISOString()} pool refresh error ${scrub(e?.cause?.message ?? e).slice(0, 160)}`); }
}

// Once an hour: total staked SOL from Solana mainnet (for the landing page). Two upstream calls/hour.
const STAKE_STATUS = `${process.env.STATE_DIR ?? "/var/lib/solana-hack"}/status/mainnet-stake.json`;
let stakeAt = 0;
async function refreshStake() {
  if (Date.now() - stakeAt < 3_600_000) return;
  stakeAt = Date.now();
  try {
    const va = await call(UPSTREAM, "getVoteAccounts", [{ commitment: "finalized" }], 60_000);
    const staked = [...va.current, ...va.delinquent].reduce((s, v) => s + v.activatedStake, 0);
    const slot = await call(UPSTREAM, "getSlot", [{ commitment: "finalized" }]);
    const out = { at: new Date().toISOString(), slot, stakedSol: Math.round(staked / 1e9), validators: va.current.length, source: "Solana mainnet RPC: getVoteAccounts (sum of activated stake)" };
    writeFileSync(`${STAKE_STATUS}.tmp`, JSON.stringify(out)); renameSync(`${STAKE_STATUS}.tmp`, STAKE_STATUS);
    console.log(`${new Date().toISOString()} mainnet stake: ${out.stakedSol} SOL staked across ${out.validators} validators`);
  } catch (e) { stakeAt = Date.now() - 3_300_000; console.log(`${new Date().toISOString()} stake refresh ERROR ${scrub(e).slice(0, 160)}`); }
}

let n = 0, errors = 0, stopping = false, lastDelta = 0, lastForkSlot = 0, lastRebased = 0;
process.on("SIGTERM", () => { stopping = true; });
process.on("SIGINT", () => { stopping = true; });

while (!stopping) {
  const t0 = Date.now();
  try {
    const res = await call(UPSTREAM, "getMultipleAccounts", [ACCOUNTS, { encoding: "base64", commitment: "confirmed" }]);
    const forkSlot = await call(FORK, "getSlot", [{ commitment: "processed" }]);
    let rebased = 0;
    for (let i = 0; i < ACCOUNTS.length; i++) {
      const v = res.value[i];
      if (!v) continue;
      const buf = Buffer.from(v.data[0], "base64");
      rebased += rebaseSlots(buf, res.context.slot, forkSlot);
      await call(FORK, "surfnet_setAccount", [ACCOUNTS[i], {
        lamports: v.lamports, owner: v.owner, executable: v.executable, data: buf.toString("hex"),
      }]);
    }
    lastDelta = res.context.slot - forkSlot; lastForkSlot = forkSlot; lastRebased = rebased;
    n++;
    const tmp = `${STATUS}.tmp`;
    writeFileSync(tmp, JSON.stringify({ lastCopyAt: new Date().toISOString(), mainnetSlot: res.context.slot, forkSlot: lastForkSlot, slotDelta: lastDelta, rebasedFields: lastRebased, copies: n, errors, pid: process.pid }));
    renameSync(tmp, STATUS);
    if (n === 1 || n % 100 === 0) console.log(`${new Date().toISOString()} copy#${n} mainnet_slot=${res.context.slot} fork_slot=${lastForkSlot} delta=${lastDelta} rebased=${lastRebased} ms=${Date.now() - t0}`);
  } catch (e) {
    errors++;
    console.log(`${new Date().toISOString()} ERROR ${scrub(e?.cause?.message ?? e).slice(0, 200)}`);
  }
  refreshStake(); // not awaited: never delays the oracle copy
  refreshPool();
  await new Promise((r) => setTimeout(r, Math.max(0, EVERY_MS - (Date.now() - t0))));
}
console.log(`${new Date().toISOString()} stopped after ${n} copies`);
