import type { CoinGeckoClient } from "../client.ts";
import { CoinGeckoShapeError } from "../client.ts";
import { getLstRatio, type LstRatio } from "../lst.ts";
import { getPoolOhlcv, type PoolOhlcv } from "../ohlcv.ts";
import { COIN_IDS, ORCA_SOL_USDC, type PoolRef, poolDecimals } from "../pools.ts";
import { getSimplePrices, type SimplePrice } from "../price.ts";
import type { RpcFetch } from "../solana-rpc.ts";
import type { ScoringTool, Sourced } from "../sourced.ts";
import { getWhirlpoolState, type WhirlpoolState } from "../whirlpool.ts";
import { barsFromCandles, marketStats } from "./flow.ts";
import { type LstEconomics, type LstInput, lstEconomics } from "./lst-economics.ts";
import { type Markout, type MarkoutInput, markout } from "./markout.ts";
import { type Market, type RangeTable, type ScoringParams, scoreRanges, type VaultPosition } from "./ranges.ts";
import { type RebalanceEconomics, type RebalanceVault, rebalanceEconomics } from "./rebalance.ts";

/**
 * One meeting's scoring inputs, loaded once (DES-964): 30 days of 15-minute candles from the mainnet pool, CoinGecko's
 * price of the pool's coin (the reference: SOL, or JUP for a JUP/USDC vault, DES-991), the JitoSOL/SOL ratio and the
 * mainnet pool's active liquidity. Network fees are always paid in SOL, so SOL's price comes in the same price call. The score functions are
 * pure; these wrappers put each result in the same `Sourced` envelope as the data, stamped with the oldest input.
 */

/**
 * Our devnet pool (DES-962): 0.20% fee, tick spacing 64. Its own volume is never scored. Its fee rate prices the vault's
 * own swaps and fills the reference fee field; fee income is scored at the mainnet pool's own rate.
 */
export const DEVNET_POOL = { feeRate: 0.002, tickSpacing: 64 } as const;

/** Network fees for one move, SOL: a few transactions at the 5,000-lamport base fee plus a small priority fee. */
export const MOVE_NETWORK_FEE_SOL = 0.00002;

export const DEFAULT_HORIZON_HOURS = 24;

export interface ScoringContext {
  pool: PoolRef;
  market: Market;
  ohlcv: Sourced<PoolOhlcv>;
  reference: Sourced<SimplePrice>;
  lst: Sourced<LstRatio>;
  whirlpool: WhirlpoolState;
  params: ScoringParams;
  /** CoinGecko's SOL/USD at load (the reference itself for a SOL pool): what prices network fees. */
  solPriceUsd: number;
}

export interface ContextOptions {
  /** The mainnet pool to score with; its coin (`pool.base.coinId`) is the reference. Default ORCA_SOL_USDC. */
  pool?: PoolRef;
  days?: number;
  horizonHours?: number;
  /** Our devnet pool's fee rate: what the vault's swaps pay, and the reference fee field. Default 0.002. */
  ourFeeRate?: number;
  tickSpacing?: number;
  networkFeeSol?: number;
  thresholdMultiple?: number;
  rpcUrl?: string;
  rpcFetch?: RpcFetch;
}

export async function loadScoringContext(
  client: CoinGeckoClient,
  options: ContextOptions = {},
): Promise<ScoringContext> {
  const pool = options.pool ?? ORCA_SOL_USDC;
  const ohlcv = await getPoolOhlcv(client, { pool, timeframe: "minute", aggregate: 15, days: options.days ?? 30 });
  const coinId = pool.base.coinId;
  // One call for both: the pool's coin is the reference, SOL prices the network fees.
  const prices = await getSimplePrices(client, { ids: coinId === COIN_IDS.sol ? [coinId] : [coinId, COIN_IDS.sol] });
  const coin = prices.data[coinId];
  if (coin === undefined) throw new CoinGeckoShapeError(`simple_price: no price for ${coinId}`);
  const price: Sourced<SimplePrice> = { ...prices, data: coin };
  const lst = await getLstRatio(client);
  const decimals = poolDecimals(pool);
  const whirlpool = await getWhirlpoolState({
    pool,
    decimals,
    now: client.now,
    ...(options.rpcUrl === undefined ? {} : { rpcUrl: options.rpcUrl }),
    ...(options.rpcFetch === undefined ? {} : { fetch: options.rpcFetch }),
  });
  const bars = barsFromCandles(ohlcv.data.candles, 15 * 60);
  const stats = marketStats(bars);
  const reference = price.data.price > 0 ? price.data.price : null;
  const sol = prices.data[COIN_IDS.sol]?.price ?? 0;
  // Without a SOL price, a SOL pool falls back to its own last price; another pool cannot, so it fails loudly.
  const solPrice = sol > 0 ? sol : coinId === COIN_IDS.sol ? stats.lastPrice : Number.NaN;
  if (!(solPrice > 0)) throw new CoinGeckoShapeError("simple_price: no SOL price for the network fees");
  return {
    pool,
    market: { bars, stats, reference },
    ohlcv,
    reference: price,
    lst,
    whirlpool,
    solPriceUsd: solPrice,
    params: {
      // Fee income at the mainnet pool's own rate (as if the position sat there); our rate prices our own swaps.
      feeRate: whirlpool.feeRate > 0 ? whirlpool.feeRate : pool.feeRate,
      ourFeeRate: options.ourFeeRate ?? DEVNET_POOL.feeRate,
      tickSpacing: options.tickSpacing ?? DEVNET_POOL.tickSpacing,
      activeLiquidity: whirlpool.liquidity,
      networkCostUsd: (options.networkFeeSol ?? MOVE_NETWORK_FEE_SOL) * solPrice,
      horizonHours: options.horizonHours ?? DEFAULT_HORIZON_HOURS,
      decimals,
      pair: `${pool.base.symbol}/${pool.quote.symbol}`,
      ...(options.thresholdMultiple === undefined ? {} : { thresholdMultiple: options.thresholdMultiple }),
    },
  };
}

