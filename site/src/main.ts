// Landing page behaviour: fonts, scroll reveal, sticky "how it works", count-ups, live stake figure and proof links.
import "./site.css";
import { loadFonts } from "@app/fonts.ts";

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
const setStep = (n: string) => {
  steps.forEach((s) => s.classList.toggle("on", s.dataset.step === n));
  views.forEach((v) => v.classList.toggle("on", v.dataset.hv === n));
};
setStep("1");
const so = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) setStep((e.target as HTMLElement).dataset.step!);
}, { rootMargin: "-45% 0px -45% 0px" });
steps.forEach((s) => so.observe(s));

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
    a.href = `/app/?tx=${encodeURIComponent(t.sig)}`;
    a.innerHTML = `<span>${t.label}</span><span class="sig">${t.sig.slice(0, 22)}…</span>`;
    li.append(a); ul.append(li);
  }
  for (const r of d.proof?.rejected ?? []) { const li = document.createElement("li"); li.className = "small"; li.textContent = `✓ ${r}`; ul.append(li); }
}).catch(() => {
  document.getElementById("txs")!.innerHTML = `<li class="small">Network is down, back shortly. Today's transactions will show when it is back.</li>`;
  document.getElementById("staked")?.closest(".stat-xl")?.remove();
  document.getElementById("staked-src")!.textContent = "";
});
