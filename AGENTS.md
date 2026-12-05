# Rules for agents working in this repo

1. **No task is done without its acceptance check output.** Run the check, paste the real output. "Should work" is not done.
2. Secrets live only in git-ignored `.env` files readable by root (mode 600). The upstream RPC key never appears in the repo, in logs, or on a command line.
3. Commits: Conventional Commits, one per passing check. No AI attribution lines.
4. The fork is shared: **never skip time** on it (breaks Phoenix price freshness and Jito), and **never re-copy the Phoenix order book** (trader IDs collide with mainnet).
5. Stop processes through systemd units or PID files, never `pkill` patterns.
6. The Phoenix SDK counts USDC in raw 6-decimal units (`100_000_000n` = 100 USDC).
7. Don't touch other services on the VPS. Check a port is free before binding it.

## Layout

| Path | What |
|---|---|
| `infra/` | Fork start/boot/reset scripts, oracle sidecar, fork setup tools, systemd units, Caddy site |
| `api/` | Public gateway: `/health`, `/api/provision`, filtered RPC + WebSocket proxy |
| `programs/` | Vault program (M1) |
| `app/` | Web app (M2) |

See `infra/README.md` for operations.
