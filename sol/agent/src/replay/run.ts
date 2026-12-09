/**
 * The mainnet replay comparison (DES-985): the same $1,000, 50% SOL, the same starting range, run over the replayed
 * days five ways at one fee tier:
 *
 *   hold      the starting tokens, held
 *   fixed     an LP position in the starting range, never moved (fees sit as USDC)
 *   council   Familiar's council (council.ts Council.meet with the real executor, tier limits and scorer) meeting every
 *             hour; what is over the demo vault's tiers stays a signature request nobody signs
 *   signed    the same, with the owner signing every request right after the meeting
 *   shift     DES-985's test variant before the council moved without a swap: the range slides onto the LP's own
 *             tokens anywhere (book.ts `shift`, not on aligned ticks, with no shift limit). The council itself now
 *             moves without a swap (DES-965: the range next to the price, held by the shift limit), so ③a and ③b
 *             are that rule
 *   max       `council` with every job at the top tier (DES-989), nobody signing what is still over it, and the hedge
 *             counted as a real short (book.ts setHedge: marked every bar, taker fee, no funding)
 *   maxShift  `max` with `shift`'s moves (the test variant)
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
import { Book, type BookCounts, BookError, type BookTotals } from "./book.ts";
import { REPLAY_VAULT, type ReplayAction, ReplayClock, ReplayData, ReplayProgram } from "./ports.ts";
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

export type StrategyId = "hold" | "fixed" | "council" | "signed" | "shift" | "max" | "maxShift";

/** The top tier the ④ variants give every job (jobs.ts POLICIES). */
export const TOP_TIER = 3 as const;

export const STRATEGY_LABELS: Record<StrategyId, string> = {
  hold: "① Hold (start mix)",
  fixed: "② Fixed-range LP",
  council: "③a Familiar council (requests unsigned)",
  signed: "③b Familiar council (owner signs every request)",
  shift: "③c Council, moves without a swap (test variant)",
  max: "④a Council at the top tier, real hedge (moves as the council does now)",
  maxShift: "④b Council at the top tier, real hedge, ③c's slid moves (test variant)",
};

/** The short names the windows table and the chart use. */
export const STRATEGY_SHORT: Record<StrategyId, string> = {
  hold: "①",
  fixed: "②",
  council: "③a",
  signed: "③b",
  shift: "③c",
  max: "④a",
  maxShift: "④b",
};

export interface CouncilCounts {
  meetings: number;
  /** Actions the agent sent inside its tier, per job. */
  agent: Record<Job, number>;
  /** Signature requests created, per job, and how many the owner signed. */
  requests: Record<Job, number>;
  signed: number;
  /** Signed requests whose transaction failed (nothing to act on by then). */
  ownerFailed: number;
  /** The agent's own transactions that failed. */
  failed: number;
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
  /** The council's landed transactions (empty for hold and the fixed LP). */
  actions: ReplayAction[];
  /** Gain over hold in each half of the replay, USD: [first half, second half]. */
  halves: [number, number];
  /** Value at each hour of the replay, from the start to the end. */
  series: number[];
  /** A real hedge's net (mark-to-market less fees); 0 for every strategy whose hedge is paper. */
  hedgeUsd: number;
  /** The position's liquidity and range from each time it changed (Unix seconds), for measuring LVR on other candles. */
  path: PathPoint[];
}

export interface PathPoint {
  t: number;
  L: number;
  lower: number;
  upper: number;
}

export interface TierResult {
  tier: FeeTier;
  strategies: StrategyResult[];
}

/** The mainnet pool a replay ran on (DES-991: SOL/USDC or JUP/USDC), for the report's labels. */
export interface ReplayPool {
  address: string;
  /** "SOL / USDC" */
  name: string;
  /** The base token's symbol, "SOL" or "JUP": the replay's "SOL" fields hold it. */
  base: string;
  quote: string;
  /** Whether the base has a stake pool (JitoSOL): only SOL. */
  stakeable: boolean;
  /** The mainnet pool's own swap fee (0.0004 = 0.04%), as the snapshot read it. */
  feeRate: number;
}

export interface ReplayResult {
  pool: ReplayPool;
  from: string;
  to: string;
  days: number;
  /** Candle length the replay stepped on, seconds. */
  barSec: number;
  startPrice: number;
  endPrice: number;
  startRange: { lower: number; upper: number };
  /** Hour marks of the series (ISO). */
  hours: string[];
  /** The base token's price (USDC) at each hour mark. */
  prices: number[];
  tiers: TierResult[];
}

