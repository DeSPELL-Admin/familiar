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
| `src/replayer/` | Price replayer (Unichain mainnet replay, Hedera Pyth). See below | T5 |
| `src/collector/` | Swap log subscription per chain, pool snapshots, wake checks, queue | T6 |
| `src/agents/` | Agent council: analysis, risk, decision (Claude) | T7 |
| `src/executor/` | Permission check, per-user agent wallets | T8 |
| `src/hcs/` | HCS decision and ledger topic | T9 |
| `src/scorer/` | Scoring against "hold" and the Tier ladder | T10 |

Existing files: `src/index.ts` (entry), `src/config.ts` (env), `src/http.ts` (HTTP routes; add yours here).

## Price replayer (`src/replayer/`)

Steers our testnet pools towards a reference price by swapping through the v4-core test router (`PoolSwapTest`) with
the replayer wallet; each swap uses the target price as its `sqrtPriceLimitX96`, so it lands on the target.

| File | Does |
|---|---|
| `record-unichain.ts` | Records the Unichain mainnet ETH/USDC v4 pool into `data/unichain-eth-usdc-1m.csv` (`node src/replayer/record-unichain.ts --days 14`) |
| `clock.ts` | Maps wall time onto the record: 7-day look-back, then 1 recorded minute per 2 s, looping. Realized volatility |
| `driver.ts` | Reads a pool (PoolManager `extsload`, no StateView needed), plans and sends the swap, adds background liquidity |
| `pyth.ts` | Hermes client (`PYTH_API_KEY` as a Bearer token) and the Pyth contract calls |
| `followers.ts` | One step per chain: Unichain follows the record, Hedera posts the Pyth update then swaps, pausing on stale prices |
| `index.ts` | Settings from env, the running `Replayer`, status and 7-day history for agents |
| `seed-liquidity.ts` | Adds the wide background position: `node --env-file=<env> src/replayer/seed-liquidity.ts --chain unichain-sepolia --liquidity 5e17 [--dry-run]` |

HTTP: `GET /replay` returns each chain's status (`following`, `paused` with the reason, or `off`), reference price, pool
price and last transactions. `GET /replay/history?minutes=10080` returns the Unichain reference closes up to the minute
playing now, with 24-hour and 7-day realized volatility (what the analysis agent reads).

Settings are in [`.env.example`](../.env.example) under "price replayer". It stays off unless `REPLAYER_ENABLED=true`;
a malformed setting turns it off with the reason in `GET /replay` and leaves the rest of the server running.

Background liquidity goes through the v4-core test router, so the position is owned by the router (keyed by salt), not
by the replayer wallet, and anyone who calls the router with the same key, ticks and salt could remove it. That is
acceptable here: it is test tokens and the vaults' own positions are unaffected. With
`*_REPLAY_BACKGROUND_LIQUIDITY` set, the replayer checks the pool's in-range liquidity before every step and adds that
amount again around the current price when it falls under half, so removed (or out-of-range) background liquidity comes
back within one step. Refills are at least 10 minutes apart and at most 3 per run; past that the replayer pauses with
the reason, so someone removing the position on repeat cannot pull the wallet's tokens out one refill at a time. A product would hold it through PositionManager or its own contract.
