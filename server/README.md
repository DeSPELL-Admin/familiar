# server

One always-on Node 24 program. TypeScript runs directly with Node's type stripping (no build step), so use only
erasable syntax (no `enum`, `namespace` or parameter properties) and import local files with the `.ts` extension.

```sh
pnpm dev:server          # from the repo root; loads ../.env.local if present
pnpm --filter @familiar/server test
```

## Where things go

Each part gets its own folder under `src/` when its issue starts. Keep modules talking through `@familiar/shared` types
rather than reaching into each other.

| Folder (planned) | Part | Issue |
|---|---|---|
| `src/replayer/` | Price replayer (Unichain mainnet replay, Hedera Pyth) | T5 |
| `src/collector/` | Swap log subscription per chain, pool snapshots, wake checks, queue | T6 |
| `src/agents/` | Agent council: analysis, risk, decision (Claude) | T7 |
| `src/executor/` | Permission check, per-user agent wallets | T8 |
| `src/hcs/` | HCS decision and ledger topic | T9 |
| `src/scorer/` | Scoring against "hold" and the Tier ladder | T10 |

Existing files: `src/index.ts` (entry), `src/config.ts` (env), `src/http.ts` (HTTP routes; add yours here).
