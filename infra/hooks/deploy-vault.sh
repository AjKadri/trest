#!/usr/bin/env bash
# Boot hook (run by fork-tools/setup.ts): deploy the vault program to the fresh fork at its stable ID,
# then initialise config and seed the advance pool. Program and admin keys are fork-only, root-only (600).
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/solana-hack}"
set -a; source "$APP_DIR/infra/config.env"; set +a
source "$APP_DIR/infra/sbf-env.sh"
KEYS="$STATE_DIR/keys"
SO="$APP_DIR/programs/vault/target/deploy/advance_vault.so"
RPC="http://127.0.0.1:$FORK_PORT"
log() { echo "$(date -u +%FT%TZ) deploy-vault: $*"; }
[ -f "$KEYS/vault-program.json" ] || { log "missing $KEYS/vault-program.json (program ID keypair)"; exit 1; }
[ -f "$SO" ] || { log "missing $SO; build it (infra/deploy.sh does)"; exit 1; }
[ -f "$KEYS/vault-admin.json" ] || { solana-keygen new --no-bip39-passphrase --silent -o "$KEYS/vault-admin.json" >/dev/null; chmod 600 "$KEYS/vault-admin.json"; }
ADMIN=$(solana-keygen pubkey "$KEYS/vault-admin.json")
PROGRAM=$(solana-keygen pubkey "$KEYS/vault-program.json")
[ "$PROGRAM" = "$VAULT_PROGRAM_ID" ] || { log "keypair $PROGRAM does not match VAULT_PROGRAM_ID=$VAULT_PROGRAM_ID"; exit 1; }
# Fork-only: give the admin (upgrade authority + config admin) fork SOL for deploy fees and rent.
curl -sf -H 'content-type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"surfnet_setAccount\",\"params\":[\"$ADMIN\",{\"lamports\":100000000000}]}" "$RPC" >/dev/null
t0=$(date +%s)
solana program deploy --url "$RPC" --keypair "$KEYS/vault-admin.json" --upgrade-authority "$KEYS/vault-admin.json" \
  --program-id "$KEYS/vault-program.json" "$SO" --commitment confirmed 2>&1 | grep -E "Program Id|Error" || true
solana program show --url "$RPC" --keypair "$KEYS/vault-admin.json" "$PROGRAM" | grep -E "Program Id|Authority|Data Length" | sed 's/^/  /'
log "deployed $PROGRAM in $(( $(date +%s) - t0 ))s"
cd "$APP_DIR/programs/vault/ts"
./node_modules/.bin/tsx scripts/setup-live.ts
