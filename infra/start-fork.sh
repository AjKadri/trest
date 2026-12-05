#!/usr/bin/env bash
# Run Surfpool as a mainnet fork. Started by sh-fork.service, not by hand.
# The upstream URL is passed via the environment, never argv, so it never shows in `ps`.
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/solana-hack}"
set -a; source "$APP_DIR/infra/config.env"; source "$APP_DIR/.env"; set +a
: "${HELIUS_RPC_URL:?HELIUS_RPC_URL not set in $APP_DIR/.env}"
export SURFPOOL_DATASOURCE_RPC_URL="$HELIUS_RPC_URL"
unset HELIUS_RPC_URL
mkdir -p "$STATE_DIR/run" "$STATE_DIR/logs/surfpool"
cd "$STATE_DIR/run"
exec "$SURFPOOL_BIN" start \
  --host 127.0.0.1 \
  --port "$FORK_PORT" \
  --ws-port "$FORK_WS_PORT" \
  --no-tui --no-studio --no-deploy -y \
  --disable-instruction-profiling --max-profiles 50 \
  --log-path "$STATE_DIR/logs/surfpool"
