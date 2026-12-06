import { COPY } from "./copy.ts";
import { useEffect, useRef, useState } from "react";
import { api, chain, fmtDate, fmtSol, fmtUsd, RPC_URL, V } from "./lib.ts";

// ------------------------------------------------------------------ stake flow (signature animation)
/** The stake is a solid block that stays still; reward drops flow from it into the trade balance. */
export function StakeFlow({ stakeSol, tradeUsd, caption }: { stakeSol: bigint; tradeUsd: bigint; caption?: string }) {
  return (
    <figure style={{ margin: 0 }} aria-label={`Your ${fmtSol(stakeSol, 2)} SOL stake stays put; its rewards fund a ${fmtUsd(tradeUsd)} trading balance.`}>
      <div className="flow">
        <div className="stakeblock"><span className="k">Your stake · resting</span><span className="v">{fmtSol(stakeSol, 2)} SOL</span></div>
        <div className="stream" aria-hidden="true"><span className="drop" /><span className="drop" /><span className="drop" /></div>
        <div className="tradebal"><span className="k">Rewards → trade balance</span><span className="v">{fmtUsd(tradeUsd)}</span></div>
      </div>
      {caption && <figcaption className="flowcap">{caption}</figcaption>}
    </figure>
  );
}

// ------------------------------------------------------------------ in-app transaction view (our own RPC)
export function TxView({ sig, onClose }: { sig: string; onClose: () => void }) {
  const [tx, setTx] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const closeRef = useRef(onClose); closeRef.current = onClose; // the parent re-renders often; keep the retry counter across renders
  useEffect(() => {
    let alive = true, tries = 0;
    const load = async () => {
      try {
        const r = await fetch(`${RPC_URL}/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }) }).then((x) => x.json());
        if (!alive) return;
        if (r.result) setTx(r.result); else if (++tries >= 6) setErr("Not found. This transaction is probably from before the last daily reset: the fork starts fresh at 00:00 UTC, so older transactions are gone."); else setTimeout(load, 1500);
      } catch (e: any) { if (alive) setErr("Couldn't load this transaction from the fork."); }
    };
    load();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && closeRef.current();
    window.addEventListener("keydown", esc);
    return () => { alive = false; window.removeEventListener("keydown", esc); };
  }, [sig]);
  const logs: string[] = tx?.meta?.logMessages ?? [];
  const key = logs.filter((l) => /^Program log: /.test(l) && !/^Program log: (Instruction:|CreateIdempotent|Phoenix Eternal: (Log|Emit))/.test(l)).map((l) => l.replace(/^Program log: /, ""));
  const ok = tx && !tx.meta?.err;
  return (
    <div className="modal-back" role="presentation" onClick={onClose}>
      <div className="modal stack" role="dialog" aria-modal="true" aria-labelledby="txh" onClick={(e) => e.stopPropagation()}>
        <div className="row"><h2 id="txh">Transaction</h2><span className="spacer" /><button className="btn btn-tertiary" onClick={onClose} autoFocus>Close</button></div>
        <dl className="kv">
          <dt>Signature</dt><dd>{sig} <CopyBtn text={sig} /></dd>
          <dt>Status</dt><dd>{err ? err : !tx ? "Loading…" : ok ? <span className="pos">Confirmed</span> : <span className="neg">Failed</span>}</dd>
          <dt>Time</dt><dd>{tx?.blockTime ? new Date(tx.blockTime * 1000).toLocaleString() : "…"}</dd>
          <dt>Slot</dt><dd>{tx?.slot ?? "…"}</dd>
          <dt>Fee</dt><dd>{tx ? `${fmtSol(tx.meta.fee, 6)} SOL` : "…"}</dd>
          <dt>Network</dt><dd>Mainnet fork (test funds)</dd>
        </dl>
        <h3>Key program logs</h3>
        <div className="logs">{tx ? (key.length ? key.join("\n") : "No program messages.") : "…"}</div>
        <p className="small">Read from the fork's own RPC. Full raw logs: {logs.length} lines.</p>
      </div>
    </div>
  );
}

export function CopyBtn({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return <button type="button" className="btn btn-tertiary" onClick={() => navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1400); }).catch(() => prompt("Copy:", text))} aria-label={`${label} ${text.slice(0, 8)}…`}>{done ? "Copied" : label}</button>;
}

// ------------------------------------------------------------------ projection (real mainnet history)
type Proj = { source: string; sourceUrl: string; from: string; to: string; latestApy: number; avgApy12m: number; low30dAvgApy: number; high30dAvgApy: number; series: { date: string; apy: number }[] };
export function Projection({ depositValue, target, grown }: { depositValue: bigint; target: bigint; grown: bigint }) {
  const [d, setD] = useState<Proj | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => { api("/api/projection").then(setD).catch(() => setErr(true)); }, []);
  const remaining = target > grown ? target - grown : 0n;
  const when = (apy: number) => { const perDay = (Number(depositValue) * apy) / 100 / 365; const days = perDay > 0 ? Number(remaining) / perDay : Infinity; return { days, date: new Date(Date.now() + days * 86_400_000) }; };
  return (
    <div className="stack">
      <p className="eyebrow">{COPY.D7}</p>
      <h2>When would this advance be repaid?</h2>
      <p className="lede">Using JitoSOL's actual staking yield over the last 12 months. A projection, not a promise: nothing on chain changes.</p>
      {err ? <div className="note">The rate history is unavailable right now. Try again later.</div> : !d ? <div className="sk" style={{ height: 160 }} /> : (
        <>
          <ApyChart series={d.series} />
          <div className="grid2">
            {[["12-month average", d.avgApy12m], ["Lowest 30 days", d.low30dAvgApy], ["Highest 30 days", d.high30dAvgApy], ["Latest", d.latestApy]].map(([k, apy]) => {
              const w = when(apy as number);
              return (
                <div className="card stat" key={k as string}>
                  <div className="label">{k} · <span className="num">{(apy as number).toFixed(2)}%</span></div>
                  <div className="value">{remaining === 0n ? "Repaid" : fmtDate(w.date)}</div>
                  <div className="small num">{remaining === 0n ? "target met" : `≈ ${Math.ceil(w.days)} days`}</div>
                </div>
              );
            })}
          </div>
          <p className="small">Remaining to repay: <span className="num">{fmtSol(remaining, 4)} SOL</span> of <span className="num">{fmtSol(target, 4)} SOL</span>, from rewards on <span className="num">{fmtSol(depositValue, 2)} SOL</span>. Source: {d.source}, {d.from} to {d.to} (<a href={d.sourceUrl} target="_blank" rel="noreferrer">DeFiLlama</a>).</p>
        </>
      )}
    </div>
  );
}

function ApyChart({ series }: { series: { date: string; apy: number }[] }) {
  const W = 640, H = 160, P = 28;
  const ys = series.map((s) => s.apy), lo = Math.floor(Math.min(...ys)), hi = Math.ceil(Math.max(...ys));
  const x = (i: number) => P + (i / (series.length - 1)) * (W - P - 6), y = (v: number) => 8 + (1 - (v - lo) / (hi - lo || 1)) * (H - 30);
  const line = series.map((s, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(s.apy).toFixed(1)}`).join("");
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`JitoSOL APY from ${series[0].date} to ${series[series.length - 1].date}, between ${lo}% and ${hi}%`}>
      {[lo, (lo + hi) / 2, hi].map((v) => <g key={v}><line className="grid" x1={P} x2={W} y1={y(v)} y2={y(v)} /><text x={0} y={y(v) + 4}>{v.toFixed(1)}%</text></g>)}
      <path className="area" d={`${line}L${x(series.length - 1)},${H - 22}L${x(0)},${H - 22}Z`} />
      <path className="line" d={line} />
      <text x={P} y={H - 6}>{series[0].date}</text><text x={W - 80} y={H - 6}>{series[series.length - 1].date}</text>
    </svg>
  );
}

// ------------------------------------------------------------------ first-run intro
export function Intro({ onDone }: { onDone: () => void }) {
  return (
    <section className="section">
      <h1>Trade with your staking rewards. Your stake rests.</h1>
      <div className="firstnotice" role="note"><p><b>{COPY.D1}</b></p><p>{COPY.D2}</p><p>{COPY.D3}</p></div>
      <div className="row" style={{ marginTop: 16 }}>
        <button className="btn btn-primary btn-block" onClick={onDone}>Try without a wallet</button>
      </div>
      <p className="small" style={{ marginTop: 8 }}>A test wallet is made in your browser and funded automatically. No sign-up.</p>
      <p className="eyebrow" style={{ marginTop: 28 }}>How Trest works</p>
      <ol className="steps" style={{ listStyle: "none", padding: 0, marginTop: 8 }}>
        <li className="step"><span className="n">01</span><div><h2 className="h3">Deposit</h2><p className="small">Lock JitoSOL (or SOL, staked into JitoSOL for you). It keeps earning.</p></div></li>
        <li className="step"><span className="n">02</span><div><h2 className="h3">Take your advance</h2><p className="small">Get dollars now against the rewards it will earn. The advance can be traded, never withdrawn.</p></div></li>
        <li className="step"><span className="n">03</span><div><h2 className="h3">Trade</h2><p className="small">Go long or short on SOL. Profits are yours to withdraw. Your stake rests and comes back in full when rewards have repaid the advance.</p></div></li>
      </ol>
    </section>
  );
}
export { chain, V };
