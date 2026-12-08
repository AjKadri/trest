// Public gateway for the fork. Listens on 127.0.0.1:API_PORT behind Caddy (HTTPS).
//   GET  /health          fork, Phoenix, oracle, sidecar and pool status as JSON
//   POST /api/provision   {pubkey} -> funds 0.5 SOL (network fees and rent only) + 80 JitoSOL on the fork (cheatcodes, localhost only)
//   POST /api/onboard     {pubkey} -> FORK-ONLY: our onboarder key approves the vault's Phoenix account for this
//                         wallet (on mainnet this is Phoenix's own onboarding). Signs only that one instruction.
//   POST /  (any path)    JSON-RPC proxy to the fork, standard read/send methods only (no surfnet_* cheatcodes)
//   WebSocket (any path)  subscription proxy to the fork, same filtering per message
import http from "node:http";
import { readFileSync } from "node:fs";
import { PublicKey, Keypair, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { fetchPerpAssetMap, createPhoenixClient, Side } from "@ellipsis-labs/rise";
import { WebSocketServer, WebSocket } from "ws";

const PORT = Number(process.env.API_PORT ?? 8861);
const FORK = `http://127.0.0.1:${process.env.FORK_PORT ?? 8899}`;
const FORK_WS = `ws://127.0.0.1:${process.env.FORK_WS_PORT ?? 8900}`;
const STATUS = `${process.env.STATE_DIR ?? "/var/lib/solana-hack"}/status`;
const PROVISION_LAMPORTS = Number(process.env.PROVISION_SOL_LAMPORTS ?? 500_000_000);
const PROVISION_JITOSOL = Number(process.env.PROVISION_JITOSOL ?? 80);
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

// ---------- allowed browser origins ----------
// ALLOWED_ORIGINS (config.env): comma-separated, e.g. https://trest-finance.vercel.app. Localhost is always allowed for
// development. Requests without an Origin header (curl, scripts, server-side SDKs) are not browser requests.
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean));
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const originAllowed = (o) => ALLOWED_ORIGINS.has(o) || LOCAL_ORIGIN.test(o);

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
const ipRpcLimit = bucket(60, 180);         // 60 RPC calls/s per IP, burst 180 (a judging room may share one IP)
// Global ceiling across all IPs, so many clients together can't overload the fork. Checked after the per-IP limit,
// so calls one IP has already been refused for don't use up everyone's share.
const GLOBAL_RPC_PER_SEC = Number(process.env.GLOBAL_RPC_PER_SEC ?? 200);
const globalRpcLimit = bucket(GLOBAL_RPC_PER_SEC, GLOBAL_RPC_PER_SEC * 2);
const rpcStats = { sec: 0, n: 0, peak: 0, ipRefused: 0, globalRefused: 0 };
function rpcLimit(ip, n = 1) {
  if (!ipRpcLimit(ip, n)) { rpcStats.ipRefused += n; return false; }
  if (!globalRpcLimit("*", n)) { rpcStats.globalRefused += n; return false; }
  const s = Math.floor(Date.now() / 1000);
  if (s !== rpcStats.sec) { rpcStats.sec = s; rpcStats.n = 0; }
  rpcStats.n += n; rpcStats.peak = Math.max(rpcStats.peak, rpcStats.n);
  return true;
}
// One line a minute while there is traffic: peak accepted RPC calls in any one second, and calls refused.
setInterval(() => {
  if (rpcStats.peak || rpcStats.ipRefused || rpcStats.globalRefused)
    console.log(`rpc peak=${rpcStats.peak}/s refused per-ip=${rpcStats.ipRefused} global=${rpcStats.globalRefused} (ceiling ${GLOBAL_RPC_PER_SEC}/s)`);
  rpcStats.peak = rpcStats.ipRefused = rpcStats.globalRefused = 0;
}, 60_000).unref();
const provisionLimit = bucket(20 / 3600, 20); // 20 new wallets per IP per hour (the app reuses a stored wallet)
const onboardLimit = bucket(20 / 3600, 20); // 20 per IP per hour (a judging room may share one IP)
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
  if (!provisionLimit(ip)) return json(res, 429, { error: "Too many new test wallets from your network (20 per hour). Wait a few minutes, then reload." }, { "retry-after": "180" });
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

// ---------- onboarding (FORK-ONLY) ----------
const VAULT_PROGRAM = process.env.VAULT_PROGRAM_ID ? new PublicKey(process.env.VAULT_PROGRAM_ID) : null;
const RISK_AUTHORITY = new PublicKey("8wTcJdg4Xw3wnvmBu7Sokn3c2UnnHUhuB5g9sfeCMidR");
let onboarder = null;
try { onboarder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(`${process.env.CREDENTIALS_DIRECTORY}/onboarder`, "utf8")))); } catch {}
const phx = createPhoenixClient({ rpcUrl: FORK, ws: false, exchangeMetadata: { stream: false } });
const toIx = (ix) => new TransactionInstruction({ programId: new PublicKey(ix.programAddress), data: Buffer.from(ix.data ?? []),
  keys: (ix.accounts ?? []).map((a) => ({ pubkey: new PublicKey(a.address), isSigner: a.role >= 2, isWritable: a.role === 1 || a.role === 3 })) });
