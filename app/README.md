# App (M2: plain flow on the fork)

Vite + React, built to static files and served by Caddy at `/app/` on the fork host. It talks only to the same
host: the public RPC/WebSocket proxy at `/`, plus `/health`, `/api/provision` and `/api/onboard` (fork-only).

- **Test wallet:** made in the browser on first visit (stored in `localStorage`, with an in-memory fallback), funded
  by `/api/provision`. "Export key" shows the base58 secret; "Start over" makes a new one. Test funds only.
- **Flow:** deposit JitoSOL, or SOL (staked into JitoSOL with Jito's `DepositSol` in the same flow) → choose the
  advance (slider capped by the program's rule, months of rewards, estimated end date, worst-case line) → confirm
  → trade SOL-PERP as the delegate → withdraw profit → repayment meter, settle, or exit early (live quote from the
  program's `exit_quote` view, second confirm, then the executed split from the exit transaction's return data).
- **Retries:** every step reads the chain first (vault status, onboarding bits, position), so a retry continues
  where it stopped and never doubles anything.
- **Errors:** Phoenix rejections and stale prices show "Prices paused, try again in a minute" (also when
  `/health` reports trading not OK); 429s say to wait; balance problems are checked before sending; after a daily
  reset the app shows the reset screen with "Start again".

```bash
npm install
npm run dev     # local dev; set the page origin to the fork host or proxy it
npm run build   # dist/, deployed by infra/deploy.sh
```

The vault client is shared from `../programs/vault/ts` (`client.ts`, `rpc-chain.ts`).
