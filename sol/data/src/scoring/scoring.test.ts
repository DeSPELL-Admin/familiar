import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ORCA_SOL_USDC } from "../pools.ts";
import { type RpcFetch, rpcBody } from "../solana-rpc.ts";
import { recording, routeFor, testClient } from "../test-helpers.ts";
import { getPoolTrades, type PoolTrade } from "../trades.ts";
import { getWhirlpoolState, readWhirlpool, WHIRLPOOL_PROGRAM_ID } from "../whirlpool.ts";
import {
  idleDaysFromRange,
  loadScoringContext,
  lstEconomicsOf,
  markoutOf,
  moveEconomicsOf,
  rebalanceEconomicsOf,
} from "./context.ts";
import { backtestRange, type FlowBar, hourlyVolatility, marketStats, overlap } from "./flow.ts";
import { lstEconomics } from "./lst-economics.ts";
import { markout } from "./markout.ts";
import {
  centeredRange,
  expectedExitHours,
  expectedLvr,
  liquidityForAmounts,
  moveThreshold,
  positionAmounts,
  priceToTick,
  rebalanceSwap,
  slippageUsd,
  tickToPrice,
  valuePerLiquidity,
  widthInTicks,
} from "./math.ts";
import { type Market, type ScoringParams, scoreRanges, type VaultPosition } from "./ranges.ts";
import { rebalanceEconomics } from "./rebalance.ts";

const close = (actual: number, expected: number, rel = 1e-9) =>
  assert.ok(
    Math.abs(actual - expected) <= rel * Math.max(1, Math.abs(expected)),
    `${actual} is not ${expected} (within ${rel})`,
  );

/** Hourly bars at a constant price: every hour 1,000 USD of volume. */
function flatBars(hours: number, price = 100, volume = 1_000): FlowBar[] {
  return Array.from({ length: hours }, (_, i) => ({
    t: 1_700_000_000 + i * 3_600,
    seconds: 3_600,
    low: price,
    high: price,
    close: price,
    volumeUsd: volume,
  }));
}

const PARAMS: ScoringParams = {
  feeRate: 0.0004,
  tickSpacing: 64,
  ourFeeRate: 0.002,
  activeLiquidity: 1_000_000,
  networkCostUsd: 0.001,
  horizonHours: 24,
};

describe("math (ported from the ETH scorer)", () => {
  it("ticks and prices round-trip with SOL 9 / USDC 6 decimals", () => {
    close(tickToPrice(0), 1_000);
    close(tickToPrice(priceToTick(59.75)), 59.75);
    // The mainnet pool's tick at the recorded slot sits next to its price (60.13).
    close(tickToPrice(-28114), 60.1292, 1e-5);
  });

  it("liquidity from amounts inverts the amounts of a liquidity", () => {
    const a = positionAmounts(1234, 60, 55, 65);
    close(liquidityForAmounts(a, 60, 55, 65), 1234);
    close(a.amountA * 60 + a.amountB, 1234 * valuePerLiquidity(60, 55, 65));
    // Below the range only SOL counts, above only USDC.
    close(liquidityForAmounts({ amountA: 1, amountB: 0 }, 50, 55, 65), 1 / (1 / Math.sqrt(55) - 1 / Math.sqrt(65)));
    assert.equal(liquidityForAmounts({ amountA: 1, amountB: 0 }, 60, 55, 65), 0);
  });

  it("the rebalancing swap keeps the value and lands on the range's mix", () => {
    const holdings = { amountA: 10, amountB: 100 };
    const swap = rebalanceSwap(holdings, 60, 55, 65);
    assert.equal(swap.sellA, true);
    const after = { amountA: holdings.amountA - swap.amountIn, amountB: holdings.amountB + swap.amountUsd };
    close(after.amountA * 60 + after.amountB, 700);
    const L = liquidityForAmounts(after, 60, 55, 65);
    close(L * valuePerLiquidity(60, 55, 65), 700);
  });

  it("slippage is zero without a swap and grows with size against thin liquidity", () => {
    assert.equal(slippageUsd({ amountUsd: 0, amountIn: 0, sellA: true }, 60, 1e6), 0);
    const small = slippageUsd({ amountUsd: 60, amountIn: 1, sellA: true }, 60, 1e4);
    const big = slippageUsd({ amountUsd: 600, amountIn: 10, sellA: true }, 60, 1e4);
    assert.ok(small > 0 && big > 10 * small);
  });

  it("exit time, threshold and centred ranges", () => {
    close(expectedExitHours(0.95, 1.05, 0.01), (-Math.log(0.95) * Math.log(1.05)) / 1e-4);
    assert.equal(expectedExitHours(1.01, 1.05, 0.01), 0);
    assert.equal(moveThreshold(0.18, 1021.8), 1.0218);
    assert.equal(moveThreshold(0.9, 1021.8), 1.8);
    const r = centeredRange(-28114.4, 896, 64);
    assert.equal(r.tickUpper - r.tickLower, 896);
    assert.ok(r.tickLower % 64 === 0);
    assert.equal(widthInTicks(tickToPrice(-28160), tickToPrice(-27264), 64), 896);
  });
});

