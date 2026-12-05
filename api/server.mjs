// Public gateway for the fork. Listens on 127.0.0.1:API_PORT behind Caddy (HTTPS).
//   GET  /health          fork, Phoenix, oracle, sidecar and pool status as JSON
//   POST /api/provision   {pubkey} -> funds 0.05 SOL + 20 JitoSOL on the fork (cheatcodes, localhost only)
//   POST /  (any path)    JSON-RPC proxy to the fork, standard read/send methods only (no surfnet_* cheatcodes)
//   WebSocket (any path)  subscription proxy to the fork, same filtering per message
import http from "node:http";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { fetchPerpAssetMap } from "@ellipsis-labs/rise";
import { WebSocketServer, WebSocket } from "ws";

const PORT = Number(process.env.API_PORT ?? 8861);
const FORK = `http://127.0.0.1:${process.env.FORK_PORT ?? 8899}`;
const FORK_WS = `ws://127.0.0.1:${process.env.FORK_WS_PORT ?? 8900}`;
const STATUS = `${process.env.STATE_DIR ?? "/var/lib/solana-hack"}/status`;
const PROVISION_LAMPORTS = Number(process.env.PROVISION_SOL_LAMPORTS ?? 50_000_000);
const PROVISION_JITOSOL = Number(process.env.PROVISION_JITOSOL ?? 20);
const JITOSOL = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";
const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const ORACLE_STALE_SEC = 30;
const MAX_BODY = 256 * 1024;
const MAX_BATCH = 20;

// Standard Solana RPC methods the browser may use. Everything else (surfnet_* cheatcodes, requestAirdrop,
// getProgramAccounts which would hammer the upstream through lazy loading) is refused.
const HTTP_METHODS = new Set([
  "getAccountInfo", "getBalance", "getBlock", "getBlockHeight", "getBlockTime", "getBlocks", "getBlocksWithLimit",
  "getEpochInfo", "getEpochSchedule", "getFeeForMessage", "getFirstAvailableBlock", "getGenesisHash", "getHealth",
  "getIdentity", "getLatestBlockhash", "getMinimumBalanceForRentExemption", "getMultipleAccounts",
  "getRecentPerformanceSamples", "getRecentPrioritizationFees", "getSignatureStatuses", "getSignaturesForAddress",
  "getSlot", "getStakeMinimumDelegation", "getTokenAccountBalance", "getTokenAccountsByOwner", "getTokenSupply",
  "getTransaction", "getTransactionCount", "getVersion", "isBlockhashValid", "minimumLedgerSlot",
  "sendTransaction", "simulateTransaction",
]);
const WS_METHODS = new Set([
  "accountSubscribe", "accountUnsubscribe", "logsSubscribe", "logsUnsubscribe", "signatureSubscribe",
  "signatureUnsubscribe", "slotSubscribe", "slotUnsubscribe", "rootSubscribe", "rootUnsubscribe",
]);

// ---------- rate limiting (in memory, per client IP) ----------
function bucket(ratePerSec, burst) {
  const m = new Map();
  return (ip, cost = 1) => {
    const now = Date.now();
    const b = m.get(ip) ?? { t: now, tokens: burst };
    b.tokens = Math.min(burst, b.tokens + ((now - b.t) / 1000) * ratePerSec);
    b.t = now;
    if (m.size > 50_000) m.clear();
    if (b.tokens < cost) { m.set(ip, b); return false; }
    b.tokens -= cost; m.set(ip, b); return true;
  };
}
const rpcLimit = bucket(20, 60);            // 20 RPC calls/s, burst 60
const provisionLimit = bucket(3 / 3600, 3); // 3 per hour
const healthLimit = bucket(2, 10);
const wsConns = new Map();
const MAX_WS_PER_IP = 8;

