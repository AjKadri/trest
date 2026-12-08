import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  AppError, PAUSED, V, api, chain, clearWallet, explain, exportKey, fmtMonth, fmtSol, fmtUsd, loadWallet, newWallet,
  readState, saveWallet, settleReady, solValue, term, advanceCap, target, RPC_URL, API_URL, NETWORK_DOWN, type State, type Wallet,
} from "./lib.ts";
import { HoldButton } from "./Hold.tsx";
import { COPY, LIMITS_FULL } from "./copy.ts";
import { CopyBtn, Intro, Projection, StakeFlow, TxView } from "./parts.tsx";

type Toast = { id: number; text: string; status: "pending" | "ok" | "fail"; sig?: string | null; detail?: string };
type Split = ReturnType<typeof V.decodeExitSplit>;
const MAX_LEVERAGE = 3;
const EXIT_TOLERANCE_BPS = 2n; // the binding minimum is the confirmed quote minus 0.02%
const INTRO_KEY = "trest.introSeen.v1";
const seenIntro = () => { try { return localStorage.getItem(INTRO_KEY) === "1"; } catch { return false; } };

export default function App() {
  // Make the test wallet on the very first render (not in an effect), so the header doesn't grow afterwards.
  const [wallet, setWallet] = useState<Wallet | null>(() => loadWallet() ?? newWallet());
  const [health, setHealth] = useState<any>(null);
  const [st, setSt] = useState<State | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [resetSeen, setResetSeen] = useState(false);
  const [intro, setIntro] = useState(() => !seenIntro());
  const [tab, setTab] = useState<"trade" | "status" | "projection">("trade");
  // /app/?tx=<signature> opens the in-app transaction view directly (used by the landing page proof links).
  const [txView, setTxView] = useState<string | null>(() => new URLSearchParams(location.search).get("tx"));
  const [exitResult, setExitResult] = useState<{ minBack: bigint; executed: Split | null; sig: string | null } | null>(null);
  const toastId = useRef(0);
  const programId = useMemo(() => (health?.vault?.programId ? new PublicKey(health.vault.programId) : null), [health?.vault?.programId]);

  // ---------------------------------------------------------------- polling
  // Network state: consecutive failures to reach the gateway (/health). Never fail silently.
  const [netFails, setNetFails] = useState(0);
  // Advance flow in flight: [step, label]. While set, progress shows instead of the "Finish taking your advance" banner.
  const [advStep, setAdvStep] = useState<[number, string] | null>(null);
  const refreshHealth = useCallback(async () => {
    try {
      const r = await fetch(`${API_URL}/health`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (r.status === 429) return; // rate limited: the gateway is up, keep the last health
      setHealth(await r.json()); setNetFails(0);
    } catch { setNetFails((n) => n + 1); }
  }, []);
  const refresh = useCallback(async () => {
    if (!wallet || !programId) return null;
    try { const s = await readState(programId, wallet.kp.publicKey); setSt(s); return s; } catch { return null; }
  }, [wallet, programId]);
  useEffect(() => { refreshHealth(); const t = setInterval(refreshHealth, netFails > 0 ? 5_000 : 10_000); return () => clearInterval(t); }, [refreshHealth, netFails > 0]); // eslint-disable-line
  useEffect(() => { refresh(); const t = setInterval(refresh, 3_000); return () => clearInterval(t); }, [refresh]);
  // Countdown to the daily reset (00:00 UTC), measured on the server's clock (/health.checkedAt).
  const clockOff = useRef(0);
  useEffect(() => { if (health?.checkedAt) clockOff.current = Date.parse(health.checkedAt) - Date.now(); }, [health?.checkedAt]);
  const [resetMs, setResetMs] = useState<number | null>(null);
  useEffect(() => {
    const f = () => { const n = Date.now() + clockOff.current, d = new Date(n); setResetMs(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - n); };
    f(); const t = setInterval(f, 15_000); return () => clearInterval(t);
  }, []);
  const resetWarned = useRef(false);
  useEffect(() => {
    if (resetMs !== null && resetMs <= 30 * 60_000 && !resetWarned.current && wallet && !intro) {
      resetWarned.current = true;
      toast({ text: `The fork resets in ${Math.max(1, Math.round(resetMs / 60_000))} min (00:00 UTC). Positions and balances will start fresh; you can start again after.`, status: "pending" });
    }
  }); // eslint-disable-line
  const forkStarted = health?.fork?.startedAt ? Date.parse(health.fork.startedAt) : 0;
  useEffect(() => { if (wallet?.provisioned && forkStarted > Date.parse(wallet.createdAt)) setResetSeen(true); }, [forkStarted, wallet]);

  // ---------------------------------------------------------------- wallet
  const provision = useCallback(async (w: Wallet) => {
    setBusy("Funding your test wallet…");
    try { await api("/api/provision", { pubkey: w.kp.publicKey.toBase58() }); const p = { ...w, provisioned: true }; saveWallet(p); setWallet(p); setError(null); }
    catch (e: any) { setError(e instanceof AppError ? e : new AppError("other", String(e?.message ?? e))); }
    finally { setBusy(null); }
  }, []);
  // Fund the test wallet on first visit, and again as soon as the network is back if that failed.
  useEffect(() => { if (wallet && !wallet.provisioned && netFails === 0 && !busy) provision(wallet); }, [netFails === 0, health === null]); // eslint-disable-line
  const startOver = () => { clearWallet(); setSt(null); setResetSeen(false); setError(null); setExitResult(null); setTab("trade"); const w = newWallet(); setWallet(w); provision(w); };

  // ---------------------------------------------------------------- transactions: outcome first, then the in-app tx view
  const toast = (t: Omit<Toast, "id">) => { const id = ++toastId.current; setToasts((x) => [...x.slice(-2), { ...t, id }]); return id; };
  const upd = (id: number, t: Partial<Toast>) => {
    setToasts((x) => x.map((y) => (y.id === id ? { ...y, ...t } : y)));
    if (t.status === "ok") setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), 8000);
  };
  const send = async (pending: string, done: string, ixs: TransactionInstruction[], extra: Keypair[] = [], retryNoLiquidity = false) => {
    const id = toast({ text: pending, status: "pending" });
    let r = await chain.send(pending, ixs, [wallet!.kp, ...extra]);
    // Trades only: rejected before sending because the book was briefly empty (the demo market maker requotes every
    // few seconds). Nothing was sent, so trying again cannot trade twice. Up to 3 more tries over about 6 seconds.
    for (let i = 0; retryNoLiquidity && i < 3 && !r.ok && !r.sig && /OrderIocMinimumNotMet/.test(`${r.err ?? ""} ${(r.logs ?? []).join(" ")}`); i++) {
      await new Promise((res) => setTimeout(res, 2000));
      r = await chain.send(pending, ixs, [wallet!.kp, ...extra]);
    }
    // The 30 s confirmation wait ran out: that says nothing about the outcome. Look the transaction up by signature
    // until it is found, or until it can no longer land (a fork blockhash expires after ~150 blocks, about 40 s).
    // Never resent: a retry by the user re-reads the chain first.
    if (!r.ok && /not confirmed in|block height exceeded/i.test(r.err ?? "")) {
      const sig = r.err!.match(/signature ([1-9A-HJ-NP-Za-km-z]{80,90})/)?.[1];
      if (sig) {
        const found = await findBySignature(sig);
        if (found === null) { upd(id, { text: COPY.TX_EXPIRED, status: "fail", detail: `${pending.replace(/…$/, "")} · stopped` }); throw new AppError("other", COPY.TX_EXPIRED); }
        const custom = (found as any)?.InstructionError?.[1]?.Custom;
        r = found === "ok" ? { ...r, ok: true, sig } : { ...r, sig, err: custom !== undefined ? `custom program error: 0x${custom.toString(16)}` : JSON.stringify(found) };
      }
    }
    if (r.ok) { upd(id, { text: done, status: "ok", sig: r.sig }); return r; }
    const e = explain(r);
    // 6016 (price moved past the exit tolerance): the exit panel says so inline with a fresh quote, so no toast.
    if (e.code === 6016) setToasts((x) => x.filter((y) => y.id !== id));
    else upd(id, { text: e.message, status: "fail", sig: r.sig, detail: pending.replace(/…$/, "") });
    throw e;
  };
  // "ok" if it landed, its error if it landed and failed, null if it can no longer land.
  const findBySignature = async (sig: string): Promise<"ok" | object | null> => {
    for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((res) => setTimeout(res, 2000))) {
      try {
        const st = (await chain.conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
        if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return st.err ? (st.err as object) : "ok";
      } catch { /* keep looking */ }
    }
    return null;
  };
  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what); setError(null);
    try { await fn(); } catch (e: any) { setError(e instanceof AppError ? e : /fetch|network/i.test(String(e)) ? new AppError("network", NETWORK_DOWN) : new AppError("other", String(e?.message ?? e).slice(0, 200))); }
    finally { setBusy(null); await refresh(); }
  };

  if (resetSeen) return <Shell wallet={null} st={null} onStartOver={startOver} resetMs={resetMs}><ResetScreen onStart={startOver} /></Shell>;
  // Paused: trading check failing, fork down, or no demo liquidity near the price.
  // Down: the gateway can't be reached (after 2 failures, or the first one if nothing has loaded yet).
  const netDown = netFails >= 2 || (netFails >= 1 && !health);
  const paused = netDown || (!!health && (health.checks?.tradingOk === false || health.checks?.forkUp === false || health.checks?.marketMakerQuoting === false));
  const v = st?.vault;
  const idle = !v || v.status === V.ST.IDLE;

  return (
    <Shell wallet={wallet} st={st} onStartOver={startOver} resetMs={resetMs}>
      {netDown && st && <div className="note err" role="alert" style={{ marginTop: 16 }}>Network is down, back shortly. Trading and confirmations are paused; your test wallet is safe in this browser. Retrying every few seconds.</div>}
      {error && error.kind !== "network" && <div className={`note ${error.kind === "rate" || error.kind === "paused" ? "paused" : "err"}`} role="alert" style={{ marginTop: 16 }}>{error.message} <button className="btn btn-tertiary" onClick={() => setError(null)}>Dismiss</button></div>}
      {exitResult && <ExitDone r={exitResult} onView={setTxView} onClose={() => setExitResult(null)} />}
      {intro && idle ? <Intro onDone={() => { try { localStorage.setItem(INTRO_KEY, "1"); } catch { /* ignore */ } setIntro(false); }} />
        : !st || !programId ? (netDown ? <NetworkDown /> : <Loading />)
        : advStep && (idle || v!.status === V.ST.DEPOSITED) ? (
          <section className="section stack">
            <h2>{COPY.ADV_PROGRESS_TITLE}</h2>
            <p className="lede" role="status" aria-live="polite">{advStep[1]}, step {advStep[0]} of 3…</p>
          </section>
        )
        : idle ? <DepositAdvance st={st} busy={busy} paused={paused} onConfirm={(amount, advance) => run("Taking your advance…", () => takeAdvance(amount, advance))} />
        : v!.status === V.ST.DEPOSITED ? (
          <section className="section stack">
            <h2>Finish taking your advance</h2>
            <p className="lede">Your <span className="num">{fmtSol(v!.jitosol, 2)}</span> JitoSOL is deposited but the advance isn't funded yet.</p>
            <div className="row">
              <button className="btn btn-primary" disabled={!!busy || paused} onClick={() => run("Finishing…", () => takeAdvance(v!.jitosol, v!.advanceUsdc))}>Continue</button>
              <button className="btn btn-secondary" disabled={!!busy} onClick={() => run("Returning your deposit…", async () => { await exitEarly(0n); })}>Cancel and return deposit</button>
            </div>
          </section>
        ) : (
          <>
            <div className="tabs" role="tablist" aria-label="Your advance">
              {([["trade", "Trade"], ["status", "Your advance"], ["projection", "Projection"]] as const).map(([k, l]) => (
                <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{l}</button>
              ))}
            </div>
            {tab === "trade" && <TradeScreen st={st} busy={busy} paused={paused} onTrade={(side, size, close) => run(close ? "Closing your position…" : "Placing your order…", () => trade(side, size, close))} />}
            {tab === "status" && <StatusScreen st={st} busy={busy} paused={paused} payer={wallet!.kp} onWithdraw={() => run("Withdrawing profit…", withdrawProfit)} onSettle={() => run("Settling…", settle)} onExit={exitFromPanel} />}
            {tab === "projection" && <section className="section"><Projection depositValue={v!.depositValue} target={v!.target} grown={growthOf(st)} /></section>}
          </>
        )}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.status}`}>
            <div className="row"><span className="t">{t.status === "pending" && <span className="sr-only">Pending: </span>}{t.text}</span><span className="spacer" /><button className="btn btn-tertiary" aria-label="Dismiss" onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>×</button></div>
            {t.detail && <div className="small">{t.detail}</div>}
            {t.sig && <div className="small"><button className="btn btn-tertiary" onClick={() => setTxView(t.sig!)}>View transaction</button></div>}
          </div>
        ))}
      </div>
      {txView && <TxView sig={txView} onClose={() => setTxView(null)} />}
    </Shell>
  );

  // ---------------------------------------------------------------- flows (each step re-reads the chain first, so retries never double)
  async function takeAdvance(amount: bigint, advance: bigint) {
    try { await takeAdvanceSteps(amount, advance); await refresh(); } finally { setAdvStep(null); }
  }
  async function takeAdvanceSteps(amount: bigint, advance: bigint) {
    let s = (await refresh())!;
    const a = s.a;
    if (!s.vault || s.vault.status === V.ST.IDLE) {
      const jitosol = amount;
      setAdvStep([1, COPY.ADV_STEP_LOCK]);
      if (jitosol > s.jitosol) throw new AppError("balance", "Not enough JitoSOL for this deposit.");
      const need = V.prepareIxs(a);
      const infos = await chain.conn.getMultipleAccountsInfo(need.map((ix) => ix.keys[1].pubkey));
      const missing = need.filter((_, i) => !infos[i]);
      if (missing.length) await send("Preparing your accounts…", "Accounts ready", missing);
      await send(`Locking ${fmtSol(jitosol, 2)} JitoSOL…`, `Deposit of ${fmtSol(jitosol, 2)} JitoSOL locked`, [await V.openIx(chain, a, jitosol, advance)]);
      s = (await refresh())!;
    }
    if (s.vault!.status === V.ST.DEPOSITED) {
      setAdvStep([2, COPY.ADV_STEP_APPROVE]);
      if (!(await V.isOnboarded(chain, a))) {
        const id = toast({ text: "Approving your trading account…", status: "pending" });
        try { const r = await api("/api/onboard", { pubkey: wallet!.kp.publicKey.toBase58() }); upd(id, { text: "Trading account approved", status: "ok", sig: r.signature ?? null, detail: "Fork-only setup step." }); }
        catch (e: any) { upd(id, { status: "fail", text: e.message }); throw e; }
      }
      s = (await refresh())!;
      setAdvStep([3, COPY.ADV_STEP_FUND]);
      if (s.vault!.status === V.ST.DEPOSITED) await send("Funding your advance…", `Advance of ${fmtUsd(s.vault!.advanceUsdc)} ready to trade`, [await V.fundIx(chain, a, s.vault!.advanceUsdc)]);
      setTab("trade");
    }
  }
  async function trade(side: "buy" | "sell", size: string, close = false) {
    const s = (await refresh())!;
    if (close && s.baseLots === 0n) return;
    const what = close ? "Position closed" : `${side === "buy" ? "Long" : "Short"} ${size} SOL opened`;
    // Slippage protection: fill fully within 1% of the live price (3% when closing) or not at all.
    const mark = Number(s.price) / 1e6, band = close ? 0.03 : 0.01;
    const limit = side === "buy" ? mark * (1 + band) : mark * (1 - band);
    await send(close ? "Closing your position…" : `Opening ${side === "buy" ? "long" : "short"} ${size} SOL…`, what, await V.delegateMarketOrderIxs(chain, s.a, side, size, limit), [], true);
  }
  async function withdrawProfit() {
    const s = (await refresh())!;
    const profit = s.collateral - s.vault!.advanceUsdc;
    if (s.baseLots !== 0n) throw new AppError("rule", "Close your position first.");
    if (profit <= 0n) throw new AppError("rule", "There's no profit to withdraw.");
    await send("Withdrawing profit…", `Profit of ${fmtUsd(profit)} sent to your wallet`, [await V.withdrawProfitIx(chain, s.a, profit, s.vault!.advanceUsdc)]);
  }
  async function settle() {
    let s = (await refresh())!;
    if (s.vault!.status === V.ST.ACTIVE) {
      if (s.baseLots !== 0n) throw new AppError("rule", "Close your position to settle.");
      await send("Releasing from Phoenix…", "Released from Phoenix", [await V.unwindIx(chain, s.a, wallet!.kp.publicKey, "settle")]);
      s = (await refresh())!;
    }
    if (s.vault!.status === V.ST.UNWOUND_SETTLE) await send("Settling…", "Settled: your JitoSOL is back", [V.settleIx(s.a, wallet!.kp.publicKey)]);
  }
  // Returns true when the vault refused the exit because the price moved (6016): nothing changed, and the exit
  // panel stays open with a fresh quote instead of an error.
  async function exitFromPanel(q: Split) {
    let moved = false;
    await run("Exiting early…", async () => {
      try { await confirmExit(q); } catch (e) { if (e instanceof AppError && e.code === 6016) { moved = true; return; } throw e; }
    });
    return moved;
  }
  async function confirmExit(q: Split) {
    const minBack = q.jitosolToUser - (q.jitosolToUser * EXIT_TOLERANCE_BPS) / 10_000n;
    const sig = await exitEarly(minBack);
    let executed: Split | null = null;
    if (sig) {
      const tx = await fetch(`${RPC_URL}/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }) }).then((r) => r.json());
      const rd = tx?.result?.meta?.returnData?.data?.[0];
      if (rd) executed = V.decodeExitSplit(Buffer.from(rd, "base64"));
    }
    setExitResult({ minBack, executed, sig });
  }
  async function exitEarly(minBack: bigint): Promise<string | null> {
    let s = (await refresh())!;
    if (s.vault!.status === V.ST.ACTIVE) {
      if (s.baseLots !== 0n) throw new AppError("rule", "Close your position first.");
      await send("Releasing from Phoenix…", "Released from Phoenix", [await V.unwindIx(chain, s.a, wallet!.kp.publicKey, "exit", minBack)]);
      s = (await refresh())!;
    }
    if (s.vault!.status === V.ST.UNWOUND_EXIT || s.vault!.status === V.ST.DEPOSITED) return (await send("Paying out…", "Early exit done: your JitoSOL is back", [V.exitIx(s.a, minBack)])).sig;
    return null;
  }
}