describe("flow backtest", () => {
  it("spreads a candle evenly over its span", () => {
    const bar = { t: 0, seconds: 900, low: 10, high: 20, close: 15, volumeUsd: 100 };
    assert.equal(overlap(bar, 15, 30), 0.5);
    assert.equal(overlap(bar, 0, 30), 1);
    assert.equal(overlap(bar, 21, 30), 0);
    assert.equal(overlap({ ...bar, low: 12, high: 12, close: 12 }, 11, 13), 1);
  });

  it("a flat price stays in a centred range: all the volume counts", () => {
    const bars = flatBars(24 * 10);
    const stats = marketStats(bars);
    const bt = backtestRange(bars, 0.95, 1.05, 24, stats);
    assert.equal(bt.method, "rolling-backtest");
    assert.equal(bt.samples, 24 * 10 - 1 - 24 + 1);
    assert.equal(bt.timeInRange, 1);
    assert.equal(bt.volumeInRangeUsd, 24_000);
    // A range wholly above the price earns nothing.
    assert.equal(backtestRange(bars, 1.01, 1.05, 24, stats).volumeInRangeUsd, 0);
  });

  it("volume in a move counts only inside the range", () => {
    // Price 100 for a day, then 110 for a day (out of a ±5% range placed at 100), repeated.
    const bars = flatBars(24 * 6).map((b, i) => {
      const p = Math.floor(i / 24) % 2 === 0 ? 100 : 110;
      return { ...b, low: p, high: p, close: p };
    });
    const stats = marketStats(bars);
    const bt = backtestRange(bars, 0.95, 1.05, 24, stats, { minSamples: 1 });
    // From any start the next 24 hours straddle one switch: the hours before it are in range, the rest are not.
    assert.ok(bt.timeInRange > 0.4 && bt.timeInRange < 0.6, `${bt.timeInRange}`);
    close(bt.volumeInRangeUsd, bt.timeInRange * 24_000);
  });

  it("takes candles only: a bar with no length (a trade) is refused", () => {
    const bars = flatBars(48);
    const trade = { ...bars[0], seconds: 0 } as FlowBar;
    assert.throws(() => marketStats([trade, ...bars]), /candles/);
    assert.throws(() => backtestRange([...bars, trade], 0.95, 1.05, 24, marketStats(bars)), /candles/);
  });

  it("volatility scales each return by its own gap, so missing candles do not count a long move as one bar", () => {
    // A random walk of +-1% an hour (fixed seed), then every other candle dropped: all gaps are 2 hours.
    let seed = 7;
    let logP = Math.log(100);
    const hourly = flatBars(2_000).map((b) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      logP += (seed >> 16) % 2 === 0 ? 0.01 : -0.01;
      const p = Math.exp(logP);
      return { ...b, low: p, high: p, close: p };
    });
    const full = hourlyVolatility(hourly);
    const gappy = hourlyVolatility(hourly.filter((_, i) => i % 2 === 0));
    assert.ok(Math.abs(full - 0.01) < 0.0005, `${full}`);
    // Counting each 2-hour move as one hour would give about 1.41%; per root hour it stays about 1%.
    assert.ok(Math.abs(gappy - 0.01) < 0.001, `${gappy}`);
  });

  it("falls back to the exit-time approximation on a short history", () => {
    const bars = flatBars(30).map((b, i) => ({ ...b, close: 100 * (1 + 0.01 * Math.sin(i)) }));
    const stats = marketStats(bars);
    const bt = backtestRange(bars, 0.95, 1.05, 24, stats);
    assert.equal(bt.method, "exit-time-approx");
    close(bt.timeInRange, Math.min(1, expectedExitHours(0.95, 1.05, stats.hourlyVol) / 24));
  });
});

