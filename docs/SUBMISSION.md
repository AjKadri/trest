**Trade perps on Phoenix with an advance on your future staking rewards, while your staked SOL keeps earning.**

[Live app](https://trest-finance.vercel.app/app/) · [Docs](https://trest-finance.vercel.app/docs/) · Demo video ([link and length to come]) · Technical video ([link and length to come]) · Vault program `5ACzNshMjY5EAUC66kmAjtUuKgbh8rAs8vmk3neYmASq` (demo fork)

## Who it's for

SOL stakers who want to trade without unstaking or selling. Staked SOL earns, but it can't be used as trading collateral: using it means unstaking (up to about 2 days to cool down) or selling it, and then it stops earning.

## Try it in about a minute

Trest runs on a fork of Solana mainnet with the real Phoenix and Jito programs and live prices. Funds are test funds; the fork resets daily at 00:00 UTC. No wallet or sign-up.

1. Open https://trest-finance.vercel.app and click **Open app**.
2. Click **Try without a wallet**.
3. Keep the 100 SOL deposit (staked into JitoSOL in the same flow).
4. Keep the $150 advance (cap $175) and hold to confirm.
5. Keep Long, 2 SOL and hold to go long.

A trade is open about 30 s after opening the app (median of three production runs: 30.5 s).

## How it works

1. You deposit SOL or JitoSOL. Your JitoSOL goes into the Trest vault, where rewards repay your advance.
2. You choose an advance in dollars. The pool pays it into a trading account on Phoenix. You can trade it. You can't withdraw it.
3. You trade SOL long or short. Profit above the advance is yours to withdraw. A loss never goes past the advance.
4. Rewards repay the advance plus a 3% fee, then your JitoSOL comes back, worth at least what you deposited (measured in SOL at the start).

Before you confirm, one summary shows the trading balance, max loss (the advance), the fee, your stake back around an estimated month, and the cost of leaving early.

The deposit's SOL value is fixed at open; only growth in the JitoSOL rate repays the advance. Settlement refuses to run if the JitoSOL left for you would be worth less than your deposit (`programs/vault/src/lib.rs:357`). Leaving early repays the pool from the trading balance first, then only the unpaid part from your deposit, at a price you see and lock. The advance is capped at 60% of 12 months of expected rewards.

## Built on Solana

- **Phoenix:** each user's trader accounts are owned by the vault program's PDA. Funding moves USDC into an isolated subaccount and makes the user's wallet its trade-only delegate; the vault then checks collateral, balances and the delegate itself (`lib.rs:500`). Phoenix rejects any delegate withdrawal or re-delegation.
- **Jito:** SOL becomes JitoSOL with the stake pool's DepositSol in the same flow. The vault reads the pool rate from the stake pool account; that on-chain number values the deposit and measures the rewards that repay the advance.
- **Why Solana:** on-chain perps with program-owned subaccounts and delegate rules, a liquid staking token any program can read, and cross-program calls that let one vault instruction drive both under its own checks. The full loop is seven transactions from the user's wallet.

## Architecture

- Vault program: escrow, advance sizing, allowlisted Phoenix calls with post-checks, settle, early exit.
- App, landing and docs; all user-facing limits come from one copy file.
- Gateway: filtered RPC proxy, test-wallet provisioning, health checks.
- Mainnet fork with an oracle sidecar, a demo market maker and a daily reset.

The fork reads mainnet state through Helius RPC.

## Verify it

- Open the live app, run the flow, then open the landing page's Proof section: each row opens a transaction from today's fork in the in-app view.
- The Phoenix program (`EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`), the stake pool program and the Jito pool are the same addresses on mainnet and on the fork.
- 11 integration tests run the real Phoenix and Jito programs, and Ember, Phoenix's USDC-to-PhUSD converter for collateral; 3 unit tests. Test 2: after a total loss of the advance, settlement still returns the full deposit value. Test 9: Phoenix rejects the delegate's withdrawal and re-delegation.

## Run it yourself

`cargo build-sbf` and `cargo test --lib` in `programs/vault`, then `npm ci && npm test` in `programs/vault/ts`. Fork setup: `docs/RUNNING.md`.

## Limitations

- Hackathon build, not live on mainnet: a mainnet fork with test funds and a daily reset.
- Trades fill against a demo market maker.
- The vault program hasn't been audited.
- JitoSOL's value can fall in a rare pool or validator incident; Trest can't cover that.
- You get JitoSOL back, not SOL (0.1% to unstake with Jito, or the exchange spread).
- End dates assume the faster disinflation voted in August 2026, not yet active.
- SOL and JitoSOL holders only; native stake accounts are next.
- Mainnet needs a funded advance pool, Phoenix onboarding for program-owned accounts and an audit. Connecting your own wallet comes with the mainnet launch.

License: MIT
