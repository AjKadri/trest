// FORK-ONLY: print the SOL-PERP book near the mark (read-only): depth within 3% of the mark each side, best bid/ask
// and which trader owns the top levels. Usage: tsx mm-book.ts
import { decodeOrderbook } from "@ellipsis-labs/rise";
import { fetchRaw } from "./lib.ts";
import { MARKET, oracle } from "./mm-lib.ts";
const o = await oracle(), mark = o.ticks;
const b: any = decodeOrderbook(new Uint8Array((await fetchRaw(MARKET)).data));
const side = (xs: any[]) => xs.map((x) => ({ t: Number(x.orderId.priceInTicks), sol: Number(x.order?.numBaseLotsRemaining ?? 0) / 100, trader: Number(x.order?.traderIndex ?? -1) }));
const bids = side(b.bids).sort((a, c) => c.t - a.t), asks = side(b.asks).sort((a, c) => a.t - c.t);
const within = (xs: any[], f: (t: number) => boolean) => +xs.filter((x) => f(x.t)).reduce((s, x) => s + x.sol, 0).toFixed(2);
console.log(JSON.stringify({ mark: mark / 100, bestBid: bids[0]?.t / 100, bestAsk: asks[0]?.t / 100, bidSol3pct: within(bids, (t) => t >= mark * 0.97), askSol3pct: within(asks, (t) => t <= mark * 1.03), topBids: bids.slice(0, 4), topAsks: asks.slice(0, 4) }));