const flat = (x) => Array.isArray(x) ? x.flatMap(flat) : x?.instructions ? x.instructions.flatMap(flat) : x?.ixs ? x.ixs.flatMap(flat) : [x?.instruction ?? x];

async function onboard(req, res, ip) {
  if (!VAULT_PROGRAM || !onboarder) return json(res, 503, { error: "onboarding not configured" });
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "body must be JSON: {\"pubkey\": \"<base58>\"}" }); }
  let user;
  try { user = new PublicKey(body?.pubkey); } catch { return json(res, 400, { error: "pubkey must be a base58 Solana public key" }); }
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), user.toBuffer()], VAULT_PROGRAM);
  const [authority] = PublicKey.findProgramAddressSync([Buffer.from("authority"), user.toBuffer()], VAULT_PROGRAM);
  const [sub0] = PublicKey.findProgramAddressSync([Buffer.from("trader"), authority.toBuffer(), Buffer.from([0]), Buffer.from([0])], new PublicKey(PHOENIX));
  const acct = async (pk) => (await forkRpc("getAccountInfo", [pk.toBase58(), { encoding: "base64" }]))?.value;
  const v = await acct(vault), t = await acct(sub0);
  // Only a vault PDA's Phoenix account, after the user opened a deposit, and only once.
  if (!v || v.owner !== VAULT_PROGRAM.toBase58()) return json(res, 400, { error: "no vault for this wallet: open a deposit first" });
  if (!t || t.owner !== PHOENIX) return json(res, 400, { error: "vault's Phoenix account not registered yet" });
  const td = Buffer.from(t.data[0], "base64");
  if (!new PublicKey(td.subarray(56, 88)).equals(authority)) return json(res, 400, { error: "Phoenix account is not owned by the vault PDA" });
  // Registration leaves capability flags at 0b000110; onboarding adds bits 3-5 (deposit/withdraw/risk-increasing).
  if ((td.readUInt32LE(96) & 0b111000) === 0b111000) return json(res, 200, { status: "already onboarded" });
  if (!onboardLimit(ip)) return json(res, 429, { error: "rate limited: 20 onboardings per hour per IP" }, { "retry-after": "180" });
  const [permission] = PublicKey.findProgramAddressSync([Buffer.from("permission"), RISK_AUTHORITY.toBuffer(), onboarder.publicKey.toBuffer()], new PublicKey(PHOENIX));
  try {
    const ixs = flat(await phx.ixs.buildOnboardTraderDelegated({ authority: onboarder.publicKey.toBase58(), traderAuthority: authority.toBase58(), permissionAccount: permission.toBase58(), traderPdaIndex: 0, traderSubaccountIndex: 0 })).map(toIx);
    if (ixs.length !== 1 || ixs[0].programId.toBase58() !== PHOENIX) throw new Error("unexpected onboarding instruction");
    const tx = new Transaction().add(...ixs);
    tx.feePayer = onboarder.publicKey;
    tx.recentBlockhash = (await forkRpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash;
    tx.sign(onboarder);
    const sig = await forkRpc("sendTransaction", [tx.serialize().toString("base64"), { encoding: "base64" }]);
    for (let i = 0; i < 30; i++) {
      const st = (await forkRpc("getSignatureStatuses", [[sig]])).value[0];
      if (st?.err) throw new Error(JSON.stringify(st.err));
      if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") break;
      await new Promise((r) => setTimeout(r, 300));
    }
    console.log(`${new Date().toISOString()} onboard ${user.toBase58()} authority ${authority.toBase58()} sig ${sig}`);
    json(res, 200, { status: "onboarded", signature: sig, authority: authority.toBase58(), note: "fork-only: on mainnet this is Phoenix's onboarding" });
  } catch (e) {
    console.log(`${new Date().toISOString()} onboard_error ${user.toBase58()} ${String(e).slice(0, 200)}`);
    json(res, 502, { error: "onboarding failed, try again in a minute" });
  }
}

