Trest: trade on Phoenix with an advance on your future staking rewards, while your staked SOL keeps earning.

Live app: https://trest-finance.vercel.app/app/ · Docs: https://trest-finance.vercel.app/docs/ · Demo video: [link to come] · Technical video: [link to come] · Vault program: 5ACzNshMjY5EAUC66kmAjtUuKgbh8rAs8vmk3neYmASq (on the demo fork)

TRY IT IN ABOUT A MINUTE
Trest runs on a fork of Solana mainnet with the real Phoenix and Jito programs and live prices. Funds are test funds; the fork resets daily at 00:00 UTC. No wallet or sign-up needed. Open the app, click "Try without a wallet", keep the 100 SOL deposit and the $150 advance (cap $175), hold to confirm, then hold to go long 2 SOL. A trade is open about 30 s after opening the app (measured on production at 1280 px and 375 px).

HOW IT WORKS
1. You deposit SOL or JitoSOL. SOL is turned into JitoSOL in the same flow and goes into the Trest vault, where rewards repay your advance.
2. You choose an advance in dollars. The pool pays it into a trading account on Phoenix. You can trade it. You can't withdraw it.
3. You trade SOL long or short. Profit above the advance is yours to withdraw. A loss never goes past the advance.
4. Your stake keeps earning. Rewards repay the advance plus a 3% fee, then your JitoSOL comes back, worth at least what you deposited (measured in SOL at the start).
Before you confirm, one summary shows the trading balance, max loss (the advance, from future rewards), the fee, your stake back around an estimated month, and the cost of leaving early.
The mechanism: the deposit's SOL value is fixed at open (programs/vault/src/lib.rs:458). The repayment target is the advance's SOL value plus 3% (lib.rs:345); only growth in the JitoSOL rate pays it. Settlement refuses to run if the JitoSOL left for you would be worth less than your deposit (lib.rs:353-359). Leaving early repays the pool from the trading balance first, then only the unpaid part from your deposit, at a price you see and lock (lib.rs:604, 636). The advance is capped at 60% of 12 months of expected rewards.

BUILT ON SOLANA
Phoenix: each user's Phoenix trader accounts are owned by the vault program's PDA. Funding moves USDC into an isolated subaccount and makes the user's wallet its trade-only delegate; the vault checks collateral, balances and the delegate itself (lib.rs:476-506). Phoenix rejects any delegate withdrawal or re-delegation. Program EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih.
Jito: SOL is staked into JitoSOL with the stake pool's DepositSol in the same flow. The vault reads the pool rate (total lamports / pool token supply) from the stake pool account (lib.rs:166); that on-chain number values the deposit and measures the rewards that repay the advance. Pool Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb.
Why Solana: on-chain perps with program-owned subaccounts and delegate rules, a liquid staking token any program can read, and cross-program calls that let one vault instruction drive both under its own checks. The full loop is seven transactions from the user's wallet.

VERIFY IT
- In the live app, run the flow, then open the landing page's Proof section: each row opens a transaction from today's fork in the in-app view, read from the fork's RPC.
- The Phoenix program, the stake pool program and the Jito pool are the same addresses on mainnet and on the fork (Solana Explorer).
- Tests: 11 integration tests (npm test in programs/vault/ts, real Phoenix, Jito and Ember programs) and 3 unit tests (cargo test --lib). Test 2: after a total loss of the advance, settlement still returns the full deposit value. Test 9: Phoenix rejects the delegate's withdrawal and re-delegation.

LIMITATIONS
Hackathon build, not live on mainnet; runs on a mainnet fork with the real programs and test funds, reset daily. Trades fill against a demo market maker. The vault program hasn't been audited. JitoSOL's value can fall in a rare pool or validator incident; Trest can't cover that. You get JitoSOL back, not SOL (0.1% to unstake with Jito, or the exchange spread). End dates assume the faster disinflation voted in August 2026, not yet active. SOL and JitoSOL holders only; native stake accounts are next. Mainnet needs a funded advance pool, Phoenix onboarding for program-owned accounts and an audit; connecting your own wallet comes with the mainnet launch.