const growthOf = (st: State) => { const x = solValue(st.vault!.jitosol, st.rate!) - st.vault!.depositValue; return x > 0n ? x : 0n; };

// ------------------------------------------------------------------ frame
// repaySol: the advance in SOL (lamports) before the fee: at the live price before opening, at the stored price after.
function ConfirmSummary({ usd, loss, repaySol, stakeValue, end }: { usd: bigint; loss: bigint; repaySol: bigint; stakeValue: bigint; end: Date | null }) {
  const C = COPY.CONFIRM;
  return (
    <div>
      <dl className="confirm" aria-label="Summary before you confirm">
        <div><dt>{C.balance}</dt><dd className="num">{fmtUsd(usd)}</dd></div>
        <div><dt>{C.maxLoss}</dt><dd className="num">{fmtUsd(loss)} {C.maxLossOf.replace("{sol}", fmtSol(repaySol, 2))}</dd></div>
        <div><dt>{C.fee}</dt><dd className="num">{C.feeOf}</dd></div>
        <div><dt>{C.stake}</dt><dd className="num">{C.stakeBack.replace("{sol}", fmtSol(stakeValue, 2)).replace("{month}", end ? fmtMonth(end) : "the end of the term")}</dd></div>
        <div><dt>{C.early}</dt><dd>{C.earlyValue}</dd></div>
      </dl>
      <p className="small" style={{ marginTop: 6 }}><a href="/docs/#fees">Fees and risks</a></p>
    </div>
  );
}
const fmtLeft = (ms: number) => { const m = Math.max(0, Math.floor(ms / 60_000)); return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`; };
function LimitsModal({ onClose }: { onClose: () => void }) {
  useEffect(() => { const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose(); window.addEventListener("keydown", esc); return () => window.removeEventListener("keydown", esc); }, [onClose]);
  return (
    <div className="modal-back" role="presentation" onClick={onClose}>
      <div className="modal stack" role="dialog" aria-modal="true" aria-labelledby="limh" onClick={(e) => e.stopPropagation()}>
        <div className="row"><h2 id="limh">What this is</h2><span className="spacer" /><button className="btn btn-tertiary" onClick={onClose} autoFocus>Close</button></div>
        <ul className="limitlist">{LIMITS_FULL.map((t) => <li key={t}>{t}</li>)}</ul>
        <p><a href="/docs/">Read the docs</a></p>
      </div>
    </div>
  );
}
function Shell({ wallet, st, onStartOver, resetMs, children }: { wallet: Wallet | null; st: State | null; onStartOver: () => void; resetMs: number | null; children: React.ReactNode }) {
  const [showKey, setShowKey] = useState(false);
  const [showLimits, setShowLimits] = useState(false);
  const pk = wallet?.kp.publicKey.toBase58();
  return (
    <div className="shell">
      <header className="topbar">
        <a className="wordmark" href="/app/" aria-label="Trest home">Trest<i>.</i></a>
        <button type="button" className="netbadge" onClick={() => setShowLimits(true)} aria-haspopup="dialog">{COPY.BADGE_APP} <span aria-hidden="true">ⓘ</span><span className="sr-only"> (tap for the limits)</span></button>
        <span className="spacer" />
        {pk && <span className="chip" title={pk}><span aria-label="Test wallet address">{pk.slice(0, 4)}…{pk.slice(-4)}</span><CopyBtn text={pk} /></span>}
      </header>
      {wallet && (
        <div className="balances" aria-label="Fork balances (test funds)">
          <div className="balhead"><span>Fork balances · test funds</span><span className="spacer" />{resetMs !== null && <span className="countdown" aria-live="off">Fork resets in <b className="num">{fmtLeft(resetMs)}</b></span>}</div>
          {/* Same structure while loading, so the row keeps its height (no layout shift). */}
          <span><b className={`num${st ? "" : " sk"}`}>{st ? fmtSol(st.sol, 3) : "00.000"}</b> SOL</span>
          <span><b className={`num${st ? "" : " sk"}`}>{st ? fmtSol(st.jitosol, 3) : "00.000"}</b> JitoSOL</span>
          <span><b className={`num${st ? "" : " sk"}`}>{st ? fmtUsd(st.usdc) : "$0.00"}</b> USDC</span>
          <span className="spacer" />
          <button className="btn btn-tertiary" onClick={() => setShowKey(!showKey)}>{showKey ? "Hide key" : "Export key"}</button>
          <button className="btn btn-tertiary" onClick={() => { if (confirm("Start over with a new test wallet? This one is forgotten (test funds only).")) onStartOver(); }}>Start over</button>
        </div>
      )}
      {showKey && wallet && <div className="note" style={{ marginTop: 8 }}>Test wallet secret key (base58, test funds only): <code style={{ wordBreak: "break-all" }}>{exportKey(wallet)}</code> <CopyBtn text={exportKey(wallet)} /></div>}
      {showLimits && <LimitsModal onClose={() => setShowLimits(false)} />}
      <main>{children}</main>
      <footer>Test wallet on a mainnet fork. Test funds only. Real Phoenix and Jito programs; prices from mainnet.</footer>
    </div>
  );
}

function NetworkDown() {
  return (
    <section className="section stack" role="alert">
      <p className="eyebrow">Network</p>
      <h2>Network is down, back shortly.</h2>
      <p className="lede">We can't reach the Trest network right now. Your test wallet is saved in this browser, so nothing is lost. This page retries every few seconds.</p>
    </section>
  );
}

function Loading() {
  return <section className="section stack" aria-busy="true"><div className="sk" style={{ height: 34, width: "60%" }} /><div className="sk" style={{ height: 92 }} /><div className="sk" style={{ height: 52 }} /><p className="small">Connecting to the fork…</p></section>;
}

// ------------------------------------------------------------------ deposit + advance
const MIN_FEE_LAMPORTS = 50_000_000n; // 0.05 SOL: the whole flow uses about 0.03 SOL of fees and rent
function DepositAdvance({ st, busy, paused, onConfirm }: { st: State; busy: string | null; paused: boolean; onConfirm: (amount: bigint, advance: bigint) => void }) {
  // JitoSOL is the only deposit. Default: 76 JitoSOL (about 100 SOL staked at the live pool rate), capped at the wallet's balance.
  const [amountStr, setAmountStr] = useState(() => String(Math.min(76, Math.floor((Number(st.jitosol) / 1e9) * 1e4) / 1e4)));
  const amount = BigInt(Math.round((Number(amountStr) || 0) * 1e9));
  const rate = st.rate!, cfg = st.config!;
  const depositValue = solValue(amount, rate);
  const cap = st.price > 0n ? (advanceCap(depositValue, cfg, st.price) * 98n) / 100n : 0n; // 2% margin for price moves before the tx lands
  const [adv, setAdv] = useState<number | null>(null);
  // Default advance: $150, the same as Maya on the landing page (the cap at 100 SOL is about $172 after the 2% margin); 90% of the cap if the cap is lower.
  useEffect(() => { if (adv === null && cap > 0n) setAdv(Math.min(150, Math.round((Number(cap) * 0.9) / 1e6))); }, [cap, adv]);
  const advance = BigInt(Math.round(Math.min(adv ?? 0, Number(cap) / 1e6) * 1e6));
  const tgt = advance > 0n && st.price > 0n ? target(advance, st.price, cfg.feeBps) : 0n;
  const t = depositValue > 0n ? term(depositValue, tgt, cfg.apyBps) : null;
  const problems = [
    amount <= 0n && "Enter an amount to deposit.",
    amount > st.jitosol && `Not enough JitoSOL: you have ${fmtSol(st.jitosol, 3)}.`,
    st.sol < MIN_FEE_LAMPORTS && `Not enough SOL for network fees: you have ${fmtSol(st.sol, 3)} SOL and need ${fmtSol(MIN_FEE_LAMPORTS, 2)}.`,
    cfg.paused && "New advances are paused right now.",
    advance < 1_000_000n && cap >= 1_000_000n && "Choose an advance of at least $1.",
    cap < 1_000_000n && amount > 0n && "This deposit is too small for an advance.",
  ].filter(Boolean) as string[];
  return (
    <>
      <section className="section stack">
        <p className="eyebrow">01 · Deposit</p>
        <h2>Deposit your stake</h2>
        <label className="field" style={{ maxWidth: 340 }}>
          <span className="sr-only">Amount</span>
          <input inputMode="decimal" value={amountStr} onChange={(e) => { setAmountStr(e.target.value); setAdv(null); }} aria-describedby="depval" />
          <span className="unit">JitoSOL</span>
        </label>
        <p id="depval" className="small"><span className="num">{fmtSol(amount, 2)}</span> JitoSOL (about <span className="num">{Math.round(Number(depositValue) / 1e9)}</span> SOL staked) · 1 JitoSOL = <span className="num">{(Number(rate.tl) / Number(rate.supply)).toFixed(5)}</span> SOL on-chain</p>
      </section>
      <section className="section stack">
        <p className="eyebrow">02 · Your advance</p>
        <h2>How much do you want to trade with?</h2>
        <div className="big reward" aria-live="polite">{fmtUsd(advance)}</div>
        <input type="range" min={0} max={Number(cap) / 1e6} step={0.5} value={Number(advance) / 1e6} onChange={(e) => setAdv(Number(e.target.value))} disabled={cap <= 0n} aria-label="Advance amount in dollars" aria-valuetext={fmtUsd(advance)} />
        <div className="row small"><span className="num">$0</span><span className="spacer" /><span>max <span className="num">{fmtUsd(cap)}</span> ({cfg.capBps / 100}% of 12 months of rewards)</span></div>
        {t && <p>About <span className="num">{Math.round(t.months)}</span> months of your rewards (incl. <span className="num">{cfg.feeBps / 100}%</span> fee), around <span className="num">{fmtMonth(t.end)}</span>. <span className="small">{COPY.ESTIMATE_NOTE}</span></p>}
        <StakeFlow stakeValue={depositValue} tradeUsd={advance} caption="Your stake stays still and keeps earning. Its future rewards become your trading balance." />
      </section>
      <section className="section stack">
        <p className="eyebrow">03 · Confirm</p>
        {problems.map((p) => <p key={p} className="problem">{p}</p>)}
        {paused && <div className="note paused">{PAUSED} Prices come from mainnet and are catching up.</div>}
        <ConfirmSummary usd={advance} loss={advance} repaySol={st.price > 0n ? (advance * 1_000_000_000n) / st.price : 0n} stakeValue={depositValue} end={t?.end ?? null} />
        <HoldButton label={`Hold to take ${fmtUsd(advance)} advance`} holdingLabel="Keep holding to confirm…" busy={!!busy} disabled={problems.length > 0 || paused} onConfirm={() => onConfirm(amount, advance)} />
      </section>
    </>
  );
}

// ------------------------------------------------------------------ trade
function TradeScreen({ st, busy, paused, onTrade }: { st: State; busy: string | null; paused: boolean; onTrade: (side: "buy" | "sell", size: string, close?: boolean) => void }) {
  const [side, setSide] = useState<"buy" | "sell">("buy");
  // Default trade size: 2 SOL (about $120), capped so the notional never exceeds the trading balance (no leverage by default).
  // A $0.10 move in SOL then shows as $0.20 of P&L.
  const [size, setSize] = useState(() => { const m = Number(st.price) / 1e6, c = Number(st.collateral) / 1e6; const cap = m > 0 && c > 0 ? Math.floor((c / m) * 10) / 10 : 2; return String(Math.min(2, cap)); });
  const mark = Number(st.price) / 1e6;
  const base = Number(st.baseLots) / 100, vq = Number(st.virtualQuote) / 1e6;
  const entry = base !== 0 ? -vq / base : null;
  const pnl = base * mark + vq;
  const coll = st.collateral;
  const maxSize = Math.floor(((Number(coll) / 1e6) * MAX_LEVERAGE / (mark || 1)) * 100) / 100;
  const active = st.vault?.status === V.ST.ACTIVE;
  const sz = Number(size);
  const sizeProblem = !(sz >= 0.01) ? "Minimum 0.01 SOL." : sz > maxSize ? `Up to ${maxSize} SOL (${MAX_LEVERAGE}× your ${fmtUsd(coll)} trading balance).` : null;
  const v = st.vault!;
  return (
    <>
      <section className="section stack">
        <p className="eyebrow">SOL-PERP on Phoenix</p>
        <div className="row" style={{ alignItems: "baseline" }}>
          <span className="big">{mark ? `$${mark.toFixed(2)}` : "…"}</span>
          <span className="small">{paused || st.oracleAgeMs >= 60_000 ? "last known price · feed paused" : "live mainnet price"}</span>
        </div>
        <StakeFlow stakeValue={v.depositValue} tradeUsd={coll} caption={`Your ${fmtSol(v.jitosol, 2)} JitoSOL rests in the vault. You trade with the rewards advance; it can't be withdrawn, profits can.`} />
        {paused && <div className="note paused" role="status">{PAUSED} Prices come from mainnet and are catching up; nothing is lost.</div>}
      </section>
      <section className="section stack">
        {base !== 0 ? (
          <>
            <h2>Your position</h2>
            <div className="grid2">
              <div className="card stat"><div className="label">{base > 0 ? "Long" : "Short"}</div><div className="value">{Math.abs(base)} SOL</div></div>
              <div className="card stat"><div className="label">Entry</div><div className="value">${entry!.toFixed(2)}</div></div>
              <div className="card stat"><div className="label">Live P&amp;L</div><div className={`value ${pnl >= 0 ? "pos" : "neg"}`}>{pnl >= 0 ? "+" : "−"}${Math.abs(pnl).toFixed(4)}</div></div>
              <div className="card stat"><div className="label">Trading balance</div><div className="value">{fmtUsd(coll)}</div></div>
            </div>
            <HoldButton label={`Hold to close ${Math.abs(base)} SOL`} busy={!!busy} disabled={paused || !active} onConfirm={() => onTrade(base > 0 ? "sell" : "buy", Math.abs(base).toFixed(2), true)}
              worst={<>Closing locks in the current P&amp;L of <span className="num">{pnl >= 0 ? "+" : "−"}${Math.abs(pnl).toFixed(4)}</span> (plus fees). Your stake is not touched.</>} ms={900} />
          </>
        ) : (
          <>
            <h2>Open a trade</h2>
            <div className="row">
              <div className="seg" role="group" aria-label="Direction">
                <button aria-pressed={side === "buy"} onClick={() => setSide("buy")}>Long</button>
                <button aria-pressed={side === "sell"} onClick={() => setSide("sell")}>Short</button>
              </div>
              <label className="field compact"><span className="sr-only">Size</span><input inputMode="decimal" value={size} onChange={(e) => setSize(e.target.value)} /><span className="unit">SOL</span></label>
            </div>
            <p className="small">Notional ≈ <span className="num">${(sz * mark || 0).toFixed(2)}</span> · market order · up to <span className="num">{maxSize}</span> SOL</p>
            <p className="small">{COPY.TRADE_FEE_HINT.replace("{fee}", fmtUsd(Math.round(sz * mark * 0.00035 * 1e6)))}</p>
            {sizeProblem && <p className="problem">{sizeProblem}</p>}
            <ConfirmSummary usd={coll} loss={coll} repaySol={v.price > 0n ? (v.advanceUsdc * 1_000_000_000n) / v.price : 0n} stakeValue={v.depositValue} end={term(v.depositValue, v.target, st.config!.apyBps, growthOf(st)).end} />
            <HoldButton label={`Hold to ${side === "buy" ? "go long" : "go short"} ${size} SOL`} busy={!!busy} disabled={paused || !active || !!sizeProblem} onConfirm={() => onTrade(side, sz.toFixed(2))} />
            <p className="small">{COPY.D4}</p>
          </>
        )}
      </section>
    </>
  );
}

