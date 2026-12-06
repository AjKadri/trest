// Landing page behaviour: fonts, scroll reveal, sticky "how it works", count-ups, live stake figure and proof links.
import "./site.css";
import { loadFonts } from "@app/fonts.ts";
import { COPY } from "@app/copy.ts";
const MAYA_SOL = Number(COPY.MAYA.sol);

loadFonts();
// The gateway (live data, /health) is on the VPS; set at build time (VITE_API_URL), else same origin.
const API = (import.meta.env.VITE_API_URL || "").replace(/\/$/, "");
document.querySelectorAll<HTMLAnchorElement>("[data-api-href]").forEach((a) => (a.href = `${API}${a.dataset.apiHref}`));
const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// Scroll reveal (instant under reduced motion; the CSS shows everything in that case).
const io = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
}, { rootMargin: "0px 0px -10% 0px" });
document.querySelectorAll(".reveal").forEach((el) => io.observe(el));

// How it works: the step nearest the middle of the screen drives the sticky visual.
const steps = [...document.querySelectorAll<HTMLElement>(".howstep")];
const views = [...document.querySelectorAll<HTMLElement>(".hv")];
let stopStep = () => {};
const phone = window.matchMedia("(max-width: 768px)");
const setStep = (n: string) => {
  stopStep(); stopStep = runStep(n);
  steps.forEach((s) => s.classList.toggle("on", s.dataset.step === n));
  views.forEach((v) => v.classList.toggle("on", v.dataset.hv === n));
};
if (phone.matches) {
  // Phones: no sticky panel. Each scene sits above its step and plays while it is on screen.
  const stops = new Map<string, () => void>();
  const vo = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const el = e.target as HTMLElement, n = el.dataset.hv!;
      if (e.isIntersecting && !stops.has(n)) { el.classList.add("on"); stops.set(n, runStep(n)); }
      else if (!e.isIntersecting && stops.has(n)) { el.classList.remove("on"); stops.get(n)!(); stops.delete(n); }
    }
  }, { threshold: 0.35 });
  views.forEach((v) => vo.observe(v));
  steps.forEach((s) => s.classList.add("on"));
} else {
  setStep("1");
  const so = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) setStep((e.target as HTMLElement).dataset.step!);
  }, { rootMargin: "-45% 0px -45% 0px" });
  steps.forEach((s) => so.observe(s));
}

// Count-ups: numbers animate from 0 when they scroll into view (final value at once under reduced motion).
const fmt = (n: number) => n.toLocaleString("en-US");
function countUp(el: HTMLElement, to: number) {
  if (reduce || to === 0) { el.textContent = fmt(to); return; }
  const t0 = performance.now(), dur = 1100;
  const tick = (t: number) => {
    const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(Math.round(to * e));
    if (k < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
const co = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) {
    const el = e.target as HTMLElement;
    const to = Number(el.dataset.count);
    if (to > 0) countUp(el, to);
    co.unobserve(el);
  }
}, { threshold: 0.6 });
document.querySelectorAll<HTMLElement>("[data-count]").forEach((el) => { if (Number(el.dataset.count) > 0) co.observe(el); });

// Placeholder links (repository, video) until they exist.
document.querySelectorAll<HTMLAnchorElement>("[data-soon]").forEach((a) => {
  a.title = "Coming soon";
  a.addEventListener("click", (e) => e.preventDefault());
});

