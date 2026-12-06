#!/usr/bin/env bash
# Runs once after every boot (sh-proof.service): the live end-to-end flow through the gateway, like a visitor
# (provision -> open -> onboard -> fund -> long/close -> refused delegate withdrawal -> exit quote). Its signatures
# go to $STATE_DIR/status/proof.json, which /api/proof serves to the landing page.
set -uo pipefail
APP_DIR="${APP_DIR:-/opt/solana-hack}"
set -a; source "$APP_DIR/infra/config.env"; set +a
D="$STATE_DIR/e2e"; mkdir -p "$D"; cd "$D"
for i in 1 2 3; do
  out=$("$APP_DIR/programs/vault/ts/node_modules/.bin/tsx" "$APP_DIR/programs/vault/ts/scripts/e2e-live.ts" "http://127.0.0.1:$API_PORT" 25 2>&1)
  f=$(ls -t e2e-live-*.json 2>/dev/null | head -1)
  if [ -n "$f" ] && grep -q '"pass": true' "$f"; then
    python3 - "$f" "$STATE_DIR/status/proof.json" <<'PY'
import json, sys, datetime
d = json.load(open(sys.argv[1]))
s = d["sigs"]
labels = [("open_escrow_20_jitosol", "Deposit 20 JitoSOL (26.30 SOL value) into the vault"), ("fund_advance", "Advance funded into the Phoenix subaccount"),
          ("delegate_open_long_0.1_SOL", "Trade opened on Phoenix (0.1 SOL long)"), ("delegate_close_0.1_SOL", "Trade closed")]
out = {"at": datetime.datetime.utcnow().isoformat() + "Z", "wallet": d["user"], "vault": d["vault"],
       "txs": [{"label": l, "sig": s[k]} for k, l in labels if s.get(k)],
       "rejected": ["Delegate withdrawal of the advance: rejected by Phoenix", "Delegate re-delegation: rejected by Phoenix"]}
json.dump(out, open(sys.argv[2] + ".tmp", "w")); __import__("os").replace(sys.argv[2] + ".tmp", sys.argv[2])
PY
    chmod 644 "$STATE_DIR/status/proof.json"
    echo "$(date -u +%FT%TZ) proof: ok ($f)"; ls -t e2e-live-*.json | tail -n +6 | xargs -r rm -f; exit 0
  fi
  echo "$(date -u +%FT%TZ) proof: attempt $i failed: $(echo "$out" | grep -E "FAIL|REJECTED" | head -2)"; sleep 20
done
exit 1
