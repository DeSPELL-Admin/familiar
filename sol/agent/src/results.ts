/**
 * Scoring the council's past actions against each job's baseline (the `scored` tool), from sol/data's raw functions:
 * the mainnet price path (Orca candles), the pool math and CoinGecko's JitoSOL/SOL ratio. An action is scored once
 * its window (24 h by default, the horizon its economics were computed for) has passed and the data reaches its end;
 * the score is then kept, so the same action never scores twice with different data.
 *
 *   LP move      the moved position against keeping the old range: value at the end of the window plus fees earned
 *                in range (mainnet volume in range x the pool's own fee x our share of its liquidity), minus the cost.
 *                A move without a swap reopens the position's own tokens (what does not fit stays idle, marked at the
 *                end price).
 *   Rebalance    the swap against not swapping: what was sold or bought, marked at the end price, minus the swap fee.
 *   LST stake    JitoSOL against plain SOL: the market ratio's change over the window.
 *
 * Results are a share of the vault's value when the meeting began. Not scored: the paper hedge (DES-967 scores it)
 * and unstaking (a safety step the council must take, not a choice against a baseline).
 *
 * The vault's own prices are on devnet; the mainnet path moves them by its own ratio (end / start), and the ranges are
 * read on the mainnet path at the same ratio. The devnet pool follows the mainnet price (DES-962), so the two are close.
 */
import {
  CANDIDATE_LABELS,
  type CandidateId,
  type FlowBar,
  liquidityForAmounts,
  overlap,
  poolShare,
  positionAmounts,
  positionValue,
  type ScoringContext,
  valuePerLiquidity,
} from "@familiar/sol-data";
import { type Clock, positionClosed } from "./ports.ts";
import { ENTER_LABEL, EXIT_LABEL, NO_SWAP_LABEL, NO_SWAP_REOPEN, positionOf, type ScoringContexts } from "./scoring.ts";
import type { JobDecision, MeetingRecord, ScoredResult } from "./types.ts";

export const SCORE_WINDOW_HOURS = 24;

export interface ResultBookOptions {
  contexts: ScoringContexts;
  /** The meetings so far (the agent's store), read on every call. */
  meetings: (vault: string) => readonly MeetingRecord[];
  clock: Clock;
  windowHours?: number;
  /** The vault's pool, the key of its scoring context; none = the one context (""). */
  poolOf?: (vault: string) => string | null;
}

export class ResultBook {
  readonly #o: ResultBookOptions;
  /** Scores kept by `<meeting>:<job>`. */
  readonly #done = new Map<string, ScoredResult>();

  constructor(options: ResultBookOptions) {
    this.#o = options;
  }