// ------------------------------------------------------------------ status: meter, profit, settle, binding exit
function StatusScreen({ st, busy, paused, payer, onWithdraw, onSettle, onExit }: { st: State; busy: string | null; paused: boolean; payer: Keypair; onWithdraw: () => void; onSettle: () => void; onExit: (q: Split) => Promise<boolean> }) {
  const v = st.vault!, cfg = st.config!, rate = st.rate!;
  const growth = growthOf(st);
  const pct = Math.min(100, (Number(growth) / Number(v.target || 1n)) * 100);
  const t = term(v.depositValue, v.target, cfg.apyBps, growth);
  const ready = settleReady(v, rate);
  const flat = st.baseLots === 0n;
  const profit = st.collateral - v.advanceUsdc;
  const profitWhy = !flat ? "Close your position to withdraw profit." : profit <= 0n ? "No profit to withdraw yet." : null;
  const settleWhy = !ready ? `Not yet: rewards have repaid ${fmtSol(growth, 4)} of ${fmtSol(v.target, 4)} SOL (around ${fmtMonth(t.end)}).` : !flat ? "Close your position to settle." : null;
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState<Split | null>(null);
  const [qErr, setQErr] = useState<string | null>(null);
  const [moved, setMoved] = useState(false);
  const getQuote = useCallback(async () => {
    try { setQ(await V.exitQuote(chain, st.a, payer)); setQErr(null); } catch (e: any) { setQErr(/stale|0x1774/i.test(String(e)) ? PAUSED : "Couldn't get a quote right now. Try again in a moment."); }
  }, [st.a, payer]);
  useEffect(() => { if (!open) { setMoved(false); return; } getQuote(); const i = setInterval(getQuote, 4000); return () => clearInterval(i); }, [open, getQuote]);
  const minBack = q ? q.jitosolToUser - (q.jitosolToUser * EXIT_TOLERANCE_BPS) / 10_000n : 0n;
  return (
    <>
      <section className="section stack">
        <p className="eyebrow">Repayment</p>
        <h2>Your rewards are repaying the advance</h2>
        <div className="meter" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="Repaid by rewards"><div style={{ width: `${Math.max(pct, 0.5)}%` }} /></div>
        <p className="small"><span className="num">{fmtSol(growth, 6)}</span> of <span className="num">{fmtSol(v.target, 6)}</span> SOL repaid (<span className="num">{pct.toFixed(2)}%</span>) · around <span className="num">{fmtMonth(t.end)}</span>. Rewards arrive once per epoch (about 2 days).</p>
        <div className="grid2">
          <div className="card stat"><div className="label">Deposit</div><div className="value">{fmtSol(v.jitosol, 4)} JitoSOL</div><div className="small num">{fmtSol(v.depositValue, 4)} SOL at deposit</div></div>
          <div className="card stat"><div className="label">Advance</div><div className="value reward">{fmtUsd(v.advanceUsdc)}</div><div className="small">repaid by <span className="num">{fmtSol(v.target, 4)}</span> SOL of rewards</div></div>
        </div>
      </section>
      <section className="section stack">
        <h3>Profit</h3>
        <p><span className={`num ${profit > 0n ? "pos" : ""}`}>{profit > 0n ? fmtUsd(profit, 4) : "$0.00"}</span> available <span className="small">· Phoenix may charge a fee on queued withdrawals.</span></p>
        {profitWhy && <p className="small">{profitWhy}</p>}
        <div><button className="btn btn-secondary" disabled={!!busy || !!profitWhy} onClick={onWithdraw}>Withdraw profit</button></div>
      </section>
      <section className="section stack">
        <h3>Settle</h3>
        <p className="small">When rewards have repaid the advance, settling returns your JitoSOL and any trading balance. Anyone can trigger it.</p>
        {settleWhy && <p className="small">{settleWhy}</p>}
        <div><button className="btn btn-secondary" disabled={!!busy || !!settleWhy} onClick={onSettle}>Settle</button></div>
      </section>
      <section className="section stack">
        <h3>Exit early</h3>
        <p className="small">Your trading balance repays the pool first; anything the rewards haven't covered yet comes from your deposit.</p>
        {!open ? <div><button className="btn btn-tertiary" disabled={!!busy} onClick={() => setOpen(true)}>See what exiting now would return</button></div> : (
          <div className="card stack">
            {moved && <div className="note paused" role="status">{COPY.EXIT_MOVED}</div>}
            {qErr ? <div className="note paused">{qErr}</div> : !q ? <div className="sk" style={{ height: 90 }} /> : (
              <>
                <p className="small">Live quote at SOL <span className="num">${(Number(q.price) / 1e6).toFixed(2)}</span>, refreshed every few seconds.</p>
                <dl className="kv">
                  <dt>To the pool</dt><dd>{fmtUsd(q.usdcToPool)} + {fmtSol(q.jitosolToPool, 6)} JitoSOL</dd>
                  <dt>From deposit</dt><dd>{fmtSol(q.principalTakenLamports, 6)} SOL of principal</dd>
                  <dt>Back to you</dt><dd><strong>{fmtSol(q.jitosolToUser, 6)} JitoSOL</strong>{q.usdcToUser > 0n ? ` + ${fmtUsd(q.usdcToUser)}` : ""}</dd>
                </dl>
                <p className="small">{COPY.EXIT_RECEIVE}</p>
                <p className="worst">You'll receive at least <span className="num">{fmtSol(minBack, 6)}</span> JitoSOL. If the price moves against you before it lands, the exit is refused and nothing changes.</p>
                {!flat && <p className="problem">Close your position first.</p>}
                <HoldButton danger label="Hold to exit early" busy={!!busy} disabled={!flat || paused} onConfirm={async () => { const quoted = q; setMoved(false); if (await onExit(quoted)) { setQ(null); setMoved(true); getQuote(); } else setOpen(false); }}
                  worst={<>You give up the advance. At least <span className="num">{fmtSol(minBack, 6)}</span> of your <span className="num">{fmtSol(v.jitosol, 4)}</span> JitoSOL comes back now. {COPY.D9}</>} />
                <button className="btn btn-tertiary" onClick={() => setOpen(false)}>Keep my advance</button>
              </>
            )}
          </div>
        )}
      </section>
    </>
  );
}

