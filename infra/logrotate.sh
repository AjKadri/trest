#!/usr/bin/env bash
# Hourly (sh-logrotate.timer): cap our own logs in $STATE_DIR/logs. A log over LOG_MAX_MB (default 10) is copied to
# .1 (older copies shift to .2 and .3; the 4th is dropped) and truncated in place. Our units write with
# StandardOutput=append:, so writers keep appending at the new end. Surfpool writes one file per boot in
# logs/surfpool: the newest 3 are kept.
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/solana-hack}"
set -a; source "$APP_DIR/infra/config.env"; set +a
LOGS="$STATE_DIR/logs"; MAX=$(( ${LOG_MAX_MB:-10} * 1024 * 1024 )); KEEP=3
for f in "$LOGS"/*.log "$LOGS"/fork.out; do
  [ -f "$f" ] || continue
  size=$(stat -c %s "$f")
  [ "$size" -gt "$MAX" ] || continue
  rm -f "$f.$KEEP"
  for i in $(seq $((KEEP - 1)) -1 1); do [ -f "$f.$i" ] && mv "$f.$i" "$f.$((i + 1))"; done
  cp -p "$f" "$f.1"
  truncate -s 0 "$f"
  echo "$(date -u +%FT%TZ) logrotate: $(basename "$f") $((size / 1024 / 1024)) MB -> $(basename "$f").1"
done
if [ -d "$LOGS/surfpool" ]; then
  ls -1t "$LOGS"/surfpool/simnet_*.log 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
    rm -f "$old"; echo "$(date -u +%FT%TZ) logrotate: removed old surfpool log $(basename "$old")"
  done
fi
