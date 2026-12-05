// Two Chain backends: a live RPC (the fork, through the public proxy) and LiteSVM (tests).
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  address, AccountRole, appendTransactionMessageInstructions, compileTransaction, createKeyPairFromBytes,
  createTransactionMessage, getBase58Decoder, pipe, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, signTransaction,
} from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import http from "node:http";
import type { Account, Chain, TxResult } from "./client.ts";

const CU = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

// ------------------------------------------------------------------ live RPC
export class RpcChain implements Chain {
  conn: Connection;
  constructor(public rpcUrl: string, public verbose = false) { this.conn = new Connection(rpcUrl, "confirmed"); }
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
      console.log(`TX ${label} ${ok ? "OK" : "FAIL"} sig=${sig} bytes=${size} cu=${meta?.meta?.computeUnitsConsumed} ms=${Date.now() - t0}`);
      if (!ok || this.verbose) logs.slice(-12).forEach((l) => console.log("   " + l));
      return { ok, sig, logs, err: ok ? undefined : JSON.stringify(st.value.err) };
    } catch (e: any) {
      const logs: string[] = e?.logs ?? e?.transactionLogs ?? [];
      const err = String(e?.message ?? e).split("\n")[0];
      console.log(`TX ${label} REJECTED bytes=${size} ms=${Date.now() - t0} ${err}`);
      logs.slice(-12).forEach((l) => console.log("   " + l));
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

// ------------------------------------------------------------------ LiteSVM
const kitIx = (ix: TransactionInstruction) => ({
  programAddress: address(ix.programId.toBase58()),
  accounts: ix.keys.map((k) => ({ address: address(k.pubkey.toBase58()), role: k.isSigner ? (k.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : k.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY })),
  data: new Uint8Array(ix.data),
});

export class SvmChain implements Chain {
  rpcUrl = "";
  server?: http.Server;
  quiet = false;
  constructor(public svm: LiteSVM) {}

  /** JSON-RPC shim over LiteSVM state so the Phoenix SDK can read accounts while building instructions. */
  async startShim() {
    this.server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const q = JSON.parse(body);
        const one = (c: any) => ({ jsonrpc: "2.0", id: c.id, ...this.rpc(c.method, c.params ?? []) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", () => r()));
    this.rpcUrl = `http://127.0.0.1:${(this.server!.address() as any).port}`;
  }
  stopShim() { this.server?.close(); }
  private encAcc(pk: string) {
    const a = this.svm.getAccount(address(pk));
    if (!a.exists) return null;
    return { data: [Buffer.from(a.data).toString("base64"), "base64"], owner: a.programAddress, lamports: Number(a.lamports), executable: a.executable, rentEpoch: 0, space: a.data.length };
  }
  private rpc(method: string, params: any[]): any {
    const slot = Number(this.svm.getClock().slot);
    const ctx = { context: { slot, apiVersion: "2.0.0" } };
    switch (method) {
      case "getAccountInfo": return { result: { ...ctx, value: this.encAcc(params[0]) } };
      case "getMultipleAccounts": return { result: { ...ctx, value: params[0].map((k: string) => this.encAcc(k)) } };
      case "getLatestBlockhash": return { result: { ...ctx, value: { blockhash: this.svm.latestBlockhash(), lastValidBlockHeight: slot + 150 } } };
      case "getSlot": return { result: slot };
      case "getBalance": return { result: { ...ctx, value: Number(this.svm.getBalance(address(params[0])) ?? 0n) } };
      case "getMinimumBalanceForRentExemption": return { result: Number(this.svm.minimumBalanceForRentExemption(BigInt(params[0]))) };
      default: console.log(`shim: unsupported ${method}`); return { error: { code: -32601, message: `shim: ${method} not supported` } };
    }
  }

  async getAccount(pk: PublicKey): Promise<Account | null> {
    const a = this.svm.getAccount(address(pk.toBase58()));
    return a.exists ? { data: Buffer.from(a.data), owner: new PublicKey(a.programAddress), lamports: Number(a.lamports) } : null;
  }
  private async compile(ixs: TransactionInstruction[], signers: Keypair[]) {
    const all = [CU, ...ixs];
    const msg = pipe(
      createTransactionMessage({ version: "legacy" }),
      (m) => setTransactionMessageFeePayer(address(signers[0].publicKey.toBase58()), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: this.svm.latestBlockhash() as any, lastValidBlockHeight: 0n }, m),
      (m) => appendTransactionMessageInstructions(all.map(kitIx) as any, m),
    );
    const compiled = compileTransaction(msg as any);
    const need = new Set(all.flatMap((ix) => ix.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58())).concat(signers[0].publicKey.toBase58()));
    const kps = await Promise.all(signers.filter((k) => need.has(k.publicKey.toBase58())).map((k) => createKeyPairFromBytes(k.secretKey)));
    const tx = await signTransaction(kps, compiled);
    return { tx, bytes: compiled.messageBytes.length + 1 + 64 * Object.keys(compiled.signatures).length };
  }
  async send(label: string, ixs: TransactionInstruction[], signers: Keypair[]): Promise<TxResult> {
    const { tx, bytes } = await this.compile(ixs, signers);
    const res = this.svm.sendTransaction(tx as any);
    this.svm.expireBlockhash();
    const failed = res instanceof FailedTransactionMetadata;
    const meta = failed ? (res as FailedTransactionMetadata).meta() : (res as any);
    const logs = meta.logs();
    const sig = getBase58Decoder().decode(meta.signature());
    if (bytes > 1232) console.log(`   WARNING: ${label} is ${bytes} bytes (> 1232, would not fit on a real network)`);
    if (!this.quiet) console.log(`   tx ${label} ${failed ? "FAIL " + String((res as any).err()) : "OK"} bytes=${bytes} cu=${meta.computeUnitsConsumed()}`);
    if (failed && !this.quiet) logs.slice(-8).forEach((l: string) => console.log("      " + l));
    const rd = failed ? undefined : Buffer.from(meta.returnData().data());
    return { ok: !failed, sig, logs, err: failed ? String((res as any).err()) : undefined, returnData: rd?.length ? rd : undefined };
  }
  async simulate(ixs: TransactionInstruction[], payer: Keypair): Promise<TxResult> {
    const { tx } = await this.compile(ixs, [payer]);
    const res: any = this.svm.simulateTransaction(tx as any);
    const failed = res instanceof FailedTransactionMetadata;
    const meta = res.meta();
    const rd = failed ? undefined : Buffer.from(meta.returnData().data());
    return { ok: !failed, sig: null, logs: meta.logs(), err: failed ? String(res.err()) : undefined, returnData: rd?.length ? rd : undefined };
  }
}
