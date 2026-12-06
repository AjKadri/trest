// What does the fork actually charge on a round trip? Fresh test wallet, deposit + advance, open then close SOL-PERP of a
// given size, and compare the collateral change with the notional. Usage: tsx scripts/fee-check.ts https://<host> <size_sol> [advance_usd]
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { RpcChain } from "../chain.ts";
import * as V from "../client.ts";

const BASE = process.argv[2].replace(/\/$/, ""), SIZE = process.argv[3] ?? "2", ADVANCE = BigInt(Math.round(Number(process.argv[4] ?? "120") * 1e6));
const health = async () => (await (await fetch(`${BASE}/health`)).json()) as any;
const post = async (p: string, b: unknown) => { const r = await fetch(`${BASE}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }); return { status: r.status, body: (await r.json()) as any }; };
const programId = new PublicKey((await health()).vault.programId);
const chain = new RpcChain(BASE, false, BASE.replace(/^http/, "ws"));
const user = Keypair.generate(), a = V.addresses(programId, user.publicKey);
const step = async (label: string, ixs: TransactionInstruction[]) => { const r = await chain.send(label, ixs, [user]); if (!r.ok) { console.log("FAILED", label, r.err); process.exit(1); } return r; };
await post("/api/provision", { pubkey: user.publicKey.toBase58() });
await step("prepare", V.prepareIxs(a));
await step("deposit", [await V.openIx(chain, a, await V.balanceOf(chain, a.userJito), ADVANCE)]);
await post("/api/onboard", { pubkey: user.publicKey.toBase58() });
await step("advance", [await V.fundIx(chain, a, ADVANCE)]);
const m0 = Number((await health()).marketMaker.mark);
let c = await V.collateralOf(chain, a); const before = Number(c.total) / 1e6;
await step("open_buy", await V.delegateMarketOrderIxs(chain, a, "buy", SIZE, m0 * 1.01));
c = await V.collateralOf(chain, a);
const base = Number(c.baseLots) * 0.01, entry = Math.abs(Number(c.virtualQuote) / 1e6 / base), notional = base * entry;
const afterOpen = Number(c.total) / 1e6;
console.log(`size ${SIZE} SOL (base ${base}), fill price ${entry.toFixed(4)}, notional $${notional.toFixed(4)}`);
console.log(`collateral before ${before.toFixed(6)} -> after open ${afterOpen.toFixed(6)}: fee on open $${(before - afterOpen).toFixed(6)} = ${(((before - afterOpen) / notional) * 1e4).toFixed(2)} bps of notional`);
const m1 = Number((await health()).marketMaker.mark);
await step("close_sell", await V.delegateMarketOrderIxs(chain, a, "sell", SIZE, m1 * 0.99));
c = await V.collateralOf(chain, a);
const after = Number(c.total) / 1e6;
console.log(`after close: collateral ${after.toFixed(6)}; round trip cost $${(before - after).toFixed(6)} (includes the spread and fees, and any price change between the two fills)`);
console.log(`mark at open ${m0}, at close ${m1}`);
process.exit(0);