describe("move_economics", () => {
  const bars = flatBars(24 * 10, 60, 2_000_000);
  const market: Market = { bars, stats: { ...marketStats(bars), hourlyVol: 0.01, twap1h: 61 }, reference: 59.5 };
  const vault: VaultPosition = {
    price: 60,
    range: { lower: tickToPrice(-28480), upper: tickToPrice(-27584) },
    lp: positionAmounts(1000, 60, tickToPrice(-28480), tickToPrice(-27584)),
    idle: { amountA: 0, amountB: 0 },
  };

  it("hold: fees = volume in range x the mainnet pool's fee x our share, LVR = sigma^2/4 L sqrt(P) H, no cost", () => {
    const t = scoreRanges(vault, market, PARAMS);
    const hold = t.rows[0];
    assert.ok(hold !== undefined && hold.id === "hold");
    close(hold.liquidity, 1000);
    close(hold.poolShare, 1000 / 1_001_000);
    close(hold.feeUsd, 24 * 2_000_000 * 0.0004 * (1000 / 1_001_000));
    close(hold.feeUsdAtOurRate, hold.feeUsd * 5);
    close(hold.lvrUsd, expectedLvr(1000, 60, 0.01, 1, 24));
    close(hold.lvrUsd, (0.0001 / 4) * 1000 * Math.sqrt(60) * 24);
    assert.equal(hold.costUsd, 0);
    assert.equal(hold.passes, false);
  });

  it("four rows at the vault's width; a move pays fee, slippage and network, and must clear max(2 x cost, 0.1% V)", () => {
    const t = scoreRanges(vault, market, PARAMS);
    assert.deepEqual(
      t.rows.map((r) => r.label),
      ["Hold", "Center on 1h TWAP", "Center on price", "Center on reference"],
    );
    for (const r of t.rows) assert.equal(r.tickUpper - r.tickLower, t.widthTicks);
    const twap = t.rows.find((r) => r.id === "twap");
    assert.ok(twap !== undefined);
    close(twap.costUsd, twap.swapFeeUsd + twap.slippageUsd + 0.001);
    // The swap runs in our own pool and pays our 0.20%; fee income is at the mainnet pool's 0.04%.
    close(twap.swapFeeUsd, twap.swapUsd * 0.002);
    close(twap.thresholdUsd, Math.max(2 * twap.costUsd, 0.001 * t.vaultValueUsd));
    assert.equal(twap.passes, twap.gainOverHoldUsd > twap.thresholdUsd);
    // On a flat price every range holds it the whole time, so no move beats holding by enough: pick hold.
    assert.equal(t.pick, "hold");
    assert.equal(t.estimate, true);
  });

  it("a tie between centers that snap to the same ticks goes to the vault's own price", () => {
    // The vault's range sits wholly above the price: holding earns nothing, so every re-centering passes.
    const stale: VaultPosition = {
      ...vault,
      range: { lower: tickToPrice(-27200), upper: tickToPrice(-26304) },
      lp: { amountA: 16, amountB: 0 },
    };
    const t = scoreRanges(stale, { ...market, stats: { ...market.stats, twap1h: 60 }, reference: 60 }, PARAMS);
    assert.ok(t.rows.filter((r) => r.id !== "hold").every((r) => r.passes));
    assert.equal(t.pick, "price");
  });

  it("leaves the reference row out when there is no reference", () => {
    const t = scoreRanges(vault, { ...market, reference: null }, PARAMS);
    assert.deepEqual(
      t.rows.map((r) => r.id),
      ["hold", "twap", "price"],
    );
  });
});

