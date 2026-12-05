// Acceptance check 5: with a brand-new trader, register on Phoenix using the fork-only onboarding workaround,
// deposit USDC, open and close a 0.1 SOL market order. Every transaction goes through TX_RPC (the public proxy).
// Only the starting test funds use a localhost cheatcode, since the proxy blocks cheatcodes.
import { createPhoenixClient, MarginType, Side, decodeTrader, deriveTraderAddresses } from "@ellipsis-labs/rise";
import { Keypair } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { cheat, conn, fetchRaw, loadOrCreateKey, send, j, TX_RPC, USDC, STATE_DIR } from "./lib.ts";

const pool = JSON.parse(readFileSync(`${STATE_DIR}/status/pool.json`, "utf8"));
const onboarder = loadOrCreateKey("fork-onboarder");
const trader = Keypair.generate();
const authority = trader.publicKey.toBase58() as any;
const client: any = createPhoenixClient({ rpcUrl: TX_RPC, ws: false, exchangeMetadata: { stream: false } } as any);
console.log("tx_rpc", TX_RPC, "trader", authority);

await cheat("surfnet_setAccount", [authority, { lamports: 1_000_000_000 }]);
await cheat("surfnet_setTokenAccount", [authority, USDC, { amount: 200_000_000 }]); // 200 USDC (6 decimals)

async function iso() {
  const addr = await deriveTraderAddresses(authority, 0, 1).traderAccount();
  const t: any = decodeTrader(new Uint8Array((await fetchRaw(String(addr))).data));
  const entries: any[] = t.positions.entries ?? t.positions;
  const e = entries.find((x: any) => Number(x.key ?? x[0]) === 0);
  return { collateralUsdc: Number(t.state.quoteLotCollateral) / 1e6, solBaseLots: String((e?.value ?? e?.[1])?.baseLotPosition ?? 0n) };
}

const steps: Record<string, boolean> = {};
const run = async (label: string, ixs: any, signers: Keypair[]) => { const r = await send(label, await ixs, signers); steps[label] = r.ok; if (!r.ok) throw new Error(`${label} failed`); return r; };

try {
  await run("register_cross", client.ixs.buildRegisterTrader({ authority, payer: authority, traderPdaIndex: 0, traderSubaccountIndex: 0, maxPositions: 128 }), [trader]);
  await run("onboard_via_fork_workaround", client.ixs.buildOnboardTraderDelegated({ authority: onboarder.publicKey.toBase58(), traderAuthority: authority, permissionAccount: pool.onboarderPermission, traderPdaIndex: 0, traderSubaccountIndex: 0 }), [onboarder]);
  await run("deposit_100_usdc", client.ixs.buildDepositIxs({ authority, traderPdaIndex: 0, traderSubaccountIndex: 0, amount: 100_000_000n }), [trader]);
  await run("register_isolated_1", client.ixs.buildRegisterTrader({ authority, payer: authority, traderPdaIndex: 0, traderSubaccountIndex: 1, marginType: MarginType.Isolated, maxPositions: 1 }), [trader]);
  await run("sync_parent_to_child", client.ixs.buildSyncParentToChild({ traderWallet: authority, traderPdaIndex: 0, traderSubaccountIndex: 1 }), [trader]);
  await run("transfer_50_usdc_to_isolated", client.ixs.buildTransferCollateral({ authority, traderPdaIndex: 0, srcSubaccountIndex: 0, dstSubaccountIndex: 1, amount: 50_000_000n }), [trader]);
  console.log("isolated_before", j(await iso()));
  const buy = await client.orderPackets.buildMarketOrderPacket({ symbol: "SOL", side: Side.Bid, baseUnits: "0.1" });
  await run("market_buy_0.1_SOL", client.ixs.buildPlaceMarketOrder({ authority, symbol: "SOL", orderPacket: buy, traderPdaIndex: 0, traderSubaccountIndex: 1 }), [trader]);
  console.log("isolated_open", j(await iso()));
  const sell = await client.orderPackets.buildMarketOrderPacket({ symbol: "SOL", side: Side.Ask, baseUnits: "0.1" });
  await run("market_sell_0.1_SOL_close", client.ixs.buildPlaceMarketOrder({ authority, symbol: "SOL", orderPacket: sell, traderPdaIndex: 0, traderSubaccountIndex: 1 }), [trader]);
  const closed = await iso();
  console.log("isolated_closed", j(closed));
  steps.position_flat = closed.solBaseLots === "0";
} catch (e) {
  console.log("ERROR", String(e).slice(0, 300));
}
const pass = Object.values(steps).length >= 9 && Object.values(steps).every(Boolean);
console.log("SUMMARY", j({ pass, steps }));
console.log("slot", await conn.getSlot());
process.exit(pass ? 0 : 1);
