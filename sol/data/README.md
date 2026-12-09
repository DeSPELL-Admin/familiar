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
pool's flow and price path, and the scorer (DES-964) prices that flow at the pool's own 0.04%: fees as if our
position sat in Orca's main SOL/USDC pool.

JUP/USDC vaults (DES-991) are scored on Orca Whirlpool JUP/USDC `4Ui9QdDNuUaAGqCPcDSp191QrixLzQiLxJ1Gnqvz3szP`
(`ORCA_JUP_USDC`, 0.04%, tick spacing 4): of the four mainnet Orca JUP/USDC pools it has nearly all the trading
(about $52k a day and $34k of liquidity on 2026-12-09; the others under $350 a day). It is thin on purpose: a long-tail
vault, where the council holds and says so when the data runs short. `SCORING_POOLS` maps the vault's pool id
(`sol-usdc`, `jup-usdc`) to its pool. Each `PoolRef` carries both tokens' decimals (SOL 9, JUP 6, USDC 6) and the base
coin's CoinGecko id: everything below takes the pool and reads its coin and decimals from it.

## Scoring (DES-964)

`src/scoring` turns the data above into the numbers a meeting decides on. The LLM only reads and picks; every number
comes from here, with the same `Sourced` envelope (tool tag, source `mainnet-data`, the oldest input's fetch time).

`loadScoringContext(client, { pool })` reads one meeting's inputs: 30 days of 15-minute candles from the mainnet pool
(3 calls), CoinGecko's price of the pool's coin (the reference) and SOL's (network fees, always paid in SOL) in one
call, the 30-day JitoSOL/SOL ratio, and the mainnet Whirlpool account (one read-only
`getAccountInfo` on a public mainnet RPC; nothing is sent). Then:

| Function | Tool tag | What it returns |
|---|---|---|
| `moveEconomicsOf(ctx, vault)` | `move_economics` | Four rows (Hold, Center on 1h TWAP, Center on price, Center on reference) at the vault's width: fees, LVR, move cost, score, gain over hold, the bar `max(2 × cost, 0.1% of value)`, and the pick |
| `rebalanceEconomicsOf(ctx, vault)` | `rebalance_economics` | The swap back to the owner's target SOL share, its gain over not swapping and its cost; swap only if gain > 2 × cost |
| `lstEconomicsOf(ctx, vault, poolRatio)` | `lst_economics` | Staking yield over the expected idle days − 0.1% unstake cost − depeg loss, and the break-even days |
| `markoutOf(ctx, trades, ours)` | `markout` | Realized LVR (five-minute markout) next to the expected LVR for the same window |

Same formula as the ETH version (`server/src/agents/math.ts`, DES-819):
`score = expected fees − expected LVR − move cost`, with LVR = (σ²/4) · L√P · time in range · hours (Milionis et al.).

What is approximated, and how:

- **Fees.** CoinGecko has no pool fees or liquidity. Fees = volume traded inside the range (from the mainnet pool's
  candles) × the mainnet pool's own fee rate (0.04%) × our share of its active liquidity: fees as if this position sat
  in Orca's main SOL/USDC pool. That volume is the flow a 0.04% fee drew, so it is priced at 0.04%. Our devnet pool
  charges 0.20%, a tier mainnet does not have; the same flow at 0.20% would be five times the fees (on 2026-12-08,
  $28.66 a day on $1,000, over 1,000% a year), which no pool would earn. That figure is kept as `feeUsdAtOurRate`
  for reference and is not shown. Screen line: "Fees as if this position sat
  in Orca's main SOL/USDC pool (0.04%) · Mainnet data" (`feeNote`).
- **Active liquidity.** Read from the Whirlpool account now and held for the whole history. Our position is added on
  top (`share = L / (active L + L)`).
- **Backtest.** From every hour of the history, the range is placed the same way relative to that hour's price and run
  over the next 24 hours. Inside a 15-minute candle, price and volume are taken as spread evenly over its low–high
  span. With fewer than 24 start points it falls back to the expected exit time (`(x − a)(b − x) / σ²`).
  The history is candles only: a trade has no length to weigh time in range by, so the functions refuse bars without
  one.
- **Volatility.** Standard deviation of log returns between closes, each divided by the square root of its time gap
  in hours, so candles CoinGecko leaves out (no trades) do not count a long gap's move as one bar's. Hourly and
  15-minute sampling agree within 1% on the recorded data.
- **Same capital in every row.** Hold and each move work with the LP's tokens only, so a move's gain over hold is the
  better range and nothing else. Idle tokens are the rebalance job's. The bar is still 0.1% of the whole vault.
- **Move cost.** Swap fee at our pool's 0.20% (the swap runs there, so that is what the vault pays) + slippage against
  the mainnet pool's active liquidity + Solana network fees (0.00002 SOL). Slippage uses mainnet liquidity because the
  devnet pool's depth is whatever we seeded it with and says nothing about the product. Position rent is left out:
  the old position's rent comes back when it closes.
- **Rebalance gain.** Price drift is taken as zero, so a swap has no expected gain of its own. Its gain is the LP
  income (fees − LVR) of the idle tokens it lets the current range take. It sells idle tokens only, never the LP's.
  Its swap fee is our pool's 0.20%, like a move's.
- **LST.** The yield is the 30-day JitoSOL/SOL trend (about 3.7% a year, break-even about 10 days at 0.1%). The
  idle days are the expected time until the price leaves the current range; with the price already outside, how long
  a range re-centered on the price lasts (the next move takes it back). SOL the LP needs back now (`needSol`) is not
  staked. The depeg loss needs the stake pool's own
  ratio, which the caller reads on devnet; without it the loss is 0 and `depegKnown` is false.
- **Markout.** For each mainnet trade, the LPs' loss against the last price at or before five minutes later (a trade
  or a one-minute candle close), with the mainnet pool's fee taken out of the trade price. Our share counts the trades
  inside our range. Without an Analyst key the trades are the last ten minutes, so about half are too recent to mark.

