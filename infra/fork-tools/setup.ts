// Fork setup, run by boot.sh right after Surfpool starts.
//  1. Load Phoenix (program, global config, perp asset map, SOL-PERP market) into the fork.
//  2. FORK-ONLY: clone Phoenix's onboarder permission record to our onboarder key.
//  3. Hook: deploy the vault program, init its config, seed its advance pool (infra/hooks/deploy-vault.sh).
import { getAddressEncoder, getProgramDerivedAddress, getUtf8Encoder, address } from "@solana/kit";
import { fetchGlobalConfiguration, fetchPerpAssetMap, decodePermission } from "@ellipsis-labs/rise";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { cheat, fetchRaw, localRpc, loadOrCreateKey, writeStatus, j, PHOENIX, GLOBAL_CONFIG, RISK_AUTHORITY, REAL_ONBOARDER_PERMISSION, send, USDC, LOCAL_RPC } from "./lib.ts";

const log = (...a: unknown[]) => console.log(new Date().toISOString(), "setup:", ...a);
const t0 = Date.now();
const fetcher = { fetchAccount: async (a: any) => ({ data: new Uint8Array((await fetchRaw(String(a))).data) }) };

// 1. Load Phoenix.
const prog: any = await localRpc("getAccountInfo", [PHOENIX, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
if (!prog?.value?.executable) throw new Error("Phoenix program not loaded");
const gc: any = await fetchGlobalConfiguration({ client: fetcher as any, address: address(GLOBAL_CONFIG) });
const pam: any = await fetchPerpAssetMap({ client: fetcher as any, address: gc.perpAssetMapKey });
const entries: any[] = pam.metadata.entries ?? pam.metadata;
const sym = (e: any) => String(e.key ?? e[0] ?? "").replace(/\0/g, "");
const sol = entries.find((e: any) => sym(e) === "SOL");
if (!sol) throw new Error("SOL not in perp asset map");
const solMarket = String((sol.value ?? sol[1]).staticMarketParams.marketAccount);
const book = await fetchRaw(solMarket);
if (book.owner !== PHOENIX) throw new Error(`SOL market owner ${book.owner}`);
writeStatus("markets", { phoenix: PHOENIX, globalConfig: GLOBAL_CONFIG, perpAssetMap: String(gc.perpAssetMapKey), solPerpMarket: solMarket, markets: entries.length });
log(`phoenix loaded: ${entries.length} markets, SOL-PERP ${solMarket} (${book.data.length} bytes)`);

// 2. FORK-ONLY onboarding workaround. On mainnet, Phoenix's own onboarder approves traders; on the fork
//    we copy its permission record to a PDA for our own onboarder key so we can approve test traders.
const onboarder = loadOrCreateKey("fork-onboarder");
await cheat("surfnet_setAccount", [onboarder.publicKey.toBase58(), { lamports: 10_000_000_000 }]);
const realPerm = await fetchRaw(REAL_ONBOARDER_PERMISSION);
const [permAddr, bump] = await getProgramDerivedAddress({
  programAddress: address(PHOENIX),
  seeds: [getUtf8Encoder().encode("permission"), getAddressEncoder().encode(address(RISK_AUTHORITY)), getAddressEncoder().encode(address(onboarder.publicKey.toBase58()))],
});
const data = Buffer.from(realPerm.data);
onboarder.publicKey.toBuffer().copy(data, 40); // delegated key
data[72] = bump;
await cheat("surfnet_setAccount", [permAddr, { lamports: Number(realPerm.lamports), owner: PHOENIX, data: data.toString("hex"), executable: false }]);
const perm: any = decodePermission(new Uint8Array((await fetchRaw(permAddr)).data));
log(`FORK-ONLY onboarding workaround: copied Phoenix onboarder permission to ${permAddr} for onboarder ${onboarder.publicKey.toBase58()} (never valid on mainnet)`);
log("permission", j(perm).slice(0, 300));

// 3. Onboarder status (the advance pool itself is the vault program's pool PDA, seeded by the deploy hook).
writeStatus("onboarder", { onboarder: onboarder.publicKey.toBase58(), permission: permAddr });

// 3b. FORK-ONLY traders: the demo market maker (deep liquidity around the live oracle price, see mm.ts) and the
//     /health trade-check trader (its 0.01 SOL market order is only ever simulated). Persistent keys.
const { createPhoenixClient } = await import("@ellipsis-labs/rise");
const px: any = createPhoenixClient({ rpcUrl: LOCAL_RPC, ws: false, exchangeMetadata: { stream: false } } as any);
async function forkTrader(name: string, usdc: bigint) {
  const kp = loadOrCreateKey(name);
  const A = kp.publicKey.toBase58() as any;
  await cheat("surfnet_setAccount", [A, { lamports: 10_000_000_000 }]);
  await cheat("surfnet_setTokenAccount", [A, USDC, { amount: Number(usdc) }]);
  const ok = async (label: string, ixs: any, signers: any[]) => { const r = await send(`${name}_${label}`, await ixs, signers); if (!r.ok) throw new Error(`${name} ${label} failed`); };
  await ok("register", px.ixs.buildRegisterTrader({ authority: A, payer: A, traderPdaIndex: 0, traderSubaccountIndex: 0, maxPositions: 128 }), [kp]);
  await ok("onboard", px.ixs.buildOnboardTraderDelegated({ authority: onboarder.publicKey.toBase58(), traderAuthority: A, permissionAccount: permAddr, traderPdaIndex: 0, traderSubaccountIndex: 0 }), [onboarder]);
  await ok("deposit", px.ixs.buildDepositIxs({ authority: A, traderPdaIndex: 0, traderSubaccountIndex: 0, amount: usdc }), [kp]);
  writeStatus(name, { pubkey: A, depositedUsdc: Number(usdc / 1_000_000n) });
  return A;
}
log(`fork market maker ${await forkTrader("fork-mm", 5_000_000_000_000n)} funded with 5,000,000 USDC (fork-only demo liquidity)`);
log(`health trader ${await forkTrader("health-trader", 100_000_000n)} funded with 100 USDC (orders only simulated)`);

// 4. Vault program deploy hook (M1). Executable infra/hooks/deploy-vault.sh if present.
const hook = new URL("../hooks/deploy-vault.sh", import.meta.url).pathname;
if (existsSync(hook)) {
  log("running vault deploy hook");
  const r = spawnSync(hook, { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`deploy-vault hook failed (${r.status})`);
} else {
  log("vault deploy hook: none yet (M1)");
}
log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
