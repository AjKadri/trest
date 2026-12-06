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
  D4: "Prices follow the live mainnet oracle. Order book depth is copied, so fills can differ from the live market.",
  // D5 (wallet path) is intentionally absent: the connect-wallet path is not built (see HANDOFF, wallet spike).
  D6: "Maya is a sample user.",
  D7: "Projection from real mainnet rates",
  D8: "Illustration, not a real trade",
  D9: "Leaving early repays what your rewards haven't covered yet, from your deposit.",
  D10: "Hackathon build, not live on mainnet.",

  // Maya, the sample user. One set of numbers everywhere (landing hero, How it works 02, proof, FAQ).
  // Months = advance x (1 + fee) / (monthly rewards in USD) = 40 x 1.03 / (26.30 SOL x 4.8% / 12 x $61).
  MAYA: { jitosol: 20, sol: "26.30", advance: 40, apy: "4.8%", fee: "3%", solUsd: 61, months: "6.4" },

  // Proof line for the deposit row (also written into the proof by the server-side e2e run).
  DEPOSIT_ROW: "Deposit 20 JitoSOL (26.30 SOL value) into the vault",
} as const;

export const LIMITS_FULL = [COPY.D1, COPY.D2, COPY.D3, COPY.D4, COPY.D10] as const;