/** Wraps a score in the envelope of its inputs: oldest fetch time, cached only if every input was. */
export function scored<T>(tool: ScoringTool, inputs: readonly Sourced<unknown>[], data: T): Sourced<T> {
  const first = inputs[0];
  if (first === undefined) throw new RangeError("a score needs at least one input");
  const oldest = inputs.reduce((a, b) => (Date.parse(b.fetchedAt) < Date.parse(a.fetchedAt) ? b : a));
  return {
    source: first.source,
    provider: first.provider,
    tool,
    plan: first.plan,
    fetchedAt: oldest.fetchedAt,
    cached: inputs.every((i) => i.cached),
    data,
  };
}

/** move_economics: the four-row range table. */
export function moveEconomicsOf(ctx: ScoringContext, vault: VaultPosition): Sourced<RangeTable> {
  return scored("move_economics", [ctx.ohlcv, ctx.reference], scoreRanges(vault, ctx.market, ctx.params));
}

/** rebalance_economics: the swap back to the target ratio against not swapping. */
export function rebalanceEconomicsOf(ctx: ScoringContext, vault: RebalanceVault): Sourced<RebalanceEconomics> {
  return scored("rebalance_economics", [ctx.ohlcv, ctx.reference], rebalanceEconomics(vault, ctx.market, ctx.params));
}

/**
 * lst_economics. The idle days default to the expected time until the price leaves the current range (formula 5),
 * capped at the 30 days the yield is measured over. SOL the vault needs back (`needSol`) is not staked.
 */
export function lstEconomicsOf(
  ctx: ScoringContext,
  vault: VaultPosition & { jitoSolHeld: number; needSol: number },
  poolRatio: number | null,
  expectedIdleDays?: number,
): Sourced<LstEconomics> {
  // Only SOL is staked: a JUP vault's idle token A is JUP, and JitoSOL's yield is not its yield.
  if (ctx.pool.base.coinId !== COIN_IDS.sol) {
    throw new RangeError(`lst_economics is for SOL pools: ${ctx.pool.name} holds ${ctx.pool.base.symbol}`);
  }
  const idleDays = expectedIdleDays ?? idleDaysFromRange(ctx, vault);
  const input: LstInput = {
    idleSol: vault.idle.amountA,
    jitoSolHeld: vault.jitoSolHeld,
    needSol: vault.needSol,
    apy: ctx.lst.data.apy,
    marketRatio: ctx.lst.data.last.ratio,
    poolRatio,
    expectedIdleDays: idleDays,
    solPriceUsd: ctx.solPriceUsd,
  };
  return scored("lst_economics", [ctx.lst, ctx.ohlcv, ctx.reference], lstEconomics(input));
}

/**
 * Expected days until the price leaves the current range. With the price already outside, the next move re-centers
 * it, so the idle time is how long a range centered on the price lasts.
 */
export function idleDaysFromRange(ctx: ScoringContext, vault: VaultPosition): number {
  const rows = scoreRanges(vault, ctx.market, ctx.params).rows;
  const hold = rows.find((r) => r.id === "hold");
  const inRange = vault.price > vault.range.lower && vault.price < vault.range.upper;
  const row = inRange ? hold : rows.find((r) => r.id === "price");
  return Math.min(30, (row?.exitHours ?? 0) / 24);
}

/** markout: realized LVR on recent mainnet trades next to the expected LVR. */
export function markoutOf(
  ctx: ScoringContext,
  trades: Sourced<{ trades: MarkoutInput["trades"] }>,
  ours: MarkoutInput["ours"],
  candles?: Sourced<PoolOhlcv>,
): Sourced<Markout> {
  const input: MarkoutInput = {
    trades: trades.data.trades,
    sourceFeeRate: ctx.params.feeRate,
    activeLiquidity: ctx.params.activeLiquidity,
    hourlyVol: ctx.market.stats.hourlyVol,
    ...(ours === undefined ? {} : { ours }),
    ...(candles === undefined ? {} : { candles: candles.data.candles, candleSeconds: candleSeconds(candles.data) }),
  };
  return scored("markout", candles ? [trades, ctx.ohlcv, candles] : [trades, ctx.ohlcv], markout(input));
}

function candleSeconds(o: PoolOhlcv): number {
  const unit = { day: 86_400, hour: 3_600, minute: 60, second: 1 }[o.timeframe];
  return unit * o.aggregate;
}
