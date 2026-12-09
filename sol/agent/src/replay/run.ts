/**
 * The mainnet replay comparison (DES-985): the same $1,000, 50% SOL, the same starting range, run over the replayed
 * days four ways at one fee tier:
 *
 *   hold      the starting tokens, held
 *   fixed     an LP position in the starting range, never moved (fees sit as USDC)
 *   council   Familiar's council (council.ts Council.meet with the real executor, tier limits and scorer) meeting every
 *             hour; what is over the demo vault's tiers stays a signature request nobody signs
 *   signed    the same, with the owner signing every request right after the meeting
 *
 * The council runs on rules, without a model: Lumen and Nyx do not answer (their fixed rules: every candidate range is
 * scored, Nyx opposes), and Kit takes the first option each job's formula leaves (the formula's best). The decisions
 * are the formula gates', and a rerun gives the same numbers.
 */
import { Council } from "../council.ts";
import { Executor, toAction } from "../executor.ts";
import { MemoLog } from "../memo.ts";
import { type ModelRequest, ScriptedModel } from "../model.ts";
import { Scorer } from "../scorer.ts";
import { AgentStore } from "../store.ts";
import type { Job } from "../types.ts";
import { Book, type BookCounts, type BookTotals } from "./book.ts";
import { REPLAY_VAULT, ReplayClock, ReplayData, ReplayProgram } from "./ports.ts";
import { BAR_SEC } from "./snapshot.ts";
import { type FeeTier, iso, type ReplayWorld } from "./world.ts";

export const START_USD = 1_000;
export const START_SOL_SHARE = 0.5;
/** The demo vault's range around its price (fake.ts demoVault: 136.2 to 149.1 at 142.38). */
export const DEMO_RANGE = { lower: 136.2 / 142.38, upper: 149.1 / 142.38 };
export const MEETING_SEC = 3_600;

export const FEE_TIERS: readonly FeeTier[] = [
  { id: "0.04", rate: 0.0004, label: "0.04% (the mainnet pool's own rate)" },
  { id: "0.20", rate: 0.002, label: "0.20% (income upper bound: mainnet volume counted at 0.20%)" },
];

export type StrategyId = "hold" | "fixed" | "council" | "signed";

export const STRATEGY_LABELS: Record<StrategyId, string> = {
  hold: "① Hold (start mix)",
  fixed: "② Fixed-range LP",
  council: "③a Familiar council (requests unsigned)",
  signed: "③b Familiar council (owner signs every request)",
};

export interface CouncilCounts {
  meetings: number;
  /** Actions the agent sent inside its tier, per job. */
  agent: Record<Job, number>;
  /** Signature requests created, per job, and how many the owner signed. */
  requests: Record<Job, number>;
  signed: number;
  /** Job decisions that waited out a cooldown. */
  waiting: number;
}

export interface StrategyResult {
  id: StrategyId;
  label: string;
  finalUsd: number;
  vsHoldUsd: number;
  vsHoldPct: number;
  /**
   * The rest of the gain over hold once fees, LVR, costs and staking are taken out: holding a different amount of SOL
   * than hold while the price moved (an LP out of range below is all SOL; a re-centered one holds about half).
   */
  exposureUsd: number;
  totals: BookTotals;
  costsUsd: number;
  counts: BookCounts;
  council: CouncilCounts | null;
  /** Gain over hold in each half of the replay, USD: [first half, second half]. */
  halves: [number, number];
  /** Value at each hour of the replay, from the start to the end. */
  series: number[];
}

export interface TierResult {
  tier: FeeTier;
  strategies: StrategyResult[];
}

export interface ReplayResult {
  from: string;
  to: string;
  days: number;
  startPrice: number;
  endPrice: number;
  startRange: { lower: number; upper: number };
  /** Hour marks of the series (ISO). */
  hours: string[];
  /** SOL price at each hour mark. */
  prices: number[];
  tiers: TierResult[];
}

