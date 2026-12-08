// Press-and-hold to confirm. Pointer, touch and keyboard (Tab to it, then hold Enter or Space). Releasing early cancels.
// While holding, the worst case is shown in plain words (and announced to screen readers).
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export function HoldButton({ label, holdingLabel, onConfirm, disabled, busy, worst, danger, ms = 1400 }: {
  label: string; holdingLabel?: string; onConfirm: () => void; disabled?: boolean; busy?: boolean; worst?: ReactNode; danger?: boolean; ms?: number;
}) {
  const [holding, setHolding] = useState(false);
  const [p, setP] = useState(0);
  const raf = useRef(0), start = useRef(0), done = useRef(false);
  const hintId = useId(), warnId = useId();
  const off = disabled || busy;

  const stop = () => { cancelAnimationFrame(raf.current); setHolding(false); setP(0); };
  const begin = () => {
    if (off || holding) return;
    done.current = false; start.current = performance.now(); setHolding(true);
    const tick = (t: number) => {
      const k = Math.min(1, (t - start.current) / ms);
      setP(k);
      if (k >= 1) { done.current = true; stop(); onConfirm(); return; }
      raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
  };
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  return (
    <div>
      <button
        type="button"
        tabIndex={0}
        className={`btn btn-primary btn-block hold${danger ? " danger" : ""}`}
        style={{ ["--p" as any]: p }}
        data-holding={holding}
        disabled={off}
        aria-describedby={`${hintId} ${warnId}`}
        onPointerDown={(e) => { e.preventDefault(); e.currentTarget.focus(); (e.target as HTMLElement).setPointerCapture?.(e.pointerId); begin(); }}
        onPointerUp={stop} onPointerCancel={stop} onPointerLeave={() => holding && stop()}
        onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && !e.repeat) { e.preventDefault(); begin(); } }}
        onKeyUp={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); stop(); } }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <span className="fill" aria-hidden="true" />
        <span className="label">{busy ? <><span className="spin" aria-hidden="true" /> Working…</> : holding ? (holdingLabel ?? "Keep holding…") : label}</span>
      </button>
      <p id={hintId} className="holdhint">{off ? " " : "Press and hold to confirm · keyboard: Tab to the button, then hold Enter or Space · release to cancel"}</p>
      <div id={warnId} className="holdwarn" aria-live="polite">{holding && worst ? <div className="worst">{worst}</div> : null}</div>
    </div>
  );
}
