// Acceptance check 3a: every surfnet_* cheatcode (and other non-public methods) is refused by the public proxy,
// over HTTP, inside a batch, and over WebSocket. Usage: node scripts/security-check.mjs https://<public-host>
import WebSocket from "ws";

const BASE = (process.argv[2] ?? "").replace(/\/$/, "");
if (!BASE.startsWith("https://")) { console.error("usage: security-check.mjs https://<public-host>"); process.exit(2); }
const victim = "11111111111111111111111111111112";
const blocked = [
  ["surfnet_setAccount", [victim, { lamports: 1e15 }]],
  ["surfnet_setTokenAccount", [victim, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", { amount: 1e12 }]],
  ["surfnet_timeTravel", [{ absoluteEpoch: 9999 }]],
  ["surfnet_cloneProgramAccount", [victim, victim]],
  ["surfnet_resetAccount", [victim]],
  ["SURFNET_setAccount", [victim, { lamports: 1 }]],
  ["requestAirdrop", [victim, 1e12]],
  ["getProgramAccounts", ["EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"]],
];
let fails = 0;
const post = async (body) => { const r = await fetch(BASE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

for (const [method, params] of blocked) {
  const r = await post({ jsonrpc: "2.0", id: 1, method, params });
  const ok = !!r.body.error && !r.body.result;
  if (!ok) fails++;
  console.log(`${ok ? "BLOCKED" : "ALLOWED!"} http ${method} -> ${r.status} ${JSON.stringify(r.body.error ?? r.body.result).slice(0, 90)}`);
}
const batch = await post([{ jsonrpc: "2.0", id: 1, method: "getSlot" }, { jsonrpc: "2.0", id: 2, method: "surfnet_setAccount", params: [victim, { lamports: 1 }] }]);
const batchOk = !Array.isArray(batch.body) && !!batch.body.error;
if (!batchOk) fails++;
console.log(`${batchOk ? "BLOCKED" : "ALLOWED!"} http batch[getSlot, surfnet_setAccount] -> ${batch.status} ${JSON.stringify(batch.body).slice(0, 90)}`);

const ok = await post({ jsonrpc: "2.0", id: 1, method: "getSlot" });
console.log(`allowed http getSlot -> ${ok.status} slot=${ok.body.result}`);

const wsUrl = BASE.replace(/^https/, "wss");
await new Promise((resolve) => {
  const ws = new WebSocket(wsUrl);
  const replies = [];
  ws.on("open", () => {
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "surfnet_setAccount", params: [victim, { lamports: 1 }] }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "slotSubscribe" }));
  });
  ws.on("message", (m) => {
    const r = JSON.parse(m.toString());
    if (r.id === 1 || r.id === 2) replies.push(r);
    if (replies.length === 2) {
      const cheat = replies.find((x) => x.id === 1), sub = replies.find((x) => x.id === 2);
      const cheatOk = !!cheat.error;
      if (!cheatOk) fails++;
      console.log(`${cheatOk ? "BLOCKED" : "ALLOWED!"} ws surfnet_setAccount -> ${JSON.stringify(cheat.error ?? cheat.result).slice(0, 90)}`);
      console.log(`allowed ws slotSubscribe -> subscription ${sub.result}`);
      ws.close(); resolve();
    }
  });
  ws.on("error", (e) => { console.log("ws error", String(e)); fails++; resolve(); });
  setTimeout(() => { console.log("ws timeout"); fails++; ws.terminate(); resolve(); }, 15000);
});
console.log(fails === 0 ? "PASS: all cheatcodes refused on the public proxy" : `FAIL: ${fails} not blocked`);
process.exit(fails ? 1 : 0);