export interface ReplayOptions {
  /** Days to replay after the lookback. Default: as many as the snapshot holds, at most 30. */
  days?: number;
}

/** The Kit of the rules replay: the first option of every job it is asked about. Lumen and Nyx do not answer. */
export function rulesModel(): ScriptedModel {
  return new ScriptedModel((request: ModelRequest) => {
    if (request.agent !== "kit") throw new Error("rules replay: no model");
    const props = (request.schema as { properties: { choices: { properties: Record<string, { enum: string[] }> } } })
      .properties.choices.properties;
    const choices = Object.fromEntries(Object.entries(props).map(([job, s]) => [job, s.enum[0]]));
    return { choices, statement: "Rules replay: Kit takes the first option each formula leaves." };
  });
}

export async function runReplay(world: ReplayWorld, options: ReplayOptions = {}): Promise<ReplayResult> {
  const t0 = Math.ceil(world.firstMeetingSec / MEETING_SEC) * MEETING_SEC;
  const available = Math.floor((world.endSec - t0) / MEETING_SEC) * MEETING_SEC;
  const span = Math.min(available, Math.round(((options.days ?? 30) * 86_400) / MEETING_SEC) * MEETING_SEC);
  if (span < MEETING_SEC * 2) throw new RangeError("the snapshot has too little data after the lookback to replay");
  const end = t0 + span;
  const mid = t0 + Math.floor(span / 2 / MEETING_SEC) * MEETING_SEC;
  const P0 = world.priceAt(t0);
  const ratio0 = world.ratioAt(t0);
  const sol0 = (START_USD * START_SOL_SHARE) / P0;
  const usdc0 = START_USD * (1 - START_SOL_SHARE);
  const range = { lower: P0 * DEMO_RANGE.lower, upper: P0 * DEMO_RANGE.upper };

  const hours: string[] = [];
  const prices: number[] = [];
  for (let t = t0; t <= end; t += MEETING_SEC) {
    hours.push(iso(t));
    prices.push(world.priceAt(t));
  }
  const holdAt = (t: number) => sol0 * world.priceAt(t) + usdc0;

  const tiers: TierResult[] = [];
  for (const tier of FEE_TIERS) {
    const newBook = () =>
      new Book(tier.rate, world.snapshot.activeLiquidity, { price: P0, ratio: ratio0, sol: sol0, usdc: usdc0 });
    const hold = holdStrategy(world, t0, end, sol0, usdc0);
    const fixedBook = newBook();
    fixedBook.open(range.lower, range.upper);
    const fixed = await runBook("fixed", world, fixedBook, t0, end, mid, holdAt, null);
    const council = await runCouncil("council", world, tier, newBook, range, t0, end, mid, holdAt, false);
    const signed = await runCouncil("signed", world, tier, newBook, range, t0, end, mid, holdAt, true);
    tiers.push({ tier, strategies: [hold, fixed, council, signed] });
  }
  return {
    from: iso(t0),
    to: iso(end),
    days: span / 86_400,
    startPrice: P0,
    endPrice: world.priceAt(end),
    startRange: range,
    hours,
    prices,
    tiers,
  };
}

function holdStrategy(world: ReplayWorld, t0: number, end: number, sol: number, usdc: number): StrategyResult {
  const series: number[] = [];
  for (let t = t0; t <= end; t += MEETING_SEC) series.push(sol * world.priceAt(t) + usdc);
  const finalUsd = sol * world.priceAt(end) + usdc;
  return {
    id: "hold",
    label: STRATEGY_LABELS.hold,
    finalUsd,
    vsHoldUsd: 0,
    vsHoldPct: 0,
    exposureUsd: 0,
    totals: {
      feesUsd: 0,
      lvrUsd: 0,
      swapFeeUsd: 0,
      slippageUsd: 0,
      networkUsd: 0,
      unstakeCostUsd: 0,
      stakingYieldUsd: 0,
    },
    costsUsd: 0,
    counts: { moves: 0, swaps: 0, stakes: 0, unstakes: 0 },
    council: null,
    halves: [0, 0],
    series,
  };
}

