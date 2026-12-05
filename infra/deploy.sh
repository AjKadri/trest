#!/usr/bin/env bash
# Deploy from a dev machine: rsync the repo to the server, install deps and units, wire Caddy.
# Usage: infra/deploy.sh [ssh-host]   (default: myvps). Does not boot the fork; run boot.sh for that.
set -euo pipefail
HOST="${1:-myvps}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR=/opt/solana-hack
rsync -az --delete --exclude node_modules --exclude .git --exclude fork-test --exclude HANDOFF.md --exclude BUILD-PLAN.md \
  --exclude .env --exclude infra/config.env --exclude bin --exclude target --exclude dist --exclude .DS_Store "$ROOT/" "$HOST:$APP_DIR/"
ssh "$HOST" bash -s <<'REMOTE'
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
# Build the vault program (Agave toolchain on the server). The program ID keypair lives in $STATE_DIR/keys.
(source infra/sbf-env.sh && cd programs/vault && cargo-build-sbf --offline 2>&1 | grep -E "^error|Finished" && rm -f target/deploy/advance_vault-keypair.json)
cp infra/systemd/*.service infra/systemd/*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet sh-reset.timer sh-boot.service sh-watchdog.timer
systemctl start sh-reset.timer sh-watchdog.timer
systemctl restart sh-api.service
# Caddy: one site block, added once, validated before reload. Other sites are untouched.
SITE=/etc/caddy/solana-hack.caddy
sed -e "s/__PUBLIC_HOST__/$PUBLIC_HOST/" -e "s/__API_PORT__/$API_PORT/" infra/caddy/site.caddy.tmpl > "$SITE"
if ! grep -q "^import $SITE" /etc/caddy/Caddyfile; then
  cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.pre-solana-hack-$(date +%Y%m%d-%H%M%S)"
  printf '\n# Solana Hack fork gateway\nimport %s\n' "$SITE" >> /etc/caddy/Caddyfile
fi
if caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/tmp/sh-caddy-validate.log 2>&1; then systemctl reload caddy && echo "caddy reloaded"; else echo "caddy config invalid, not reloaded:"; tail -5 /tmp/sh-caddy-validate.log; exit 1; fi
echo "deployed to $APP_DIR"
REMOTE