describe("rebalance_economics", () => {
  const bars = flatBars(24 * 10, 60, 2_000_000);
  const market: Market = { bars, stats: { ...marketStats(bars), hourlyVol: 0.01 }, reference: 60 };
  const lower = 55;
  const upper = 65;
  const lp = positionAmounts(1000, 60, lower, upper);

  it("on target: no swap", () => {
    const value = lp.amountA * 60 + lp.amountB;
    const r = rebalanceEconomics(
      {
        price: 60,
        range: { lower, upper },
        lp,
        idle: { amountA: 0, amountB: 0 },
        stakedSol: 0,
        targetSolShare: (lp.amountA * 60) / value,
      },
      market,
      PARAMS,
    );
    close(r.swapUsd, 0);
    assert.equal(r.worthIt, false);
    assert.equal(r.costUsd, 0);
  });

  it("too much idle SOL: sells the excess, and the gain is the LP income of the idle tokens put to work", () => {
    const r = rebalanceEconomics(
      { price: 60, range: { lower, upper }, lp, idle: { amountA: 2, amountB: 0 }, stakedSol: 0, targetSolShare: 0.5 },
      market,
      PARAMS,
    );
    assert.equal(r.side, "sell_sol");
    assert.ok(r.swapUsd > 0 && r.swapUsd <= 120);
    assert.ok(r.addedLiquidity > 0);
    assert.ok(r.gainUsd > 0);
    assert.equal(r.worthIt, r.gainUsd > 2 * r.costUsd);
    close(
      r.costUsd,
      r.swapUsd * 0.002 + slippageUsd({ amountUsd: r.swapUsd, amountIn: r.swapUsd / 60, sellA: true }, 60, 1e6) + 0.001,
    );
  });

  it("cannot sell what is not idle: the swap stops at the idle balance", () => {
    const r = rebalanceEconomics(
      {
        price: 60,
        range: { lower, upper },
        lp,
        idle: { amountA: 0.1, amountB: 0 },
        stakedSol: 20,
        targetSolShare: 0.5,
      },
      market,
      PARAMS,
    );
    close(r.swapUsd, 6);
    assert.equal(r.limitedByIdle, true);
  });
});