/** Steps a book bar by bar from t0 to end; `onHour` runs at every hour mark before that hour's bars. */
async function runBook(
  id: StrategyId,
  world: ReplayWorld,
  book: Book,
  t0: number,
  end: number,
  mid: number,
  holdAt: (t: number) => number,
  onHour: ((t: number) => Promise<void>) | null,
): Promise<StrategyResult> {
  const series: number[] = [];
  let atMid = 0;
  for (let t = t0; t < end; t += BAR_SEC) {
    if ((t - t0) % MEETING_SEC === 0) {
      if (onHour) await onHour(t);
      series.push(book.value());
      if (t === mid) atMid = book.value() - holdAt(t);
    }
    const bar = world.bars[world.indexAt(t)];
    if (!bar) throw new RangeError(`no bar at ${iso(t)}`);
    book.step(bar, world.ratioAt(t + BAR_SEC));
  }
  series.push(book.value());
  const finalUsd = book.value();
  const hold = holdAt(end);
  const t = book.totals;
  return {
    id,
    label: STRATEGY_LABELS[id],
    finalUsd,
    vsHoldUsd: finalUsd - hold,
    vsHoldPct: finalUsd / hold - 1,
    exposureUsd: finalUsd - hold - (t.feesUsd - t.lvrUsd - book.costsUsd + t.stakingYieldUsd),
    totals: { ...t },
    costsUsd: book.costsUsd,
    counts: { ...book.counts },
    council: null,
    halves: [atMid, finalUsd - hold - atMid],
    series,
  };
}

async function runCouncil(
  id: "council" | "signed",
  world: ReplayWorld,
  tier: FeeTier,
  newBook: () => Book,
  range: { lower: number; upper: number },
  t0: number,
  end: number,
  mid: number,
  holdAt: (t: number) => number,
  ownerSigns: boolean,
): Promise<StrategyResult> {
  const clock = new ReplayClock(t0);
  const book = newBook();
  book.open(range.lower, range.upper);
  const program = new ReplayProgram(clock, book);
  const data = new ReplayData(world, clock, tier);
  const store = new AgentStore();
  const memo = new MemoLog({ writer: null, cluster: "devnet", now: () => clock.now() });
  const executor = new Executor({ program, store, clock, explorer: () => "" });
  const scorer = new Scorer({ program, store, memo, clock });
  const council = new Council({
    data,
    stakePool: data,
    program,
    model: rulesModel(),
    store,
    memo,
    executor,
    scorer,
    clock,
  });
  let signed = 0;

  const result = await runBook(id, world, book, t0, end, mid, holdAt, async (t) => {
    clock.sec = t;
    const record = await council.meet(REPLAY_VAULT, { reason: "scheduled", detail: "Hourly replay meeting" });
    if (!ownerSigns) return;
    for (const request of store.signatures) {
      if (request.meeting !== record.id || request.status !== "pending") continue;
      if (request.job === "hedge" || request.choice.kind === "hold" || request.choice.kind === "hedge_resize") {
        await executor.resolve(request.id, { status: "signed", signature: null });
      } else {
        const signature = program.ownerSigns(REPLAY_VAULT, toAction(request.choice));
        await executor.resolve(request.id, { status: "signed", signature });
      }
      signed += 1;
    }
  });

  const zero = (): Record<Job, number> => ({ lp: 0, rebalance: 0, hedge: 0, lst: 0 });
  const counts: CouncilCounts = {
    meetings: store.meetings.length,
    agent: zero(),
    requests: zero(),
    signed,
    waiting: 0,
  };
  for (const m of store.meetings) {
    for (const d of m.decisions) {
      if (d.outcome.status === "executed") counts.agent[d.job] += 1;
      else if (d.outcome.status === "needs-signature") counts.requests[d.job] += 1;
      else if (d.outcome.status === "waiting") counts.waiting += 1;
    }
  }
  return { ...result, council: counts };
}
