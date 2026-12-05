#!/usr/bin/env bash
# Daily reset (sh-reset.timer, 00:00 UTC): stop sidecar and fork cleanly, re-run boot.sh, record the reset time.
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/solana-hack}"
set -a; source "$APP_DIR/infra/config.env"; set +a
exec 9>"$STATE_DIR/reset.lock"
flock -n 9 || { echo "reset already running"; exit 1; }

started=$(date -u +%FT%TZ)
echo "$started reset: stopping sidecar, then fork"
systemctl stop sh-mm.service sh-sidecar.service
systemctl stop sh-fork.service || true
"$APP_DIR/infra/boot.sh"
reason="$(cat "$STATE_DIR/reset-reason" 2>/dev/null || echo "scheduled or manual")"; rm -f "$STATE_DIR/reset-reason"
printf '{"at":"%s","finishedAt":"%s","reason":"%s"}\n' "$started" "$(date -u +%FT%TZ)" "$reason" > "$STATE_DIR/status/last-reset.json"
echo "$(date -u +%FT%TZ) reset: done"