describe("lst_economics", () => {
  it("stakes only what the LP does not need back now", () => {
    const base = {
      idleSol: 1,
      jitoSolHeld: 0,
      apy: 0.037,
      marketRatio: 1.31,
      poolRatio: 1.31,
      expectedIdleDays: 30,
      solPriceUsd: 60,
    };
    const all = lstEconomics({ ...base, needSol: 1 });
    assert.equal(all.stakeableSol, 0);
    assert.equal(all.yieldSol, 0);
    assert.equal(all.worthIt, false);
    const part = lstEconomics({ ...base, needSol: 0.25 });
    assert.equal(part.stakeableSol, 0.75);
    close(part.unstakeCostSol, 0.75 * 0.001);
  });

  it("break-even = unstake cost / (ln(1 + APY) / 365): 3.7% a year is about ten days", () => {
    const l = lstEconomics({
      idleSol: 0.5706,
      jitoSolHeld: 0,
      needSol: 0,
      apy: 0.037,
      marketRatio: 1.3108,
      poolRatio: null,
      expectedIdleDays: 7,
      solPriceUsd: 60,
    });
    close(l.breakevenDays, 0.001 / (Math.log1p(0.037) / 365));
    assert.ok(l.breakevenDays > 10 && l.breakevenDays < 10.1);
    assert.equal(l.worthIt, false);
    assert.equal(l.depegKnown, false);
  });

  it("stakes when the SOL sits past break-even; a depeg is a loss", () => {
    const base = {
      idleSol: 1,
      jitoSolHeld: 0,
      needSol: 0,
      apy: 0.037,
      marketRatio: 1.31,
      poolRatio: 1.31,
      expectedIdleDays: 30,
      solPriceUsd: 60,
    };
    const ok = lstEconomics(base);
    close(ok.yieldSol, Math.expm1((Math.log1p(0.037) / 365) * 30));
    close(ok.scoreSol, ok.yieldSol - 0.001);
    assert.equal(ok.worthIt, true);
    const depegged = lstEconomics({ ...base, marketRatio: 1.31 * 0.995 });
    close(depegged.depeg ?? 0, 0.005);
    close(depegged.depegLossSol, 0.005);
    assert.equal(depegged.worthIt, false);
  });
});

describe("markout (realized LVR estimate)", () => {
  const trade = (atSec: number, kind: "buy" | "sell", base: number, price: number): PoolTrade => ({
    id: `${atSec}`,
    txHash: "",
    blockNumber: 0,
    at: new Date(atSec * 1000).toISOString(),
    atSec,
    kind,
    baseAmount: base,
    quoteAmount: base * price,
    price,
    volumeUsd: base * price,
    trader: "",
  });

  it("an informed buy: the LPs sold 1 SOL at 100 and it is 101 five minutes on", () => {
    const m = markout({
      trades: [trade(0, "buy", 1, 100), trade(300, "sell", 0.001, 101)],
      sourceFeeRate: 0,
      activeLiquidity: 1000,
      ours: { liquidity: 1000, lower: 90, upper: 110 },
      hourlyVol: 0.01,
    });
    assert.equal(m.marked, 1);
    assert.equal(m.tooRecent, 1);
    close(m.pool.realizedLvrUsd, 1);
    close(m.ours?.realizedLvrUsd ?? 0, 0.5);
    assert.equal(m.ours?.tradesInRange, 1);
    assert.equal(m.estimate, true);
  });

  it("takes the pool fee out of the trade price, and marks a sell the other way", () => {
    const f = 0.0004;
    const m = markout({
      trades: [trade(0, "sell", 2, 100), trade(400, "buy", 0.001, 99)],
      sourceFeeRate: f,
      activeLiquidity: 1000,
      hourlyVol: 0.01,
    });
    close(m.pool.realizedLvrUsd, 2 * (1 - f) * (100 / (1 - f) - 100), 1e-9);
    assert.equal(m.ours, null);
  });

  it("one-minute candles carry the price past the last trade", () => {
    const m = markout({
      trades: [trade(0, "buy", 1, 100)],
      candles: [{ t: 240, open: 100, high: 102, low: 100, close: 102, volumeUsd: 0 }],
      candleSeconds: 60,
      sourceFeeRate: 0,
      activeLiquidity: 1000,
      hourlyVol: 0.01,
    });
    assert.equal(m.marked, 1);
    close(m.pool.realizedLvrUsd, 2);
  });
});

