import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  AppError, PAUSED, V, api, chain, clearWallet, explain, exportKey, EXPLORER, fmtDate, fmtSol, fmtUsd, loadWallet, newWallet,
  readState, saveWallet, settleReady, solValue, stakeSolIxs, term, advanceCap, target, withdrawalFeeUsd, type State, type Wallet,
} from "./lib.ts";

type Toast = { id: number; label: string; status: "pending" | "ok" | "fail"; sig?: string | null; msg?: string };
type Health = any;
const MAX_LEVERAGE = 3; // order size limited to 3x the advance's collateral

export default function App() {
  const [wallet, setWallet] = useState<Wallet | null>(() => loadWallet());
  const [health, setHealth] = useState<Health | null>(null);
  const [st, setSt] = useState<State | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [resetSeen, setResetSeen] = useState(false);
  type Split = ReturnType<typeof V.decodeExitSplit>;
  const [exitResult, setExitResult] = useState<{ shown: Split; atConfirm: Split | null; executed: Split | null; sig: string | null } | null>(null);
  const toastId = useRef(0);
  const programId = useMemo(() => (health?.vault?.programId ? new PublicKey(health.vault.programId) : null), [health?.vault?.programId]);

  // ---------------------------------------------------------------- polling
  const refreshHealth = useCallback(async () => { try { setHealth(await api("/health")); } catch { /* keep last */ } }, []);
  const refresh = useCallback(async () => {
    if (!wallet || !programId) return null;
    try { const s = await readState(programId, wallet.kp.publicKey); setSt(s); return s; } catch (e: any) { if (e instanceof AppError) setError(e); return null; }
  }, [wallet, programId]);
  useEffect(() => { refreshHealth(); const t = setInterval(refreshHealth, 10_000); return () => clearInterval(t); }, [refreshHealth]);
  useEffect(() => { refresh(); const t = setInterval(refresh, 3_000); return () => clearInterval(t); }, [refresh]);

  // The fork resets daily: if it booted after this wallet was made, the wallet and its vault are gone.
  const forkStarted = health?.fork?.startedAt ? Date.parse(health.fork.startedAt) : 0;
  const resetHappened = !!wallet && wallet.provisioned && forkStarted > Date.parse(wallet.createdAt);
  useEffect(() => { if (resetHappened) setResetSeen(true); }, [resetHappened]);

  // ---------------------------------------------------------------- wallet
  const provision = useCallback(async (w: Wallet) => {
    setBusy("Funding your test wallet…");
    try {
      await api("/api/provision", { pubkey: w.kp.publicKey.toBase58() });
      const p = { ...w, provisioned: true }; saveWallet(p); setWallet(p); setError(null);
    } catch (e: any) { setError(e instanceof AppError ? e : new AppError("other", String(e?.message ?? e))); }
    finally { setBusy(null); }
  }, []);
  useEffect(() => { if (!wallet) { const w = newWallet(); setWallet(w); provision(w); } else if (!wallet.provisioned) provision(wallet); }, []); // eslint-disable-line
  const startOver = () => { clearWallet(); setSt(null); setResetSeen(false); setError(null); setExitResult(null); const w = newWallet(); setWallet(w); provision(w); };

  // ---------------------------------------------------------------- transactions
  const toast = (t: Omit<Toast, "id">) => { const id = ++toastId.current; setToasts((x) => [...x.slice(-2), { ...t, id }]); return id; };
  const updToast = (id: number, t: Partial<Toast>) => {
    setToasts((x) => x.map((y) => (y.id === id ? { ...y, ...t } : y)));
    // Confirmed toasts fade after 7 s; failures stay until closed.
    if (t.status === "ok") setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), 7000);
  };
  const send = async (label: string, ixs: TransactionInstruction[], extra: Keypair[] = []) => {
    const id = toast({ label, status: "pending" });
    const r = await chain.send(label, ixs, [wallet!.kp, ...extra]);
    if (r.ok) { updToast(id, { status: "ok", sig: r.sig }); return r; }
    const e = explain(r);
    updToast(id, { status: "fail", sig: r.sig, msg: e.message });
    throw e;
  };
  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what); setError(null);
    try { await fn(); } catch (e: any) {
      const err = e instanceof AppError ? e : new AppError(/fetch|network/i.test(String(e)) ? "paused" : "other", String(e?.message ?? e).slice(0, 200));
      setError(err);
    } finally { setBusy(null); await refresh(); }
  };

  if (resetSeen) return <ResetScreen onStart={startOver} />;
  const paused = !!health && (health.checks?.tradingOk === false || health.checks?.oracleFresh === false || health.checks?.forkUp === false);
  const v = st?.vault;
  return (
    <div className="page">
      <header>
        <div className="badge">Mainnet fork · test funds · resets daily 00:00 UTC</div>
        <h1>Trade with your staking rewards</h1>
        <WalletBar wallet={wallet} st={st} onStartOver={startOver} />
      </header>
      {paused && <div className="banner warn">{PAUSED} {health?.trading?.lastError ? <small>({health.trading.lastError.slice(0, 90)})</small> : null}</div>}
      {error && <div className={`banner ${error.kind === "paused" || error.kind === "rate" ? "warn" : "err"}`}>{error.message} <button className="link" onClick={() => setError(null)}>dismiss</button></div>}
      {busy && <div className="banner info">{busy}</div>}
      {exitResult && <ExitResult r={exitResult} onClose={() => setExitResult(null)} />}
      {!st || !programId ? <section><p>Loading the fork…</p></section> : !v || v.status === V.ST.IDLE ? (
        <DepositAdvance st={st} busy={!!busy} paused={paused} onConfirm={(asset, amount, advance) => run("Taking your advance…", () => takeAdvance(asset, amount, advance))} />
      ) : v.status === V.ST.DEPOSITED ? (
        <section>
          <h2>Finish taking your advance</h2>
          <p>Your {fmtSol(v.jitosol, 2)} JitoSOL is deposited; the advance isn't funded yet. Continue, or cancel to get it all back.</p>
          <div className="row">
            <button disabled={!!busy || paused} onClick={() => run("Finishing…", () => takeAdvance("jitosol", v.jitosol, v.advanceUsdc))}>Continue</button>
            <button className="secondary" disabled={!!busy} onClick={() => run("Cancelling…", async () => { await exitEarly(); })}>Cancel and return deposit</button>
          </div>
        </section>
      ) : (
        <>
          <TradePanel st={st} busy={!!busy} paused={paused} onTrade={(side, size, close) => run(close ? "Closing position…" : "Placing order…", () => trade(side, size, close))} />
          <ProfitPanel st={st} busy={!!busy} onWithdraw={() => run("Withdrawing profit…", withdrawProfit)} />
          <StatusPanel st={st} busy={!!busy} paused={paused} payer={wallet!.kp} onSettle={() => run("Settling…", settle)} onConfirmExit={(q) => run("Exiting…", () => confirmExit(q))} />
        </>
      )}
      <Toasts toasts={toasts} onClose={(id) => setToasts((x) => x.filter((t) => t.id !== id))} />
      <footer>Test wallet on a mainnet fork. Test funds only. Real Phoenix and Jito programs; prices from mainnet. <a href="/health" target="_blank">status</a></footer>
    </div>
  );

  // ---------------------------------------------------------------- flows (each step re-reads the chain first, so retries never double)
  async function takeAdvance(asset: "jitosol" | "sol", amount: bigint, advance: bigint) {
    let s = (await refresh())!;
    const a = s.a;
    if (!s.vault || s.vault.status === V.ST.IDLE) {
      let jitosol = amount;
      if (asset === "sol") {
        const before = s.jitosol;
        const { instructions, signers } = await stakeSolIxs(wallet!.kp.publicKey, amount);
        await send(`Stake ${fmtSol(amount, 2)} SOL into JitoSOL`, [...V.prepareIxs(a).filter((ix) => ix.keys[1].pubkey.equals(a.userJito)), ...instructions], signers as Keypair[]);
        s = (await refresh())!;
        jitosol = s.jitosol - before;
        if (jitosol <= 0n) throw new AppError("other", "Staking returned no JitoSOL");
        const cap = advanceCap(solValue(jitosol, s.rate!), s.config!, s.price);
        if (advance > cap) advance = (cap * 98n) / 100n;
      }
      if (jitosol > s.jitosol) throw new AppError("balance", "Not enough JitoSOL for this deposit.");
      const need = V.prepareIxs(a);
      const infos = await chain.conn.getMultipleAccountsInfo(need.map((ix) => ix.keys[1].pubkey));
      const missing = need.filter((_, i) => !infos[i]);
      if (missing.length) await send("Prepare token accounts", missing);
      await send(`Deposit ${fmtSol(jitosol, 2)} JitoSOL`, [await V.openIx(chain, a, jitosol, advance)]);
      s = (await refresh())!;
    }
    if (s.vault!.status === V.ST.DEPOSITED) {
      if (!(await V.isOnboarded(chain, a))) {
        const id = toast({ label: "Phoenix onboarding (fork-only)", status: "pending" });
        try { const r = await api("/api/onboard", { pubkey: wallet!.kp.publicKey.toBase58() }); updToast(id, { status: "ok", sig: r.signature ?? null, msg: r.status }); }
        catch (e: any) { updToast(id, { status: "fail", msg: e.message }); throw e; }
      }
      s = (await refresh())!;
      if (s.vault!.status === V.ST.DEPOSITED) await send(`Fund ${fmtUsd(s.vault!.advanceUsdc)} advance`, [await V.fundIx(chain, a, s.vault!.advanceUsdc)]);
    }
  }
  async function trade(side: "buy" | "sell", size: string, close = false) {
    const s = (await refresh())!;
    if (close && s.baseLots === 0n) return; // already flat: read before retrying
    await send(close ? `Close position (${size} SOL)` : `${side === "buy" ? "Long" : "Short"} ${size} SOL`, await V.delegateMarketOrderIxs(chain, s.a, side, size));
  }
  async function withdrawProfit() {
    const s = (await refresh())!;
    const profit = s.collateral - s.vault!.advanceUsdc;
    if (s.baseLots !== 0n) throw new AppError("rule", "Close your position first.");
    if (profit <= 0n) throw new AppError("rule", "There's no profit to withdraw.");
    await send(`Withdraw ${fmtUsd(profit)} profit`, [await V.withdrawProfitIx(chain, s.a, profit, s.vault!.advanceUsdc)]);
  }
  async function settle() {
    let s = (await refresh())!;
    if (s.vault!.status === V.ST.ACTIVE) {
      if (s.baseLots !== 0n) throw new AppError("rule", "Close your position first: settle needs a closed position.");
      await send("Settle: release from Phoenix", [await V.unwindIx(chain, s.a, wallet!.kp.publicKey, "settle")]);
      s = (await refresh())!;
    }
    if (s.vault!.status === V.ST.UNWOUND_SETTLE) await send("Settle: pay out", [V.settleIx(s.a, wallet!.kp.publicKey)]);
  }
  /** Re-quote at the moment of confirming, exit, then read the split the program actually applied (exit's return data). */
  async function confirmExit(shown: ReturnType<typeof V.decodeExitSplit>) {
    const s = (await refresh())!;
    const atConfirm = await V.exitQuote(chain, s.a, wallet!.kp).catch(() => null);
    const sig = await exitEarly();
    let executed: ReturnType<typeof V.decodeExitSplit> | null = null;
    if (sig) {
      const tx = await fetch(`${location.origin}/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }) }).then((r) => r.json());
      const rd = tx?.result?.meta?.returnData?.data?.[0];
      if (rd) executed = V.decodeExitSplit(Buffer.from(rd, "base64"));
    }
    setExitResult({ shown, atConfirm, executed, sig });
  }
  async function exitEarly(): Promise<string | null> {
    let s = (await refresh())!;
    if (s.vault!.status === V.ST.ACTIVE) {
      if (s.baseLots !== 0n) throw new AppError("rule", "Close your position first.");
      await send("Exit: release from Phoenix", [await V.unwindIx(chain, s.a, wallet!.kp.publicKey, "exit")]);
      s = (await refresh())!;
    }
    if (s.vault!.status === V.ST.UNWOUND_EXIT || s.vault!.status === V.ST.DEPOSITED) return (await send("Exit: pay out", [V.exitIx(s.a)])).sig;
    return null;
  }
}

// ------------------------------------------------------------------ pieces
function WalletBar({ wallet, st, onStartOver }: { wallet: Wallet | null; st: State | null; onStartOver: () => void }) {
  const [show, setShow] = useState(false);
  if (!wallet) return null;
  const pk = wallet.kp.publicKey.toBase58();
  return (
    <div className="wallet">
      <div><strong>Test wallet</strong> <code title={pk}>{pk.slice(0, 4)}…{pk.slice(-4)}</code> <Copy text={pk} /></div>
      <div className="mono">{st ? `${fmtSol(st.sol, 3)} SOL · ${fmtSol(st.jitosol, 3)} JitoSOL · ${fmtUsd(st.usdc)} USDC` : "…"}</div>
      <div className="row small">
        <button className="link" onClick={() => setShow(!show)}>{show ? "Hide key" : "Export key"}</button>
        <button className="link" onClick={() => { if (confirm("Start over with a new test wallet? This one is forgotten (test funds only).")) onStartOver(); }}>Start over</button>
      </div>
      {show && <div className="keybox">Secret key (base58, test only): <code className="break">{exportKey(wallet)}</code> <Copy text={exportKey(wallet)} /></div>}
    </div>
  );
}

function DepositAdvance({ st, busy, paused, onConfirm }: { st: State; busy: boolean; paused: boolean; onConfirm: (asset: "jitosol" | "sol", amount: bigint, advance: bigint) => void }) {
  const [asset, setAsset] = useState<"jitosol" | "sol">("jitosol");
  const [amountStr, setAmountStr] = useState(() => (Number(st.jitosol) / 1e9 > 0 ? String(Number(st.jitosol) / 1e9) : "20"));
  const amount = BigInt(Math.round((Number(amountStr) || 0) * 1e9));
  const rate = st.rate!, cfg = st.config!;
  const jitoEquiv = asset === "sol" ? (amount * rate.supply) / rate.tl : amount;
  const depositValue = solValue(jitoEquiv, rate);
  const cap = st.price > 0n ? (advanceCap(depositValue, cfg, st.price) * 98n) / 100n : 0n; // 2% margin for price moves before the tx lands
  const [adv, setAdv] = useState<number | null>(null);
  // Default to 70% of the cap once, so the slider doesn't wobble with every price tick.
  useEffect(() => { if (adv === null && cap > 0n) setAdv(Math.round((Number(cap) * 0.7) / 1e6)); }, [cap, adv]);
  const advance = BigInt(Math.round(Math.min(adv ?? 0, Number(cap) / 1e6) * 1e6));
  const tgt = advance > 0n && st.price > 0n ? target(advance, st.price, cfg.feeBps) : 0n;
  const t = depositValue > 0n ? term(depositValue, tgt, cfg.apyBps) : null;
  const have = asset === "sol" ? st.sol - 30_000_000n : st.jitosol; // keep ~0.03 SOL for fees and rent
  const problems = [
    amount <= 0n && "Enter an amount.",
    amount > have && `Not enough ${asset === "sol" ? "SOL" : "JitoSOL"} (you have ${fmtSol(asset === "sol" ? st.sol : st.jitosol, 3)}${asset === "sol" ? ", keep ~0.03 for fees" : ""}).`,
    cfg.paused && "New advances are paused by the admin.",
    advance < 500_000n && "The advance must be at least $0.50.",
    paused && PAUSED,
  ].filter(Boolean) as string[];
  return (
    <section>
      <h2>1. Deposit</h2>
      <div className="row">
        <label><input type="radio" checked={asset === "jitosol"} onChange={() => { setAsset("jitosol"); setAmountStr(String(Number(st.jitosol) / 1e9)); }} /> JitoSOL</label>
        <label><input type="radio" checked={asset === "sol"} onChange={() => { setAsset("sol"); setAmountStr("0.3"); }} /> SOL <small>(staked into JitoSOL in the same flow)</small></label>
      </div>
      <div className="row"><input className="num" inputMode="decimal" value={amountStr} onChange={(e) => setAmountStr(e.target.value)} /> <span>{asset === "sol" ? "SOL" : "JitoSOL"}</span></div>
      <p className="mono">Worth {fmtSol(depositValue, 4)} SOL at the on-chain rate (1 JitoSOL = {(Number(rate.tl) / Number(rate.supply)).toFixed(5)} SOL)</p>

      <h2>2. Advance</h2>
      <p>How much do you want to trade with?</p>
      <input type="range" min={0} max={Number(cap) / 1e6} step={0.5} value={Number(advance) / 1e6} onChange={(e) => setAdv(Number(e.target.value))} disabled={cap <= 0n} />
      <div className="big mono">{fmtUsd(advance)} <small>of max {fmtUsd(cap)}</small></div>
      {t && <p>≈ {t.months.toFixed(1)} months of your rewards (incl. {cfg.feeBps / 100}% fee) · estimated end {fmtDate(t.end)} <small>at {cfg.apyBps / 100}% expected APY</small></p>}
      <p className="worst">Worst case: you give up the rewards you chose to advance. Your {fmtSol(depositValue, 2)} SOL comes back in full when the term ends. Leaving early repays what your rewards haven't covered yet, from your deposit.</p>

      <h2>3. Confirm</h2>
      {problems.map((p) => <p key={p} className="problem">{p}</p>)}
      <button className="primary" disabled={busy || problems.length > 0} onClick={() => onConfirm(asset, amount, advance)}>Take {fmtUsd(advance)} advance</button>
    </section>
  );
}

function TradePanel({ st, busy, paused, onTrade }: { st: State; busy: boolean; paused: boolean; onTrade: (side: "buy" | "sell", size: string, close?: boolean) => void }) {
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [size, setSize] = useState("0.1");
  const mark = Number(st.price) / 1e6;
  const base = Number(st.baseLots) / 100, vq = Number(st.virtualQuote) / 1e6;
  const entry = base !== 0 ? -vq / base : null;
  const pnl = base * mark + vq;
  const maxSize = Math.floor(((Number(st.collateral) / 1e6) * MAX_LEVERAGE / mark) * 100) / 100;
  const active = st.vault?.status === V.ST.ACTIVE;
  const sz = Number(size);
  const sizeProblem = !(sz >= 0.01) ? "Minimum 0.01 SOL" : sz > maxSize ? `Max ${maxSize} SOL (${MAX_LEVERAGE}× your ${fmtUsd(st.collateral)})` : null;
  return (
    <section>
      <h2>Trade SOL-PERP</h2>
      <p className="mono big">SOL {mark ? `$${mark.toFixed(2)}` : "…"} <small>{st.oracleAgeMs < 60_000 ? "live" : "stale"}</small></p>
      {base !== 0 ? (
        <>
          <p className="mono">{base > 0 ? "Long" : "Short"} {Math.abs(base)} SOL · entry ${entry!.toFixed(2)} · P&amp;L <span className={pnl >= 0 ? "pos" : "neg"}>{pnl >= 0 ? "+" : "−"}${Math.abs(pnl).toFixed(4)}</span></p>
          <button className="primary" disabled={busy || paused || !active} onClick={() => onTrade(base > 0 ? "sell" : "buy", Math.abs(base).toFixed(2), true)}>Close position</button>
        </>
      ) : (
        <>
          <div className="row">
            <button className={side === "buy" ? "toggle on" : "toggle"} onClick={() => setSide("buy")}>Long</button>
            <button className={side === "sell" ? "toggle on" : "toggle"} onClick={() => setSide("sell")}>Short</button>
            <input className="num" inputMode="decimal" value={size} onChange={(e) => setSize(e.target.value)} /> <span>SOL</span>
          </div>
          {sizeProblem && <p className="problem">{sizeProblem}</p>}
          <button className="primary" disabled={busy || paused || !active || !!sizeProblem} onClick={() => onTrade(side, sz.toFixed(2))}>{side === "buy" ? "Open long" : "Open short"} {size} SOL (market)</button>
        </>
      )}
      <p className="small">Trading collateral {fmtUsd(st.collateral)} (your advance{st.collateral > (st.vault?.advanceUsdc ?? 0n) ? " plus profit" : ""}). It can be traded, never withdrawn.</p>
    </section>
  );
}

function ProfitPanel({ st, busy, onWithdraw }: { st: State; busy: boolean; onWithdraw: () => void }) {
  const [fee, setFee] = useState<number | null>(null);
  useEffect(() => { withdrawalFeeUsd().then(setFee); }, []);
  const flat = st.baseLots === 0n;
  const profit = st.collateral - (st.vault?.advanceUsdc ?? 0n);
  const active = st.vault?.status === V.ST.ACTIVE;
  const reason = !active ? "No active advance." : !flat ? "Close your position first." : profit <= 0n ? "No profit yet." : null;
  return (
    <section>
      <h2>Withdraw profit</h2>
      <p className="mono">Profit available: {profit > 0n ? fmtUsd(profit, 4) : "$0.00"} <small>· Phoenix withdrawal fee: none on instant withdrawals{fee ? ` ($${fee.toFixed(2)} only if Phoenix queues it)` : ""}</small></p>
      {reason && <p className="small">{reason}</p>}
      <button disabled={busy || !!reason} onClick={onWithdraw}>Withdraw profit</button>
    </section>
  );
}

function StatusPanel({ st, busy, paused, payer, onSettle, onConfirmExit }: { st: State; busy: boolean; paused: boolean; payer: Keypair; onSettle: () => void; onConfirmExit: (q: ReturnType<typeof V.decodeExitSplit>) => void }) {
  const v = st.vault!, cfg = st.config!, rate = st.rate!;
  const growth = (() => { const x = solValue(v.jitosol, rate) - v.depositValue; return x > 0n ? x : 0n; })();
  const pct = Math.min(100, (Number(growth) / Number(v.target || 1n)) * 100);
  const t = term(v.depositValue, v.target, cfg.apyBps, growth);
  const ready = settleReady(v, rate);
  const flat = st.baseLots === 0n;
  const settleWhy = !ready ? `The repayment target isn't met yet (${fmtSol(growth, 4)} of ${fmtSol(v.target, 4)} SOL; estimated ${fmtDate(t.end)}).` : !flat ? "Settle needs a closed position: close it first." : null;
  const [quote, setQuote] = useState<ReturnType<typeof V.decodeExitSplit> | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const getQuote = async () => {
    setQuoteErr(null);
    // Simulated with the user's own wallet as fee payer (a fresh keypair has no SOL and fails simulation).
    try { setQuote(await V.exitQuote(chain, st.a, payer)); } catch (e: any) { console.warn("exit quote", e); setQuoteErr(/stale|0x1774/i.test(String(e)) ? PAUSED : "Couldn't get a quote right now. Try again."); }
  };
  // While the quote is open, refresh it every 4 s: it depends on the live SOL price.
  useEffect(() => { if (!open) return; getQuote(); const t = setInterval(getQuote, 4000); return () => clearInterval(t); }, [open]); // eslint-disable-line
  const confirmExit = () => { if (quote) { setOpen(false); onConfirmExit(quote); setQuote(null); } };
  return (
    <section>
      <h2>Your advance</h2>
      <p className="mono">{fmtSol(v.jitosol, 4)} JitoSOL deposited (worth {fmtSol(v.depositValue, 4)} SOL at deposit) · advance {fmtUsd(v.advanceUsdc)} · repay {fmtSol(v.target, 4)} SOL</p>
      <div className="meter"><div style={{ width: `${pct}%` }} /></div>
      <p className="small mono">Repaid by rewards: {fmtSol(growth, 6)} / {fmtSol(v.target, 6)} SOL ({pct.toFixed(2)}%) · estimated end {fmtDate(t.end)}</p>
      <div className="row">
        <button disabled={busy || !!settleWhy} onClick={onSettle}>Settle</button>
        <button className="secondary" disabled={busy} onClick={() => setOpen(true)}>Exit early…</button>
      </div>
      {settleWhy && <p className="small">Settle: {settleWhy}</p>}
      {quoteErr && <p className="problem">{quoteErr}</p>}
      {open && quote && (
        <div className="quote">
          <p><strong>Exit now</strong> <small>(at SOL ${(Number(quote.price) / 1e6).toFixed(2)}; updates every few seconds)</small></p>
          <ul className="mono">
            <li>Your {fmtUsd(quote.usdc)} trading balance: {fmtUsd(quote.usdcToPool)} repays the pool, {fmtUsd(quote.usdcToUser)} to you</li>
            <li>From your deposit to the pool: {fmtSol(quote.jitosolToPool, 6)} JitoSOL (principal: {fmtSol(quote.principalTakenLamports, 6)} SOL)</li>
            <li>Back to you: {fmtSol(quote.jitosolToUser, 6)} JitoSOL of {fmtSol(v.jitosol, 6)}</li>
          </ul>
          {!flat && <p className="problem">Close your position first.</p>}
          <div className="row">
            <button className="danger" disabled={busy || !flat || paused} onClick={confirmExit}>Confirm exit</button>
            <button className="link" onClick={() => { setOpen(false); setQuote(null); }}>Keep my advance</button>
          </div>
        </div>
      )}
    </section>
  );
}

function ExitResult({ r, onClose }: { r: { shown: ReturnType<typeof V.decodeExitSplit>; atConfirm: ReturnType<typeof V.decodeExitSplit> | null; executed: ReturnType<typeof V.decodeExitSplit> | null; sig: string | null }; onClose: () => void }) {
  const line = (q: ReturnType<typeof V.decodeExitSplit>) => `at $${(Number(q.price) / 1e6).toFixed(2)}: ${fmtUsd(q.usdcToPool, 6)} + ${fmtSol(q.jitosolToPool, 9)} JitoSOL to the pool; ${fmtUsd(q.usdcToUser, 6)} + ${fmtSol(q.jitosolToUser, 9)} JitoSOL to you`;
  const same = (a: any, b: any) => !!a && !!b && a.jitosolToUser === b.jitosolToUser && a.usdcToUser === b.usdcToUser && a.jitosolToPool === b.jitosolToPool && a.usdcToPool === b.usdcToPool;
  const ref = r.atConfirm ?? r.shown;
  return (
    <section className="quote">
      <h2>Early exit done</h2>
      <ul className="mono small">
        <li>Quote you confirmed {line(r.shown)}</li>
        {r.atConfirm && <li>Quote at the moment of sending {line(r.atConfirm)}</li>}
        {r.executed && <li>Executed by the program {line(r.executed)}</li>}
      </ul>
      {r.executed && <p className={same(ref, r.executed) ? "ok" : "small"}>{same(ref, r.executed) ? "The result matches the quote exactly." : "The SOL price moved between the quote and execution, so the split differs slightly (the debt is fixed in SOL; USDC repays it at the live price)."}</p>}
      <button className="link" onClick={onClose}>close</button>
    </section>
  );
}

function Toasts({ toasts, onClose }: { toasts: Toast[]; onClose: (id: number) => void }) {
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.status}`}>
          <div><strong>{t.status === "pending" ? "Pending" : t.status === "ok" ? "Confirmed" : "Failed"}</strong> · {t.label} <button className="link" onClick={() => onClose(t.id)}>×</button></div>
          {t.msg && <div className="small">{t.msg}</div>}
          {t.sig && <div className="small mono">{t.sig.slice(0, 10)}…{t.sig.slice(-6)} <Copy text={t.sig} /> <a href={EXPLORER(t.sig)} target="_blank" rel="noreferrer">explorer</a></div>}
        </div>
      ))}
    </div>
  );
}

function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return <button className="link" onClick={() => { navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200); }).catch(() => prompt("Copy:", text)); }}>{done ? "copied" : "copy"}</button>;
}

function ResetScreen({ onStart }: { onStart: () => void }) {
  return (
    <div className="page"><section className="center">
      <h2>The demo network resets daily at 00:00 UTC.</h2>
      <p>Your test wallet and its advance were on the previous fork. Start again with a fresh test wallet.</p>
      <button className="primary" onClick={onStart}>Start again</button>
    </section></div>
  );
}
