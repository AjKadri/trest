# Trest

Trade with your staking rewards while your stake rests. A SOL staker escrows JitoSOL, takes a USDC advance on future
staking rewards, and trades SOL-PERP on Phoenix through a trading-only delegate key. Profits are withdrawable; the stake
comes back in full once rewards have repaid the advance plus a fee.

- Live (mainnet fork, test funds): https://trest-finance.vercel.app , app at `/app/`
- Gateway and fork RPC: https://trest-api.ajkadri.dev (`/health`)

## How it is built

| Path | What |
|---|---|
| `programs/vault/` | Vault program (native Rust) and its TypeScript client and tests |
| `app/` | Web app (Vite + React) |
| `site/` | Landing page (Vite) |
| `api/` | Gateway: filtered RPC and WebSocket proxy, provisioning, health |
| `infra/` | Fork boot and reset scripts, oracle sidecar, demo market maker, systemd units |

Shared user-facing wording (limits, labels, the sample user) lives in `app/src/copy.ts`; the landing page reads the same file at build time.

## Tests

`programs/vault/ts`: `npm test` runs 11 integration tests against the real Phoenix, Jito and Ember programs (accounts cloned
from the fork); `cargo test --lib` in `programs/vault` runs 3 unit tests.

## Limits

- Hackathon build, not live on mainnet. It runs on a fork of Solana mainnet with the real programs; nothing touches mainnet.
- All funds are test funds with no real value. The fork resets every day at 00:00 UTC, so balances, positions and history start fresh.
- Prices follow the live mainnet oracle. On the fork, trades fill against a demo market maker, so fills can differ from the live market.
- A mainnet launch would need a funded advance pool and Phoenix's standard onboarding for vault accounts. On the fork, a stand-in onboarding key is used.
- Transactions signed for the fork cannot run on mainnet: fork blockhashes are never valid there.
