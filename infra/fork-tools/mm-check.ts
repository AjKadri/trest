// M2 check 3: fork market maker. Book spread around the live oracle price, round-trip cost of a 0.1 SOL open+close,
// and book depth after 20 round trips. Trades go through TX_RPC (set it to the public proxy); funding uses a localhost
// cheatcode. Usage: TX_RPC=https://<host> tsx mm-check.ts
import { createPhoenixClient, decodeOrderbook, MarginType, Side } from "@ellipsis-labs/rise";
import { Keypair, PublicKey } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { cheat, fetchRaw, flatIxs, loadOrCreateKey, localRpc, send, toWeb3, STATE_DIR, TX_RPC, USDC, PHOENIX } from "./lib.ts";

const px: any = createPhoenixClient({ rpcUrl: TX_RPC, ws: false, exchangeMetadata: { stream: false } } as any);
const w3 = async (p: any) => flatIxs(await p).map(toWeb3);
const onb = JSON.parse(readFileSync(`${STATE_DIR}/status/onboarder.json`, "utf8"));
const onboarder = loadOrCreateKey("fork-onboarder");
const MARKET = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";

async function book() {
  const b: any = decodeOrderbook(new Uint8Array((await fetchRaw(MARKET)).data));
  const lvl = (o: any) => ({ px: Number(o.orderId.priceInTicks) / 100, sol: Number(o.order?.numBaseLotsRemaining ?? 0) / 100 });
  const bids = b.bids.map(lvl), asks = b.asks.map(lvl);
  const pam: any = await localRpc("getAccountInfo", ["2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC", { encoding: "base64", dataSlice: { offset: 0, length: 96 } }]);
  const d = Buffer.from(pam.value.data[0], "base64");
  const mark = Number(d.readBigUInt64LE(88)) / 100;
  const within = (side: any[], bps: number) => side.filter((l) => Math.abs(l.px - mark) / mark * 1e4 <= bps).reduce((s, l) => s + l.sol, 0);
  return { mark, bestBid: bids[0]?.px, bestAsk: asks[0]?.px, bidBps: +((mark - bids[0]?.px) / mark * 1e4).toFixed(2), askBps: +((asks[0]?.px - mark) / mark * 1e4).toFixed(2), bidDepthSol20bps: within(bids, 20), askDepthSol20bps: within(asks, 20) };
}

const t = Keypair.generate();
const A = t.publicKey.toBase58() as any;
await cheat("surfnet_setAccount", [A, { lamports: 2_000_000_000 }]);
await cheat("surfnet_setTokenAccount", [A, USDC, { amount: 200_000_000 }]);
const ok = async (label: string, p: any, signers: Keypair[], quiet = false) => { const r = await send(label, await w3(p), signers, 1_400_000, quiet); if (!r.ok) throw new Error(label); };
await ok("register", px.ixs.buildRegisterTrader({ authority: A, payer: A, traderPdaIndex: 0, traderSubaccountIndex: 0, maxPositions: 128 }), [t], true);
await ok("onboard", px.ixs.buildOnboardTraderDelegated({ authority: onboarder.publicKey.toBase58(), traderAuthority: A, permissionAccount: onb.permission, traderPdaIndex: 0, traderSubaccountIndex: 0 }), [onboarder], true);
await ok("deposit", px.ixs.buildDepositIxs({ authority: A, traderPdaIndex: 0, traderSubaccountIndex: 0, amount: 100_000_000n }), [t], true);
await ok("register_iso", px.ixs.buildRegisterTrader({ authority: A, payer: A, traderPdaIndex: 0, traderSubaccountIndex: 1, marginType: MarginType.Isolated, maxPositions: 1 }), [t], true);
await ok("sync", px.ixs.buildSyncParentToChild({ traderWallet: A, traderPdaIndex: 0, traderSubaccountIndex: 1 }), [t], true);
await ok("transfer", px.ixs.buildTransferCollateral({ authority: A, traderPdaIndex: 0, srcSubaccountIndex: 0, dstSubaccountIndex: 1, amount: 50_000_000n }), [t], true);
const sub1 = PublicKey.findProgramAddressSync([Buffer.from("trader"), t.publicKey.toBuffer(), Buffer.from([0]), Buffer.from([1])], new PublicKey(PHOENIX))[0].toBase58();
const coll = async () => Number((await fetchRaw(sub1)).data.readBigInt64LE(88)) / 1e6;
const mkt = async (side: any) => px.ixs.buildPlaceMarketOrder({ authority: A, symbol: "SOL", orderPacket: await px.orderPackets.buildMarketOrderPacket({ symbol: "SOL", side, baseUnits: "0.1" }), traderPdaIndex: 0, traderSubaccountIndex: 1 });

console.log("tx_rpc", TX_RPC);
console.log("book before", JSON.stringify(await book()));
const costs: number[] = [];
for (let i = 1; i <= 20; i++) {
  const c0 = await coll();
  const b = await book();
  await ok(`buy#${i}`, mkt(Side.Bid), [t], true);
  await ok(`sell#${i}`, mkt(Side.Ask), [t], true);
  const cost = c0 - (await coll());
  const pct = (cost / (0.1 * b.mark)) * 100;
  costs.push(pct);
  if (i === 1 || i % 5 === 0) console.log(`round trip #${i}: cost $${cost.toFixed(6)} = ${pct.toFixed(4)}% of $${(0.1 * b.mark).toFixed(2)} notional`);
}
const after = await book();
console.log("book after 20 round trips", JSON.stringify(after));
const maxCost = Math.max(...costs);
const pass = after.bidBps <= 10 && after.askBps <= 10 && maxCost < 0.3 && after.bidDepthSol20bps >= 40 && after.askDepthSol20bps >= 40;
console.log(`SUMMARY spread bid ${after.bidBps} bps / ask ${after.askBps} bps; worst round trip ${maxCost.toFixed(4)}% (avg ${(costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(4)}%); depth within 20 bps ${after.bidDepthSol20bps}/${after.askDepthSol20bps} SOL -> ${pass ? "PASS" : "FAIL"}`);
process.exit(pass ? 0 : 1);
