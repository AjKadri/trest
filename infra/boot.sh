#!/usr/bin/env bash
# Boot a fresh fork from nothing: start Surfpool, run fork setup, start the oracle sidecar and API.
# Safe to re-run: it always stops any running fork first (the fork is in-memory, so this wipes it).
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/solana-hack}"
set -a; source "$APP_DIR/infra/config.env"; set +a
STATUS="$STATE_DIR/status"
log() { echo "$(date -u +%FT%TZ) boot: $*"; }
t0=$(date +%s)

install -d -m 755 "$STATE_DIR" "$STATUS"
install -d -m 700 "$STATE_DIR/keys"
install -d -m 750 "$STATE_DIR/logs"
exec 8>"$STATE_DIR/boot.lock"
flock -n 8 || { log "another boot is running"; exit 1; }

log "stopping sidecar and fork (if running)"
systemctl stop sh-mm.service sh-sidecar.service sh-fork.service 2>/dev/null || true

for p in "$FORK_PORT" "$FORK_WS_PORT"; do
  if ss -ltnH "sport = :$p" | grep -q .; then log "port $p is in use by something else; refusing to start"; exit 1; fi
done

rm -f "$STATUS/sidecar.json" "$STATUS/pool.json" "$STATUS/markets.json" "$STATUS/mm.json" "$STATUS/mm-heal.json" "$STATUS/mm-poison.json"
log "starting fork"
systemctl start sh-fork.service

rpc() { curl -sf -m 5 -H 'content-type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\"}" "http://127.0.0.1:$FORK_PORT"; }
for i in $(seq 1 90); do
  if rpc getSlot >/dev/null; then break; fi
  if ! systemctl is-active -q sh-fork.service; then log "fork exited during startup"; journalctl -u sh-fork -n 20 --no-pager; exit 1; fi
  sleep 1
done
rpc getSlot >/dev/null || { log "fork RPC not up after 90s"; exit 1; }
date -u +%FT%TZ > "$STATUS/fork-started-at"
log "fork up at slot $(rpc getSlot | sed -E 's/.*"result":([0-9]+).*/\1/') after $(( $(date +%s) - t0 ))s"

log "running fork setup"
cd "$APP_DIR/infra/fork-tools"
./node_modules/.bin/tsx setup.ts 2>&1 | tee -a "$STATE_DIR/logs/setup.log"

log "starting oracle sidecar, fork market maker and API"
systemctl start sh-sidecar.service sh-mm.service
systemctl is-active -q sh-api.service || systemctl start sh-api.service

for i in $(seq 1 30); do
  [ -s "$STATUS/sidecar.json" ] && break
  sleep 1
done
[ -s "$STATUS/sidecar.json" ] || { log "sidecar wrote no status after 30s"; exit 1; }

secs=$(( $(date +%s) - t0 ))
printf '{"at":"%s","seconds":%d}\n' "$(date -u +%FT%TZ)" "$secs" > "$STATUS/last-boot.json"
rm -f "$STATUS/proof.json"
systemctl start --no-block sh-proof.service   # fresh proof transactions for the landing page
log "done in ${secs}s"
