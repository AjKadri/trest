**Trade perps on Phoenix with an advance on your future staking rewards, while your staked SOL keeps earning.**

[Live app](https://trest-finance.vercel.app/app/) · [Docs](https://trest-finance.vercel.app/docs/) · [README](https://github.com/AjKadri/trest#readme)

## Who it's for

SOL stakers who want to trade without putting their stake on the line. Trest lets you trade with an advance on your stake's future rewards; the most you can lose is that advance.

## Try it in about a minute

Trest runs on a fork of Solana mainnet with the real Phoenix and Jito programs and live prices. Funds are test funds; the fork resets daily at 00:00 UTC. No wallet or sign-up.

1. Open https://trest-finance.vercel.app and click **Open app**.
2. Click **Try without a wallet**.
3. Keep the 76 JitoSOL deposit (about 100 SOL staked).
4. Keep the $150 advance (cap about $172 at SOL ≈ $61; it moves with the SOL price) and hold to confirm.
5. Keep Long, 2 SOL and hold to go long.

A trade is open about 30 s after opening the app (median of three production runs).

## How it works

**Your stake can't be liquidated by your trades.**

1. You deposit JitoSOL. It goes into the Trest vault, where rewards repay your advance.
2. You choose an advance in dollars. The pool pays it into a trading account on Phoenix. You can trade it. You can't withdraw it.
3. You trade SOL long or short. Profit above the advance is yours to withdraw. A loss never goes past the advance.
4. Rewards repay the advance plus a 3% fee, then your JitoSOL comes back, worth at least what you deposited (measured in SOL at the start).

The deposit's SOL value is fixed at open; only growth in the JitoSOL rate repays the advance. Settlement refuses to run if the JitoSOL left for you would be worth less than your deposit (`programs/vault/src/lib.rs:357`). Leaving early repays the pool from the trading balance first, then the unpaid part from your deposit, at a price you lock. The advance is capped at 60% of 12 months of expected rewards.

Who funds it: on this demo, Trest seeds the pool with fork USDC. On mainnet, USDC lenders earn the 3% fee, repaid in JitoSOL (about 5.1% a year at Maya's numbers if SOL holds), carrying the SOL price and longer terms if yields fall.

## Built on Solana

- **Phoenix:** each user's trader accounts are owned by the vault program's PDA. Funding moves USDC into an isolated subaccount and makes the user's wallet its trade-only delegate; the vault then checks collateral, balances and the delegate itself (`lib.rs:500`). The delegate can move collateral from the isolated account to its parent, but can't move it back or withdraw it (confirmed with the Phoenix team on 7 Dec 2026); the vault's checks count both accounts.
- **Jito:** JitoSOL is the only deposit. The vault reads the stake pool's rate from the pool account; that on-chain number values the deposit and measures the rewards that repay the advance.
- **Why Solana:** on-chain perps with program-owned subaccounts and delegate rules, a liquid staking token any program can read, and cross-program calls so one vault instruction drives both under its checks. Seven transactions: prepare, deposit, fund, open, close, release, exit.

## Architecture

Vault program; app, landing and docs; gateway (filtered RPC, test wallets, health); mainnet fork with an oracle sidecar, demo market maker and daily reset. The fork reads mainnet state through Helius RPC.

## Verify it

- Run the flow in the live app, then open the landing page's Proof section: each row opens a transaction from today's fork.
- The Phoenix program (`EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`), the stake pool program and the Jito pool are the same addresses on mainnet and on the fork.
- 12 integration tests run the real Phoenix and Jito programs, and Ember, Phoenix's USDC-to-PhUSD converter for collateral; 3 unit tests. Test 2: after a total loss of the advance, settlement still returns the full deposit value. Test 9: Phoenix rejects the delegate's withdrawal and re-delegation.

## Run it yourself

`cargo build-sbf` and `cargo test --lib` in `programs/vault`, then `npm ci && npm test` in `programs/vault/ts`. Fork setup: `docs/RUNNING.md`.

## Limitations

- Hackathon build, not live on mainnet: a mainnet fork with test funds and a daily reset.
- Trades fill against a demo market maker.
- The vault program hasn't been audited.
- JitoSOL's value can fall in a rare pool or validator incident; Trest can't cover that.
- You get JitoSOL back, not SOL (0.1% to unstake with Jito, or the exchange spread).
- End dates assume the faster disinflation voted in August 2026, not yet active.
- JitoSOL holders only; other liquid staking tokens and native stake accounts are next; plain SOL comes later.
- Mainnet needs a funded advance pool and an audit. Phoenix confirmed its SDK can register a program-owned (PDA) authority; on the fork, a stand-in performs the onboarding step itself. Connecting your own wallet comes with the mainnet launch.

License: MIT
