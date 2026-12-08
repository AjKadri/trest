// Run by infra/hooks/deploy-vault.sh after each deploy on the fork: init config, create the pool's token
// accounts and seed the advance pool with fork USDC (cheatcode, fork-only). Writes status for /health.
import { Keypair, PublicKey } from "@solana/web3.js";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { RpcChain } from "../chain.ts";
import { addresses, initConfigIx, balanceOf, USDC, JITOSOL } from "../client.ts";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";

const STATE = process.env.STATE_DIR ?? "/var/lib/solana-hack";
const RPC = `http://127.0.0.1:${process.env.FORK_PORT ?? 8899}`;
const programId = new PublicKey(process.env.VAULT_PROGRAM_ID!);
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(`${STATE}/keys/vault-admin.json`, "utf8"))));
const chain = new RpcChain(RPC);
const a = addresses(programId, admin.publicKey);
const cheat = async (method: string, params: unknown[]) => {
  const r: any = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
};
const cfg = { apyBps: Number(process.env.VAULT_APY_BPS ?? 480), feeBps: Number(process.env.VAULT_FEE_BPS ?? 300), capBps: Number(process.env.VAULT_CAP_BPS ?? 6000), maxAgeMs: 60_000 };
if (!(await chain.getAccount(a.config))) {
  const r = await chain.send("init_config", [initConfigIx(programId, admin.publicKey, cfg)], [admin]);
  if (!r.ok) throw new Error("init_config failed");
}
await chain.send("pool_token_accounts", [
  createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, a.poolUsdc, a.pool, USDC),
  createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, a.poolJito, a.pool, JITOSOL),
], [admin]);
const seed = BigInt(process.env.POOL_USDC ?? "1000000") * 1_000_000n;
await cheat("surfnet_setTokenAccount", [a.pool.toBase58(), USDC.toBase58(), { amount: Number(seed) }]); // FORK-ONLY pool seed
const usdc = await balanceOf(chain, a.poolUsdc);
const status = { address: a.pool.toBase58(), usdcAta: a.poolUsdc.toBase58(), jitosolAta: a.poolJito.toBase58(), seededUsdc: Number(seed / 1_000_000n), vaultProgram: programId.toBase58(), admin: admin.publicKey.toBase58(), config: { ...cfg } };
writeFileSync(`${STATE}/status/pool.json.tmp`, JSON.stringify(status) + "\n", { mode: 0o644 });
renameSync(`${STATE}/status/pool.json.tmp`, `${STATE}/status/pool.json`);
console.log(`${new Date().toISOString()} setup-live: config ${JSON.stringify(cfg)}; pool ${a.pool.toBase58()} USDC=${Number(usdc) / 1e6}`);
