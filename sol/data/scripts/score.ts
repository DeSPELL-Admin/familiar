/**
 * One live scoring run (DES-964): 30 days of mainnet Orca candles, CoinGecko's price of the pool's coin and the JitoSOL
 * ratio, the mainnet pool's active liquidity (one read-only RPC call), then the four-row range table, the rebalance and
 * LST economics and the markout, for a demo vault built around today's price. Nothing is sent to any chain.
 *
 *   pnpm -C sol/data score                       # SOL/USDC
 *   pnpm -C sol/data score -- --pool jup-usdc    # JUP/USDC (DES-991); LST is SOL's only and is left out
 */
import { CoinGeckoClient } from "../src/client.ts";
import { getPoolOhlcv } from "../src/ohlcv.ts";
import { COIN_IDS, poolDecimals, SCORING_POOLS } from "../src/pools.ts";
import {
  centeredRange,
  liquidityForAmounts,
  loadScoringContext,
  lstEconomicsOf,
  markoutOf,
  moveEconomicsOf,
  positionAmounts,
  priceToTick,
  rebalanceEconomicsOf,
  type ScoringContext,
  tickToPrice,
  type VaultPosition,
} from "../src/scoring/index.ts";
import { COINGECKO_ATTRIBUTION } from "../src/sourced.ts";
import { getPoolTrades } from "../src/trades.ts";

const usd = (n: number) => `$${n.toFixed(2)}`;
const pct = (n: number, d = 2) => `${(n * 100).toFixed(d)}%`;

/**
 * A demo vault like the plan's (about $1,000, ±4.5% range, 57% SOL with some SOL idle), placed around the price 24
 * hours ago so its range is a day stale, the case a meeting has to decide.
 */
export function demoVault(ctx: ScoringContext): VaultPosition & { stakedSol: number; targetSolShare: number } {
  const P = ctx.market.stats.lastPrice;
  const dayAgo = ctx.market.bars.at(-97)?.close ?? P;
  const width = Math.round(Math.log(1.045 / 0.955) / Math.log(1.0001) / 64) * 64;
  const d = poolDecimals(ctx.pool);
  const r = centeredRange(priceToTick(dayAgo, d), width, 64);
  const lower = tickToPrice(r.tickLower, d);
  const upper = tickToPrice(r.tickUpper, d);
  const perL = positionAmounts(1, P, lower, upper);
  const L = 940 / (perL.amountA * P + perL.amountB);
  const lp = positionAmounts(L, P, lower, upper);
  return {
    price: P,
    range: { lower, upper },
    lp,
    idle: { amountA: 60 / P, amountB: 0 },
    stakedSol: 0,
    targetSolShare: 0.5,
  };
}

const args = process.argv.slice(2).filter((a) => a !== "--");
const at = args.indexOf("--pool");
const poolId = at < 0 ? "sol-usdc" : args[at + 1];
if (poolId !== "sol-usdc" && poolId !== "jup-usdc") {
  console.error(`--pool must be one of ${Object.keys(SCORING_POOLS).join(", ")} (got ${poolId})`);
  process.exit(2);
}
const pool = SCORING_POOLS[poolId];
const coin = pool.base.symbol;

const client = new CoinGeckoClient();
const started = Date.now();
const ctx = await loadScoringContext(client, { pool });
const vault = demoVault(ctx);
const table = moveEconomicsOf(ctx, vault);
const rebalance = rebalanceEconomicsOf(ctx, vault);
const lst =
  pool.base.coinId === COIN_IDS.sol ? lstEconomicsOf(ctx, { ...vault, jitoSolHeld: 0, needSol: 0 }, null) : null;
const trades = await getPoolTrades(client, { pool: ctx.pool });
const minutes = await getPoolOhlcv(client, { pool: ctx.pool, timeframe: "minute", aggregate: 1, limit: 60 });
const L = liquidityForAmounts(vault.lp, vault.price, vault.range.lower, vault.range.upper);
const mark = markoutOf(ctx, trades, { liquidity: L, ...vault.range }, minutes);

