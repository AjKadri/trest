#!/usr/bin/env bash
# Deploy from a dev machine: rsync the repo to the server, install deps and units, wire Caddy.
# Usage: infra/deploy.sh [ssh-host]   (default: myvps). Does not boot the fork; run boot.sh for that.
set -euo pipefail
HOST="${1:-myvps}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR=/opt/solana-hack
rsync -az --delete --exclude node_modules --exclude .git --exclude fork-test --exclude HANDOFF.md --exclude BUILD-PLAN.md \
  --exclude .env --exclude infra/config.env --exclude bin --exclude target --exclude dist --exclude .DS_Store --exclude infra/caddy/rendered --exclude infra/caddy/backup --exclude infra/caddy/validate.log --exclude review --exclude tools/e2e/node_modules "$ROOT/" "$HOST:$APP_DIR/"
ssh "$HOST" SKIP_CADDY="${SKIP_CADDY:-}" bash -s <<'REMOTE'
set -euo pipefail
APP_DIR=/opt/solana-hack
cd "$APP_DIR"
[ -f infra/config.env ] || { echo "create $APP_DIR/infra/config.env from config.env.example first"; exit 1; }
[ -f .env ] || { echo "create $APP_DIR/.env (HELIUS_RPC_URL=..., mode 600) first"; exit 1; }
chmod 600 .env; chown root:root .env
set -a; source infra/config.env; set +a
[ -x "$SURFPOOL_BIN" ] || { echo "missing surfpool binary at $SURFPOOL_BIN"; exit 1; }
chmod +x infra/*.sh
install -d -m 755 "$STATE_DIR" "$STATE_DIR/status"; install -d -m 700 "$STATE_DIR/keys"; install -d -m 750 "$STATE_DIR/logs"
(cd api && npm install --omit=dev --no-audit --no-fund --loglevel=error)
(cd infra/fork-tools && npm install --no-audit --no-fund --loglevel=error)
(cd programs/vault/ts && npm install --no-audit --no-fund --loglevel=error)
(cd app && npm install --no-audit --no-fund --loglevel=error && npx vite build --logLevel error && echo "app built")
(cd site && npm install --no-audit --no-fund --loglevel=error && npx vite build --logLevel error && echo "site built")
# Build the vault program (Agave toolchain on the server). The program ID keypair lives in $STATE_DIR/keys.
(source infra/sbf-env.sh && cd programs/vault && cargo-build-sbf --offline 2>&1 | grep -E "^error|Finished" && rm -f target/deploy/advance_vault-keypair.json)
cp infra/systemd/*.service infra/systemd/*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet sh-reset.timer sh-boot.service sh-watchdog.timer sh-alert.timer
systemctl start sh-reset.timer sh-watchdog.timer sh-alert.timer
systemctl restart sh-api.service
# Caddy (server rules): only our own imported file changes; back up first, validate, then `caddy reload`.
# Never edit other site blocks, never restart or stop Caddy. If validation fails, our file is restored and nothing reloads.
if [ -n "${SKIP_CADDY:-}" ]; then echo "caddy: skipped (SKIP_CADDY set)"; echo "deployed to $APP_DIR"; exit 0; fi
SITE=/etc/caddy/solana-hack.caddy
grep -q "^import $SITE" /etc/caddy/Caddyfile || { echo "Caddyfile does not import $SITE: not touching Caddy, ask the owner"; exit 1; }
mkdir -p infra/caddy/rendered infra/caddy/backup
R=infra/caddy/rendered/solana-hack.caddy
sed -e "s/__SITE_HOST__/$PUBLIC_SITE_HOST/" -e "s/__RPC_HOST__/$PUBLIC_RPC_HOST/" -e "s/__API_PORT__/$API_PORT/" infra/caddy/site.caddy.tmpl > "$R"
if [ -n "${LEGACY_HOST:-}" ]; then sed -e "s/__LEGACY_HOST__/$LEGACY_HOST/" -e "s/__API_PORT__/$API_PORT/" infra/caddy/legacy.caddy.tmpl >> "$R"; fi
if cmp -s "$R" "$SITE"; then
  echo "caddy: our site file unchanged, no reload"
else
  ts=$(date +%Y%m%d-%H%M%S)
  cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.pre-trest-$ts"
  cp "$SITE" "infra/caddy/backup/solana-hack.caddy.$ts"
  cp "$R" "$SITE"
  if caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile > infra/caddy/validate.log 2>&1; then
    caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile && echo "caddy: validated and reloaded (backup $ts)"
  else
    cp "infra/caddy/backup/solana-hack.caddy.$ts" "$SITE"
    echo "caddy: NEW CONFIG INVALID, our file restored, nothing reloaded:"; tail -5 infra/caddy/validate.log; exit 1
  fi
fi
echo "deployed to $APP_DIR"
REMOTE
