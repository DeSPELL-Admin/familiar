# @familiar/sol-data

The CoinGecko data layer for Familiar on Solana. Every score, signal and safety check in the Solana version reads
mainnet market data through this package. Nothing here sends a transaction.

Every function returns `Sourced<T>`:

```ts
{
  source: "mainnet-data",          // the screen's lilac "Mainnet data" tag
  provider: "coingecko",
  tool: "coingecko.pool_trades",   // the tool chip a meeting record cites
  plan: "keyless" | "demo" | "analyst",
  fetchedAt: "2026-12-08T10:43:37.766Z",  // a cached answer keeps its first fetch time
  cached: false,
  data: { ... }
}
```

| Function | Tool tag | Endpoint | What it returns |
|---|---|---|---|
| `getPoolTrades` | `coingecko.pool_trades` | `/onchain/networks/{network}/pools/{pool}/trades` (Analyst: `/trades/range`) | Trades oldest first, with side, SOL and USDC amounts, price, USD volume, and how much of the asked window they cover |
| `getPoolOhlcv` | `coingecko.pool_ohlcv` | `/onchain/networks/{network}/pools/{pool}/ohlcv/{timeframe}` | Candles oldest first; pages back with `before_timestamp` to cover `days` |
| `getDerivatives` | `coingecko.derivatives` | `/derivatives?coin_ids=solana&exchange_ids=...&contract_type=perpetual` | SOL perps on Hyperliquid, Drift, GMX (Solana), Pacifica and Lighter, total open interest, and funding per hour (ratio) weighted by open interest over the venues with a known funding interval (not GMX) |
| `getTokenInfo` | `coingecko.token_info` | `/onchain/networks/{network}/tokens/{address}/info` | Mint and freeze authority, honeypot flag, GT score, holders. Name and symbol sit apart under `untrusted` |
| `getSimplePrice(s)` | `coingecko.simple_price` | `/simple/price?include_last_updated_at=true` | Price and CoinGecko's own update time, for the "CoinGecko ref · 12s ago" chip (`priceChip`) |
| `getLstRatio` | `coingecko.market_chart` | `/coins/jito-staked-sol/market_chart?vs_currency=sol` | Hourly JitoSOL/SOL ratios for 30 days and the staking yield from a log-linear fit |

The mainnet pool is Orca Whirlpool SOL/USDC `Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE` (`ORCA_SOL_USDC`), the Orca
SOL/USDC pool with the most volume on CoinGecko (about $79M a day). Its fee is 0.04%, tick spacing 4 (read from the
Whirlpool account). Our devnet pool charges 0.20% at tick spacing 64, a tier no mainnet Orca SOL/USDC pool has; the
tick-spacing-64 pools charge 0.30% and are thin (`ORCA_SOL_USDC_TS64`, about $55k a day). So scores read the busy
pool's flow and price path, and the scorer (DES-964) applies our own fee rate. Fee numbers are therefore labelled as
an estimate: mainnet trade flow with our pool's fee rate applied.

## Plans and keys

Set `COINGECKO_API_KEY` (and optionally `COINGECKO_PLAN`) in the environment; see `.env.example`. Never commit a key.

| Plan | When | Coin endpoints | Onchain endpoints | Header |
|---|---|---|---|---|
| keyless | no key | `api.coingecko.com/api/v3` | `api.geckoterminal.com/api/v2` (CoinGecko refuses `/onchain` without a key) | none |
| demo | key and `COINGECKO_PLAN=demo` | `api.coingecko.com/api/v3` | `api.coingecko.com/api/v3/onchain` | `x-cg-demo-api-key` |
| analyst | key (default), or `COINGECKO_PLAN=analyst` | `pro-api.coingecko.com/api/v3` | `pro-api.coingecko.com/api/v3/onchain` | `x-cg-pro-api-key` |

The key only travels in a header, so URLs are safe to log.

What changes with an Analyst key:

- **Pool trades.** Keyless and Demo return only the last 300 trades of the past 24 hours. On Orca SOL/USDC that is
  about ten minutes, and `coverage.complete` says `false`. Analyst pages through any window up to 30 days.
- **OHLCV history.** Keyless and Demo reach back 6 months, Analyst to 2021. Either way 30 days of 15-minute candles
  is three calls, so the 30-day backtest works without a key.

## Cache and rate limits

`CoinGeckoClient` keeps a TTL cache per URL (15 s prices, 30 s trades, 60 s candles and derivatives, 10 min token
info, 1 h JitoSOL ratio), shares one request between callers asking at the same moment, sends one request at a time
per host (6 s apart keyless, 0.65 s Demo, 0.13 s Analyst), and retries 429 and 5xx (Retry-After when given). A
request waiting out a 429 holds its host, so the requests behind it do not draw more 429s.

Pool candles and trades name the base token by mint (`token=<SOL mint>`), because the API's own "base" is USDC on
some Orca SOL/USDC pools. Trades CoinGecko flags as anomalous, and trades with a zero amount, are dropped.

## Scripts

```sh
pnpm -C sol/data test     # offline: recorded responses in src/fixtures, no network
pnpm -C sol/data live     # one real call per function, printed as a summary
pnpm -C sol/data record   # re-record src/fixtures from the live keyless API
```

The Analyst trades range endpoint cannot be recorded without a key; its test splits the recorded keyless page into
two cursor pages.

Data provided by CoinGecko.
