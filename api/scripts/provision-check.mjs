// Acceptance check 2: new keypair -> POST /api/provision -> read balances back through the PUBLIC proxy.
// Usage: node scripts/provision-check.mjs https://<public-host>
import { Connection, Keypair, PublicKey } from "@solana/web3.js";

const BASE = (process.argv[2] ?? "").replace(/\/$/, "");
if (!BASE.startsWith("https://")) { console.error("usage: provision-check.mjs https://<public-host>"); process.exit(2); }
const JITOSOL = new PublicKey("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");

const kp = Keypair.generate(); // the secret never leaves this process, as in the browser
const pubkey = kp.publicKey.toBase58();
const t0 = Date.now();
const r = await fetch(`${BASE}/api/provision`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pubkey }) });
const body = await r.json();
console.log("provision", r.status, JSON.stringify(body), `${Date.now() - t0}ms`);

const conn = new Connection(BASE, "confirmed");
const sol = (await conn.getBalance(kp.publicKey)) / 1e9;
const toks = await conn.getParsedTokenAccountsByOwner(kp.publicKey, { mint: JITOSOL });
const jito = toks.value.reduce((s, a) => s + a.account.data.parsed.info.tokenAmount.uiAmount, 0);
console.log("via public proxy:", JSON.stringify({ rpc: BASE, pubkey, sol, jitosol: jito, jitosolAccount: toks.value[0]?.pubkey.toBase58() }));
const pass = r.status === 200 && sol === 25.5 && jito === 20;
console.log(pass ? "PASS: 25.5 SOL (25 + 0.5 for fees) and 20 JitoSOL present" : "FAIL");
process.exit(pass ? 0 : 1);
