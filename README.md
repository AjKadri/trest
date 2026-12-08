# Trest

**Trade perps on Phoenix with an advance on your future staking rewards, while your staked SOL keeps earning.**

[Live app](https://trest-finance.vercel.app/app/) · [Docs](https://trest-finance.vercel.app/docs/) · Demo video ([link and length to come]) · Technical video ([link and length to come]) · Vault program `5ACzNshMjY5EAUC66kmAjtUuKgbh8rAs8vmk3neYmASq` (deployed on the demo fork)

## Who it's for

SOL stakers who want to trade without putting their stake on the line. Trest lets you trade with an advance on your stake's future rewards; the most you can lose is that advance.

## Try it in about a minute

Trest runs on a fork of Solana mainnet with the real Phoenix and Jito programs and live prices. All funds are test funds, and the fork resets every day at 00:00 UTC. No wallet or sign-up is needed.

1. Open https://trest-finance.vercel.app and click **Open app**.
2. Click **Try without a wallet**. A test wallet is made in your browser and funded automatically.
3. Keep the default deposit of **76 JitoSOL** (about 100 SOL staked).
4. Keep the default advance of **$150** (cap about $172 at SOL ≈ $61; it moves with the SOL price) and press and hold **Hold to take $150.00 advance**.
5. On the trade screen, keep **Long, 2 SOL** and press and hold **Hold to go long 2 SOL**.

Measured on production: a trade is open about 30 s after opening the app (median of three runs at 1280 px: 30.5 s). From there you can close the trade, withdraw any profit, and see the repayment meter and an exact early-exit quote.

## How it works

**Your stake can't be liquidated by your trades.** Trades only use the advance.

1. You deposit JitoSOL. It goes into the Trest vault, where rewards repay your advance.
2. You choose an advance in dollars. The pool pays it into a trading account on Phoenix. You can trade it. You can't withdraw it.
3. You trade SOL long or short. Profit above the advance is yours to withdraw. A loss never goes past the advance.
4. Your stake keeps earning. Rewards repay the advance plus the fee, then your JitoSOL comes back.

Before you confirm the advance, the app shows one summary:

| | |
|---|---|
| Trading balance | $150.00 |
| Max loss | $150.00 (repaid by about 2.46 SOL of rewards, plus the fee) |
| Fee | 3%, due in full even if you leave early |
| Your stake | JitoSOL worth at least 99.97 SOL (the deposit's value at today's rate), back around [month] (an estimate) |
| Leaving early | Repays what rewards haven't covered yet, from your deposit |

The one mechanism, in depth: the deposit's SOL value is fixed when the advance opens (`programs/vault/src/lib.rs:458`). The repayment target is the advance's SOL value at that moment plus the 3% fee (`repayment_target`, `lib.rs:345`). Only growth in the JitoSOL rate pays it. Settlement gives the pool its target in JitoSOL and refuses to run if the JitoSOL left for you would be worth less than your deposit (`settle_split`, `lib.rs:353-359`). If you leave early, the trading balance repays the pool first and only the unpaid part comes from your deposit, at a price you see and lock before confirming (`exit`, `lib.rs:604`; `exit_quote`, `lib.rs:636`). The advance is capped at 60% of 12 months of expected rewards (`advance_cap`, `lib.rs:339`).

## Who funds the advance

- **On this demo:** Trest seeds the advance pool with fork USDC.
- **Mainnet design:** USDC lenders deposit into the pool and earn the 3% fee on each advance, repaid in JitoSOL.
- **Example (Maya is a sample user):** her $150 advance pays the pool a $4.50 fee. If staking rewards stayed at today's 4.8%, she would repay in about 6.3 months: about 5.7% a year for the lender. At the falling rate the app assumes, it takes about 7.1 months: about 5.1% a year. Both assume SOL stays near $61; computed with the app's term model (`termModel`, `app/src/lib.ts:125`).
- **What protects lenders:** the 60% cap; settlement only after the pool's target is met (`lib.rs:355`); early exits repay the unpaid part from the staker's deposit (`exit`, `lib.rs:604`).
- **Lender risks:** the repayment target is fixed in SOL when the advance opens, so lenders carry the SOL price. If staking yields fall, repayment takes longer for the same fee. JitoSOL can lose value in a rare pool or validator incident, and the vault program hasn't been audited.

## Built on Solana

**Phoenix.** Each user's Phoenix trader accounts are owned by a program-derived address of the vault, not by the user. When the advance is funded, the vault moves USDC into an isolated subaccount and makes the user's wallet its trade-only delegate, then checks the result itself (collateral, token balances, delegate) before saving (`fund`, `lib.rs:476-506`). Phoenix itself rejects a delegate's attempt to withdraw or re-delegate; the vault never has to trust the client for that. The delegate can move collateral from the isolated account to its parent, but can't move it back or withdraw it; the vault's checks count both accounts (test 12). Confirmed with the Phoenix team on 7 Dec 2026. The Phoenix instructions are built by the client with the Phoenix SDK and run by the vault only if each one is on that step's allowlist (`lib.rs:233-250`). Phoenix perpetuals program: `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`.

**Jito.** JitoSOL, Jito's liquid staking token, is the only deposit. The vault reads the stake pool's exchange rate (`total_lamports / pool_token_supply`) straight from the pool account (`stake_rate`, `lib.rs:166`). That one on-chain number values the deposit when the advance opens (`lib.rs:458`) and measures the reward growth that repays the advance (`settle_split`, `lib.rs:353-359`). Stake pool program: `SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy`; Jito stake pool: `Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb`; JitoSOL mint: `J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn`.

**Why this needs Solana.** Funding the advance is one transaction. The vault moves the USDC out of the pool with the token program, deposits it with Ember, then calls Phoenix to deposit, sync, transfer it into an isolated subaccount and make the user's wallet its trade-only delegate, and checks the result itself before saving (`fund`, `lib.rs:476-506`). On the demo fork that transaction used 100,940 compute units and a 0.000005 SOL fee. The whole loop from the user's wallet is seven transactions: prepare, deposit, fund, open, close, release, exit. Together they cost 0.000035 SOL in fees and about 10 seconds of confirmations (median for 10 users at once on the public gateway, 8 Dec 2026).

## Architecture

| Component | Role | Path |
|---|---|---|
| Vault program | Escrow, advance sizing, Phoenix calls under allowlist and post-checks, settle, early exit, exit quote | `programs/vault/src/lib.rs` |
| Client and tests | Instruction builders shared by the app; 12 integration tests | `programs/vault/ts/` |
| App | Test wallet, deposit, advance, trade, repayment meter, projection, transaction view | `app/` |
| Landing page and docs | Static pages; all user-facing limits come from one copy file | `site/`, `app/src/copy.ts` |
| Gateway | Filtered RPC and WebSocket proxy, provisioning of test wallets, health checks | `api/server.mjs` |
| Fork and oracle sidecar | Mainnet fork; copies Phoenix's oracle state from mainnet every few seconds | `infra/start-fork.sh`, `infra/sidecar.mjs` |
| Demo market maker | Quotes SOL-PERP around the live oracle price on the fork | `infra/fork-tools/mm.ts` |
| Reset job | Rebuilds the fork daily at 00:00 UTC and redeploys the vault | `infra/reset.sh`, `infra/boot.sh` |

The fork reads mainnet state through Helius RPC.

## Engineering decisions

- **The vault owns the Phoenix accounts; the user only trades.** Trader accounts belong to a program-derived address of the vault, and the user's wallet is the isolated account's trade-only delegate. Phoenix itself refuses a delegate's withdrawal, so the advance can't leave Phoenix except through the vault (`fund`, `lib.rs:476-506`).
- **The advance sits in an isolated account.** A loss can't reach past the advance, and every vault check and payout counts both the isolated account and its parent. If someone moves the collateral to the parent by calling Phoenix directly, trading pauses until a profit withdrawal, exit or settlement; nothing is lost, since every payout counts both accounts (test 12). The app never sends that transfer.
- **Phoenix calls are built by the client and checked by the vault.** The client builds Phoenix instructions with the Phoenix SDK; the vault runs them only if each is on that step's allowlist, then checks balances and the delegate afterwards (`lib.rs:233-250`, `run_inner` at `lib.rs:253`). This keeps the vault small and lets it follow Phoenix's own instruction formats.
- **The deposit is valued in SOL once, at open.** Only growth in JitoSOL's rate repays the advance, and settlement refuses to run unless the JitoSOL left for the user is worth at least that value (`lib.rs:458`, `lib.rs:357`).
- **A fixed 3% fee and a 60% cap.** The cap is set so an advance at the cap is still repaid within 12 months if rewards fall faster and yields drop 25% (about 11.7 months; 80% would take about 16.6).
- **Binding exit quote.** Early exit checks the user's confirmed minimum before anything leaves Phoenix and again at payout; if the price has moved against the user, nothing changes (`lib.rs:554-558`, `lib.rs:622`).
- **Anyone can settle; only the user can exit.** Once the target is met, any keeper can run settlement, so repayment doesn't depend on the user coming back (`lib.rs:546-547`).
- **One copy file.** Every user-facing limit and number on the landing page, docs and app comes from `app/src/copy.ts`.

## What works today

**Observed live on the demo fork** (public gateway, fresh test wallet, 7 Dec 2026): deposit 76 JitoSOL and open a $150 advance; fund it into an isolated Phoenix account owned by the vault's PDA with the user as delegate; go long 2 SOL and close; withdraw the profit; leave early with the binding quote (JitoSOL back at least the quote). Also observed live: a second advance while one is open is rejected by the vault; the delegate's withdrawal from the isolated account is rejected by Phoenix; a deposit above the wallet balance is rejected (the app shows "Not enough JitoSOL" before sending); an exit whose price moved past the confirmed minimum is refused and nothing changes. Script: `programs/vault/ts/scripts/protocol-check.ts`.

**Observed on a private fork with simulated reward growth:** settlement. Reward growth is simulated only by raising the Jito stake pool's `total_lamports` (the rate the vault reads) to about 7 months of 4.8% rewards; time, Phoenix, the oracle and the vault are untouched. Settlement is refused one lamport of pool growth before the target, then pays the pool exactly its target in JitoSOL and returns the rest to the user, worth more than the deposit, plus the unused trading balance in USDC. Script: `programs/vault/ts/scripts/settle-check.ts`. On the demo fork, settlement can't happen during a demo: the fork resets daily, long before an advance is repaid.

**Covered by the integration tests only:** a total loss of the advance (test 2), a fall in JitoSOL's rate (test 6), paused config (test 10) and collateral moved to the parent account (test 12).

## Verify it

- Open the live app at https://trest-finance.vercel.app/app/, click **Try without a wallet**, hold to take the default advance and hold to go long. Then open the landing page's **Proof** section. Its rows are transactions from an automated run on today's fork; each opens the in-app transaction view, read from the fork's own RPC, with a copy button for the signature.
- Check that the fork runs the real programs. The Phoenix program [`EtrnLz…cWih`](https://explorer.solana.com/address/EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih), the stake pool program [`SPoo1K…kuHy`](https://explorer.solana.com/address/SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy) and the Jito pool [`Jito4A…Awbb`](https://explorer.solana.com/address/Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb) are the same addresses on mainnet and on the fork.
- Run the tests with `npm test` in `programs/vault/ts` (after `cargo build-sbf` in `programs/vault`): 12 integration tests and 3 unit tests (`cargo test --lib`). Test 2 drives the trading balance to about zero with 17 losing trades and still returns the full deposit value at settlement. Test 9 shows Phoenix rejecting the delegate's withdrawal and re-delegation. Test 12 has the delegate move collateral to the parent account, then shows it still can't be withdrawn and that profit withdrawal, exit and settlement count both accounts (`programs/vault/ts/tests/vault.test.ts:85`, `:251`, `:339`).
- Read the settlement rule: it returns `None` unless the JitoSOL left for the user is worth at least the deposit value (`programs/vault/src/lib.rs:357`).

## Run it yourself

The tests run the real Phoenix and Jito stake pool programs, and Ember, Phoenix's USDC-to-PhUSD converter for collateral, in a local Solana VM, with accounts cloned from mainnet (`programs/vault/ts/fixtures/`). You need Node 20+ and the Solana toolchain (`cargo build-sbf`).

```bash
cd programs/vault
cargo build-sbf
cargo test --lib
cd ts && npm ci
npm test
```

No secrets are needed to check the build. The tests read only the cloned fixtures, and the end-to-end browser flow runs against the public demo from a fresh clone: `cd tools/e2e && npm ci && node flow.mjs --width 1280 --pace fast --out out` (needs Chrome).

Running the fork, gateway and app yourself is described in [docs/RUNNING.md](docs/RUNNING.md).

## Hard questions

**Why not just borrow against JitoSOL?**
It costs about the same. The difference: you never repay from your own pocket (rewards repay it), there's no liquidation to watch, and the most you can lose is the advance. Advances scale with stake: at today's rates the cap is about 2.9% of the stake's value, so Trest suits larger stakers. We haven't done user research yet to show people prefer that. [settlement rule](programs/vault/src/lib.rs#L353-L359)

**Phoenix approves traders. How does a vault-owned account get approved?**
Phoenix confirmed a PDA can be onboarded as a trader through its SDK. On mainnet, Phoenix's onboarder performs that step; on the fork, a stand-in does, and only for vault-owned accounts. [the stand-in](infra/fork-tools/setup.ts#L30-L45)

**Can the delegate move the advance out?**
Your key can trade but can't withdraw: Phoenix rejects a delegate's withdrawal and re-delegation, and every proof run tries both. The delegate can move collateral to the vault-owned parent account, and the vault's checks count both. Every dollar advanced is repaid from your rewards or deposit, however it leaves Phoenix. [test 12](programs/vault/ts/tests/vault.test.ts#L339)

**Who holds the keys? Can you pause or change the terms?**
One admin key is also the program's upgrade authority. It can pause and change the fee, cap and price-age limit for new advances. Pause blocks only opening and funding, never trading, profit withdrawal, exit or settle. An open advance's price and repayment target (fee included) are stored in its vault at open. During the hackathon the team can upgrade the program; for mainnet the plan is a multisig with a timelock. [pause checks](programs/vault/src/lib.rs#L436-L440)

**Where does the SOL price come from?**
Phoenix's SOL-PERP mark price, read from its asset map account and rejected if older than 60 seconds. It sets the cap and the SOL repayment target at open, and values the USDC at exit. There's no confidence check. A confidence or time-averaged price check is planned for mainnet. [oracle_price](programs/vault/src/lib.rs#L174-L189)

**What does the lender risk, and earn?**
The repayment target is fixed in SOL at open, so the lender carries the SOL price until it's repaid. The lender earns the 3% fee, repaid in JitoSOL. Hedging the SOL exposure is a next step; it isn't built. [repayment_target](programs/vault/src/lib.rs#L344-L348)

**What if the stake pool's rate is stale?**
The vault reads the pool's rate at open, exit and settle, but doesn't check the pool's last update epoch. A stale rate is lower than the true one: the cap comes out lower and settlement comes later, but an early exit sends slightly more JitoSOL to the pool. Requiring an up-to-date pool is planned for mainnet. [stake_rate](programs/vault/src/lib.rs#L166-L172)

## Limitations

- Hackathon build, not live on mainnet. It runs on a fork of Solana mainnet, using the real programs. Nothing here touches mainnet.
- All funds are test funds with no real value. The fork resets every day at 00:00 UTC.
- Prices follow the live mainnet oracle. On the fork, trades fill against a demo market maker, so fills can differ from the live market.
- Trest's vault program is hackathon code and hasn't been audited.
- JitoSOL's value can fall in a rare pool or validator incident. Trest can't cover that.
- You get JitoSOL back, not SOL. Turning it into SOL costs 0.1% if you unstake with Jito, or the exchange spread if you sell it.
- End dates are estimates. They assume staking rewards fall at the faster pace Solana's validators voted for in August 2026, which isn't active yet.
- JitoSOL holders only today. Other liquid staking tokens and native stake accounts are next; plain SOL comes later.
- A mainnet launch needs a funded advance pool and an independent audit of the vault program. Phoenix confirmed its SDK can register a program-owned (PDA) authority; on the fork, a stand-in performs the onboarding step itself. Connecting your own wallet comes with the mainnet launch.

License: MIT