// ---------- projection data (read-only, real mainnet history) ----------
// JitoSOL's daily APY from DeFiLlama's yields API (pool = Jito liquid staking, JitoSOL). Cached 6 h.
const LLAMA_POOL = "0e7d0722-9054-4907-8593-567b353c0900";
let projectionCache = { at: 0, body: null };
async function projection() {
  if (projectionCache.body && Date.now() - projectionCache.at < 6 * 3600_000) return projectionCache.body;
  const r = await fetch(`https://yields.llama.fi/chart/${LLAMA_POOL}`, { signal: AbortSignal.timeout(20_000) });
  const rows = ((await r.json()).data ?? []).filter((x) => typeof x.apy === "number").map((x) => ({ date: x.timestamp.slice(0, 10), apy: +x.apy.toFixed(3) }));
  const year = rows.slice(-365);
  const avg = (a) => a.reduce((s, x) => s + x.apy, 0) / a.length;
  const rolling = [];
  for (let i = 30; i <= year.length; i++) rolling.push(avg(year.slice(i - 30, i)));
  const body = {
    source: "DeFiLlama yields API, JitoSOL (Jito liquid staking) daily APY",
    sourceUrl: `https://defillama.com/yields/pool/${LLAMA_POOL}`,
    fetchedAt: new Date().toISOString(),
    from: year[0]?.date, to: year[year.length - 1]?.date,
    latestApy: year[year.length - 1]?.apy,
    avgApy12m: +avg(year).toFixed(3),
    low30dAvgApy: +Math.min(...rolling).toFixed(3),
    high30dAvgApy: +Math.max(...rolling).toFixed(3),
    series: year,
  };
  projectionCache = { at: Date.now(), body };
  return body;
}

let healthCache = { at: 0, body: null };

