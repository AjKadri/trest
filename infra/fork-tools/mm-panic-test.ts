// FORK-ONLY, never sends a transaction: a crafted book with the 7 Dec panic order (65.44 SOL ask at $61.55, Phoenix
// trader 265) below the mark, run through the planner (findPanic + buildOrders), then matched by price priority.
// Usage: tsx mm-panic-test.ts
import assert from "node:assert";
import { Side } from "@ellipsis-labs/rise";
import { buildOrders, findPanic } from "./mm-lib.ts";

const MARK = 6194, PANIC = 6155;
const copied: [number, number][] = [[6150, 0.4], [PANIC, 65.44]];
// Stand-in for Phoenix: an order that reaches past the depth in front of the panic order panics.
const panics = async (limit: number, size: number) => limit >= PANIC && size > copied.filter(([t]) => t < PANIC).reduce((s, [, v]) => s + v, 0);
const found = await findPanic(copied, panics);
console.log(`planner: panic-order: ask ${found! / 100} (mark ${MARK / 100})`);
assert.equal(found, PANIC);

function buy(asks: { t: number; sol: number; who: string }[], size: number) {
  const fills: string[] = [];
  for (const a of [...asks].sort((x, y) => x.t - y.t)) {
    if (size <= 0) break;
    if (a.t === PANIC && a.who === "copied") return [...fills, "PANIC"];
    const q = Math.min(size, a.sol); size = +(size - q).toFixed(2); fills.push(`${q} SOL @ ${a.t / 100} (${a.who})`);
  }
  return fills;
}
for (const [label, ask] of [["without the pin", Infinity], ["with the pin", found!]] as [string, number][]) {
  const { orders, pinned } = buildOrders(MARK, 0, { ask, bid: -Infinity }, 500);
  const ours = (s: any) => orders.filter((q) => q.side === s).map((q) => `${q.size}@${q.ticks / 100}`).join(" ");
  // The 0.4 SOL stale ask below the pinned bids is an ordinary one: the next sweep takes it.
  const asks = [...copied.map(([t, sol]) => ({ t, sol, who: "copied" })), ...orders.filter((q) => q.side === Side.Ask).map((q) => ({ t: q.ticks, sol: q.size, who: "ours" }))];
  const swept = asks.filter((a) => !(a.who === "copied" && a.t < PANIC));
  const fills = buy(swept, 2);
  console.log(`${label}: pinned=${pinned} bids ${ours(Side.Bid)} | asks ${ours(Side.Ask)} | 2 SOL buy after the sweep: ${fills.join(", ")}`);
  if (ask === PANIC) {
    assert(orders.every((q) => q.ticks < PANIC));
    assert(fills.every((f) => f.endsWith("(ours)")));
    assert(!buy(asks, 2).includes("PANIC"), "also safe before the sweep");
  }
}
console.log("crafted case: PASS");

