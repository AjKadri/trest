# Running the demo fork yourself

The public demo runs on one Linux server: a mainnet fork, a gateway in front of it, and a few helper jobs managed by
systemd. This page lists the pieces and the order to start them. It has no hostnames, server paths, keys or tokens.

## What you need

- Linux with systemd, Node 20+, and the Solana toolchain (`solana`, `cargo build-sbf`).
- A mainnet fork tool (the scripts use Surfpool v1.9) and an upstream mainnet RPC URL it can read from.
- A reverse proxy with HTTPS in front of the gateway if you expose it publicly.

## Configuration

1. Copy `infra/config.env.example` to `infra/config.env` and fill in the values (ports, app and state directories,
   advance pool seed, provisioning amounts, vault settings).
2. Put the upstream RPC URL in an `.env` file next to the code, readable only by the service user. It is passed to the
   fork and the oracle sidecar through the environment, never on a command line. Never commit it.
3. Create the vault program keypair for your own program ID in the state directory's `keys/` folder and set
   `VAULT_PROGRAM_ID` to match.

## Build

```bash
cd programs/vault && cargo build-sbf
cd app && npm ci && VITE_API_URL=https://<your-gateway> npm run build
cd site && npm ci && VITE_API_URL=https://<your-gateway> npm run build
```

## Start order

1. `infra/start-fork.sh`: starts the fork (unit `sh-fork`).
2. `infra/boot.sh`: loads Phoenix and the SOL-PERP market, applies the fork-only onboarding step, deploys the vault
   program (`infra/hooks/deploy-vault.sh`), initialises its config and seeds the advance pool.
3. `infra/sidecar.mjs`: copies Phoenix's oracle state from mainnet every few seconds and keeps the Jito pool account
   fresh after an epoch change (unit `sh-sidecar`).
4. `infra/fork-tools/mm.ts`: the demo market maker (unit `sh-mm`).
5. `api/server.mjs`: the gateway, with the RPC/WebSocket proxy, `/health` and `/api/provision` (unit `sh-api`).
6. Timers: `sh-reset.timer` rebuilds the fork daily at 00:00 UTC, `sh-watchdog.timer` restarts it if it stops
   answering, and `sh-alert.timer` sends an alert if `/health` stays red for five minutes.

The unit files are in `infra/systemd/`. `infra/deploy.sh` syncs the code to a server and installs them.

## Rules for a shared fork

- Never skip time on the fork: it breaks the Phoenix price freshness checks and the stake pool state.
- Never re-copy the Phoenix order book after boot: trader IDs would collide with mainnet's.

## Troubleshooting

- **Advances fail with "oracle stale" (vault error 6004).** The oracle sidecar isn't copying. Check its status file and log; it needs the upstream RPC URL in `.env`.
- **Phoenix panics on a negative oracle age.** The fork's slots run behind mainnet's, so a copied oracle looks like it comes from the future. The sidecar shifts recent mainnet slots into the fork's slot frame before writing (`infra/sidecar.mjs`); restart it if it was stopped for a while.
- **JitoSOL's rate on the fork stops moving.** The sidecar refreshes the Jito pool account from mainnet when mainnet's `last_update_epoch` is newer, about once per epoch. Its log says when it copied.
- **Early exit fails with error 6016 (below your minimum).** The SOL price moved between the quote and the transaction. Nothing changed; get a new quote and confirm again.
- **Boot refuses to start: port in use.** Another process holds the fork's RPC or WebSocket port. Pick free ports in `config.env`; `boot.sh` never takes a port it doesn't own.
- **A second fork on the same host won't start.** Surfpool also binds a TPU QUIC port (8004 by default) and a studio port. Give the second instance `--tpu-quic-port 0` and its own `--studio-port`.
- **Trades don't fill.** The demo market maker isn't quoting. Check its status file (`mm.json`) for `quoting: true` and a recent oracle age.
- **Wallets and positions are gone.** The fork resets daily at 00:00 UTC; everything starts fresh.