// ---------- trade check ----------
// Every 60 s, SIMULATE (never send) a 0.01 SOL market order from the fork's health trader. Signatures are not
// verified in simulation, so the gateway needs only the trader's public key. Red after two failures in a row.
const tradeCheck = { tradingOk: null, lastSimulationOk: null, consecutiveFails: 0, lastError: null, checkedAt: null, everyS: 60 };
async function runTradeCheck() {
  try {
    const ht = readJson("health-trader.json");
    if (!ht?.pubkey) throw new Error("health trader not set up");
    // Same 1% price limit the app uses: with no liquidity near the price (e.g. the fork market maker down), this fails.
    const pam = await forkRpc("getAccountInfo", ["2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC", { encoding: "base64", dataSlice: { offset: 0, length: 96 } }]);
    const markUsd = Number(Buffer.from(pam.value.data[0], "base64").readBigUInt64LE(88)) / 100;
    // Both directions: a buy (opening a long, closing a short) and a sell (opening a short, closing a long).
    for (const [side, lim, name] of [[Side.Bid, 1.01, "buy"], [Side.Ask, 0.99, "sell"]]) {
      const packet = await phx.orderPackets.buildMarketOrderPacket({ symbol: "SOL", side, baseUnits: "0.01", priceLimitUsd: (markUsd * lim).toFixed(2) });
      const ixs = flat(await phx.ixs.buildPlaceMarketOrder({ authority: ht.pubkey, symbol: "SOL", orderPacket: packet, traderPdaIndex: 0, traderSubaccountIndex: 0 })).map(toIx);
      // Same compute limit the app uses, so a failure reports Phoenix's real reason, not "out of compute".
      const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs);
      tx.feePayer = new PublicKey(ht.pubkey);
      tx.recentBlockhash = (await forkRpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash;
      const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
      const r = await forkRpc("simulateTransaction", [raw, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" }]);
      if (r.value.err) {
        const logs = r.value.logs ?? [];
        throw new Error(`${name}: ` + (logs.filter((l) => /Error|PANIC|failed|Denied|stale|Unavailable|Insufficient/i.test(l) && !/Punishment applied/.test(l)).slice(-2).join(" | ") || JSON.stringify(r.value.err)));
      }
    }
    tradeCheck.lastSimulationOk = true; tradeCheck.consecutiveFails = 0; tradeCheck.lastError = null;
  } catch (e) {
    tradeCheck.lastSimulationOk = false; tradeCheck.consecutiveFails++; tradeCheck.lastError = String(e?.message ?? e).slice(0, 240);
  }
  tradeCheck.checkedAt = new Date().toISOString();
  healthCache.at = 0;
}
setTimeout(() => { runTradeCheck(); setInterval(runTradeCheck, 60_000); }, 5_000);

// Trading is OK unless the simulated order failed twice in a row, or the oracle is older than 60 s (Phoenix
// penalises stale prices, the vault refuses new advances, and the fork market maker has pulled its quotes).
// The real book near the mark (read from chain by the market maker every 5 s) must also hold at least BOOK_MIN_SOL
// on each side within 1% of the mark (the app's largest order is 3x a $150 balance, ~7.5 SOL), with a spread of at
// most BOOK_MAX_SPREAD_BPS. A missing or 30 s old book reading counts as failing.
const BOOK_MIN_SOL = 10, BOOK_MAX_SPREAD_BPS = 50;
function bookProblem() {
  const b = readJson("mm.json")?.book;
  if (!b?.at || Date.now() - Date.parse(b.at) > 30_000) return "order book reading missing or older than 30 s";
  if (b.bidSol1pct < BOOK_MIN_SOL) return `bids within 1% of the mark: ${b.bidSol1pct} SOL (min ${BOOK_MIN_SOL})`;
  if (b.askSol1pct < BOOK_MIN_SOL) return `asks within 1% of the mark: ${b.askSol1pct} SOL (min ${BOOK_MIN_SOL})`;
  if (b.spreadBps == null || b.spreadBps > BOOK_MAX_SPREAD_BPS) return `spread ${b.spreadBps ?? "?"} bps (max ${BOOK_MAX_SPREAD_BPS})`;
  return null;
}
function tradingVerdict(oracleAgeSec) {
  const stale = oracleAgeSec == null || oracleAgeSec > 60;
  const book = bookProblem();
  const ok = tradeCheck.consecutiveFails < 2 && !stale && !book;
  return { ...tradeCheck, tradingOk: (tradeCheck.checkedAt ? tradeCheck.consecutiveFails < 2 : true) && !stale && !book, oracleAgeSec, book: readJson("mm.json")?.book ?? null, reason: ok ? null : stale ? `oracle ${oracleAgeSec ?? "?"} s old (max 60)` : book ?? "simulated order failed twice in a row" };
}

// ---------- health ----------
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
    out.oracle.forkSlotAtCopy = side.forkSlot; out.oracle.mainnetMinusForkSlots = side.slotDelta;
    if (out.oracle.solOnchainUpdateSlot && side.forkSlot) out.oracle.onchainLagSlots = side.forkSlot - out.oracle.solOnchainUpdateSlot;
    out.oracle.stale = out.oracle.ageSec > ORACLE_STALE_SEC;
  }
  // The gateway runs as an unprivileged dynamic user, so it checks the sidecar's PID from its status file
  // against /proc (the process must exist and be sidecar.mjs) instead of asking systemd.
  let alive = false;
  try { alive = !!side?.pid && readFileSync(`/proc/${side.pid}/cmdline`, "utf8").includes("sidecar.mjs"); } catch {}
  out.sidecar = { running: alive, pid: side?.pid ?? null, copies: side?.copies ?? 0, errors: side?.errors ?? 0 };

  out.vault = { programId: VAULT_PROGRAM?.toBase58() ?? null, deployed: false, onboarding: !!onboarder };
  if (VAULT_PROGRAM && out.fork.up) {
    const p = await forkRpc("getAccountInfo", [VAULT_PROGRAM.toBase58(), { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]).catch(() => null);
    out.vault.deployed = !!p?.value?.executable;
  }
  out.trading = tradingVerdict(out.oracle.ageSec);
  const mm = readJson("mm.json");
  out.marketMaker = mm ? { note: "fork-only demo liquidity; on mainnet, Phoenix's own market makers provide liquidity", ...mm, ageSec: Math.round((Date.now() - Date.parse(mm.at)) / 1000) } : null;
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
    vaultDeployed: out.vault.deployed,
    tradingOk: out.trading.tradingOk,
    marketMakerQuoting: !!(out.marketMaker?.quoting && out.marketMaker.ageSec < 30),
  };
  out.ok = Object.values(out.checks).every(Boolean);
  healthCache = { at: Date.now(), body: out };
  return out;
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const ip = clientIp(req);
  const url = new URL(req.url, "http://x");
  // CORS: browser requests (they carry Origin) only from the allowed origins; others are refused outright.
  const origin = req.headers.origin;
  if (origin && !originAllowed(origin)) return json(res, 403, { error: "origin not allowed" });
  if (origin) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
    res.setHeader("access-control-allow-headers", "content-type, solana-client");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader("access-control-max-age", "600");
  }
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
    if (url.pathname === "/api/projection" && req.method === "GET") {
      if (!healthLimit(ip)) return json(res, 429, { error: "rate limited" });
      try { return json(res, 200, await projection(), { "cache-control": "public, max-age=3600" }); }
      catch { return json(res, 502, { error: "projection data unavailable right now" }); }
    }
    if (url.pathname === "/api/proof" && req.method === "GET") {
      // For the landing page: total SOL staked on mainnet (hourly, from the chain) and today's real fork transactions.
      if (!healthLimit(ip)) return json(res, 429, { error: "rate limited" });
      return json(res, 200, { stake: readJson("mainnet-stake.json"), proof: readJson("proof.json"), resetSchedule: "daily 00:00 UTC" }, { "cache-control": "public, max-age=60" });
    }
    if (url.pathname === "/api/onboard") {
      if (req.method !== "POST") return json(res, 405, { error: "POST only" });
      return await onboard(req, res, ip);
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
  if (req.headers.origin && !originAllowed(req.headers.origin)) { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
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
