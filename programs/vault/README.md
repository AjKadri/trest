# Advance vault (Solana program)

A staker escrows JitoSOL and gets a USDC advance on future staking rewards to trade SOL-PERP on Phoenix.
The advance can be traded but never withdrawn; profits can be withdrawn; staking growth on the escrow repays
the advance (plus a fee) in SOL terms, after which anyone can settle and the staker gets their JitoSOL back.

Native Rust (`solana-program` 6), no framework. Source: `src/lib.rs`. Client, scripts and tests: `ts/`.

## How it is enforced

- **Program-owned Phoenix account.** Each user's Phoenix trader accounts (cross `sub0`, isolated `sub1`) have a
  program PDA (`["authority", user]`) as authority. The user's wallet is only the *trading delegate* of `sub1`.
  Phoenix itself rejects delegate withdrawals and re-delegation (tests 9; live fork signatures in HANDOFF).
- **Allowlisted, post-checked Phoenix calls.** The client builds the Phoenix/Ember instructions with the Phoenix
  SDK and passes them as "inner instructions". The vault runs them signed by the authority PDA only if each one is
  on that instruction's allowlist (e.g. `withdraw_profit` may not carry `DelegateTrader`), then checks the outcome
  itself: collateral totals, token balances, who the delegate is. A dishonest client can only make a call fail.
- **Prices.** Deposit value uses the Jito stake pool rate (`total_lamports / pool_token_supply`). USD sizing uses
  the SOL-PERP mark price from Phoenix's own oracle account (the PerpAssetMap), rejected if its newest update is
  older than `max_age_ms` (60 s).

## Rules (locked)

| Rule | Where |
|---|---|
| Advance ≤ `cap_bps` (80%) × 12 months of expected rewards (`apy_bps`, 4.8%) × SOL price | `open` |
| Repayment target (lamports) = advance's SOL value at open × (1 + `fee_bps`, 3%) | `open` |
| Profit only: when flat, collateral above the advance goes to the user | `withdraw_profit` |
| Settle (anyone) once the user's remaining JitoSOL is still worth ≥ the deposit value after the pool takes its target; USDC left goes to the user | `unwind(settle)` + `settle` |
| Early exit (user, flat): USDC repays the pool first, surplus to user; unpaid SOL-terms debt comes out of the escrow | `unwind(exit)` + `exit`, quote via `exit_quote` |
| One active advance per wallet | `open` |
| Admin: APY, fee, cap, oracle age, pause. Pause blocks `open`/`fund`, never settle or exit | `set_config` |

## Accounts

| Account | Seeds / address | Contents |
|---|---|---|
| Config | `["config"]` | admin, apy_bps, fee_bps, cap_bps, paused, max_age_ms (64 bytes) |
| Vault | `["vault", user]` | user, status, bumps, escrowed JitoSOL, deposit value, advance, price, target, opened_at, usdc_released, advance count, stake rate at open (160 bytes) |
| Authority | `["authority", user]` | system account; Phoenix trader authority; pays Phoenix account rent; owns the USDC/PhUSD token accounts |
| Pool | `["pool"]` | owns the advance pool's USDC and JitoSOL token accounts |
| Escrow | ATA(vault, JitoSOL) | the deposit |
| Phoenix traders | Phoenix PDAs `["trader", authority, 0, 0/1]` | cross `sub0` (collateral passes through), isolated `sub1` (the advance) |

Status: `0 idle → 1 deposited → 2 active → 3 unwound(settle) | 4 unwound(exit) → 0 idle`.

## Instructions

| # | Name | Signer | What |
|---|---|---|---|
| 0 | `init_config` | upgrade authority | create config |
| 1 | `set_config` | admin | APY, fee, cap, oracle age, pause |
| 2 | `open` | user | escrow JitoSOL, price and cap the advance, top up authority rent, register Phoenix accounts (inner) |
| — | Phoenix onboarding | Phoenix onboarder | **fork-only**: our copied-approval key signs it via `POST /api/onboard`; on mainnet this is Phoenix's onboarding |
| 3 | `fund` | user | pool → Phoenix isolated subaccount (Ember deposit, deposit, sync, transfer, delegate to user). Within 10 min of `open` |
| 4 | `withdraw_profit` | user | flat only; pays out collateral above the advance |
| 5 | `unwind` | anyone (settle) / user (exit) | flat only; withdraws all collateral to the authority, revokes the delegate |
| 6 | `settle` | anyone | target in JitoSOL to the pool, rest + USDC to the user |
| 7 | `exit` | user | early-exit payouts (also from `deposited`, before funding) |
| 8 | `exit_quote` | — (simulate) | what `exit` would do now, as return data |

The flow takes several transactions (prepare token accounts → open → onboard → fund). Each step is idempotent
or guarded by the vault status, so a dropped transaction is simply retried, and an advance can never be funded twice.

## Tests

```bash
cargo test                       # math unit tests
cargo-build-sbf                  # builds target/deploy/advance_vault.so
cd ts && npm install && npm test # 10 LiteSVM cases with the real Phoenix, Ember and Jito stake pool programs
```

The LiteSVM tests load program binaries and accounts cloned from a mainnet fork (`ts/fixtures`, rebuilt by
`ts/scripts/dump-fixtures.ts`). Trading profits and losses are real Phoenix fills against the cloned book and a
test market maker. **Elapsed time is simulated** by raising or lowering the stake pool's `total_lamports` in the
test environment only; the test names say so.

## Fork-only parts

- Phoenix onboarding is co-signed by our own key holding a copy of Phoenix's onboarder approval (`/api/onboard`).
- The advance pool is seeded with fork USDC at boot.
- The program is redeployed at the same ID after every daily fork reset (`infra/hooks/deploy-vault.sh`).
