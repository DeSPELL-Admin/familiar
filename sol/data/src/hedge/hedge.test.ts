import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getDerivatives } from "../derivatives.ts";
import { getPoolOhlcv } from "../ohlcv.ts";
import { barsFromCandles, type FlowBar } from "../scoring/flow.ts";
import { liquidityForAmounts, positionAmounts } from "../scoring/math.ts";
import { recording, routeFor, testClient } from "../test-helpers.ts";
import { backtestHedge, lastHours, maxDrawdown, windowSwing } from "./backtest.ts";
import { type HedgeContext, type HedgeVault, hedgePaperOf, hedgeScoreOf, hedgeVsBaseline } from "./paper.ts";
import { FUNDING_AGAINST_DAILY_LIMIT, type HedgeState, manualHedge, sizeHedge } from "./sizing.ts";

const close = (actual: number, expected: number, tol = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${actual} is not ${expected} (within ${tol})`);

/** 10 SOL in the LP, target 50%, Tier 2 (cap 50%), inside the range, short already at target. */
const BASE: HedgeState = {
  deltaSol: 10,
  shortSol: 5,
  targetRatio: 0.5,
  on: true,
  tier: 2,
  price: 60,
  range: { lower: 50, upper: 70 },
  fundingHourly: 0.0000125,
  justMoved: false,
  riskSignal: false,
};

describe("hedge sizing (triggers)", () => {
  it("holds a short that is at its target", () => {
    const s = sizeHedge(BASE);
    assert.equal(s.resize, false);
    assert.equal(s.trigger, null);
    assert.equal(s.nextShortSol, 5);
    assert.equal(s.paper, true);
  });

  it("① right after a move it resets to the target", () => {
    const s = sizeHedge({ ...BASE, shortSol: 0, justMoved: true });
    assert.deepEqual([s.trigger, s.nextShortSol], ["after-move", 5]);
  });

  it("② more than 10% off the target resizes; 10% or less does not", () => {
    assert.deepEqual(
      [sizeHedge({ ...BASE, deltaSol: 12 }).trigger, sizeHedge({ ...BASE, deltaSol: 12 }).nextShortSol],
      ["drift", 6],
    );
    assert.equal(sizeHedge({ ...BASE, deltaSol: 10.5 }).resize, false);
  });

  it("a target above the Tier cap stops at the cap", () => {
    const s = sizeHedge({ ...BASE, shortSol: 0, targetRatio: 0.9, justMoved: true });
    assert.equal(s.capSol, 5);
    assert.equal(s.targetSol, 5);
    assert.equal(s.nextShortSol, 5);
    assert.equal(s.needsSignature, false);
  });

  it("③ price below the range hedges to the cap, above the range closes", () => {
    const below = sizeHedge({ ...BASE, targetRatio: 0.25, shortSol: 2.5, price: 45 });
    assert.deepEqual([below.trigger, below.nextShortSol, below.outOfRange], ["out-of-range", 5, "below"]);
    const above = sizeHedge({ ...BASE, deltaSol: 0, price: 75 });
    assert.deepEqual([above.trigger, above.nextShortSol, above.outOfRange], ["out-of-range", 0, "above"]);
  });

  it("④ funding against the short over 0.05% a day halves the hedge", () => {
    const hourly = -(FUNDING_AGAINST_DAILY_LIMIT * 1.2) / 24;
    const s = sizeHedge({ ...BASE, fundingHourly: hourly });
    assert.deepEqual([s.trigger, s.nextShortSol], ["funding", 2.5]);
    close(s.fundingAgainstDaily, FUNDING_AGAINST_DAILY_LIMIT * 1.2);
    // At the limit it is not over it.
    assert.equal(sizeHedge({ ...BASE, fundingHourly: -FUNDING_AGAINST_DAILY_LIMIT / 24 }).resize, false);
  });

  it("⑤ a risk signal hedges to the Tier cap and never above it", () => {
    // Tier 1: the short is already at the 25% cap, so the signal does not add to it.
    const s = sizeHedge({ ...BASE, targetRatio: 0.25, shortSol: 2.5, tier: 1, riskSignal: true });
    assert.deepEqual([s.resize, s.nextShortSol, s.capSol], [false, 2.5, 2.5]);
    const t2 = sizeHedge({ ...BASE, targetRatio: 0.25, shortSol: 2.5, riskSignal: true });
    assert.deepEqual([t2.trigger, t2.nextShortSol], ["risk-signal", 5]);
  });

  it("turning the hedge off unwinds it; Tier 0 hedges nothing", () => {
    assert.deepEqual(
      [sizeHedge({ ...BASE, on: false }).trigger, sizeHedge({ ...BASE, on: false }).nextShortSol],
      ["unwind", 0],
    );
    assert.equal(sizeHedge({ ...BASE, tier: 0, shortSol: 0, justMoved: true }).nextShortSol, 0);
  });

  it("Hedge now above the cap needs the owner's signature; shrinking never does", () => {
    assert.equal(manualHedge(BASE, 7).needsSignature, true);
    assert.equal(manualHedge(BASE, 5).needsSignature, false);
    assert.equal(manualHedge({ ...BASE, shortSol: 8 }, 6).needsSignature, false);
  });

  it("a signed Hedge now stays until the owner clears it; off and above the range still close it", () => {
    const signed = { ...BASE, shortSol: 8, manualSol: 8 };
    assert.equal(sizeHedge(signed).resize, false);
    assert.equal(sizeHedge({ ...signed, price: 45 }).resize, false);
    assert.equal(sizeHedge({ ...signed, justMoved: true }).resize, false);
    assert.deepEqual(
      [sizeHedge({ ...signed, on: false }).trigger, sizeHedge({ ...signed, on: false }).nextShortSol],
      ["unwind", 0],
    );
    assert.equal(sizeHedge({ ...signed, deltaSol: 0, price: 75 }).nextShortSol, 0);
    // Cleared: back to the automatic size.
    assert.deepEqual(
      [sizeHedge({ ...signed, manualSol: null }).trigger, sizeHedge({ ...signed, manualSol: null }).nextShortSol],
      ["drift", 5],
    );
  });

  it("④ has a band: a halved short stays half until funding falls below half the limit", () => {
    const perDay = (x: number) => -x / 24;
    const halved = { ...BASE, shortSol: 2.5 };
    // Just under the limit: stays at half (no flip back to 5).
    assert.equal(sizeHedge({ ...halved, fundingHourly: perDay(FUNDING_AGAINST_DAILY_LIMIT * 0.98) }).resize, false);
    // Below half the limit: back to the target.
    const back = sizeHedge({ ...halved, fundingHourly: perDay(FUNDING_AGAINST_DAILY_LIMIT * 0.4) });
    assert.deepEqual([back.trigger, back.nextShortSol], ["drift", 5]);
    // A full short with funding between half and the limit is not halved.
    assert.equal(sizeHedge({ ...BASE, fundingHourly: perDay(FUNDING_AGAINST_DAILY_LIMIT * 0.8) }).resize, false);
  });
});

describe("hedge paper P&L", () => {
  /** Hourly bars on a straight line from `from` to `to`. */
  function line(from: number, to: number, hours: number): FlowBar[] {
    return Array.from({ length: hours + 1 }, (_, i) => {
      const p = from + ((to - from) * i) / hours;
      return { t: 1_700_000_000 + i * 3_600, seconds: 3_600, low: p, high: p, close: p, volumeUsd: 0 };
    });
  }

  it("swing and drawdown helpers", () => {
    close(maxDrawdown([1, 1.2, 0.9, 1.1, 0.8]), 0.4);
    assert.equal(windowSwing([1, 1, 1]), 0);
    // A steady trend is swing too: four steps of 0.1.
    close(windowSwing([1, 0.9, 0.8, 0.7, 0.6]), 0.2);
  });

  it("the last 24 h holds 24 h of close-to-close changes", () => {
    const bars = line(60, 60, 48);
    const day = lastHours(bars, 24);
    assert.equal(day.length, 25);
    assert.equal((day.at(-1)?.t ?? 0) - (day[0]?.t ?? 0), 24 * 3_600);
  });

  it("in a fall the short cuts the drawdown, and the values add up", () => {
    const r = backtestHedge({
      bars: line(60, 54, 24),
      position: { price: 60, range: { lower: 50, upper: 70 }, valueUsd: 1_000 },
      targetRatio: 0.5,
      tier: 2,
      fundingHourly: 0,
      tradeCost: 0,
    });
    assert.ok(r.maxDrawdownHedged < r.maxDrawdownUnhedged);
    assert.ok(r.swingHedged < r.swingUnhedged);
    assert.ok(r.shortPnl > 0);
    close(r.endHedged - r.endUnhedged, r.shortPnl - r.funding - r.cost);
    close(r.score, r.swingReduced + r.drawdownReduced - r.funding - r.cost);
    // The hedge is already running: no opening trade, the first resize is drift as delta grows in the fall.
    assert.ok(r.resizes.every((x) => x.trigger === "drift"));
  });

  it("funding the short pays and the resize cost count against the score", () => {
    const args = {
      bars: line(60, 60, 24),
      position: { price: 60, range: { lower: 50, upper: 70 }, valueUsd: 1_000 },
      targetRatio: 0.5,
      tier: 2 as const,
    };
    const flat = backtestHedge({ ...args, fundingHourly: -0.00001, tradeCost: 0.001 });
    // Flat price: nothing to reduce and nothing to resize, so the score is minus funding.
    close(flat.swingReduced, 0);
    close(flat.score, -flat.funding - flat.cost);
    assert.ok(flat.funding > 0);
    assert.equal(flat.cost, 0);
    // A fall makes delta grow, so the short is resized and the cost is charged.
    const fall = backtestHedge({ ...args, bars: line(60, 54, 24), fundingHourly: 0, tradeCost: 0.001 });
    assert.ok(fall.cost > 0);
    assert.equal(flat.beatBaseline, false);
    assert.equal(hedgeVsBaseline(flat).beat, false);
  });
});

describe("hedge on recorded CoinGecko data", async () => {
  const ohlcvRec = recording("pool-ohlcv-15m.json");
  const derivRec = recording("derivatives-sol.json");

  async function inputs(derivativesBody: unknown = derivRec.body) {
    const t = testClient(
      [routeFor(ohlcvRec), { match: (u) => u.pathname.endsWith("/derivatives"), body: derivativesBody }],
      ohlcvRec.recordedAt,
    );
    const ohlcv = await getPoolOhlcv(t.client);
    const derivatives = await getDerivatives(t.client);
    const ctx: HedgeContext = {
      ohlcv,
      market: { bars: barsFromCandles(ohlcv.data.candles, 900), stats: undefined as never, reference: null },
    };
    return { ctx, derivatives };
  }

  /** A vault at the recorded last close: range ±10%, 10 SOL worth of liquidity in the LP. */
  function vaultAt(price: number, hedge: HedgeVault["hedge"], justMoved: boolean): HedgeVault {
    const range = { lower: price * 0.9, upper: price * 1.1 };
    const L = liquidityForAmounts({ amountA: 10, amountB: 1e12 }, price, range.lower, range.upper);
    return {
      price,
      range,
      lp: positionAmounts(L, price, range.lower, range.upper),
      idle: { amountA: 0, amountB: 0 },
      hedge,
      justMoved,
      riskSignal: false,
    };
  }

  it("① after a move: the short is set to the target, tagged Paper", async () => {
    const { ctx, derivatives } = await inputs();
    const price = ctx.market.bars.at(-1)?.close ?? 0;
    const vault = vaultAt(price, { shortSol: 0, targetRatio: 0.5, on: true, tier: 2 }, true);
    const r = hedgePaperOf(ctx, derivatives, vault);
    assert.equal(r.source, "paper");
    assert.equal(r.tool, "hedge_paper");
    assert.equal(r.provider, "coingecko");
    assert.equal(r.data.trigger, "after-move");
    close(r.data.nextShortSol, 0.5 * vault.lp.amountA);
    // Recorded funding is positive (longs pay shorts): it does not count against the short.
    assert.ok(r.data.fundingAgainstDaily < 0);
    assert.ok(r.data.last24h !== null);
    assert.ok(r.data.swingChange24h < 0, `the hedge should take swing away, got ${r.data.swingChange24h}`);
  });

  it("④ funding against the short: the recording with funding turned to -0.003%/h halves the hedge", async () => {
    const body = (derivRec.body as Array<Record<string, unknown>>).map((t) => ({ ...t, funding_rate: -0.003 }));
    const { ctx, derivatives } = await inputs(body);
    const price = ctx.market.bars.at(-1)?.close ?? 0;
    const delta = vaultAt(price, { shortSol: 0, targetRatio: 0.5, on: true, tier: 2 }, false).lp.amountA;
    const vault = vaultAt(price, { shortSol: 0.5 * delta, targetRatio: 0.5, on: true, tier: 2 }, false);
    const r = hedgePaperOf(ctx, derivatives, vault);
    close(r.data.fundingAgainstDaily, 0.00072, 1e-12);
    assert.equal(r.data.trigger, "funding");
    close(r.data.nextShortSol, 0.25 * delta);
  });

  it("scores the whole recorded path (about 10.4 days) against the unhedged LP", async () => {
    const { ctx, derivatives } = await inputs();
    const price = ctx.market.bars.at(-1)?.close ?? 0;
    const vault = vaultAt(price, { shortSol: 0, targetRatio: 0.5, on: true, tier: 2 }, false);
    const r = hedgeScoreOf(ctx, derivatives, vault, 24 * 11);
    assert.equal(r.source, "paper");
    assert.equal(r.tool, "hedge_score");
    const s = r.data;
    assert.ok(s !== null);
    assert.equal(s.bars, 1000);
    assert.ok(s.maxDrawdownHedged < s.maxDrawdownUnhedged);
    assert.ok(s.funding < 0, "positive funding pays the short");
    close(s.score, s.swingReduced + s.drawdownReduced - s.funding - s.cost);
    assert.equal(hedgeVsBaseline(s).beat, s.score > 0);
    assert.equal(hedgeScoreOf(ctx, derivatives, { ...vault, hedge: { ...vault.hedge, tier: 0 } }).data, null);
    // Hedge off: nothing ran, so nothing is scored and no swing is claimed.
    const off = { ...vault, hedge: { ...vault.hedge, on: false } };
    assert.equal(hedgeScoreOf(ctx, derivatives, off).data, null);
    assert.equal(hedgePaperOf(ctx, derivatives, off).data.swingChange24h, 0);
  });
});