export function replayPoolOf(world: ReplayWorld): ReplayPool {
  const p = world.pool;
  return {
    address: p.address,
    name: p.name,
    base: p.base.symbol,
    quote: p.quote.symbol,
    stakeable: world.baseIsSol,
    feeRate: world.snapshot.pool.feeRate,
  };
}

export interface ReplayOptions {
  /** Days to replay. Default 30, cut to what the snapshot holds after the lookback. */
  days?: number;
  /** Unix seconds to start at (an hour mark); default the first hour with a full lookback. */
  startSec?: number;
  /** Fee tiers to run; default both. */
  tiers?: readonly FeeTier[];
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

interface Span {
  world: ReplayWorld;
  t0: number;
  end: number;
  mid: number;
  holdAt: (t: number) => number;
}

export async function runReplay(world: ReplayWorld, options: ReplayOptions = {}): Promise<ReplayResult> {
  const earliest = Math.ceil(world.firstMeetingSec / MEETING_SEC) * MEETING_SEC;
  const t0 = options.startSec ?? earliest;
  if (t0 < earliest || t0 % MEETING_SEC !== 0) throw new RangeError(`cannot start at ${iso(t0)}`);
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
  const s: Span = { world, t0, end, mid, holdAt: (t) => sol0 * world.priceAt(t) + usdc0 };

  const hours: string[] = [];
  const prices: number[] = [];
  for (let t = t0; t <= end; t += MEETING_SEC) {
    hours.push(iso(t));
    prices.push(world.priceAt(t));
  }

  const tiers: TierResult[] = [];
  for (const tier of options.tiers ?? FEE_TIERS) {
    const newBook = (moves: "swap" | "shift" = "swap") => {
      const book = new Book(
        tier.rate,
        world.snapshot.activeLiquidity,
        {
          price: P0,
          ratio: ratio0,
          sol: sol0,
          usdc: usdc0,
          ...(world.baseIsSol ? {} : { solPriceUsd: world.solPriceAt(t0) }),
        },
        moves,
      );
      book.open(range.lower, range.upper);
      return book;
    };
    const hold = holdStrategy(s, sol0, usdc0);
    const fixed = await runBook("fixed", s, newBook(), null);
    const council = await runCouncil("council", s, tier, newBook());
    const signed = await runCouncil("signed", s, tier, newBook());
    const shift = await runCouncil("shift", s, tier, newBook("shift"));
    const max = await runCouncil("max", s, tier, newBook());
    const maxShift = await runCouncil("maxShift", s, tier, newBook("shift"));
    tiers.push({ tier, strategies: [hold, fixed, council, signed, shift, max, maxShift] });
  }
  return {
    pool: replayPoolOf(world),
    from: iso(t0),
    to: iso(end),
    days: span / 86_400,
    barSec: world.barSec,
    startPrice: P0,
    endPrice: world.priceAt(end),
    startRange: range,
    hours,
    prices,
    tiers,
  };
}

export interface WindowsResult {
  windowDays: number;
  barSec: number;
  windows: ReplayResult[];
}

/**
 * Back-to-back windows of `windowDays`, ending at the snapshot's last full hour and going back while a window still
 * has its full lookback: each starts afresh with $1,000 and the same rules. Nothing carries from one to the next.
 */
export async function runWindows(
  world: ReplayWorld,
  options: { windowDays?: number; tiers?: readonly FeeTier[] } = {},
): Promise<WindowsResult> {
  const windowDays = options.windowDays ?? 30;
  const span = Math.round((windowDays * 86_400) / MEETING_SEC) * MEETING_SEC;
  if (span < MEETING_SEC * 2) throw new RangeError("a window needs at least two hours");
  const earliest = Math.ceil(world.firstMeetingSec / MEETING_SEC) * MEETING_SEC;
  const starts: number[] = [];
  for (let end = Math.floor(world.endSec / MEETING_SEC) * MEETING_SEC; end - span >= earliest; end -= span) {
    starts.unshift(end - span);
  }
  if (starts.length === 0)
    throw new RangeError(`the snapshot holds no full ${windowDays}-day window after its lookback`);
  const windows: ReplayResult[] = [];
  for (const startSec of starts) {
    windows.push(
      await runReplay(world, { startSec, days: windowDays, ...(options.tiers ? { tiers: options.tiers } : {}) }),
    );
  }
  return { windowDays, barSec: world.barSec, windows };
}

function holdStrategy(s: Span, sol: number, usdc: number): StrategyResult {
  const series: number[] = [];
  for (let t = s.t0; t <= s.end; t += MEETING_SEC) series.push(s.holdAt(t));
  return {
    id: "hold",
    label: STRATEGY_LABELS.hold,
    finalUsd: sol * s.world.priceAt(s.end) + usdc,
    vsHoldUsd: 0,
    vsHoldPct: 0,
    exposureUsd: 0,
    totals: {
      feesUsd: 0,
      lvrUsd: 0,
      lvrHighLowUsd: 0,
      lvrConservativeUsd: 0,
      swapFeeUsd: 0,
      slippageUsd: 0,
      networkUsd: 0,
      unstakeCostUsd: 0,
      stakingYieldUsd: 0,
      hedgePnlUsd: 0,
      hedgeFeeUsd: 0,
      hedgeNotionalHours: 0,
    },
    costsUsd: 0,
    counts: { moves: 0, exits: 0, swaps: 0, stakes: 0, unstakes: 0, hedges: 0 },
    council: null,
    actions: [],
    halves: [0, 0],
    series,
    hedgeUsd: 0,
    path: [],
  };
}

/** Steps a book bar by bar from t0 to end; `onHour` runs at every hour mark before that hour's bars. */
async function runBook(
  id: StrategyId,
  s: Span,
  book: Book,
  onHour: ((t: number) => Promise<void>) | null,
): Promise<StrategyResult> {
  const { world, t0, end, mid, holdAt } = s;
  const series: number[] = [];
  const path: PathPoint[] = [];
  let atMid = 0;
  for (let t = t0; t < end; t += world.barSec) {
    if ((t - t0) % MEETING_SEC === 0) {
      if (onHour) await onHour(t);
      const last = path.at(-1);
      if (!last || last.L !== book.L || last.lower !== book.lower || last.upper !== book.upper) {
        path.push({ t, L: book.L, lower: book.lower, upper: book.upper });
      }
      series.push(book.value());
      if (t === mid) atMid = book.value() - holdAt(t);
    }
    const bar = world.bars[world.indexAt(t)];
    if (!bar) throw new RangeError(`no bar at ${iso(t)}`);
    book.step(bar, world.ratioAt(t + world.barSec));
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
    exposureUsd: finalUsd - hold - (t.feesUsd - t.lvrUsd - book.costsUsd + t.stakingYieldUsd + book.hedgeUsd),
    totals: { ...t },
    costsUsd: book.costsUsd,
    counts: { ...book.counts },
    council: null,
    actions: [],
    halves: [atMid, finalUsd - hold - atMid],
    series,
    hedgeUsd: book.hedgeUsd,
    path,
  };
}

async function runCouncil(
  id: "council" | "signed" | "shift" | "max" | "maxShift",
  s: Span,
  tier: FeeTier,
  book: Book,
): Promise<StrategyResult> {
  const top = id === "max" || id === "maxShift";
  const clock = new ReplayClock(s.t0);
  const program = new ReplayProgram(clock, book, top ? TOP_TIER : null, s.world.pool);
  const data = new ReplayData(s.world, clock, tier, book.moves === "shift" ? book : null);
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
  let ownerFailed = 0;

  const result = await runBook(id, s, book, async (t) => {
    clock.sec = t;
    const record = await council.meet(REPLAY_VAULT, { reason: "scheduled", detail: "Hourly replay meeting" });
    // ④: the short the hedge job keeps (inside its tier) is a real one from this meeting on.
    if (top) book.setHedge(store.hedge(REPLAY_VAULT).shortSol);
    if (id !== "signed") return;
    for (const request of store.signatures) {
      if (request.meeting !== record.id || request.status !== "pending") continue;
      if (request.job === "hedge" || request.choice.kind === "hold" || request.choice.kind === "hedge_resize") {
        await executor.resolve(request.id, { status: "signed", signature: null });
      } else {
        let signature: string;
        try {
          signature = program.ownerSigns(REPLAY_VAULT, toAction(request.choice));
        } catch (error) {
          if (!(error instanceof BookError)) throw error;
          // The owner's transaction would fail: the request ends unanswered by a landed transaction.
          await executor.resolve(request.id, { status: "rejected" });
          ownerFailed += 1;
          continue;
        }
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
    ownerFailed,
    failed: 0,
    waiting: 0,
  };
  for (const m of store.meetings) {
    for (const d of m.decisions) {
      if (d.outcome.status === "executed") counts.agent[d.job] += 1;
      else if (d.outcome.status === "needs-signature") counts.requests[d.job] += 1;
      else if (d.outcome.status === "waiting") counts.waiting += 1;
      else if (d.outcome.status === "failed") counts.failed += 1;
    }
  }
  return { ...result, council: counts, actions: program.log };
}