// Live data: SOL staked on mainnet (hourly, read from the chain) and today's real fork transactions.
fetch(`${API}/api/proof`).then((r) => r.json()).then((d) => {
  const staked = document.getElementById("staked")!;
  if (d.stake?.stakedSol) {
    staked.dataset.count = String(d.stake.stakedSol);
    staked.textContent = fmt(d.stake.stakedSol);
    co.observe(staked);
    const when = new Date(d.stake.at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
    document.getElementById("staked-src")!.innerHTML = `staked on Solana right now: the sum of activated stake across ${fmt(d.stake.validators)} validators, read from mainnet at ${when} UTC (<a href="https://solana.com/docs/rpc/http/getvoteaccounts" target="_blank" rel="noreferrer">getVoteAccounts</a>).`;
  } else {
    staked.closest(".stat-xl")?.remove();
    document.getElementById("staked-src")!.textContent = "";
  }
  const ul = document.getElementById("txs")!;
  const txs: { label: string; sig: string }[] = d.proof?.txs ?? [];
  ul.innerHTML = "";
  if (!txs.length) { ul.innerHTML = `<li class="small">Today's transactions appear a few minutes after the daily reset.</li>`; return; }
  for (const t of txs) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = `/app/?tx=${encodeURIComponent(t.sig)}`; // opens the in-app transaction view, read from our fork's RPC
    a.innerHTML = `<span>${t.label}</span><span class="sig">${t.sig.slice(0, 22)}…</span>`;
    const copy = document.createElement("button");
    copy.type = "button"; copy.className = "copysig"; copy.textContent = "Copy signature";
    copy.addEventListener("click", () => navigator.clipboard?.writeText(t.sig).then(() => { copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy signature"), 1400); }));
    li.append(a, copy); ul.append(li);
  }
  const at = d.proof?.at ? new Date(d.proof.at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) : null;
  if (at) { const li = document.createElement("li"); li.className = "small"; li.textContent = `Run on today's fork at ${at} UTC, after the 00:00 UTC reset.`; ul.append(li); }
  for (const r of d.proof?.rejected ?? []) { const li = document.createElement("li"); li.className = "small"; li.textContent = `✓ ${r}`; ul.append(li); }
}).catch(() => {
  document.getElementById("txs")!.innerHTML = `<li class="small">Network is down, back shortly. Today's transactions will show when it is back.</li>`;
  document.getElementById("staked")?.closest(".stat-xl")?.remove();
  document.getElementById("staked-src")!.textContent = "";
});

// How-it-works visuals: each step has its own scene. The CSS drives the shapes; these drive the numbers.
function runStep(n: string): () => void {
  const off: Array<() => void> = [];
  if (n === "1") {
    const el = document.getElementById("v1tick")!, perMs = (MAYA_SOL * 0.048) / (365.25 * 86400 * 1000), t0 = performance.now();
    const id = setInterval(() => (el.textContent = ((performance.now() - t0) * perMs).toFixed(9)), reduce ? 1000 : 100);
    off.push(() => clearInterval(id));
  } else if (n === "2") {
    const el = document.getElementById("v2bal")!;
    if (reduce) { el.textContent = "$40.00"; return () => {}; }
    let raf = 0;
    const cycle = () => {
      const t0 = performance.now(); el.textContent = "$0.00";
      const tick = (t: number) => {
        const k = Math.max(0, Math.min(1, (t - t0 - 2300) / 2600)), e = 1 - Math.pow(1 - k, 3);
        el.textContent = "$" + (40 * e).toFixed(2);
        if (t - t0 < 7800) raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    };
    cycle();
    const id = setInterval(cycle, 8000);
    off.push(() => { clearInterval(id); cancelAnimationFrame(raf); });
  } else if (n === "3") {
    const path = document.getElementById("v3path") as unknown as SVGPathElement;
    const drawn = document.getElementById("v3drawn") as unknown as SVGPathElement;
    const dot = document.getElementById("v3dot") as unknown as SVGCircleElement;
    const pnl = document.getElementById("v3pnl")!;
    const len = path.getTotalLength();
    drawn.setAttribute("d", path.getAttribute("d")!);
    const draw = (p: number) => {
      const pt = path.getPointAtLength(len * p);
      dot.setAttribute("cx", String(pt.x)); dot.setAttribute("cy", String(pt.y));
      drawn.style.strokeDasharray = `${len * p} ${len}`;
      const v = ((96 - pt.y) / 74) * 0.84;
      pnl.textContent = (v < 0 ? "-" : "+") + "$" + Math.abs(v).toFixed(2);
      pnl.style.color = v < 0 ? "#ff9d94" : "#7ee2a3";
    };
    if (reduce) { draw(1); return () => {}; }
    let raf = 0;
    const t0 = performance.now();
    const tick = (t: number) => {
      const c = ((t - t0) % 8000) / 8000;
      draw(c < 0.78 ? c / 0.78 : 1);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    off.push(() => cancelAnimationFrame(raf));
  }
  return () => off.forEach((f) => f());
}

// Hero: the stake keeps earning (100 SOL at the configured 4.8% APY, accrued live since page load) and the
// trading balance fills as the reward tokens flow in. Under reduced motion the balance shows its final value.
const accrued = document.getElementById("accrued");
if (accrued) {
  const perMs = (MAYA_SOL * 0.048) / (365.25 * 86400 * 1000), start = performance.now();
  setInterval(() => (accrued.textContent = ((performance.now() - start) * perMs).toFixed(9)), reduce ? 1000 : 120);
}
const hbal = document.getElementById("hbal");
if (hbal && !reduce) {
  const to = Number(hbal.dataset.to), t0 = performance.now(), dur = 6000;
  hbal.textContent = "$0.00";
  const tick = (t: number) => {
    const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 2);
    hbal.textContent = "$" + (to * e).toFixed(2);
    if (k < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