describe("whirlpool account (mainnet RPC, recorded)", () => {
  const rec = recording("whirlpool-czfq3.json");

  it("reads tick spacing, fee, liquidity, price and mints", () => {
    const w = readWhirlpool(rec.body, "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", rec.recordedAt);
    assert.equal(w.tickSpacing, 4);
    assert.equal(w.feeRate, 0.0004);
    assert.equal(w.liquidityRaw, "308410988027776");
    close(w.liquidity, 308410988027776 / 10 ** 7.5);
    assert.equal(w.tickCurrent, -28114);
    close(w.price, 60.1312, 1e-5);
    assert.equal(w.mintA, "So11111111111111111111111111111111111111112");
    assert.equal(w.mintB, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    assert.equal(w.slot, 478967869);
  });

  it("refuses a pool whose token A/B are the other way round", async () => {
    const rpcFetch: RpcFetch = async () => ({ status: 200, text: async () => JSON.stringify(rec.body) });
    const flipped = {
      ...ORCA_SOL_USDC,
      base: { ...ORCA_SOL_USDC.quote, coinId: "usd-coin" },
      quote: ORCA_SOL_USDC.base,
    };
    await assert.rejects(getWhirlpoolState({ pool: flipped, fetch: rpcFetch }), /expected/);
    const ok = await getWhirlpoolState({ pool: ORCA_SOL_USDC, fetch: rpcFetch });
    assert.equal(ok.tickSpacing, 4);
  });

  it("refuses an account another program owns", () => {
    const body = structuredClone(rec.body) as { result: { value: { owner: string } } };
    body.result.value.owner = "11111111111111111111111111111111";
    assert.throws(() => readWhirlpool(body, "x", rec.recordedAt), /not a Whirlpool/);
    assert.equal((rec.body as { result: { value: { owner: string } } }).result.value.owner, WHIRLPOOL_PROGRAM_ID);
  });
});

describe("scoring on recorded mainnet data (numbers reproduce)", () => {
  const recs = ["pool-ohlcv-15m.json", "simple-price.json", "jitosol-sol-30d.json", "pool-trades.json"].map((f) =>
    recording(f),
  );
  const wp = recording("whirlpool-czfq3.json");
  const posts: string[] = [];
  const rpcFetch: RpcFetch = async (_url, init) => {
    posts.push(init.body);
    return { status: 200, text: async () => JSON.stringify(wp.body) };
  };
  const vault: VaultPosition = {
    price: 59.75,
    range: { lower: 56.5, upper: 63.5 },
    lp: { amountA: 8, amountB: 480 },
    idle: { amountA: 0.5, amountB: 0 },
  };

  async function context() {
    const t = testClient(
      recs.map((r) => routeFor(r)),
      "2026-12-08T10:39:40.000Z",
    );
    return { t, ctx: await loadScoringContext(t.client, { days: 10, rpcFetch }) };
  }

  it("loads 10 days of 15-minute candles, the reference, the JitoSOL ratio and the pool's liquidity", async () => {
    const { ctx } = await context();
    assert.equal(ctx.ohlcv.data.candles.length, 961);
    assert.equal(ctx.ohlcv.data.coverage.complete, true);
    close(ctx.market.stats.hourlyVol, 0.011454405744690102);
    close(ctx.market.stats.volumePerHourUsd, 4828851.959914683);
    close(ctx.market.stats.twap1h, 59.980658055948254);
    close(ctx.params.activeLiquidity, 9752811.775906935);
    assert.equal(ctx.params.feeRate, 0.0004);
    assert.equal(ctx.params.ourFeeRate, 0.002);
    assert.equal(ctx.params.tickSpacing, 64);
    assert.equal(posts[0], rpcBody("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"));
  });

  it("move_economics: the four-row table", async () => {
    const { ctx } = await context();
    const out = moveEconomicsOf(ctx, vault);
    assert.equal(out.tool, "move_economics");
    assert.equal(out.source, "mainnet-data");
    assert.equal(out.fetchedAt, "2026-12-08T10:39:40.000Z");
    const t = out.data;
    close(t.vaultValueUsd, 987.875);
    assert.equal(t.widthTicks, 1152);
    const [hold, twap, price, reference] = t.rows;
    assert.ok(hold && twap && price && reference);
    close(hold.timeInRange, 0.8459638374560141);
    close(hold.feeUsd, 7.593587697287873);
    close(hold.lvrUsd, 10.619152438991662);
    close(hold.scoreUsd, -3.025564741703789);
    assert.equal(hold.backtest.samples, 217);
    assert.equal(twap.tickLower, -28736);
    assert.equal(twap.tickUpper, -27584);
    close(twap.feeUsd, 8.014447376257863);
    close(twap.lvrUsd, 11.207160200279812);
    close(twap.costUsd, 0.031510682694072666);
    // Only the LP's tokens move: the swap squares 8 SOL + 480 USDC to the new range.
    close(twap.swapUsd, 15.155775203203689);
    close(twap.gainOverHoldUsd, -0.19865876501223312);
    close(twap.thresholdUsd, 0.987875);
    // At the pool's own 0.04% the LVR outweighs the fees, so re-centering gains nothing over holding.
    assert.equal(twap.passes, false);
    // All three centers snap to the same ticks at spacing 64.
    assert.equal(price.tickLower, twap.tickLower);
    assert.equal(reference.tickLower, twap.tickLower);
    assert.equal(t.pick, "hold");
    assert.match(t.note, /^Fees as if this position sat in Orca's main SOL\/USDC pool \(0\.04%\) · Mainnet data$/);
    close(hold.feeUsdAtOurRate, hold.feeUsd * 5);
  });

  it("rebalance_economics and lst_economics", async () => {
    const { ctx } = await context();
    const rb = rebalanceEconomicsOf(ctx, { ...vault, stakedSol: 0, targetSolShare: 0.5 });
    assert.equal(rb.tool, "rebalance_economics");
    assert.equal(rb.data.side, "sell_sol");
    close(rb.data.swapUsd, 13.9375);
    close(rb.data.gainUsd, -0.09575742700198919);
    close(rb.data.costUsd, 0.029073667061761264);
    assert.equal(rb.data.worthIt, false);
    const lst = lstEconomicsOf(ctx, { ...vault, jitoSolHeld: 0, needSol: 0 }, 1.3135);
    assert.equal(lst.tool, "lst_economics");
    close(lst.data.apy, 0.036980719699324094);
    close(lst.data.breakevenDays, 10.05140351313785);
    close(lst.data.expectedIdleDays, 1.0811491640906408);
    close(lst.data.depeg ?? 0, 0.002006877945067726);
    assert.equal(lst.data.worthIt, false);
    assert.deepEqual(
      [rb.fetchedAt, lst.fetchedAt],
      [ctx.ohlcv.fetchedAt, ctx.ohlcv.fetchedAt].map((f) =>
        Date.parse(ctx.reference.fetchedAt) < Date.parse(f) ? ctx.reference.fetchedAt : f,
      ),
    );
  });

  it("idle days: time to leave the range, or with the price already outside, how long a re-centered range lasts", async () => {
    const { ctx } = await context();
    const inside = idleDaysFromRange(ctx, vault);
    close(inside, 1.0811491640906408);
    const below = idleDaysFromRange(ctx, {
      ...vault,
      range: { lower: 62, upper: 68 },
      lp: { amountA: 16, amountB: 0 },
    });
    assert.ok(below > 0, `${below}`);
  });

  it("markout on the recorded 300 trades", async () => {
    const { t, ctx } = await context();
    const trades = await getPoolTrades(t.client);
    const m = markoutOf(ctx, trades, { liquidity: 3000, lower: 56.5, upper: 63.5 });
    assert.equal(m.tool, "markout");
    assert.equal(m.data.marked, 180);
    assert.equal(m.data.tooRecent, 120);
    close(m.data.pool.realizedLvrUsd, 38.16623510951066);
    close(m.data.pool.expectedLvrUsd, 371.8479652170986);
    close(m.data.ours?.realizedLvrUsd ?? 0, 0.011736461091971798);
  });
});
