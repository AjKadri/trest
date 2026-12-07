// Shared helpers for fork setup and checks.
// LOCAL_RPC is the raw fork (cheatcodes allowed, localhost only). TX_RPC is where transactions go
// (defaults to the local fork; checks set it to the public proxy).
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";

export const STATE_DIR = process.env.STATE_DIR ?? "/var/lib/solana-hack";
export const LOCAL_RPC = `http://127.0.0.1:${process.env.FORK_PORT ?? 8899}`;
export const TX_RPC = process.env.TX_RPC ?? LOCAL_RPC;
export const conn = new Connection(TX_RPC, "confirmed");
export const localConn = new Connection(LOCAL_RPC, "confirmed");

export const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
export const GLOBAL_CONFIG = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";
export const RISK_AUTHORITY = "8wTcJdg4Xw3wnvmBu7Sokn3c2UnnHUhuB5g9sfeCMidR";
// Phoenix's real onboarder permission record on mainnet; cloned (fork-only) to our onboarder key.
export const REAL_ONBOARDER_PERMISSION = "6UCimUpRW2CGh3ESJm3S59c4WcCaVLYcpPPbbrfX2nzr";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const JITOSOL = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";

export const j = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

export async function cheat(method: string, params: unknown[]) {
  const res = await fetch(LOCAL_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const r = (await res.json()) as { result?: unknown; error?: unknown };
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.result;
}

export async function fetchRaw(addr: string) {
  const r: any = await localRpc("getAccountInfo", [addr, { encoding: "base64" }]);
  if (!r?.value) throw new Error(`account not found: ${addr}`);
  return { ...r.value, data: Buffer.from(r.value.data[0], "base64") };
}

export async function localRpc(method: string, params: unknown[] = []) {
  const res = await fetch(LOCAL_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const r = (await res.json()) as { result?: unknown; error?: unknown };
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.result;
}

// Persistent fork-only keys (same address after every reset). Stored outside the repo, mode 600.
export function loadOrCreateKey(name: string): Keypair {
  const dir = `${STATE_DIR}/keys`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = `${dir}/${name}.json`;
  if (existsSync(p)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
  const kp = Keypair.generate();
  writeFileSync(p, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return kp;
}

export function writeStatus(name: string, v: unknown) {
  const p = `${STATE_DIR}/status/${name}.json`;
  writeFileSync(`${p}.tmp`, j(v) + "\n", { mode: 0o644 });
  renameSync(`${p}.tmp`, p);
}

// FORK-ONLY: create, fund (cheatcodes), register, onboard and deposit a Phoenix trader with a persistent key.
// Used by setup.ts (market maker, health trader) and mm-rotate.ts (fresh market maker account).
export async function forkTrader(name: string, usdc: bigint, onboarder: Keypair, permAddr: string) {
  const { createPhoenixClient } = await import("@ellipsis-labs/rise");
  const px: any = createPhoenixClient({ rpcUrl: LOCAL_RPC, ws: false, exchangeMetadata: { stream: false } } as any);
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

export function toWeb3(ix: any): TransactionInstruction {
  if (ix instanceof TransactionInstruction) return ix;
  const inner = ix?.programAddress ? ix : ix?.instruction ?? (typeof ix?.toInstruction === "function" ? ix.toInstruction() : ix);
  if (!inner?.programAddress) throw new Error(`cannot convert ix: keys=${Object.keys(ix ?? {}).join(",")}`);
  return new TransactionInstruction({
    programId: new PublicKey(inner.programAddress),
    keys: (inner.accounts ?? []).map((a: any) => ({ pubkey: new PublicKey(a.address), isSigner: a.role >= 2, isWritable: a.role === 1 || a.role === 3 })),
    data: Buffer.from(inner.data ?? []),
  });
}

export function flatIxs(x: any): any[] {
  if (Array.isArray(x)) return x.flatMap(flatIxs);
  if (x?.instructions && Array.isArray(x.instructions)) return x.instructions.flatMap(flatIxs);
  if (x?.ixs && Array.isArray(x.ixs)) return x.ixs.flatMap(flatIxs);
  return [x];
}

export async function send(label: string, ixs: any, signers: Keypair[], cu = 1_400_000, quiet = false) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ...flatIxs(ixs).map(toWeb3));
  tx.feePayer = signers[0].publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.sign(...signers);
  const t0 = Date.now();
  try {
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
    const st = await conn.confirmTransaction(sig, "confirmed");
    const ok = !st.value.err;
    if (!ok || !quiet) console.log(`TX ${label} ${ok ? "OK" : "FAIL"} sig=${sig} ms=${Date.now() - t0}`);
    if (!ok) {
      console.log(`  err=${JSON.stringify(st.value.err)}`);
      const meta = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      (meta?.meta?.logMessages ?? []).slice(-15).forEach((l) => console.log("  " + l));
    }
    return { ok, sig };
  } catch (e: any) {
    console.log(`TX ${label} REJECTED ms=${Date.now() - t0} ${String(e?.message ?? e).split("\n")[0]}`);
    (e?.logs ?? e?.transactionLogs ?? []).slice(-15).forEach((l: string) => console.log("  " + l));
    return { ok: false, sig: null as string | null };
  }
}
