# Fork infrastructure

**Where things run:** the landing page (`/`) and app (`/app/`) are static builds on Vercel at
**https://trest-finance.vercel.app** (`tools/vercel/deploy.sh`). The fork, gateway, sidecar, market maker and timers run on
the VPS behind Caddy at **https://trest-api.ajkadri.dev** (public RPC + WebSocket at `/`, `/health`, `/api/*`).
The gateway accepts browser requests only from `ALLOWED_ORIGINS` (https://trest-finance.vercel.app) and localhost.

A Surfpool mainnet fork (real Phoenix and Jito programs, test funds) on one server, behind an HTTPS gateway.

```
browser ──HTTPS/WSS──> Caddy ──> api/server.mjs (127.0.0.1:API_PORT) ──> Surfpool (127.0.0.1:8899 / ws 8900)
                                  │ /health, /api/provision                 ▲
                                  │ RPC + WS proxy, standard methods only   │ surfnet_* cheatcodes (localhost only)
                                  └─────────────────────────────────────────┘
infra/sidecar.mjs: copies Phoenix's oracle state mainnet -> fork every 3 s
```

## Units (systemd)

| Unit | What |
|---|---|
| `sh-fork.service` | Surfpool (`start-fork.sh`). No auto-restart: a blank fork needs `boot.sh`. |
| `sh-sidecar.service` | Oracle sidecar (plain Node, no deps). |
| `sh-api.service` | Gateway, as an unprivileged dynamic user. |
| `sh-reset.timer` → `sh-reset.service` | `reset.sh` daily at 00:00 UTC. |
| `sh-boot.service` | Runs `boot.sh` after a server restart. |
| `sh-mm.service` | **Fork-only demo liquidity** (`fork-tools/mm.ts`). On mainnet, Phoenix's own market makers provide liquidity. Quotes SOL-PERP around the live oracle mark (best level ±1 tick ≈ 2 bps, 50 SOL per side in 3 levels), cancel-and-replace every 3 s in one transaction, pulls all quotes if the oracle is >30 s old. Started by `boot.sh`. Heals itself when requotes keep failing: after 3 failures it cancels, re-reads state and re-places at half size, keeping only orders that pass simulation; it also finds any copied order that makes Phoenix panic when crossed and keeps quotes clear of it (`mm-lib.ts`); after 2 min it restarts; after 10 min it funds a fresh account (`mm-rotate.ts`); after 15 min it sends one ntfy alert. Checks: `mm-plan.ts <markUsd>` (simulation only), `mm-diag.ts` (read-only book and simulation sweep), `mm-drain.ts` (private test forks only). |
| `sh-alert.timer` → `sh-alert.service` | Every minute: if `/health` (overall or `tradingOk`) stays red for 5+ minutes, one alert to the ntfy topic in `config.env`; one more on recovery. |
| `sh-proof.service` | After every boot: one real end-to-end flow through the gateway; its signatures feed the landing page proof section (`/api/proof`). |
| `sh-watchdog.timer` → `sh-watchdog.service` | Every minute: if the fork died or stopped answering (and no boot/reset is running), run the reset job. |

## Operations

```bash
infra/deploy.sh myvps                                  # from a dev machine: sync, npm install, units, Caddy
tools/vercel/deploy.sh deploy                          # build + deploy the site and app to Vercel (token: .vercel-token)
ssh myvps /opt/solana-hack/infra/boot.sh               # fresh fork + setup + sidecar (wipes fork state)
ssh myvps systemctl start sh-reset.service             # run the daily reset now
curl -s https://$PUBLIC_HOST/health | jq .
```

`boot.sh` setup (`fork-tools/setup.ts`): loads Phoenix and the SOL-PERP market, applies the **fork-only**
onboarding workaround (copies Phoenix's onboarder permission record to our onboarder key), then runs `infra/hooks/deploy-vault.sh`: deploys the vault program at its stable ID (`VAULT_PROGRAM_ID`, keypair in
`$STATE_DIR/keys`), initialises its config and seeds its advance pool PDA with fork USDC.

The gateway also serves `POST /api/onboard {pubkey}`: **fork-only** Phoenix onboarding of a vault's Phoenix account,
signed by our onboarder key (on mainnet this is Phoenix's own onboarding). The sidecar rebases mainnet slot numbers
in the copied oracle into the fork's slot frame (Surfpool's slots drift from mainnet).

Caddy serves only the gateway host (our own imported file `/etc/caddy/solana-hack.caddy`: backup, `caddy validate`,
`caddy reload`; never restart). The static site and app are on Vercel. `/health` also runs a **trade check**: every 60 s it simulates (never sends) a 0.01 SOL market order from the
fork's health trader; `checks.tradingOk` turns false after two failures in a row (`trading.lastError` says why).

## Files on the server

- `/opt/solana-hack/.env`: `HELIUS_RPC_URL=...`, root-only (600). Passed to Surfpool and the sidecar via the
  environment, never argv.
- `/opt/solana-hack/infra/config.env`: non-secret settings, incl. `PUBLIC_HOST` (see `config.env.example`).
- `/var/lib/solana-hack/status/*.json`: boot, reset, sidecar, pool and market status read by `/health`.
- `/var/lib/solana-hack/keys/`: fork-only keys (onboarder, vault program ID, vault admin), mode 600.
- `/var/lib/solana-hack/logs/`: fork, setup, sidecar, reset logs.

## Checks

```bash
node api/scripts/provision-check.mjs https://$PUBLIC_HOST   # new keypair -> provision -> balances via proxy
node api/scripts/security-check.mjs  https://$PUBLIC_HOST   # cheatcodes refused (HTTP, batch, WS)
cd infra/fork-tools && TX_RPC=https://$PUBLIC_HOST ./node_modules/.bin/tsx phoenix-check.ts   # on the server
```
