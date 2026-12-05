# Fork infrastructure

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

## Operations

```bash
infra/deploy.sh myvps                                  # from a dev machine: sync, npm install, units, Caddy
ssh myvps /opt/solana-hack/infra/boot.sh               # fresh fork + setup + sidecar (wipes fork state)
ssh myvps systemctl start sh-reset.service             # run the daily reset now
curl -s https://$PUBLIC_HOST/health | jq .
```

`boot.sh` setup (`fork-tools/setup.ts`): loads Phoenix and the SOL-PERP market, applies the **fork-only**
onboarding workaround (copies Phoenix's onboarder permission record to our onboarder key), funds the advance pool
with fork USDC, then runs `infra/hooks/deploy-vault.sh` if it exists (M1).

## Files on the server

- `/opt/solana-hack/.env`: `HELIUS_RPC_URL=...`, root-only (600). Passed to Surfpool and the sidecar via the
  environment, never argv.
- `/opt/solana-hack/infra/config.env`: non-secret settings, incl. `PUBLIC_HOST` (see `config.env.example`).
- `/var/lib/solana-hack/status/*.json`: boot, reset, sidecar, pool and market status read by `/health`.
- `/var/lib/solana-hack/keys/`: fork-only keys (onboarder, advance pool), mode 600.
- `/var/lib/solana-hack/logs/`: fork, setup, sidecar, reset logs.

## Checks

```bash
node api/scripts/provision-check.mjs https://$PUBLIC_HOST   # new keypair -> provision -> balances via proxy
node api/scripts/security-check.mjs  https://$PUBLIC_HOST   # cheatcodes refused (HTTP, batch, WS)
cd infra/fork-tools && TX_RPC=https://$PUBLIC_HOST ./node_modules/.bin/tsx phoenix-check.ts   # on the server
```
