// Single source of truth for every limit and label a user or judge needs. The app imports this file; the landing
// page and the docs page get the same strings at build time (site/vite.config.ts replaces {{KEY}} in the HTML).
// Do not retype these anywhere else. Wording is plain: what it is and what it means for the user.
export const COPY = {
  BADGE_LONG: "Live on a Solana mainnet fork · test funds · resets daily 00:00 UTC",
  BADGE_SHORT: "Mainnet fork · test funds · resets daily 00:00 UTC",
  BADGE_APP: "Mainnet fork · test funds",
  D1: "Runs on a fork of Solana mainnet, using the real programs. Nothing here touches mainnet.",
  D2: "All funds are test funds with no real value. You never need real SOL.",
  D3: "The fork resets every day at 00:00 UTC. Balances, positions and history start fresh, and you can start again at any time.",
  D4: "Prices follow the live mainnet oracle. On the fork, trades fill against a demo market maker, so fills can differ from the live market.",
  D6: "Maya is a sample user.",
  D7: "Projection from real mainnet rates",
  D8: "Illustration, not a real trade",
  D9: "Leaving early repays what your rewards haven't covered yet, from your deposit. You see the exact amount before you confirm.",
  D10: "Hackathon build, not live on mainnet.",
  D11: "JitoSOL's value can fall in a rare pool or validator incident. Trest can't cover that.",
  D12: "On the fork, JitoSOL's rate follows mainnet's once per epoch. The fork resets daily, so an advance won't finish repaying during a demo.",

  PRINCIPAL: "When rewards have repaid the advance, your JitoSOL comes back, worth at least what you deposited (measured in SOL at the start).",
  REWARD_TICK: "≈ +{perEpoch} SOL every epoch (about 2 days)",
  ESTIMATE_NOTE: "Estimate assumes staking rewards keep falling as voted. Shown to the month.",
  PROBLEM: "Staked SOL earns, but trading with it puts it at risk. Post it as margin or borrow against it and a bad trade can liquidate the stake itself. Unstake or sell it, and it stops earning.",
  NATIVE_FAQ_Q: "Which stakers can use Trest?",
  NATIVE_FAQ_A: "JitoSOL holders today. Other liquid staking tokens and native stake accounts are next. Plain SOL (staked for you in the same flow) comes later.",
  TRADE_FEE_HINT: "Phoenix charges a 3.5 bps taker fee (about {fee} on this order) and hourly funding. Both come out of your trading balance.",
  EXIT_RECEIVE: "You receive JitoSOL, not SOL. To turn it into SOL, sell it on an exchange (instant, market price) or unstake with Jito (0.1% fee, up to about 2 days).",

  MAYA: { jitosol: "76", sol: "100", advance: 150, apy: "4.8%", fee: "3%", solUsd: 61, months: "about 7", cap: "about $172 at SOL ≈ $61" },
  CONFIRM: {
    balance: "Trading balance",
    maxLoss: "Max loss", maxLossOf: "of future rewards",
    fee: "Fee", feeOf: "3%, repaid from rewards",
    stake: "Your stake", stakeBack: "JitoSOL worth at least {sol} SOL, back around {month}",
    early: "Leaving early", earlyValue: "Repays what rewards haven't covered yet, from your deposit",
  },
  PROOF_NOTE: "These rows come from an automated test run (20 JitoSOL, 26.30 SOL, a $40 advance), not from Maya's numbers.",

  // ---- Docs page (/docs). New sentences, pending approval. ----
  DOCS: {
    title: "How Trest works",
    intro: "Trest lets you trade with the rewards your stake will earn, while the stake itself rests in a vault. This page says exactly what happens, what it costs and what can go wrong.",
    how1: "You deposit JitoSOL. It goes into the Trest vault, where rewards repay your advance.",
    how2: "You choose an advance in dollars. The pool pays it into a trading account on Phoenix. You can trade it. You can't withdraw it.",
    how3: "You trade SOL long or short. Profit above the advance is yours to withdraw. A loss never goes past the advance.",
    how4: "Your stake keeps earning. Rewards repay the advance plus the fee, then your JitoSOL comes back.",
    numbersCap: "The most you can take is 60% of the rewards your deposit is expected to earn in 12 months.",
    numbersMargin: "The app keeps a 2% margin under the cap so a price move can't push your advance over it before it lands.",
    numbersFee: "The fee is 3% of the advance. It is repaid from rewards, together with the advance.",
    numbersModel: "The end date is an estimate. It assumes staking rewards fall at the faster pace Solana's validators voted for in August 2026, which isn't active yet. It is shown to the month.",
    numbersMaya: "Example: Maya holds 76 JitoSOL (about 100 SOL staked) and takes a $150 advance. At SOL near $61 and a 4.8% reward rate, that is about 7 months of her rewards, within her cap (about $172 at that price).",
    getbackJito: "You get JitoSOL, not SOL. It keeps earning for as long as you hold it.",
    feesTrest: "Trest charges 3% of the advance. Trading on Phoenix has its own trading fees and funding payments, which come out of your trading balance.",
    feesPool: "The staking pool's 4% rewards fee and the validators' commission are already inside JitoSOL's rate. You don't pay them separately.",
    feesConvert: "Turning JitoSOL into SOL costs 0.1% if you unstake with Jito, or the exchange spread if you sell it. Trest takes no part of that.",
    risksLoss: "The most you can lose by trading is your advance.",
    risksAudit: "Trest's vault program is hackathon code and hasn't been audited.",
    risksEarly: "If you leave early, the part of the advance that rewards haven't repaid yet is taken from your deposit. You see the exact amount before you confirm.",
    whichStakers: "Which stakers can use Trest?",
    mainnet1: "A mainnet launch needs a funded advance pool.",
    mainnet2: "It also needs Phoenix's standard onboarding for accounts owned by a program. On this demo, a stand-in step does that.",
    mainnet3: "And an independent audit of the vault program.",
    mainnet4: "Connecting your own wallet comes with the mainnet launch.",
  },
} as const;

export const LIMITS_FULL = [COPY.D1, COPY.D2, COPY.D3, COPY.D4, COPY.D11, COPY.D10] as const;