  /** For the state file: scores are kept, so a result never changes, also across a restart. */
  dump(): ScoredResult[] {
    return [...this.#done.values()];
  }

  restore(saved: ScoredResult[]): void {
    for (const r of saved) this.#done.set(`${r.meeting}:${r.job}`, r);
  }

  async scored(vault: string, since: string | null): Promise<ScoredResult[]> {
    const now = Date.parse(this.#o.clock.now());
    const windowMs = (this.#o.windowHours ?? SCORE_WINDOW_HOURS) * 3_600_000;
    const due = this.#o
      .meetings(vault)
      .flatMap((m) => m.decisions.map((d) => ({ m, d })))
      .filter(({ m, d }) => scorable(m, d) && !this.#done.has(`${m.id}:${d.job}`))
      .filter(({ m }) => Date.parse(m.endedAt) + windowMs <= now)
      .sort((a, b) => a.m.endedAt.localeCompare(b.m.endedAt));
    if (due.length > 0) {
      // One vault, one pool: the context of the vault's pool (DES-991).
      // A vault not read yet in this process has no known pool: it waits for a later round, never another pool's.
      const pool = this.#o.poolOf ? this.#o.poolOf(vault) : "";
      if (pool === null) return this.#doneOf(vault, since);
      const ctx = await this.#o.contexts.get(pool);
      for (const { m, d } of due) {
        const result = scoreDecision(ctx, m, d, windowMs);
        // Scored in order: while one action's data does not reach the end of its window, the later ones wait too.
        // Otherwise a later result would be taken in first and the scorer, reading from its time on, would never
        // see the earlier one.
        if (!result) break;
        this.#done.set(`${m.id}:${d.job}`, result);
      }
    }
    return this.#doneOf(vault, since);
  }

  #doneOf(vault: string, since: string | null): ScoredResult[] {
    return [...this.#done.values()]
      .filter((r) => r.vault === vault && (since === null || r.at >= since))
      .sort((a, b) => a.at.localeCompare(b.at));
  }
}

/** An executed LP move (leaving the pool included), swap or stake from a meeting whose vault had a value and a price. */
function scorable(meeting: MeetingRecord, d: JobDecision): boolean {
  if (d.outcome.status !== "executed") return false;
  // A rehearsal's forced choice is not the agent's judgment: it is never scored, so it moves no tier.
  if (d.forced) return false;
  if (!(meeting.state.valueUsd > 0) || !(meeting.state.price > 0)) return false;
  return (
    d.choice.kind === "move_range" ||
    d.choice.kind === "close_range" ||
    d.choice.kind === "swap" ||
    d.choice.kind === "stake"
  );
}

/** One action's result, or null while the data does not reach the end of its window. */
export function scoreDecision(
  ctx: ScoringContext,
  meeting: MeetingRecord,
  decision: JobDecision,
  windowMs: number,
): ScoredResult | null {
  const t0 = Date.parse(meeting.endedAt) / 1000;
  const t1 = t0 + windowMs / 1000;
  const state = meeting.state;
  const value = state.valueUsd;
  if (decision.outcome.status !== "executed" || !(value > 0) || !(state.price > 0)) return null;
  // A rehearsal's forced choice is never scored (see `scorable`).
  if (decision.forced) return null;
  const source = decision.outcome.source;
  const result = (gainUsd: number): ScoredResult => ({
    vault: meeting.vault,
    meeting: meeting.id,
    job: decision.job,
    vsBaseline: gainUsd / value,
    source,
    at: new Date(t1 * 1000).toISOString(),
  });
  const choice = decision.choice;

  if (choice.kind === "stake") {
    const r0 = ratioAt(ctx, t0);
    const r1 = ratioAt(ctx, t1);
    const p1 = priceAt(ctx.market.bars, t1);
    const p0 = priceAt(ctx.market.bars, t0);
    if (r0 === null || r1 === null || p0 === null || p1 === null) return null;
    return result(choice.sol * (r1 / r0 - 1) * state.price * (p1 / p0));
  }

  const p0m = priceAt(ctx.market.bars, t0);
  const p1m = priceAt(ctx.market.bars, t1);
  if (p0m === null || p1m === null) return null;
  const P0 = state.price;
  const P1 = P0 * (p1m / p0m);

  if (choice.kind === "swap") {
    const a = choice.amountUsd;
    const kept = 1 - ctx.params.ourFeeRate;
    const gain = choice.side === "sell_sol" ? a * kept - a * (P1 / P0) : a * kept * (P1 / P0) - a;
    return result(gain);
  }

  // The ranges on the mainnet path: the same distance from its price as from the vault's.
  const k = p0m / P0;
  const bars = ctx.market.bars.filter((b) => b.t >= t0 && b.t + b.seconds <= t1);
  const fees = (L: number, lo: number, hi: number) =>
    bars.reduce((sum, b) => sum + b.volumeUsd * overlap(b, lo * k, hi * k), 0) *
    ctx.params.feeRate *
    poolShare(L, ctx.params.activeLiquidity);

  if (choice.kind === "close_range") {
    // Leaving the pool (DES-991) against keeping the range: the position's tokens held idle at the end price, less
    // the close's network fee, against the position and its fees.
    const position = positionOf(state);
    const { lower: a0, upper: b0 } = state.range;
    const L0 = liquidityForAmounts(position.lp, P0, a0, b0);
    const cost = labelCost(meeting, EXIT_LABEL);
    const out = position.lp.amountA * P1 + position.lp.amountB - cost;
    return result(out - (positionValue(L0, P1, a0, b0) + fees(L0, a0, b0)));
  }

  if (choice.kind === "move_range" && positionClosed(state)) {
    // Back in from idle (DES-991) against staying out: the part of idle that reopened (its value, as the meeting
    // recorded it), the liquidity it makes in the new range (the scarcer token limits it), the rest idle.
    const idle = positionOf(state).idle;
    const idleUsd = idle.amountA * P0 + idle.amountB;
    const part = idleUsd > 0 ? Math.min(1, (decision.movedUsd ?? 0) / idleUsd) : 0;
    const put = { amountA: idle.amountA * part, amountB: idle.amountB * part };
    const L1 = liquidityForAmounts(put, P0, choice.lower, choice.upper);
    const used = positionAmounts(L1, P0, choice.lower, choice.upper);
    const left = (P: number) => Math.max(0, idle.amountA - used.amountA) * P + Math.max(0, idle.amountB - used.amountB);
    const cost = labelCost(meeting, ENTER_LABEL);
    const back = positionValue(L1, P1, choice.lower, choice.upper) + fees(L1, choice.lower, choice.upper) + left(P1);
    return result(back - cost - (idle.amountA * P1 + idle.amountB));
  }

  if (choice.kind === "move_range") {
    const position = positionOf(state);
    const { lower: a0, upper: b0 } = state.range;
    const L0 = liquidityForAmounts(position.lp, P0, a0, b0);
    const lpValue = positionValue(L0, P0, a0, b0);
    const cost = moveCost(meeting, choice.candidate, choice.swap === false);
    let L1: number;
    // What a move without a swap leaves out of the new range stays idle, valued at the end price.
    let idle = (_P: number) => 0;
    if (choice.swap === false) {
      // The position's own tokens, reopened as they are (the adapter's share of the liquidity they make there).
      L1 = liquidityForAmounts(position.lp, P0, choice.lower, choice.upper) * NO_SWAP_REOPEN;
      const used = positionAmounts(L1, P0, choice.lower, choice.upper);
      const leftA = Math.max(0, position.lp.amountA - used.amountA);
      const leftB = Math.max(0, position.lp.amountB - used.amountB) - cost;
      idle = (P) => leftA * P + leftB;
    } else {
      const per = valuePerLiquidity(P0, choice.lower, choice.upper);
      L1 = per > 0 ? Math.max(0, lpValue - cost) / per : 0;
    }
    const hold = positionValue(L0, P1, a0, b0) + fees(L0, a0, b0);
    const moved = positionValue(L1, P1, choice.lower, choice.upper) + fees(L1, choice.lower, choice.upper) + idle(P1);
    return result(moved - hold);
  }
  return null;
}

/** The close of the last bar that ended at or before `t` (unix seconds); null when the bars do not reach `t`. */
export function priceAt(bars: readonly FlowBar[], t: number): number | null {
  const last = bars.at(-1);
  if (!last || last.t + last.seconds < t) return null;
  let price: number | null = null;
  for (const b of bars) {
    if (b.t + b.seconds > t) break;
    price = b.close;
  }
  return price;
}

/** SOL per JitoSOL on the market at `t`: the last point at or before it; null past the last point. */
export function ratioAt(ctx: ScoringContext, t: number): number | null {
  const points = ctx.lst.data.points;
  const last = points.at(-1);
  if (!last || last.t < t) return null;
  let ratio: number | null = null;
  for (const p of points) {
    if (p.t > t) break;
    ratio = p.ratio;
  }
  return ratio;
}

/** The chosen candidate's cost, as the meeting's facts table recorded it ("Center on price: cost"). */
function moveCost(meeting: MeetingRecord, candidate: string, noSwap: boolean): number {
  const label = noSwap ? NO_SWAP_LABEL : CANDIDATE_LABELS[candidate as CandidateId];
  return label ? labelCost(meeting, label) : 0;
}

function labelCost(meeting: MeetingRecord, label: string): number {
  return meeting.facts.find((f) => f.label === `${label}: cost`)?.value ?? 0;
}
