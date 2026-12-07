# Trest

**Trade perps on Phoenix with an advance on your future staking rewards, while your staked SOL keeps earning.**

[Live app](https://trest-finance.vercel.app/app/) · [Docs](https://trest-finance.vercel.app/docs/) · Demo video ([link and length to come]) · Technical video ([link and length to come]) · Vault program `5ACzNshMjY5EAUC66kmAjtUuKgbh8rAs8vmk3neYmASq` (deployed on the demo fork)

## Who it's for

SOL stakers who want to trade without unstaking or selling. Staked SOL earns, but it can't be used as trading collateral: using it means unstaking (up to about 2 days to cool down) or selling it, and then it stops earning.

## Try it in about a minute

Trest runs on a fork of Solana mainnet with the real Phoenix and Jito programs and live prices. All funds are test funds, and the fork resets every day at 00:00 UTC. No wallet or sign-up is needed.

1. Open https://trest-finance.vercel.app and click **Open app**.
2. Click **Try without a wallet**. A test wallet is made in your browser and funded automatically.
3. Keep the default deposit of **100 SOL**. It is staked into JitoSOL in the same flow.
4. Keep the default advance of **$150** (cap about $172 at SOL ≈ $61; it moves with the SOL price) and press and hold **Hold to take $150.00 advance**.
5. On the trade screen, keep **Long, 2 SOL** and press and hold **Hold to go long 2 SOL**.

Measured on production: a trade is open about 30 s after opening the app (median of three runs at 1280 px: 30.5 s). From there you can close the trade, withdraw any profit, and see the repayment meter and an exact early-exit quote.

## How it works

1. You deposit SOL or JitoSOL. SOL is turned into JitoSOL for you in the same flow. Your JitoSOL goes into the Trest vault, where rewards repay your advance.
2. You choose an advance in dollars. The pool pays it into a trading account on Phoenix. You can trade it. You can't withdraw it.
3. You trade SOL long or short. Profit above the advance is yours to withdraw. A loss never goes past the advance.
4. Your stake keeps earning. Rewards repay the advance plus the fee, then your JitoSOL comes back.

Before you confirm the advance, the app shows one summary:

| | |
|---|---|
| Trading balance | $150.00 |
| Max loss | $150.00 of future rewards |
| Fee | 3%, repaid from rewards |
| Your stake | JitoSOL worth at least 100.00 SOL, back around [month] (an estimate) |
| Leaving early | Repays what rewards haven't covered yet, from your deposit |

The one mechanism, in depth: the deposit's SOL value is fixed when the advance opens (`programs/vault/src/lib.rs:458`). The repayment target is the advance's SOL value at that moment plus the 3% fee (`repayment_target`, `lib.rs:345`). Only growth in the JitoSOL rate pays it. Settlement gives the pool its target in JitoSOL and refuses to run if the JitoSOL left for you would be worth less than your deposit (`settle_split`, `lib.rs:353-359`). If you leave early, the trading balance repays the pool first and only the unpaid part comes from your deposit, at a price you see and lock before confirming (`exit`, `lib.rs:604`; `exit_quote`, `lib.rs:636`). The advance is capped at 60% of 12 months of expected rewards (`advance_cap`, `lib.rs:339`).

## Built on Solana

**Phoenix.** Each user's Phoenix trader accounts are owned by a program-derived address of the vault, not by the user. When the advance is funded, the vault moves USDC into an isolated subaccount and makes the user's wallet its trade-only delegate, then checks the result itself (collateral, token balances, delegate) before saving (`fund`, `lib.rs:476-506`). Phoenix itself rejects a delegate's attempt to withdraw or re-delegate; the vault never has to trust the client for that. The Phoenix instructions are built by the client with the Phoenix SDK and run by the vault only if each one is on that step's allowlist (`lib.rs:233-247`). Phoenix perpetuals program: `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`.

**Jito.** SOL is staked into JitoSOL with the stake pool's `DepositSol` in the same flow (`app/src/lib.ts:153`). The vault reads the pool's exchange rate (`total_lamports / pool_token_supply`) straight from the stake pool account (`stake_rate`, `lib.rs:166`). That one on-chain number values the deposit and measures the reward growth that repays the advance. Stake pool program: `SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy`; Jito stake pool: `Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb`; JitoSOL mint: `J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn`.

**Why this needs Solana.** Three things the vault relies on are on-chain programs here: perpetuals with program-owned subaccounts and delegate rules (Phoenix), a liquid staking token whose rate any program can read (Jito's stake pool), and cross-program calls that let one vault instruction drive both under its own checks. The full loop on a recorded production run is seven transactions from the user's wallet: stake, prepare accounts, deposit, fund the advance, open, close, withdraw profit.

## Architecture

| Component | Role | Path |
|---|---|---|
| Vault program | Escrow, advance sizing, Phoenix calls under allowlist and post-checks, settle, early exit, exit quote | `programs/vault/src/lib.rs` |
| Client and tests | Instruction builders shared by the app; 11 integration tests | `programs/vault/ts/` |
| App | Test wallet, deposit, advance, trade, repayment meter, projection, transaction view | `app/` |
| Landing page and docs | Static pages; all user-facing limits come from one copy file | `site/`, `app/src/copy.ts` |
| Gateway | Filtered RPC and WebSocket proxy, provisioning of test wallets, health checks | `api/server.mjs` |
| Fork and oracle sidecar | Mainnet fork; copies Phoenix's oracle state from mainnet every few seconds | `infra/start-fork.sh`, `infra/sidecar.mjs` |
| Demo market maker | Quotes SOL-PERP around the live oracle price on the fork | `infra/fork-tools/mm.ts` |
| Reset job | Rebuilds the fork daily at 00:00 UTC and redeploys the vault | `infra/reset.sh`, `infra/boot.sh` |

The fork reads mainnet state through Helius RPC.

## Verify it

- Open the live app at https://trest-finance.vercel.app/app/, click **Try without a wallet**, hold to take the default advance and hold to go long. Then open the landing page's **Proof** section. Its rows are transactions from an automated run on today's fork; each opens the in-app transaction view, read from the fork's own RPC, with a copy button for the signature.
- Check that the fork runs the real programs. The Phoenix program [`EtrnLz…cWih`](https://explorer.solana.com/address/EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih), the stake pool program [`SPoo1K…kuHy`](https://explorer.solana.com/address/SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy) and the Jito pool [`Jito4A…Awbb`](https://explorer.solana.com/address/Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb) are the same addresses on mainnet and on the fork.
- Run the tests with `npm test` in `programs/vault/ts` (after `cargo build-sbf` in `programs/vault`): 11 integration tests and 3 unit tests (`cargo test --lib`). Test 2 drives the trading balance to about zero with 17 losing trades and still returns the full deposit value at settlement. Test 9 shows Phoenix rejecting the delegate's withdrawal and re-delegation (`programs/vault/ts/tests/vault.test.ts:85`, `:251`).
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

Running the fork, gateway and app yourself is described in [docs/RUNNING.md](docs/RUNNING.md).

## Limitations

- Hackathon build, not live on mainnet. It runs on a fork of Solana mainnet, using the real programs. Nothing here touches mainnet.
- All funds are test funds with no real value. The fork resets every day at 00:00 UTC.
- Prices follow the live mainnet oracle. On the fork, trades fill against a demo market maker, so fills can differ from the live market.
- Trest's vault program is hackathon code and hasn't been audited.
- JitoSOL's value can fall in a rare pool or validator incident. Trest can't cover that.
- You get JitoSOL back, not SOL. Turning it into SOL costs 0.1% if you unstake with Jito, or the exchange spread if you sell it.
- End dates are estimates. They assume staking rewards fall at the faster pace Solana's validators voted for in August 2026, which isn't active yet.
- SOL and JitoSOL holders only today. Native stake accounts are next.
- A mainnet launch needs a funded advance pool, Phoenix's standard onboarding for accounts owned by a program (the fork uses a stand-in step), and an independent audit of the vault program. Connecting your own wallet comes with the mainnet launch.

License: MIT
