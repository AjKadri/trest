#!/usr/bin/env bash
# Runs every minute (sh-watchdog.timer). If the fork has crashed or stopped answering while no boot/reset
# is in progress, run the reset job (which re-runs boot.sh). Never touches a fork that is booting.
# Also when the fork answers but is blank (restarted outside boot.sh, e.g. by needrestart after a system
# upgrade, 10 Dec 2026): our vault program does not exist on it.
set -uo pipefail
APP_DIR="${APP_DIR:-/opt/solana-hack}"
set -a; source "$APP_DIR/infra/config.env"; set +a
[ -f "$STATE_DIR/status/last-boot.json" ] || exit 0          # never booted: nothing to keep alive
exec 8>"$STATE_DIR/boot.lock";  flock -n 8 || exit 0          # boot in progress
exec 9>"$STATE_DIR/reset.lock"; flock -n 9 || exit 0          # reset in progress
flock -u 8; flock -u 9
alive() { curl -sf -m 5 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getSlot"}' "http://127.0.0.1:$FORK_PORT" >/dev/null; }
blank() { curl -sf -m 10 -H 'content-type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getAccountInfo\",\"params\":[\"$VAULT_PROGRAM_ID\",{\"encoding\":\"base64\",\"dataSlice\":{\"offset\":0,\"length\":0}}]}" "http://127.0.0.1:$FORK_PORT" | grep -q '"value":null'; }
reason=""
if ! systemctl is-active -q sh-fork.service; then reason="fork process not running"
elif ! alive; then sleep 10; alive || reason="fork RPC not answering for 10s"
elif blank; then sleep 10; blank && reason="fork is blank (vault program missing)"
fi
[ -z "$reason" ] && exit 0
echo "$(date -u +%FT%TZ) watchdog: $reason; starting reset"
echo "watchdog: $reason" > "$STATE_DIR/reset-reason"
systemctl start --no-block sh-reset.service