const s = ctx.market.stats;
const t = table.data;
console.log(`Scoring run ${pool.name} ${pool.address} ${new Date(started).toISOString()} (plan ${client.config.plan})`);
console.log(
  `Inputs: ${ctx.ohlcv.data.candles.length} x 15m candles ${ctx.ohlcv.data.coverage.from} .. ${ctx.ohlcv.data.coverage.to}` +
    ` (fetched ${ctx.ohlcv.fetchedAt}), ${coin} ref ${usd(ctx.reference.data.price)} at ${ctx.reference.data.priceAt},` +
    ` SOL ${usd(ctx.solPriceUsd)} (network fees ${usd(ctx.params.networkCostUsd)}),` +
    ` Whirlpool ${ctx.whirlpool.address.slice(0, 4)}… slot ${ctx.whirlpool.slot} L ${ctx.whirlpool.liquidity.toFixed(0)} price ${ctx.whirlpool.price.toFixed(4)} fee ${pct(ctx.whirlpool.feeRate)}`,
);
console.log(
  `Market: price ${s.lastPrice.toFixed(4)}, 1h TWAP ${s.twap1h.toFixed(4)}, hourly vol ${pct(s.hourlyVol, 3)},` +
    ` volume ${usd(s.volumePerHourUsd)}/h over ${s.hours.toFixed(0)} h`,
);
console.log(
  `Demo vault: value ${usd(t.vaultValueUsd)}, range ${vault.range.lower.toFixed(4)} – ${vault.range.upper.toFixed(4)}` +
    ` (${t.widthTicks} ticks), LP ${vault.lp.amountA.toFixed(4)} ${coin} + ${vault.lp.amountB.toFixed(2)} USDC, idle ${vault.idle.amountA.toFixed(4)} ${coin}`,
);
console.log(`\nmove_economics (${t.horizonHours} h) — ${t.note}`);
console.log(
  "candidate            | lower    | upper    | in range | fee    | (ref 0.20%) | LVR    | cost  | score  | gain   | bar   | pass",
);
for (const r of t.rows) {
  console.log(
    [
      r.label.padEnd(20),
      r.lower.toFixed(4).padStart(8),
      r.upper.toFixed(4).padStart(8),
      pct(r.timeInRange, 1).padStart(8),
      r.feeUsd.toFixed(2).padStart(6),
      r.feeUsdAtOurRate.toFixed(2).padStart(11),
      r.lvrUsd.toFixed(2).padStart(6),
      r.costUsd.toFixed(3).padStart(5),
      r.scoreUsd.toFixed(2).padStart(6),
      r.gainOverHoldUsd.toFixed(2).padStart(6),
      r.thresholdUsd.toFixed(2).padStart(5),
      r.id === "hold" ? "—" : r.passes ? "yes" : "no",
    ].join(" | "),
  );
}
console.log(`pick: ${t.pick}`);
const rb = rebalance.data;
console.log(
  `\nrebalance_economics: ${coin} ${pct(rb.solShare, 1)} vs target ${pct(rb.targetSolShare, 0)}, ${rb.side} ${usd(rb.swapUsd)}` +
    `, gain ${usd(rb.gainUsd)} vs cost ${usd(rb.costUsd)} (bar ${usd(rb.barUsd)}) → ${rb.worthIt ? "swap" : "hold"}`,
);
const l = lst?.data;
console.log(
  l === undefined
    ? `lst_economics: not for a ${coin} pool (only idle SOL is staked)`
    : `lst_economics: APY ${pct(l.apy)} (30-day trend), break-even ${l.breakevenDays.toFixed(1)} days, expected idle` +
        ` ${l.expectedIdleDays.toFixed(1)} days, ${l.idleSol.toFixed(4)} SOL → score ${l.scoreSol.toFixed(6)} SOL (${usd(l.scoreUsd)})` +
        ` → ${l.worthIt ? "stake" : "hold"}${l.depegKnown ? "" : " (no pool ratio: depeg not checked)"}`,
);
const m = mark.data;
console.log(
  `markout (5 min): ${m.marked} trades marked, ${m.tooRecent} too recent, ${m.from} .. ${m.to} (${(m.hours * 60).toFixed(1)} min)` +
    `\n  pool: realized LVR ${usd(m.pool.realizedLvrUsd)} vs expected ${usd(m.pool.expectedLvrUsd)} on ${usd(m.pool.volumeUsd)} volume` +
    `\n  ours: realized ${usd(m.ours?.realizedLvrUsd ?? 0)} vs expected ${usd(m.ours?.expectedLvrUsd ?? 0)}` +
    ` (${m.ours?.tradesInRange ?? 0} trades in range, share ${(m.ours?.poolShare ?? 0).toExponential(3)}) — ${m.note}`,
);
console.log(
  `\nrequests ${client.stats.requests}, ${((Date.now() - started) / 1000).toFixed(0)} s. ${COINGECKO_ATTRIBUTION}.`,
);