// Caddy overwrites X-Forwarded-For with the real client IP; trust it only from localhost.
function clientIp(req) {
  const peer = req.socket.remoteAddress ?? "";
  const xff = req.headers["x-forwarded-for"];
  if (xff && (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1")) return String(xff).split(",").pop().trim();
  return peer;
}

// ---------- helpers ----------
const json = (res, code, body, extra = {}) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...extra });
  res.end(JSON.stringify(body));
};
const rpcErr = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function forkRpc(method, params = []) {
  const r = await fetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message ?? JSON.stringify(j.error)}`);
  return j.result;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error("body too large"), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const readJson = (name) => { try { return JSON.parse(readFileSync(`${STATUS}/${name}`, "utf8")); } catch { return null; } };

// ---------- JSON-RPC proxy ----------
function checkCalls(parsed, allowed) {
  const calls = Array.isArray(parsed) ? parsed : [parsed];
  if (calls.length === 0 || calls.length > MAX_BATCH) return rpcErr(null, -32600, `batch must have 1-${MAX_BATCH} calls`);
  for (const c of calls) {
    if (!c || typeof c !== "object" || typeof c.method !== "string") return rpcErr(c?.id, -32600, "invalid request");
    if (!allowed.has(c.method)) return rpcErr(c.id, -32601, `method not allowed on the public endpoint: ${c.method.slice(0, 64)}`);
  }
  return null;
}

async function proxyRpc(req, res, ip) {
  let body;
  try { body = await readBody(req); } catch (e) { return json(res, e.code ?? 400, rpcErr(null, -32600, e.message)); }
  let parsed;
  try { parsed = JSON.parse(body); } catch { return json(res, 400, rpcErr(null, -32700, "parse error")); }
  const n = Array.isArray(parsed) ? parsed.length : 1;
  if (!rpcLimit(ip, n)) return json(res, 429, rpcErr(parsed?.id, -32005, "rate limited"), { "retry-after": "1" });
  const bad = checkCalls(parsed, HTTP_METHODS);
  if (bad) return json(res, 403, bad);
  try {
    const r = await fetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(30_000) });
    res.writeHead(r.status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch {
    json(res, 502, rpcErr(parsed?.id, -32000, "fork unavailable (it resets daily at 00:00 UTC)"));
  }
}

// ---------- provisioning ----------
async function balances(pubkey) {
  const sol = await forkRpc("getBalance", [pubkey]);
  const toks = await forkRpc("getTokenAccountsByOwner", [pubkey, { mint: JITOSOL }, { encoding: "jsonParsed" }]);
  const jito = toks.value.reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.uiAmount ?? 0), 0);
  return { sol: sol.value / 1e9, jitosol: jito };
}

async function provision(req, res, ip) {
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "body must be JSON: {\"pubkey\": \"<base58>\"}" }); }
  const pk = body?.pubkey;
  if (typeof pk !== "string" || pk.length < 32 || pk.length > 44 || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(pk)) return json(res, 400, { error: "pubkey must be a base58 Solana public key" });
  let key;
  try { key = new PublicKey(pk); } catch { return json(res, 400, { error: "pubkey is not a valid public key" }); }
  if (!PublicKey.isOnCurve(key.toBytes())) return json(res, 400, { error: "pubkey must be a wallet key (on the ed25519 curve), not a program address" });
  const existing = await forkRpc("getAccountInfo", [pk, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]).catch(() => null);
  if (existing?.value && existing.value.owner !== "11111111111111111111111111111111") return json(res, 400, { error: "pubkey is not a plain wallet account" });
  if (!provisionLimit(ip)) return json(res, 429, { error: "rate limited: 3 wallets per hour per IP" }, { "retry-after": "1200" });
  try {
    // Top up to exactly the provisioned amounts (idempotent; never adds on top of an existing balance).
    await forkRpc("surfnet_setAccount", [pk, { lamports: PROVISION_LAMPORTS }]);
    await forkRpc("surfnet_setTokenAccount", [pk, JITOSOL, { amount: PROVISION_JITOSOL * 1e9 }]);
    const b = await balances(pk);
    console.log(`${new Date().toISOString()} provision ${pk} sol=${b.sol} jitosol=${b.jitosol}`);
    json(res, 200, { pubkey: pk, balances: b, network: "mainnet fork (test funds, resets daily 00:00 UTC)" });
  } catch (e) {
    console.log(`${new Date().toISOString()} provision_error ${pk} ${String(e).slice(0, 200)}`);
    json(res, 502, { error: "fork unavailable, try again in a minute" });
  }
}

// ---------- health ----------
let healthCache = { at: 0, body: null };
async function health() {
  if (Date.now() - healthCache.at < 2000 && healthCache.body) return healthCache.body;
  const out = { ok: false, checkedAt: new Date().toISOString() };
  const markets = readJson("markets.json"), pool = readJson("pool.json"), side = readJson("sidecar.json");
  const startedAt = (() => { try { return readFileSync(`${STATUS}/fork-started-at`, "utf8").trim(); } catch { return null; } })();
  try {
    const slot = await forkRpc("getSlot");
    out.fork = { up: true, slot, startedAt, uptimeSec: startedAt ? Math.round((Date.now() - Date.parse(startedAt)) / 1000) : null };
  } catch { out.fork = { up: false, startedAt }; }
  out.lastReset = readJson("last-reset.json");
  out.lastBoot = readJson("last-boot.json");
  out.resetSchedule = "daily 00:00 UTC";

  out.phoenix = { programLoaded: false, solPerpMarketLoaded: false };
  out.oracle = { ageSec: null, stale: true };
  if (out.fork.up) {
    const prog = await forkRpc("getAccountInfo", [PHOENIX, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]).catch(() => null);
    out.phoenix.programLoaded = !!prog?.value?.executable;
    if (markets?.solPerpMarket) {
      const m = await forkRpc("getAccountInfo", [markets.solPerpMarket, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]).catch(() => null);
      out.phoenix.solPerpMarketLoaded = m?.value?.owner === PHOENIX;
      out.phoenix.solPerpMarket = markets.solPerpMarket;
    }
    if (markets?.perpAssetMap) {
      try {
        // Oracle age: time since the sidecar last copied mainnet's oracle state into the fork,
        // cross-checked against the SOL oracle's on-chain last-update slot.
        const fetcher = { fetchAccount: async (a) => { const r = await forkRpc("getAccountInfo", [String(a), { encoding: "base64" }]); return { data: new Uint8Array(Buffer.from(r.value.data[0], "base64")) }; } };
        const pam = await fetchPerpAssetMap({ client: fetcher, address: markets.perpAssetMap });
        const entries = pam.metadata.entries ?? pam.metadata;
        const sol = entries.find((e) => String(e.key ?? e[0]).replace(/\0/g, "") === "SOL");
        const op = (sol.value ?? sol[1]).oraclePrice;
        out.oracle.solOnchainUpdateSlot = Number(op.priceSequenceNumber.lastUpdateSlot);
        out.oracle.solMarkTicks = Number(op.markPrice.price.ticks);
      } catch (e) { out.oracle.decodeError = String(e).slice(0, 120); }
    }
  }
  if (side?.lastCopyAt) {
    out.oracle.ageSec = Math.round((Date.now() - Date.parse(side.lastCopyAt)) / 1000);
    out.oracle.mainnetSlotAtCopy = side.mainnetSlot;
    if (out.oracle.solOnchainUpdateSlot) out.oracle.onchainLagSlots = side.mainnetSlot - out.oracle.solOnchainUpdateSlot;
    out.oracle.stale = out.oracle.ageSec > ORACLE_STALE_SEC;
  }
  // The gateway runs as an unprivileged dynamic user, so it checks the sidecar's PID from its status file
  // against /proc (the process must exist and be sidecar.mjs) instead of asking systemd.
  let alive = false;
  try { alive = !!side?.pid && readFileSync(`/proc/${side.pid}/cmdline`, "utf8").includes("sidecar.mjs"); } catch {}
  out.sidecar = { running: alive, pid: side?.pid ?? null, copies: side?.copies ?? 0, errors: side?.errors ?? 0 };

  out.pool = { address: pool?.address ?? null, usdc: null };
  if (pool?.usdcAta && out.fork.up) {
    const b = await forkRpc("getTokenAccountBalance", [pool.usdcAta]).catch(() => null);
    out.pool.usdc = b ? Number(b.value.uiAmountString) : null;
  }
  out.checks = {
    forkUp: !!out.fork.up,
    phoenixProgram: out.phoenix.programLoaded,
    solPerpMarket: out.phoenix.solPerpMarketLoaded,
    oracleFresh: !out.oracle.stale,
    sidecarRunning: out.sidecar.running,
    poolFunded: (out.pool.usdc ?? 0) > 0,
  };
  out.ok = Object.values(out.checks).every(Boolean);
  healthCache = { at: Date.now(), body: out };
  return out;
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const ip = clientIp(req);
  const url = new URL(req.url, "http://x");
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type, solana-client");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  try {
    if (url.pathname === "/health" && req.method === "GET") {
      if (!healthLimit(ip)) return json(res, 429, { error: "rate limited" });
      const h = await health();
      return json(res, h.ok ? 200 : 503, h);
    }
    if (url.pathname === "/api/provision") {
      if (req.method !== "POST") return json(res, 405, { error: "POST only" });
      return await provision(req, res, ip);
    }
    if (req.method === "POST") return await proxyRpc(req, res, ip);
    if (req.method === "GET" && url.pathname === "/") return json(res, 200, { service: "mainnet fork RPC (test funds, resets daily 00:00 UTC)", health: "/health" });
    json(res, 404, { error: "not found" });
  } catch (e) {
    console.log(`${new Date().toISOString()} error ${req.method} ${url.pathname} ${String(e).slice(0, 200)}`);
    if (!res.headersSent) json(res, 500, { error: "internal error" });
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on("upgrade", (req, socket, head) => {
  const ip = clientIp(req);
  if ((wsConns.get(ip) ?? 0) >= MAX_WS_PER_IP) { socket.end("HTTP/1.1 429 Too Many Requests\r\n\r\n"); return; }
  wss.handleUpgrade(req, socket, head, (client) => {
    wsConns.set(ip, (wsConns.get(ip) ?? 0) + 1);
    const upstream = new WebSocket(FORK_WS);
    const queue = [];
    upstream.on("open", () => { for (const m of queue.splice(0)) upstream.send(m); });
    upstream.on("message", (m) => { if (client.readyState === WebSocket.OPEN) client.send(m.toString()); });
    const closeBoth = () => { client.terminate(); upstream.terminate(); };
    upstream.on("close", closeBoth); upstream.on("error", closeBoth);
    client.on("close", () => { upstream.terminate(); wsConns.set(ip, Math.max(0, (wsConns.get(ip) ?? 1) - 1)); });
    client.on("error", () => upstream.terminate());
    client.on("message", (m) => {
      let parsed;
      try { parsed = JSON.parse(m.toString()); } catch { return client.send(JSON.stringify(rpcErr(null, -32700, "parse error"))); }
      if (!rpcLimit(ip, Array.isArray(parsed) ? parsed.length : 1)) return client.send(JSON.stringify(rpcErr(parsed?.id, -32005, "rate limited")));
      const bad = checkCalls(parsed, WS_METHODS);
      if (bad) return client.send(JSON.stringify(bad));
      const s = JSON.stringify(parsed);
      upstream.readyState === WebSocket.OPEN ? upstream.send(s) : queue.push(s);
    });
  });
});

server.listen(PORT, "127.0.0.1", () => console.log(`${new Date().toISOString()} gateway on 127.0.0.1:${PORT} -> fork ${FORK}`));
