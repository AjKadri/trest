// FORK-ONLY, simulation only (never changes the fork): would the market maker's requote work if the mark were
// <markUsd>? Simulates the plain requote, then finds any poison order (mm-lib.ts) and simulates the requote that
// mm.ts would send with it avoided. Usage: tsx mm-plan.ts <markUsd>
import { Side } from "@ellipsis-labs/rise";
import { existsSync, readFileSync } from "node:fs";
import { loadOrCreateKey, STATE_DIR } from "./lib.ts";
import { buildOrders, mmContext } from "./mm-lib.ts";

const keyFile = `${STATE_DIR}/keys/mm-current`;
const mm = loadOrCreateKey(existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "fork-mm");
const { cancelIxs, placeIxs, simulate, findPoison } = mmContext(mm);
const mid = Math.round(Number(process.argv[2]) * 100);
const fmt = (o: any[]) => o.map((q) => `${q.side === Side.Bid ? "bid" : "ask"} ${q.size}@${q.ticks / 100}`).join(" ");
const none = { ask: Infinity, bid: -Infinity };

const plain = buildOrders(mid, 0, none, 2000).orders;
const s1 = await simulate([...(await cancelIxs()), ...(await placeIxs(plain))]);
console.log(`mark ${mid / 100}, plain requote: ${fmt(plain)}\n  -> ${s1.ok ? "ok" : s1.why}`);
const pa = await findPoison(Side.Bid, Math.max(...plain.filter((q) => q.side === Side.Bid).map((q) => q.ticks)));
const pb = await findPoison(Side.Ask, Math.min(...plain.filter((q) => q.side === Side.Ask).map((q) => q.ticks)));
const poison = { ask: pa ?? Infinity, bid: pb ?? -Infinity };
console.log(`poison found by simulation: ask ${pa == null ? "none" : pa / 100}, bid ${pb == null ? "none" : pb / 100}`);
const { orders, pinned } = buildOrders(mid, 0, poison, 2000);
const s2 = await simulate([...(await cancelIxs()), ...(await placeIxs(orders))]);
console.log(`healed requote${pinned ? " (pinned on the near side of the poison order)" : ""}: ${fmt(orders)}\n  -> ${s2.ok ? "ok" : s2.why}`);
process.exit(s2.ok ? 0 : 1);
