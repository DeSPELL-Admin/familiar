/**
 * One real call per data function, printed as a summary: how many items, which time span, when fetched (DES-963).
 * Run: pnpm -C sol/data live. Uses COINGECKO_API_KEY / COINGECKO_PLAN from the environment when set, else keyless.
 */

import {
  COIN_IDS,
  CoinGeckoClient,
  getDerivatives,
  getLstRatio,
  getPoolOhlcv,
  getPoolTrades,
  getSimplePrices,
  getTokenInfo,
  JUP_MINT,
  priceChip,
  WSOL_MINT,
} from "../src/index.ts";

const client = new CoinGeckoClient();
console.log(`plan: ${client.config.plan}`);

const trades = await getPoolTrades(client, { days: 1 });
const tc = trades.data.coverage;
console.log(
  `pool_trades    ${trades.data.trades.length} trades  ${tc.from} .. ${tc.to}  complete=${tc.complete}  fetched ${trades.fetchedAt}`,
);
if (tc.note !== undefined) console.log(`               note: ${tc.note}`);

const ohlcv = await getPoolOhlcv(client, { timeframe: "minute", aggregate: 15, days: 30 });
const oc = ohlcv.data.coverage;
const vol = ohlcv.data.candles.reduce((s, c) => s + c.volumeUsd, 0);
console.log(
  `pool_ohlcv     ${ohlcv.data.candles.length} x 15m candles  ${oc.from} .. ${oc.to}  complete=${oc.complete}  volume $${(vol / 1e6).toFixed(1)}M  fetched ${ohlcv.fetchedAt}`,
);

const perps = await getDerivatives(client);
const fr = perps.data.fundingHourly;
console.log(
  `derivatives    ${perps.data.tickers.length} SOL perps (${perps.data.tickers.map((t) => t.exchangeId).join(", ")})  OI $${(perps.data.openInterestUsd / 1e6).toFixed(1)}M  funding ${fr === null ? "n/a" : `${(fr * 100).toFixed(5)}%/h`}  missing [${perps.data.missing.join(", ")}]  fetched ${perps.fetchedAt}`,
);

for (const [label, mint] of [
  ["SOL", WSOL_MINT],
  ["JUP", JUP_MINT],
] as const) {
  const info = await getTokenInfo(client, mint);
  const d = info.data;
  console.log(
    `token_info     ${label}  mint=${d.mintAuthority} freeze=${d.freezeAuthority} honeypot=${d.isHoneypot} gt_score=${d.gtScore?.toFixed(1)} verified=${d.gtVerified}  fetched ${info.fetchedAt}`,
  );
}

const prices = await getSimplePrices(client, { ids: [COIN_IDS.sol, COIN_IDS.jitoSol] });
for (const p of Object.values(prices.data)) {
  console.log(
    `simple_price   ${p.coinId} $${p.price.toFixed(4)}  price at ${p.priceAt}  chip "${priceChip(p).label}"  fetched ${prices.fetchedAt}`,
  );
}

const lst = await getLstRatio(client, { days: 30 });
const l = lst.data;
console.log(
  `market_chart   JitoSOL/SOL ${l.points.length} points over ${l.spanDays.toFixed(1)} d  ${l.first.ratio.toFixed(5)} -> ${l.last.ratio.toFixed(5)}  apy(trend) ${(l.apy * 100).toFixed(2)}%  apy(end points) ${(l.endpointApy * 100).toFixed(2)}%  fetched ${lst.fetchedAt}`,
);

const again = await getSimplePrices(client, { ids: [COIN_IDS.sol, COIN_IDS.jitoSol] });
console.log(`cache          repeat simple_price cached=${again.cached}  stats ${JSON.stringify(client.stats)}`);