All of it is labelled `estimate: true`.

## Token safety (DES-969)

`checkVaultTokens(client, tokens)` runs when a vault is made and before every council; `getTokenSafety(client, mint)`
checks one token. Both return `{ ok, blocks, notes, ... }` in a `Sourced` envelope tagged `token_safety`, with one
plain sentence per reason for the screen.

- **The chain decides.** Each mint account is read with one `getAccountInfo` call (read only): mint and freeze
  authority addresses, and Token-2022 extensions. CoinGecko's token info only says yes/no, so it is a second opinion.
- **Known tokens** (`KNOWN_TOKENS`): SOL and JUP have no authorities. Circle holds USDC's mint and freeze authorities,
  and Jito's stake pool holds JitoSOL's mint authority (its withdraw authority, the program address of the pool and
  "withdraw"). A known token passes while each authority is still with its holder ("Circle can freeze USDC —
  expected"). It blocks if an authority moves to someone else or appears where there was none; an issuer giving one
  up passes once CoinGecko agrees (until then the disagreement rule below blocks, for up to the 10-minute cache).
- **Any other token** blocks while anyone can mint or freeze it (USDT blocks: Tether can do both), when it calls
  itself by a known token's symbol or name but is another mint (a "USDC" look-alike blocks even with no
  authorities), when CoinGecko flags it as a honeypot, when CoinGecko has no record of it or cannot be read, and when
  it uses a Token-2022 feature beyond metadata, groups and mint close. Interest-bearing display, scaled amounts,
  pausing, a permanent delegate and a transfer hook pass only with no authority set; transfer fees,
  frozen-by-default accounts and the rest always block.
- **Look-alikes** are compared after folding Unicode look-alike letters (Cyrillic "Ѕ", full-width letters),
  zero-width characters and punctuation away. A symbol containing "USDC" or "JITOSOL" ("USDC.e", "xUSDC") counts;
  "SOL" and "JUP" must match whole, so mSOL and JLP pass this rule.
- **CoinGecko disagrees with the chain** (says an authority exists that the chain does not show, or the reverse):
  blocks until they agree.
- **GT score** is shown, and called low under 30, but does not block on its own.
- **When the chain cannot be read** (the RPC fails after two retries, or the account does not parse), the token
  blocks with "Could not read …: checking again before trusting it." An empty token list blocks too.
