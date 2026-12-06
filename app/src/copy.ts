// Single source of truth for every limit and label a user or judge needs. The app imports this file; the landing
// page gets the same strings at build time (site/vite.config.ts replaces {{KEY}} in index.html). Do not retype
// these anywhere else. Wording is plain: what it is and what it means for the user.
export const COPY = {
  // Short badge shown in the landing hero and footer, and the app header (the app header uses BADGE_APP).
  BADGE_LONG: "Live on a Solana mainnet fork · test funds · resets daily 00:00 UTC",
  BADGE_SHORT: "Mainnet fork · test funds · resets daily 00:00 UTC",
  BADGE_APP: "Mainnet fork · test funds",

  D1: "Runs on a fork of Solana mainnet, using the real programs. Nothing here touches mainnet.",
  D2: "All funds are test funds with no real value. You never need real SOL.",
  D3: "The fork resets every day at 00:00 UTC. Balances, positions and history start fresh, and you can start again at any time.",
  D4: "Prices follow the live mainnet oracle. On the fork, trades fill against a demo market maker, so fills can differ from the live market.",
  // D5 (wallet path) is intentionally absent: the connect-wallet path is not built (see HANDOFF, wallet spike).
  D6: "Maya is a sample user.",
  D7: "Projection from real mainnet rates",
  D8: "Illustration, not a real trade",
  D9: "Leaving early repays what your rewards haven't covered yet, from your deposit.",
  D10: "Hackathon build, not live on mainnet.",

  // Maya, the sample user. One set of numbers everywhere (landing hero, How it works 02).
  // Months = advance x (1 + fee) / (monthly rewards in USD) = 150 x 1.03 / (100 SOL x 4.8% / 12 x $61) = 6.3.
  // Cap = 80% of 12 months of rewards = 0.8 x 100 SOL x 4.8% x $61 = $234.
  MAYA: { sol: "100", advance: 150, apy: "4.8%", fee: "3%", solUsd: 61, months: "6.3", cap: "$234" },

  // The confirm summary shown above every hold-to-confirm button (label left, value right).
  CONFIRM: { balance: "Trading balance", maxLoss: "Max loss", maxLossOf: "of future rewards", stake: "Your stake", stakeBack: "back in full around", early: "Leaving early", earlyValue: "Repays what rewards haven't covered yet, from your deposit" },

  // Proof rows come from an automated run with its own numbers (20 JitoSOL = 26.30 SOL, $40 advance), not Maya's.
  PROOF_NOTE: "These rows come from an automated test run (20 JitoSOL, 26.30 SOL, a $40 advance), not from Maya's numbers.",
} as const;

export const LIMITS_FULL = [COPY.D1, COPY.D2, COPY.D3, COPY.D4, COPY.D10] as const;
