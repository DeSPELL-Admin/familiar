/**
 * The hedge tools in the meeting's envelope (DES-967). Every number is Paper: there is no perp on devnet and no order
 * is sent, so the envelope says source "paper" (the screen's Paper tag) while keeping CoinGecko as the provider of the
 * inputs (pool candles and perp funding) and the oldest input's fetch time.
 *
 * The shape matches sol/agent's `Sourced<HedgePaper>` (ports.ts, DES-965), with more fields than the port reads.
 */
import type { PerpSummary } from "../derivatives.ts";
import type { ScoringContext } from "../scoring/context.ts";
import { liquidityForAmounts, positionValue } from "../scoring/math.ts";
import type { VaultPosition } from "../scoring/ranges.ts";
import type { Sourced } from "../sourced.ts";
import { backtestHedge, type HedgeBacktest, lastHours } from "./backtest.ts";
import { type HedgeSizing, type HedgeTier, sizeHedge } from "./sizing.ts";

export const HEDGE_TOOLS = ["hedge_paper", "hedge_score"] as const;
export type HedgeTool = (typeof HEDGE_TOOLS)[number];

export interface PaperSourced<T> extends Omit<Sourced<T>, "source" | "tool"> {
  source: "paper";
  tool: HedgeTool;
}

/** Wraps a paper number in the envelope of its CoinGecko inputs: oldest fetch time, cached only if every input was. */
export function paper<T>(tool: HedgeTool, inputs: readonly Sourced<unknown>[], data: T): PaperSourced<T> {
  const first = inputs[0];
  if (first === undefined) throw new RangeError("a paper number needs at least one input");
  const oldest = inputs.reduce((a, b) => (Date.parse(b.fetchedAt) < Date.parse(a.fetchedAt) ? b : a));
  return {
    source: "paper",
    provider: first.provider,
    tool,
    plan: first.plan,
    fetchedAt: oldest.fetchedAt,
    cached: inputs.every((i) => i.cached),
    data,
  };
}

/** What the hedge tools read from the meeting's scoring context: the mainnet pool's candles. */
export type HedgeContext = Pick<ScoringContext, "ohlcv" | "market">;

export interface HedgeVault extends VaultPosition {
  /** `manualSol`: the owner's "Hedge now" size while it is in force. */
  hedge: { shortSol: number; targetRatio: number; on: boolean; tier: HedgeTier; manualSol?: number | null };
  /** The LP range was moved in this meeting (trigger ①). */
  justMoved: boolean;
  /** A risk signal is up (trigger ⑤). */
  riskSignal: boolean;
}

export interface HedgePaper extends HedgeSizing {
  /** Swing the hedge removed over the last 24 h on the mainnet price path (-0.23 = 23% less); 0 without an LP. */
  swingChange24h: number;
  /** The same 24 h paper run in full; null without an LP to hedge, at Tier 0 or with the hedge off. */
  last24h: HedgeBacktest | null;
}

/** The LP's value now, USD (its SOL at the price plus its USDC). */
function lpValueUsd(vault: VaultPosition): number {
  const L = liquidityForAmounts(vault.lp, vault.price, vault.range.lower, vault.range.upper);
  return L > 0 ? positionValue(L, vault.price, vault.range.lower, vault.range.upper) : 0;
}

function runOn(
  ctx: HedgeContext,
  derivatives: Sourced<PerpSummary>,
  vault: HedgeVault,
  hours: number,
): HedgeBacktest | null {
  const valueUsd = lpValueUsd(vault);
  const bars = lastHours(ctx.market.bars, hours);
  if (!(valueUsd > 0) || bars.length < 2 || vault.hedge.tier === 0 || !vault.hedge.on) return null;
  return backtestHedge({
    bars,
    position: { price: vault.price, range: vault.range, valueUsd },
    targetRatio: vault.hedge.targetRatio,
    tier: vault.hedge.tier,
    fundingHourly: derivatives.data.fundingHourly,
  });
}

/** hedge_paper: the paper short's size now, the trigger that moved it, and the last 24 h of what it did. */
export function hedgePaperOf(
  ctx: HedgeContext,
  derivatives: Sourced<PerpSummary>,
  vault: HedgeVault,
): PaperSourced<HedgePaper> {
  const sizing = sizeHedge({
    deltaSol: vault.lp.amountA,
    shortSol: vault.hedge.shortSol,
    targetRatio: vault.hedge.targetRatio,
    on: vault.hedge.on,
    tier: vault.hedge.tier,
    price: vault.price,
    range: vault.range,
    fundingHourly: derivatives.data.fundingHourly,
    justMoved: vault.justMoved,
    riskSignal: vault.riskSignal,
    manualSol: vault.hedge.manualSol ?? null,
  });
  const last24h = runOn(ctx, derivatives, vault, 24);
  return paper("hedge_paper", [ctx.ohlcv, derivatives], {
    ...sizing,
    swingChange24h: last24h?.swingChange ?? 0,
    last24h,
  });
}

/**
 * hedge_score: the hedge's paper result over the last `hours` against the unhedged LP, for the Hedge Tier. null data
 * when there is nothing to score (no LP, Tier 0, hedge off).
 */
export function hedgeScoreOf(
  ctx: HedgeContext,
  derivatives: Sourced<PerpSummary>,
  vault: HedgeVault,
  hours = 24,
): PaperSourced<HedgeBacktest | null> {
  return paper("hedge_score", [ctx.ohlcv, derivatives], runOn(ctx, derivatives, vault, hours));
}

/** The Hedge Tier's question: did the hedge beat the unhedged LP? `vsBaseline` is a share of the LP's value. */
export function hedgeVsBaseline(result: HedgeBacktest): { vsBaseline: number; beat: boolean } {
  return { vsBaseline: result.score, beat: result.beatBaseline };
}