function ExitDone({ r, onView, onClose }: { r: { minBack: bigint; executed: Split | null; sig: string | null }; onView: (s: string) => void; onClose: () => void }) {
  return (
    <section className="section stack" aria-live="polite">
      <div className="note ok">
        <strong>Early exit done.</strong>{" "}
        {r.executed ? <>You received <span className="num">{fmtSol(r.executed.jitosolToUser, 6)}</span> JitoSOL{r.executed.usdcToUser > 0n ? <> and <span className="num">{fmtUsd(r.executed.usdcToUser)}</span></> : null} (guaranteed at least <span className="num">{fmtSol(r.minBack, 6)}</span>). The pool received <span className="num">{fmtUsd(r.executed.usdcToPool)}</span> and <span className="num">{fmtSol(r.executed.jitosolToPool, 6)}</span> JitoSOL.</> : "Your JitoSOL is back in your wallet."}
      </div>
      <div className="row">{r.sig && <button className="btn btn-tertiary" onClick={() => onView(r.sig!)}>View transaction</button>}<button className="btn btn-tertiary" onClick={onClose}>Dismiss</button></div>
    </section>
  );
}

function ResetScreen({ onStart }: { onStart: () => void }) {
  return (
    <section className="section stack">
      <p className="eyebrow">Daily reset</p>
      <h1>The demo network resets daily at 00:00 UTC.</h1>
      <p className="lede">{COPY.D3} Your test wallet and its advance were on the previous fork: start again with a fresh one, funded in seconds.</p>
      <div><button className="btn btn-primary" onClick={onStart} autoFocus>Start again</button></div>
    </section>
  );
}
