// Live RPC chain backend (browser-safe: no Node-only imports). Used by the app, live scripts and chain.ts.
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import type { Account, Chain, TxResult } from "./client.ts";

const CU = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

export class RpcChain implements Chain {
  conn: Connection;
  quiet = false;
  constructor(public rpcUrl: string, public verbose = false, wsEndpoint?: string) { this.conn = new Connection(rpcUrl, { commitment: "confirmed", wsEndpoint, disableRetryOnRateLimit: true }); }
  async getAccount(pk: PublicKey): Promise<Account | null> {
    const a = await this.conn.getAccountInfo(pk, "confirmed");
    return a ? { data: Buffer.from(a.data), owner: a.owner, lamports: a.lamports } : null;
  }
  private async build(ixs: TransactionInstruction[], signers: Keypair[]) {
    const tx = new Transaction().add(CU, ...ixs);
    tx.feePayer = signers[0].publicKey;
    tx.recentBlockhash = (await this.conn.getLatestBlockhash("confirmed")).blockhash;
    tx.sign(...signers);
    return tx;
  }
  async send(label: string, ixs: TransactionInstruction[], signers: Keypair[]): Promise<TxResult> {
    const t0 = Date.now();
    let size = 0;
    try {
      const tx = await this.build(ixs, signers);
      const raw = tx.serialize();
      size = raw.length;
      const sig = await this.conn.sendRawTransaction(raw, { skipPreflight: false });
      const st = await this.conn.confirmTransaction(sig, "confirmed");
      const meta = await this.conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      const logs = meta?.meta?.logMessages ?? [];
      const ok = !st.value.err;
      if (!this.quiet) console.log(`TX ${label} ${ok ? "OK" : "FAIL"} sig=${sig} bytes=${size} cu=${meta?.meta?.computeUnitsConsumed} ms=${Date.now() - t0}`);
      if (!this.quiet && (!ok || this.verbose)) logs.slice(-12).forEach((l) => console.log("   " + l));
      return { ok, sig, logs, err: ok ? undefined : JSON.stringify(st.value.err) };
    } catch (e: any) {
      const logs: string[] = e?.logs ?? e?.transactionLogs ?? [];
      const err = String(e?.message ?? e).split("\n")[0];
      if (!this.quiet) console.log(`TX ${label} REJECTED bytes=${size} ms=${Date.now() - t0} ${err}`);
      if (!this.quiet) logs.slice(-12).forEach((l) => console.log("   " + l));
      return { ok: false, sig: null, logs, err };
    }
  }
  async simulate(ixs: TransactionInstruction[], payer: Keypair): Promise<TxResult> {
    const tx = await this.build(ixs, [payer]);
    const r = await this.conn.simulateTransaction(tx);
    const rd = (r.value as any).returnData;
    return { ok: !r.value.err, sig: null, logs: r.value.logs ?? [], err: r.value.err ? JSON.stringify(r.value.err) : undefined, returnData: rd ? Buffer.from(rd.data[0], "base64") : undefined };
  }
}