- **Devnet vaults** hold our test tokens, listed apart in `DEVNET_TOKENS` with the tag "devnet test token" so their
  sentences never borrow the mainnet issuer's name ("No one can mint more devnet test USDC"). Our test USDC and test
  JUP (`4Vko…uLCb`, DES-991, standing for mainnet JUP) have no authorities; our test JitoSOL's mint authority is our devnet stake pool's withdraw authority. Each is checked on
  devnet, and the mainnet token it stands for is checked too, with CoinGecko's info. Any other devnet mint blocks:
  devnet tokens have no CoinGecko record to check them by.
- **Sentences say why, not who.** For an unknown token: "Not on our token list, and someone can still freeze it: it
  could lock the vault's tokens." The authority's address is in the data (`freezeAuthority.address`).

## Outside signals (DES-970)

Between scheduled meetings the agent calls `new SignalWatcher(client, store, { pool }).check()` (every 5 minutes suits
it); the perps are the pool's coin's (SOL, or JUP on hyperliquid, lighter and pacifica), the store that coin's samples
(`samplesFileFor(coinId)`). It
returns `{ signals, risk, wake: { on, reason: "outside", detail, details } }` in a `Sourced` envelope tagged
`outside_signals`; `detail` is the chip's words, the first waking signal ("open interest +24% in 1h"), and `details`
lists every waking one for the meeting record. Signals only wake the council and make it more careful:
nothing here raises a limit, and a signal without enough history behind it is null and never wakes anything.

| Signal | Wakes when | From |
|---|---|---|
| Open interest | it moves 20% either way within an hour (a drop is longs being liquidated) | CoinGecko derivatives, the coin's perps, sampled by us |
| Funding | it is 3× its average in size, at least 0.001%/h, with the average at least 0.0002%/h | the same samples, open-interest weighted |
| Volatility | the last hour is 2× the day's | the mainnet pool's 1-minute candles |

A signal that stays on wakes again after an hour; one that goes off and comes back wakes at once.

- **CoinGecko keeps no derivatives history.** `/derivatives` answers with right now only, so the open interest change
  and the funding average exist only once we have sampled them. `pnpm -C sol/data sample` collects SOL and JUP on its
  own (keyless, one call for both every 5 minutes), each coin into its own file outside the repo, so one coin's open
  interest never reads as another's jump: SOL into `~/.familiar/sol-data/derivatives-samples.jsonl` (as before), JUP
  beside it in `derivatives-samples-jupiter-exchange-solana.jsonl`; copy the files to carry the history to another
  machine. One writer per file: `ReadOnlySampleStore` reads someone else's.
- **Every market is kept apart** by venue and symbol (GMX lists three SOL markets), and the hour-ago comparison uses
  only the markets both samples have, so a venue missing from one answer does not look like open interest vanishing.
  The hour-ago sample must be within 10 minutes of the hour mark.
- **Funding average** is time-weighted over the newest unbroken run of samples (no gap over 6 hours), at most 7 days.
  Before 7 days it is the average of what has been collected, from 24 hours on, and `windowHours` names it: "funding
  3.1× its 26-hour average", then "7-day".
- **Volatility compares like with like.** An estimate grows as candles shrink (on 2026-12-08 the same day measured
  1.50%/h on 1-minute candles and 0.77%/h on 15-minute ones), so the last hour and the day both use 1-minute candles
  (two calls), with both windows ending now; when the newest candle is over 10 minutes old (CoinGecko's indexer
  lagging) there is no reading rather than an older hour. 1-second candles are for paid plans only (keyless answers 401) and a day of them would take 87 calls.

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
pnpm -C sol/data record   # re-record src/fixtures from the live keyless API and RPC (pass file names to pick)
pnpm -C sol/data score    # one live scoring run on 30 days of mainnet data, for a demo vault around today's price (-- --pool jup-usdc)
pnpm -C sol/data sample   # collect SOL and JUP derivatives samples every 5 minutes, forever (-- --coin sol, -- --every N, -- --file PATH, -- --once)
pnpm -C sol/data signals  # one outside-signals check on live data and the collected samples (-- --pool jup-usdc)
pnpm -C sol/data safety   # one live token safety run: the vault's tokens pass, USDT and a USDC look-alike block
```

The Analyst trades range endpoint cannot be recorded without a key; its test splits the recorded keyless page into
two cursor pages.

Data provided by CoinGecko.
