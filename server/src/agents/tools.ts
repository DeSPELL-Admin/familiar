/**
 * The agents' tools, and who may use which.
 *
 * Every number an agent talks about comes out of one of these tools as a `Fact`. A tool runs through a `Hand`, which
 * belongs to one agent: the hand refuses (and records) any tool outside that agent's set in `AGENT_TOOLS`, so Lumen can
 * only read, Nyx can read and simulate, and only Kit can execute, request a signature, write the HCS log, lower the tier
 * or reply in chat. The functions are also typed per agent (`Hand<"kit">`), so a wrong hand does not compile either.
 */
import {
  AGENT_TOOLS,
  type AgentName,
  type BigIntString,
  type CandidateId,
  CHAINS,
  type ChainKey,
  type CouncilDecision,
  type DecodedRevert,
  type Fact,
  type FactUnit,
  type Gate,
  type GoalRecord,
  type GoalStatus,
  type Hex,
  type Json,
  type MeetingRecord,
  type OutsideRead,
  type OutsideSignal,
  type PoolSnapshot,
  REFERENCE_SOURCE_LABEL,
  referenceFreshness,
  type SignatureRequestDraft,
  type TickRange,
  type Tier,
  type ToolCallRecord,
  type ToolName,
  widenRange,
} from "@familiar/shared";
import { measureGoal } from "../goals/book.ts";
import { goalReading } from "../goals/reading.ts";
import { type BaseCurrency, poolToReferencePrice } from "../replayer/pool-math.ts";
import { FactBook, formatValue } from "./facts.ts";
import {
  backtestInRange,
  type Economics,
  type EconomicsInput,
  feeMultipleVsWide,
  geometricTwap,
  humanLiquidity,
  moveThreshold,
  type QuoteToken,
  type RebalanceSwap,
  realizedVolatility,
  scoreCandidate,
  tickToPrice,
  usdPerToken1,
} from "./math.ts";
import type {
  CouncilPorts,
  HandoffResult,
  HandoffTerms,
  HourlyBar,
  MoveIntent,
  MovePreview,
  PoolInfo,
  PreparedMove,
  ReferenceQuote,
  ScoredResult,
  SwapPlan,
  VaultState,
} from "./ports.ts";
import { decodeRevert, errorSummary, explainError } from "./revert.ts";
import { moveCallMismatch } from "./simulate.ts";

export class ToolNotGranted extends Error {
  readonly agent: AgentName;
  readonly tool: ToolName;

  constructor(agent: AgentName, tool: ToolName) {
    super(`${agent} does not hold the ${tool} tool`);
    this.name = "ToolNotGranted";
    this.agent = agent;
    this.tool = tool;
  }
}

export function holdsTool(agent: AgentName, tool: ToolName): boolean {
  return (AGENT_TOOLS[agent] as readonly ToolName[]).includes(tool);
}

/** JSON copy of a tool output for the record (bigints as strings, non-finite numbers as null). */
export function toJson(value: unknown): Json {
  return JSON.parse(JSON.stringify(value ?? null, (_, v) => (typeof v === "bigint" ? v.toString() : v))) as Json;
}

/** Tool calls and facts of one meeting (or one shared analysis). */
export class ToolSession {
  readonly book: FactBook;
  readonly calls: ToolCallRecord[] = [];
  readonly #callPrefix: string;
  #next = 1;

  constructor(factPrefix: string, callPrefix: string) {
    this.book = new FactBook(factPrefix);
    this.#callPrefix = callPrefix;
  }

  hand<A extends AgentName>(agent: A): Hand<A> {
    return new Hand(agent, this);
  }

  nextCallId(): string {
    return `${this.#callPrefix}${this.#next++}`;
  }
}

export type FactFn = (label: string, value: number, unit: FactUnit) => Fact;

/** One agent's access to the tools. */
export class Hand<A extends AgentName> {
  readonly agent: A;
  readonly session: ToolSession;

  constructor(agent: A, session: ToolSession) {
    this.agent = agent;
    this.session = session;
  }

  /**
   * Run one tool call: check the grant, record the call, collect the facts it produces. `summarize` replaces a large
   * output in the record (the caller still gets the full value).
   */
  async use<T>(
    tool: ToolName,
    input: Json,
    run: (fact: FactFn) => Promise<T> | T,
    summarize?: (output: T) => unknown,
  ): Promise<T> {
    const id = this.session.nextCallId();
    const record: ToolCallRecord = { id, agent: this.agent, tool, input, output: null, facts: [], ok: false };
    this.session.calls.push(record);
    if (!holdsTool(this.agent, tool)) {
      record.error = "not granted";
      throw new ToolNotGranted(this.agent, tool);
    }
    const fact: FactFn = (label, value, unit) => {
      const added = this.session.book.add(label, value, unit, tool, id);
      record.facts.push(added.id);
      return added;
    };
    try {
      const output = await run(fact);
      record.output = toJson(summarize ? summarize(output) : output);
      record.ok = true;
      return output;
    } catch (error) {
      record.error = errorSummary(error);
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Lumen (analysis): read only.

export interface PoolState {
  chain: ChainKey;
  poolId: Hex;
  info: PoolInfo;
  tick: number;
  /** Active liquidity at the current tick, human units (see math.ts). */
  activeLiquidity: number;
  /** Pool price in the unit the math works in: token1 per token0. Not a fact; facts give prices as quote per base. */
  poolPrice: number;
  /** Pool price, quote per base (USD per ETH, USD per HBAR), whichever currency the base is. */
  price: Fact;
  /** The reference price recorded in the snapshot (Chainlink on Hedera, mainnet replay on Unichain), quote per base. */
  snapshotReference: Fact;
  feeRate: Fact;
  volume1hRatio: Fact;
}

export function poolState(hand: Hand<"lumen">, ports: CouncilPorts, snapshot: PoolSnapshot): Promise<PoolState> {
  const { chain, poolId } = snapshot;
  return hand.use(
    "pool_state",
    { chain, poolId, snapshotHash: snapshot.hash, blockNumber: snapshot.blockNumber },
    async (fact) => {
      const info = await ports.pools.info(chain, poolId);
      return {
        chain,
        poolId,
        info,
        tick: snapshot.tick,
        activeLiquidity: humanLiquidity(snapshot.liquidity, info),
        poolPrice: snapshot.price,
        price: fact("pool price", poolToReferencePrice(snapshot.price, info.base), "price"),
        snapshotReference: fact("reference price in the snapshot", snapshot.reference.price, "price"),
        feeRate: fact("pool fee rate", info.feePips / 1_000_000, "ratio"),
        volume1hRatio: fact("last-hour volume vs usual", snapshot.volume1hRatio, "multiple"),
      };
    },
  );
}

export interface PriceHistory {
  bars: HourlyBar[];
  /** Closing prices in the pool's unit (token1 per token0), for the math. The facts below are quote per base. */
  prices: number[];
  /** The pool's base currency: which way a pool price turns into quote per base. */
  base: BaseCurrency;
  hours: Fact;
  /** 24-hour geometric TWAP. null without history. */
  twap24h: Fact | null;
  change24h: Fact | null;
  high: Fact | null;
  low: Fact | null;
}

export function priceHistory(
  hand: Hand<"lumen">,
  ports: CouncilPorts,
  snapshot: PoolSnapshot,
  base: BaseCurrency,
  hours: number,
): Promise<PriceHistory> {
  const { chain, poolId } = snapshot;
  return hand.use(
    "price_history",
    { chain, poolId, hours, atBlock: snapshot.blockNumber },
    async (fact) => {
      // Only bars up to the snapshot's block: a late meeting must not see prices from after its snapshot.
      const bars = (await ports.pools.hourly(chain, poolId, hours, snapshot.blockNumber))
        .filter((b) => b.block <= snapshot.blockNumber)
        .slice(-hours);
      const prices = bars.map((b) => b.price).filter((p) => p > 0);
      const quoted = prices.map((p) => poolToReferencePrice(p, base));
      const last = quoted.at(-1);
      const dayAgo = quoted.at(-25);
      return {
        bars,
        prices,
        base,
        hours: fact("hours of price history", prices.length, "hours"),
        twap24h: quoted.length > 0 ? fact("24h TWAP", geometricTwap(quoted.slice(-24)), "price") : null,
        change24h: last && dayAgo ? fact("24h price change", last / dayAgo - 1, "ratio") : null,
        high: quoted.length > 0 ? fact("history high", Math.max(...quoted), "price") : null,
        low: quoted.length > 0 ? fact("history low", Math.min(...quoted), "price") : null,
      };
    },
    (out) => ({
      bars: out.bars.length,
      from: out.bars[0]?.t ?? null,
      to: out.bars.at(-1)?.t ?? null,
      twap24h: out.twap24h?.value ?? null,
      change24h: out.change24h?.value ?? null,
    }),
  );
}

export interface MarketStats {
  /** Hourly realized volatility (log returns). */
  hourlyVol: Fact;
  dailyVol: Fact;
  volumePerHour: Fact;
  lastHourMove: Fact | null;
  volSource: "history" | "snapshot";
}

/** Volatility needs at least a day of hourly bars; with less it falls back to the snapshot's 24h volatility. */
export function marketStats(hand: Hand<"lumen">, snapshot: PoolSnapshot, history: PriceHistory): Promise<MarketStats> {
  return hand.use("market_stats", { from: "price_history", hours: history.prices.length }, (fact) => {
    const fromHistory = history.prices.length >= 25;
    const hourly = fromHistory ? realizedVolatility(history.prices) : snapshot.volatility24h / Math.sqrt(24);
    const day = history.bars.slice(-24);
    const volume = day.length > 0 ? day.reduce((s, b) => s + b.volumeUsd, 0) / day.length : 0;
    // Log-return volatility is the same either way up; the last hour's move is the base token's, so quote per base.
    const [prev, last] = history.prices.slice(-2).map((p) => poolToReferencePrice(p, history.base));
    return {
      hourlyVol: fact("hourly volatility", hourly, "ratio"),
      dailyVol: fact("daily volatility", hourly * Math.sqrt(24), "ratio"),
      volumePerHour: fact("swap volume per hour (24h average)", volume, "usd"),
      lastHourMove: last && prev ? fact("last-hour price move", last / prev - 1, "ratio") : null,
      volSource: fromHistory ? "history" : "snapshot",
    };
  });
}

/** A range to score: hold (the current range) or the owner's width centered on spot, TWAP or the reference. */
export interface CandidateRange {
  id: CandidateId;
  range: TickRange;
}

export interface RangeBacktest {
  id: CandidateId;
  /** Range edges in the pool's unit (token1 per token0), for the math: the prices at tickLower and tickUpper. */
  Pa: number;
  Pb: number;
  /** Range edges, quote per base, low to high. When the base is currency1 the lower one is the price at tickUpper. */
  priceLower: Fact;
  priceUpper: Fact;
  inRange: Fact;
  feeMultiple: Fact;
  method: "rolling-backtest" | "exit-time-approx";
  samples: number;
}

/** In-range ratio over the horizon from the hourly history (formula 5 as a fallback), and fees vs a wide ±10% range. */
export function backtestRange(
  hand: Hand<"lumen">,
  pool: PoolState,
  history: PriceHistory,
  market: MarketStats,
  candidate: CandidateRange,
  horizonHours: number,
): Promise<RangeBacktest> {
  const { id, range } = candidate;
  return hand.use("backtest_range", { candidate: id, ...range, horizonHours }, (fact) => {
    const P = pool.poolPrice;
    const Pa = tickToPrice(range.tickLower, pool.info);
    const Pb = tickToPrice(range.tickUpper, pool.info);
    const vol = market.hourlyVol.value;
    const result = backtestInRange(history.prices, Pa / P, Pb / P, horizonHours, vol);
    const wide = backtestInRange(history.prices, 0.9, 1.1, horizonHours, vol);
    const [lower, upper] = [Pa, Pb].map((p) => poolToReferencePrice(p, pool.info.base)).sort((a, b) => a - b);
    return {
      id,
      Pa,
      Pb,
      priceLower: fact(`${id}: lower price`, lower as number, "price"),
      priceUpper: fact(`${id}: upper price`, upper as number, "price"),
      inRange: fact(`${id}: in-range ratio`, result.ratio, "ratio"),
      feeMultiple: fact(
        `${id}: fees vs a ±10% range`,
        feeMultipleVsWide(P, Pa, Pb, result.ratio, wide.ratio),
        "multiple",
      ),
      method: result.method,
      samples: result.samples,
    };
  });
}

/** The USD-like quote token of a pool: the currency that is not the reference's base. */
export function quoteToken(info: PoolInfo): QuoteToken {
  return info.base === "currency0" ? "token1" : "token0";
}

export interface CandidateEconomics {
  id: CandidateId;
  /** What the candidate was priced from; a trimmed swap prices it again from the same input. */
  input: EconomicsInput;
  raw: Economics;
  /** The rebalancing swap as the vault takes it: raw amount of the sold token. */
  plan: SwapPlan;
  vaultValue: Fact;
  expectedFees: Fact;
  expectedLvr: Fact;
  moveCost: Fact;
  score: Fact;
  swapAmount: Fact;
  gainOverHold: Fact;
  threshold: Fact;
  exitHours: Fact;
}

/**
 * Prices one candidate (formula 1-4) and states the result as facts of the calling tool. `pinned.plan` is the swap the
 * vault's check already fixed (`input.swap` describes the same swap); otherwise the plan is the priced swap, rounded
 * down to a raw unit.
 */
export function priceCandidate(
  fact: FactFn,
  id: CandidateId,
  input: EconomicsInput,
  info: PoolInfo,
  hold: CandidateEconomics | null,
  pinned?: { plan: SwapPlan; note: string },
): CandidateEconomics {
  const isHold = id === "hold";
  const raw = scoreCandidate(input);
  const gain = hold ? raw.score - hold.raw.score : 0;
  const threshold = isHold ? 0 : moveThreshold(raw.moveCost, raw.vaultValue, input.thresholdMultiple);
  const soldDecimals = raw.swap.zeroForOne ? info.decimals0 : info.decimals1;
  const amountIn = raw.swap.amountIn * 10 ** soldDecimals;
  const note = pinned ? ` (${pinned.note})` : "";
  const label = (what: string) => `${id}: ${what}${note}`;
  const plan: SwapPlan = pinned?.plan ?? {
    zeroForOne: raw.swap.zeroForOne,
    amountIn: Number.isFinite(amountIn) && amountIn > 0 ? BigInt(Math.floor(amountIn)).toString() : "0",
    amountUsd: raw.swap.amountUsd,
  };
  return {
    id,
    input,
    raw,
    plan,
    vaultValue: fact(isHold ? "vault value" : label("vault value"), raw.vaultValue, "usd"),
    expectedFees: fact(label("expected fees"), raw.expectedFees, "usd"),
    expectedLvr: fact(label("expected LVR"), raw.expectedLvr, "usd"),
    moveCost: fact(label("move cost"), raw.moveCost, "usd"),
    score: fact(label("score"), raw.score, "usd"),
    swapAmount: fact(label("rebalancing swap"), plan.amountUsd, "usd"),
    gainOverHold: fact(label("gain over hold"), gain, "usd"),
    threshold: fact(label("move threshold"), threshold, "usd"),
    exitHours: fact(label("expected time in range"), raw.expectedExitHours, "hours"),
  };
}

/** A raw swap amount as the economics see it: the sold token in human units, its token1 value and its USD value. */
function swapOf(
  zeroForOne: boolean,
  amountIn: bigint,
  info: PoolInfo,
  input: EconomicsInput,
): { swap: RebalanceSwap; plan: SwapPlan } {
  const sold = Number(amountIn) / 10 ** (zeroForOne ? info.decimals0 : info.decimals1);
  const amount1 = zeroForOne ? sold * input.price : sold;
  return {
    swap: { zeroForOne, amountIn: sold, amount1 },
    plan: { zeroForOne, amountIn: amountIn.toString(), amountUsd: amount1 * usdPerToken1(input.price, input.quote) },
  };
}

/** The record's copy of a priced candidate: the numbers, not the facts. */
function economicsSummary(out: CandidateEconomics) {
  return {
    candidate: out.id,
    vaultValue: out.raw.vaultValue,
    swap: out.raw.swap,
    amountIn: out.plan.amountIn,
    gasUsd: out.raw.gasUsd,
    swapFeeUsd: out.raw.swapFeeUsd,
    slippageUsd: out.raw.slippageUsd,
    moveCost: out.raw.moveCost,
    poolShare: out.raw.poolShare,
    expectedFees: out.raw.expectedFees,
    expectedLvr: out.raw.expectedLvr,
    score: out.raw.score,
    gainOverHold: out.gainOverHold.value,
    threshold: out.threshold.value,
  };
}

/**
 * Score = expected fees - expected LVR - move cost over the horizon (formula 1-4). Pass `hold` (the hold candidate's
 * economics) for moves so the gain over hold and the move threshold come out too.
 */
export function moveEconomics(
  hand: Hand<"lumen">,
  ports: CouncilPorts,
  pool: PoolState,
  market: MarketStats,
  vault: VaultState,
  candidate: CandidateRange,
  backtest: RangeBacktest,
  horizonHours: number,
  hold: CandidateEconomics | null,
  thresholdMultiple = 2,
): Promise<CandidateEconomics> {
  const { id } = candidate;
  const isHold = id === "hold";
  return hand.use(
    "move_economics",
    // The multiple is in the record only when the owner's goal raised it.
    thresholdMultiple === 2 ? { candidate: id, horizonHours } : { candidate: id, horizonHours, thresholdMultiple },
    async (fact) => {
      const input: EconomicsInput = {
        quote: quoteToken(pool.info),
        price: pool.poolPrice,
        liquidity: humanLiquidity(vault.liquidity, pool.info),
        idle: {
          amount0: Number(BigInt(vault.idle.amount0)) / 10 ** pool.info.decimals0,
          amount1: Number(BigInt(vault.idle.amount1)) / 10 ** pool.info.decimals1,
        },
        current: {
          Pa: tickToPrice(vault.range.tickLower, pool.info),
          Pb: tickToPrice(vault.range.tickUpper, pool.info),
        },
        candidate: { Pa: backtest.Pa, Pb: backtest.Pb },
        hold: isHold,
        inRangeRatio: backtest.inRange.value,
        activeLiquidity: pool.activeLiquidity,
        volumePerHourUsd: market.volumePerHour.value,
        feeRate: pool.feeRate.value,
        hourlyVol: market.hourlyVol.value,
        horizonHours,
        gasUsd: isHold ? 0 : await ports.costs.moveGasUsd(pool.chain),
        ...(thresholdMultiple === 2 ? {} : { thresholdMultiple }),
      };
      return priceCandidate(fact, id, input, pool.info, hold);
    },
    economicsSummary,
  );
}

export interface OutsideCheck {
  /** The read, each signal with the fact it is cited by. */
  read: OutsideRead;
  /** The signals past their alert line: while any is on, the meeting is more careful. */
  alerts: OutsideSignal[];
  /** With alerts: how many times its threshold a move must gain while they are on (`OUTSIDE_GAIN_BAR`). */
  bar: Fact | null;
}

/** While an outside signal is on, a move must gain this many times its usual threshold over holding. */
export const OUTSIDE_GAIN_BAR = 2;

/** The labels of the facts `outside_signals` gives, per signal: its value, then its baseline when it has one. */
function outsideLabels(s: OutsideSignal): [value: string, unit: FactUnit, baseline: string | null, unit: FactUnit] {
  switch (s.id) {
    case "funding":
      return [
        "HBAR perp funding per hour (Hyperliquid)",
        "ratio",
        "HBAR perp funding, 7-day average per hour",
        "ratio",
      ];
    case "open-interest":
      return [
        "HBAR perp open interest, change in the last hour (Hyperliquid)",
        "ratio",
        "HBAR perp open interest",
        "usd",
      ];
    case "spot-gap":
      return ["pool price vs HBAR-USD on Coinbase", "ratio", "HBAR-USD on Coinbase", "price"];
    case "event":
      return [`hours until ${s.name ?? "the next scheduled release"} (calendar)`, "hours", null, "hours"];
  }
}

/**
 * What Lumen reads outside the pool (DES-933): numbers only, as facts. Null where the chain has no outside signals
 * (the Unichain replay), with no call recorded. A source that failed is listed in `read.failed`; its signals are not.
 */
export async function outsideSignals(
  hand: Hand<"lumen">,
  ports: CouncilPorts,
  pool: PoolState,
): Promise<OutsideCheck | null> {
  const port = ports.outside;
  if (!port?.covers(pool.chain)) return null;
  return hand.use("outside_signals", { chain: pool.chain, poolPrice: pool.price.value }, async (fact) => {
    const raw = await port.read(pool.chain, pool.price.value);
    const signals = raw.signals.map((s) => {
      const [label, unit, baseLabel, baseUnit] = outsideLabels(s);
      const value = fact(label, s.value, unit);
      if (baseLabel && s.baseline !== null) fact(baseLabel, s.baseline, baseUnit);
      return { ...s, fact: value.id };
    });
    const alerts = signals.filter((s) => s.alert);
    return {
      read: { ...raw, signals },
      alerts,
      bar: alerts.length ? fact("gain bar while an outside signal is on", OUTSIDE_GAIN_BAR, "multiple") : null,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Nyx (risk): read and simulate only.

export interface ReferenceLimits {
  /** Largest pool-vs-reference gap before Nyx suspects manipulation (0.02 = 2%, REFERENCE_MAX_DEVIATION). */
  maxDeviation: number;
  /** Why the gap allowed is not the usual one (an outside signal is on), added to the gate's reason. */
  note?: string;
  /**
   * Oldest reference Nyx accepts, in seconds. Unset: the shared rule's limit for the source (REFERENCE_MAX_AGE_SEC:
   * Chainlink 90 000 s; the Unichain replay price is historic by design and never stale).
   */
  maxAgeSec?: number;
}

export interface ReferenceCheck {
  quote: ReferenceQuote | null;
  /** The reference, quote per base (USD per ETH). */
  price: Fact | null;
  /** |pool price / reference - 1|, both as quote per base. null when there is no usable reference. */
  deviation: Fact | null;
  ageSec: Fact | null;
  /** Unix ms after which this reference no longer counts (its time + the age limit); null if it never expires. */
  validUntil: number | null;
  status: "ok" | "missing" | "stale" | "deviates";
  /** reference-missing (forces a signature) and, with a usable reference, reference-deviation (forces hold). */
  gates: Gate[];
}

export function referencePrice(
  hand: Hand<"nyx">,
  ports: CouncilPorts,
  pool: PoolState,
  now: () => number,
  limits: ReferenceLimits,
): Promise<ReferenceCheck> {
  const { chain, poolId } = pool;
  const expected = CHAINS[chain].referencePrice;
  const missing = (quote: ReferenceQuote | null, reason: string): ReferenceCheck => ({
    quote,
    price: null,
    deviation: null,
    ageSec: null,
    validUntil: null,
    status: "missing",
    gates: [{ id: "reference-missing", candidate: null, passed: false, effect: "signature", reason, facts: [] }],
  });
  return hand.use("reference_price", { chain, poolId, expected, ...limits }, async (fact) => {
    let quote: ReferenceQuote | null;
    try {
      quote = await ports.reference.read(chain, poolId);
    } catch {
      return missing(null, "The reference price could not be read, so the agents will not move this pool alone");
    }
    if (!quote || !(quote.price > 0)) {
      return missing(quote, "No reference price for this pool, so the agents will not move it alone");
    }
    if (quote.source !== expected) {
      return missing(
        quote,
        `The reference came from ${quote.source}, but this chain's reference is ${expected}, so the agents will not move alone`,
      );
    }
    const price = fact(`reference price (${quote.source})`, quote.price, "price");
    // Whether the price still counts, by the rule the replayer and the executor use too (shared reference.ts). An
    // unreadable time, one ahead of our clock by more than a little skew, or one past the limit counts as no reference.
    const freshness =
      limits.maxAgeSec === undefined
        ? referenceFreshness(quote, now())
        : referenceFreshness(quote, now(), limits.maxAgeSec);
    const label = REFERENCE_SOURCE_LABEL[quote.source];
    const ageSec = freshness.ageSec === null ? null : fact(`${label} price age`, freshness.ageSec, "seconds");
    if (!freshness.ok) {
      const maxAge = fact(`oldest ${label} price allowed`, freshness.maxAgeSec, "seconds");
      return {
        quote,
        price,
        deviation: null,
        ageSec,
        validUntil: null,
        status: "stale",
        gates: [
          {
            id: "reference-missing",
            candidate: null,
            passed: false,
            effect: "signature",
            reason: `${freshness.reason}, so there is no fresh reference and the agents will not move alone`,
            facts: ageSec ? [ageSec.id, maxAge.id] : [price.id],
          },
        ],
      };
    }
    // Both quote per base.
    const deviation = fact("pool price vs reference", Math.abs(pool.price.value / quote.price - 1), "ratio");
    const maxDeviation = fact("largest gap allowed", limits.maxDeviation, "ratio");
    const deviates = deviation.value > limits.maxDeviation;
    return {
      quote,
      price,
      deviation,
      ageSec,
      validUntil: freshness.validUntilMs,
      status: deviates ? "deviates" : "ok",
      gates: [
        {
          id: "reference-missing",
          candidate: null,
          passed: true,
          effect: "signature",
          reason: `Reference price (${quote.source}) is ${formatFact(price)}`,
          facts: ageSec ? [price.id, ageSec.id] : [price.id],
        },
        {
          id: "reference-deviation",
          candidate: null,
          passed: !deviates,
          effect: "hold",
          reason: deviates
            ? `Pool price (${formatFact(pool.price)}) deviates ${formatFact(deviation)} from the reference (${formatFact(price)}), more than ${formatFact(maxDeviation)}${limits.note ? ` (${limits.note})` : ""}; possible manipulation, so the agents hold`
            : `Pool price is within ${formatFact(deviation)} of the reference${limits.note ? ` (at most ${formatFact(maxDeviation)}, ${limits.note})` : ""}`,
          facts: [deviation.id, maxDeviation.id, price.id, pool.price.id],
        },
      ],
    };
  });
}

export interface TrackRecordSummary {
  results: ScoredResult[];
  count: Fact;
  averageVsHold: Fact | null;
  worseThanHold: Fact;
}

/** The vault's last scored decisions (context only; per-agent scores go to ERC-8004 and are not fed back). */
export function trackRecord(
  hand: Hand<"nyx">,
  ports: CouncilPorts,
  chain: ChainKey,
  vault: Hex,
  count = 5,
): Promise<TrackRecordSummary> {
  return hand.use("track_record", { chain, vault, count }, async (fact) => {
    const results = await ports.record.recent(chain, vault, count);
    const average = results.length > 0 ? results.reduce((s, r) => s + r.vsHold, 0) / results.length : null;
    return {
      results,
      count: fact("recent decisions scored", results.length, "count"),
      averageVsHold: average === null ? null : fact("average result vs holding", average, "ratio"),
      worseThanHold: fact("recent decisions worse than holding", results.filter((r) => r.vsHold < 0).length, "count"),
    };
  });
}

export interface GoalCheck {
  status: GoalStatus | null;
  /** How far behind just holding the vault is (0 when ahead), the goal's limit, and the share of it used. */
  loss: Fact | null;
  limit: Fact;
  used: Fact | null;
  /** `goal-loss`: fails from 80% of the limit, for the whole vault, and forces a hold. */
  gate: Gate;
  /** The range offered to the owner when the gate fails (`widenRange`), or null. */
  widen: TickRange | null;
}

/**
 * Where the vault stands against the owner's goal (DES-932), measured from this meeting's vault state at the pool price
 * against the goal's baseline: the vault's tokens now against holding the baseline's. From 80% of the loss limit the
 * agents hold and the owner is offered a wider range to sign (the agents may not change the width alone); at the limit
 * every move stops until the owner acts.
 */
export function goalCheck(
  hand: Hand<"nyx">,
  record: GoalRecord,
  vault: VaultState,
  pool: PoolState,
  snapshotHash: Hex,
  now: () => number,
): Promise<GoalCheck> {
  const { goal } = record;
  return hand.use("goal_status", { goal: { ...goal }, baselineAt: record.baseline.at }, async (fact) => {
    const status = measureGoal(
      record,
      goalReading(vault, pool.info, { price: pool.poolPrice, hash: snapshotHash }),
      new Date(now()).toISOString(),
    );
    const limit = fact("goal loss limit vs holding", goal.lossLimit, "ratio");
    if (!status) {
      return {
        status: null,
        loss: null,
        limit,
        used: null,
        gate: {
          id: "goal-loss",
          candidate: null,
          passed: true,
          effect: "hold",
          reason: "The goal's baseline is worth nothing at this price, so the loss limit cannot be measured",
          facts: [limit.id],
        },
        widen: null,
      };
    }
    const loss = fact("loss vs holding", Math.max(0, -status.vsHold), "ratio");
    const used = fact("share of the goal loss limit used", status.used, "ratio");
    const passed = status.state === "ok";
    const widen = passed ? null : widenRange(vault.range, pool.info.tickSpacing);
    const ask = widen ? "the agents hold and offer you a wider range to sign" : "the agents hold";
    const reason =
      status.state === "ok"
        ? `The vault is ${formatFact(loss)} behind holding, ${formatFact(used)} of the goal's ${formatFact(limit)} limit`
        : status.state === "near"
          ? `The vault is ${formatFact(loss)} behind holding, ${formatFact(used)} of the goal's ${formatFact(limit)} limit: ${ask}`
          : `The vault is ${formatFact(loss)} behind holding, at the goal's ${formatFact(limit)} limit: every move stops and you are asked first`;
    return {
      status,
      loss,
      limit,
      used,
      gate: { id: "goal-loss", candidate: null, passed, effect: "hold", reason, facts: [loss.id, limit.id, used.id] },
      widen,
    };
  });
}

export interface LimitFailure {
  error: "SignatureRequired" | "CooldownActive" | "WidthChanged" | "MoveWidthExceeded" | "TierShareExceeded";
  args: string[];
  reason: string;
}

export interface LimitCheck {
  id: CandidateId;
  /** What the vault would revert with, in the contract's order; the first one is the revert. */
  failures: LimitFailure[];
  /** Estimated swap share of the vault (see `shareGate`). */
  share: Fact;
  shareLimit: Fact;
  shift: Fact;
  shiftLimit: Fact | null;
  /** Unix ms the cooldown ends, or null when no cooldown applies. */
  readyAt: number | null;
  /** The exact tier checks: Tier 0 needs a signature, the width stays, the shift. Cooldown is the `cooldown` gate. */
  gate: Gate;
  /**
   * The tier share, estimated. The vault values the swap at the pool price when the move runs, with its own integer
   * rounding, so a move close to the limit can land on either side. A failed estimate forces a signature unless the
   * vault's own check accepts the move in simulation; the council relaxes it then.
   */
  shareGate: Gate;
  cooldown: Gate;
}

/**
 * The same checks as the FamiliarLimits library (DES-816), in its order: SignatureRequired -> CooldownActive ->
 * WidthChanged -> MoveWidthExceeded -> TierShareExceeded. Tier, cooldown, width and shift are exact (same vault state,
 * same integers). The share is an estimate: the swap's USD value over the vault's, both from the snapshot price,
 * rounded up to a basis point like the contract. `reported` is the share limit the vault itself named in its preview,
 * when it differs from the state read at the start (the tier changed in between); the check and the record then use
 * it. The chain stays the authority: `simulate_move` runs the real transaction.
 */
export function checkLimits(
  hand: Hand<"nyx">,
  vault: VaultState,
  candidate: CandidateRange,
  economics: CandidateEconomics,
  now: number,
  reported?: { bps: number; fact: Fact },
): Promise<LimitCheck> {
  const { id, range } = candidate;
  return hand.use("check_limits", { candidate: id, tier: vault.tier, ...range }, (fact) => {
    const oldWidth = vault.range.tickUpper - vault.range.tickLower;
    const newWidth = range.tickUpper - range.tickLower;
    const shiftTicks = Math.max(
      Math.abs(range.tickLower - vault.range.tickLower),
      Math.abs(range.tickUpper - vault.range.tickUpper),
    );
    const shiftLimitTicks = vault.limits.maxShift === null ? null : vault.limits.maxShift * oldWidth;
    const vaultValue = economics.raw.vaultValue;
    const swapValue = economics.plan.amountUsd;
    const shareBps =
      swapValue <= 0
        ? 0
        : vaultValue > 0
          ? Math.ceil((swapValue / vaultValue) * 10_000 - 1e-9)
          : Number.MAX_SAFE_INTEGER;
    const lastMove = vault.lastMoveAt ? Date.parse(vault.lastMoveAt) : null;
    const readyAt =
      lastMove !== null && vault.limits.cooldownSec !== null ? lastMove + vault.limits.cooldownSec * 1000 : null;

    const share = fact(`${id}: estimated swap share of the vault`, shareBps / 10_000, "ratio");
    const limitBps = reported?.bps ?? vault.limits.shareBps;
    const shareLimit = reported?.fact ?? fact(`Tier ${vault.tier} share limit`, limitBps / 10_000, "ratio");
    const limitName = reported ? "the vault's current limit" : `Tier ${vault.tier} limit`;
    const shift = fact(`${id}: range shift`, shiftTicks, "ticks");
    const shiftLimit =
      shiftLimitTicks === null ? null : fact(`Tier ${vault.tier} shift limit`, shiftLimitTicks, "ticks");

    const failures: LimitFailure[] = [];
    const fail = (error: LimitFailure["error"], args: bigint[]) =>
      failures.push({ error, args: args.map(String), reason: explainError(error, args) });
    if (vault.tier === 0) fail("SignatureRequired", []);
    const cooling = readyAt !== null && now < readyAt;
    if (cooling) fail("CooldownActive", [BigInt(Math.ceil(readyAt / 1000))]);
    if (newWidth !== oldWidth) fail("WidthChanged", [BigInt(newWidth), BigInt(oldWidth)]);
    if (shiftLimitTicks !== null && shiftTicks > shiftLimitTicks) {
      fail("MoveWidthExceeded", [BigInt(shiftTicks), BigInt(shiftLimitTicks)]);
    }
    if (vault.tier !== 0 && shareBps > limitBps) {
      fail("TierShareExceeded", [BigInt(shareBps), BigInt(limitBps)]);
    }

    const tierFailures = failures.filter((f) => f.error !== "CooldownActive" && f.error !== "TierShareExceeded");
    const shareFailure = failures.find((f) => f.error === "TierShareExceeded");
    const cooldownFacts: string[] = [];
    if (cooling) cooldownFacts.push(fact("cooldown left", (readyAt - now) / 1000, "seconds").id);
    const cooldownFailure = failures.find((f) => f.error === "CooldownActive");
    return {
      id,
      failures,
      share,
      shareLimit,
      shift,
      shiftLimit,
      readyAt,
      gate: {
        id: "limits",
        candidate: id,
        passed: tierFailures.length === 0,
        effect: "signature",
        reason:
          tierFailures.length > 0
            ? tierFailures.map((f) => f.reason).join("; ")
            : `Within Tier ${vault.tier} range limits: same width, shift ${formatFact(shift)}${shiftLimit ? ` (limit ${formatFact(shiftLimit)})` : ""}`,
        facts: [shift.id, ...(shiftLimit ? [shiftLimit.id] : [])],
      },
      shareGate: {
        id: "limits",
        candidate: id,
        passed: !shareFailure,
        effect: "signature",
        reason: shareFailure
          ? `By our estimate: ${shareFailure.reason}`
          : `The swap is about ${formatFact(share)} of the vault (${limitName} ${formatFact(shareLimit)})`,
        facts: [share.id, shareLimit.id],
      },
      cooldown: {
        id: "cooldown",
        candidate: null,
        passed: !cooling,
        effect: "hold",
        reason: cooldownFailure ? cooldownFailure.reason : "No cooldown is running",
        facts: cooldownFacts,
      },
    };
  });
}

export interface SwapSizing {
  id: CandidateId;
  /**
   * The prepared transaction for the swap to send: the planned one, or trimmed until the vault's own check accepted
   * it. Its intent carries the swap's raw amount and USD value together; the simulation and the hand-off use exactly
   * these bytes.
   */
  move: PreparedMove;
  /** The planned raw amount when it was trimmed, else null. */
  trimmedFrom: BigIntString | null;
  /** The candidate priced again with the trimmed swap (fees, LVR, cost, score, gain), or null when not trimmed. */
  economics: CandidateEconomics | null;
  /** The raw amounts previewed, in order. */
  tried: BigIntString[];
  /** The limit error the vault reports for `move`, or null when it passes. */
  violation: DecodedRevert | null;
  /** The swap's share of the vault by the vault's own valuation (token1, its rounding). */
  share: Fact | null;
  /**
   * The tier share limit the vault reported (in its `TierShareExceeded`), or null when it never refused the share. It
   * is the vault's limit now, which differs from the one read at the start when the tier changed in between.
   */
  limit: { bps: number; fact: Fact } | null;
}

/** A swap is trimmed by at most this share of itself to fit the vault's rounding; a larger gap is not rounding. */
export const MAX_TRIM_BPS = 100n;
/** Previews per candidate, the first one included. */
export const MAX_PREVIEWS = 4;

/**
 * Sizes the rebalancing swap with the vault's own check (`previewRebalance`) on the prepared move bytes. The vault
 * values the swap at the pool price now, in integers rounded against the swap, so a swap the economics sized right at
 * the tier share can be refused by a few units, more at extreme prices or large raw amounts. When the vault refuses the
 * share, the swap is trimmed to the amount its own numbers allow (its valuation and the limit in its error), one unit
 * less, and previewed again; the last preview left, or a trim past `MAX_TRIM_BPS`, tries that floor. Each try is
 * prepared with its raw amount and USD value together. A trimmed swap is priced again, so the quote, the score and the
 * candidate table describe the swap that is sent. A swap that still fails, or any other limit error, is left as
 * planned: the simulation shows the vault's revert and the owner decides. `shareLimitBps` (the limit read with the
 * vault state) is only the fallback when an error carries no limit. Throws when the prepared bytes are not the vault's
 * move for the intent.
 */
export function previewMove(
  hand: Hand<"nyx">,
  ports: CouncilPorts,
  info: PoolInfo,
  economics: CandidateEconomics,
  hold: CandidateEconomics,
  planned: MoveIntent,
  shareLimitBps: number,
): Promise<SwapSizing> {
  const { id } = economics;
  return hand.use(
    "preview_move",
    { candidate: id, ...planned.to, zeroForOne: planned.swap.zeroForOne, amountIn: planned.swap.amountIn },
    async (fact) => {
      const tried: BigIntString[] = [];
      const look = async (swap: SwapPlan) => {
        const intent = { ...planned, swap };
        const move = await ports.simulator.prepare(intent);
        const wrong = preparedMismatch(move, intent);
        if (wrong) throw new Error(`the prepared move ${wrong}`);
        tried.push(swap.amountIn);
        return { move, preview: await ports.simulator.preview(move) };
      };
      const { zeroForOne } = planned.swap;
      const amount = BigInt(planned.swap.amountIn);
      const floor = amount - (amount * MAX_TRIM_BPS) / 10_000n;
      const first = await look(planned.swap);
      let last = first;
      let reportedBps: bigint | null = null;
      for (let n = 1; n < MAX_PREVIEWS; n++) {
        const refusal = shareRefusal(last.preview);
        if (!refusal) break;
        const limitBps = refusal.limitBps ?? BigInt(shareLimitBps);
        reportedBps = refusal.limitBps ?? reportedBps;
        const current = BigInt(last.move.intent.swap.amountIn);
        const swapValue = BigInt(last.preview.swapValue);
        const vaultValue = BigInt(last.preview.vaultValue);
        if (current <= 0n || swapValue <= 0n) break;
        // The amount the vault's own numbers allow, one unit less, below the last try. The floor when that is past it,
        // and on the last preview left (the floor passes whenever any amount in reach does).
        let next = (current * limitBps * vaultValue) / (10_000n * swapValue) - 1n;
        if (next > current - 1n) next = current - 1n;
        if (next < floor || n === MAX_PREVIEWS - 1) next = floor;
        if (next >= current || next < 0n) break;
        last = await look(swapOf(zeroForOne, next, info, economics.input).plan);
      }
      const lastRefusal = shareRefusal(last.preview);
      if (lastRefusal?.limitBps !== undefined) reportedBps = lastRefusal.limitBps;
      const accepted = lastRefusal ? first : last;
      const trimmed = accepted !== first;
      const swapValue = Number(BigInt(accepted.preview.swapValue));
      const vaultValue = Number(BigInt(accepted.preview.vaultValue));
      let repriced: CandidateEconomics | null = null;
      if (trimmed) {
        const plan = accepted.move.intent.swap;
        const { swap } = swapOf(zeroForOne, BigInt(plan.amountIn), info, economics.input);
        repriced = priceCandidate(fact, id, { ...economics.input, swap }, info, hold, {
          plan,
          note: "swap trimmed to the vault's check",
        });
      }
      const limit =
        reportedBps === null
          ? null
          : {
              bps: Number(reportedBps),
              fact: fact("share limit, from the vault's check", Number(reportedBps) / 10_000, "ratio"),
            };
      return {
        id,
        move: accepted.move,
        trimmedFrom: trimmed ? planned.swap.amountIn : null,
        economics: repriced,
        tried,
        violation: accepted.preview.violation === "0x" ? null : decodeRevert(accepted.preview.violation),
        share:
          vaultValue > 0
            ? fact(`${id}: swap share of the vault, by the vault's preview`, swapValue / vaultValue, "ratio")
            : null,
        limit,
      };
    },
    (out) => ({
      candidate: out.id,
      tried: out.tried,
      amountIn: out.move.intent.swap.amountIn,
      amountUsd: out.move.intent.swap.amountUsd,
      trimmedFrom: out.trimmedFrom,
      violation: out.violation?.error ?? null,
      limitBps: out.limit?.bps ?? null,
      ...(out.economics ? { repriced: economicsSummary(out.economics) } : {}),
    }),
  );
}

/** The vault's tier-share refusal and the limit it names, or null when the preview is not one. */
function shareRefusal(preview: MovePreview): { limitBps?: bigint } | null {
  if (preview.violation === "0x") return null;
  const decoded = decodeRevert(preview.violation);
  if (decoded.error !== "TierShareExceeded") return null;
  const limit = decoded.args.limitBps;
  return typeof limit === "string" && /^\d+$/.test(limit) ? { limitBps: BigInt(limit) } : {};
}

export interface SlippageQuote {
  id: CandidateId;
  slippage: Fact;
  moveCost: Fact;
  /** Score with the quoted slippage: expected fees − expected LVR − this move cost. */
  score: Fact;
  gainOverHold: Fact;
  threshold: Fact;
}

/** Quotes the rebalancing swap (V4Quoter, eth_call) and re-prices the move with the quoted slippage. */
export function quoteSlippage(
  hand: Hand<"nyx">,
  ports: CouncilPorts,
  pool: PoolState,
  economics: CandidateEconomics,
): Promise<SlippageQuote> {
  const { id, raw, plan } = economics;
  return hand.use("quote_slippage", { candidate: id, ...plan }, async (fact) => {
    if (!ports.quoter) throw new Error("no quoter configured");
    const quoted = await ports.quoter.slippageUsd(pool.chain, pool.poolId, plan, pool.poolPrice);
    const moveCost = raw.gasUsd + raw.swapFeeUsd + quoted;
    return {
      id,
      slippage: fact(`${id}: quoted slippage`, quoted, "usd"),
      moveCost: fact(`${id}: move cost with quoted slippage`, moveCost, "usd"),
      score: fact(`${id}: score with quoted slippage`, raw.expectedFees - raw.expectedLvr - moveCost, "usd"),
      gainOverHold: fact(
        `${id}: gain over hold with quoted slippage`,
        economics.gainOverHold.value - (quoted - raw.slippageUsd),
        "usd",
      ),
      threshold: fact(
        `${id}: move threshold with quoted slippage`,
        moveThreshold(moveCost, raw.vaultValue, economics.input.thresholdMultiple),
        "usd",
      ),
    };
  });
}

export interface Simulation {
  id: CandidateId;
  /** The prepared transaction that was simulated; the executor gets exactly this. */
  move: PreparedMove;
  ok: boolean;
  gasUsed: Fact | null;
  revert: DecodedRevert | null;
  gate: Gate;
}

/**
 * Runs the exact move transaction with eth_call: `prepared` (the bytes the vault's preview checked) or, without it,
 * freshly prepared ones. A revert is decoded and its reason goes on the signature card as-is.
 */
export function simulateMove(
  hand: Hand<"nyx">,
  ports: CouncilPorts,
  id: CandidateId,
  intent: MoveIntent,
  prepared?: PreparedMove,
): Promise<Simulation> {
  return hand.use(
    "simulate_move",
    {
      candidate: id,
      vault: intent.vault,
      from: intent.from,
      ...intent.to,
      zeroForOne: intent.swap.zeroForOne,
      amountIn: intent.swap.amountIn,
    },
    async (fact) => {
      const move = prepared ?? (await ports.simulator.prepare(intent));
      const wrong = preparedMismatch(move, intent);
      if (wrong) {
        // Never simulate (or later send) bytes that are not the vault's move: a call that succeeds elsewhere proves
        // nothing about the vault.
        return {
          id,
          move,
          ok: false,
          gasUsed: null,
          revert: null,
          gate: {
            id: "simulation",
            candidate: id,
            passed: false,
            effect: "signature",
            reason: `The prepared move ${wrong}, so it is not simulated and the agents will not send it alone`,
            facts: [],
          },
        };
      }
      const result = await ports.simulator.simulate(move);
      if (result.ok) {
        const gasUsed = result.gasUsed === null ? null : fact(`${id}: simulated gas`, result.gasUsed, "count");
        return {
          id,
          move,
          ok: true,
          gasUsed,
          revert: null,
          gate: {
            id: "simulation",
            candidate: id,
            passed: true,
            effect: "signature",
            reason: "The move went through in simulation",
            facts: gasUsed ? [gasUsed.id] : [],
          },
        };
      }
      const revert = decodeRevert(result.data);
      return {
        id,
        move,
        ok: false,
        gasUsed: null,
        revert,
        gate: { id: "simulation", candidate: id, passed: false, effect: "signature", reason: revert.reason, facts: [] },
      };
    },
  );
}

/**
 * Why a prepared transaction is not the move that was asked for, or null when it is: the calldata must decode as the
 * vault's `rebalance` with the intent's range and swap, and the intent it carries must be the same move.
 */
export function preparedMismatch(move: PreparedMove, intent: MoveIntent): string | null {
  const call = moveCallMismatch(move, intent);
  if (call) return call;
  const i = move.intent;
  const same =
    i.chain === intent.chain &&
    i.vault.toLowerCase() === intent.vault.toLowerCase() &&
    i.from.toLowerCase() === intent.from.toLowerCase() &&
    i.to.tickLower === intent.to.tickLower &&
    i.to.tickUpper === intent.to.tickUpper &&
    i.swap.zeroForOne === intent.swap.zeroForOne &&
    i.swap.amountIn === intent.swap.amountIn;
  return same ? null : "describes a different move than the one asked for";
}

// ---------------------------------------------------------------------------------------------------------------------
// Kit (decision): the only agent that acts.

export function logDecision(
  hand: Hand<"kit">,
  ports: CouncilPorts,
  record: MeetingRecord,
): Promise<{ ref: string | null }> {
  const { decision } = record;
  return hand.use(
    "log_decision",
    { meetingId: record.id, action: decision.action, route: decision.route, candidate: decision.candidate },
    () => ports.act.logDecision(structuredClone(record)),
  );
}

/**
 * The hand-off was refused, here or by the executor: nothing was sent. `expired`: the reference ran out first.
 * `limit`: the executor's own limit check, on the vault as it was right before sending, failed; `detail` says why.
 */
export class HandoffRefused extends Error {
  readonly expired: boolean;
  readonly limit: string | null;

  constructor(message: string, expired = false, limit: string | null = null) {
    super(message);
    this.name = "HandoffRefused";
    this.expired = expired;
    this.limit = limit;
  }
}

/** The executor call failed and the executor could not say whether it took the move. */
export class HandoffUnknown extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HandoffUnknown";
  }
}

/**
 * Hands an in-limit move to the executor (T8): the same prepared transaction Nyx simulated, which the executor
 * simulates once more right before sending. Refused here (nothing reaches the executor) when the transaction is not
 * the decision's move or the reference has expired. The executor refuses a move whose `notAfter` passed before it
 * could send; that comes back as an expired refusal too. When the executor call fails, the executor is asked what
 * became of the move: a lost answer is not "nothing was sent". Throws `HandoffRefused` or `HandoffUnknown`.
 */
export function executeMove(
  hand: Hand<"kit">,
  ports: CouncilPorts,
  decision: CouncilDecision,
  move: PreparedMove,
  terms: HandoffTerms,
  now: () => number,
): Promise<{ status: "accepted"; txHash: Hex | null }> {
  const { intent } = move;
  return hand.use(
    "execute_move",
    { meetingId: decision.meetingId, vault: intent.vault, to: move.to, ...intent.to, notAfter: terms.notAfter },
    async () => {
      if (decision.action !== "move" || decision.route !== "execute" || !decision.to) {
        throw new HandoffRefused("execute_move only takes a move decision routed to execute");
      }
      const same =
        intent.chain === decision.chain &&
        intent.vault.toLowerCase() === decision.vault.toLowerCase() &&
        move.to.toLowerCase() === decision.vault.toLowerCase() &&
        intent.to.tickLower === decision.to.tickLower &&
        intent.to.tickUpper === decision.to.tickUpper;
      if (!same) {
        throw new HandoffRefused("execute_move got a transaction for a different vault, recipient or range");
      }
      const wrong = preparedMismatch(move, intent);
      if (wrong) throw new HandoffRefused(`the prepared move ${wrong}`);
      if (terms.notAfter !== null && !(now() <= Date.parse(terms.notAfter))) {
        throw new HandoffRefused(`the reference price expired at ${terms.notAfter}, before the hand-off`, true);
      }
      let result: HandoffResult;
      try {
        result = await ports.act.execute(decision, move, terms);
      } catch (error) {
        const known = await ports.act.handoffStatus(decision.chain, decision.meetingId).catch(() => null);
        if (known === "accepted") return { status: "accepted" as const, txHash: null };
        if (known === "expired") {
          throw new HandoffRefused(
            `the executor refused the move: the reference price expired at ${terms.notAfter}`,
            true,
          );
        }
        if (known === "not-found") {
          throw new HandoffRefused(`the executor did not take the move: ${errorSummary(error)}`);
        }
        throw new HandoffUnknown(`the hand-off failed and the executor could not confirm it: ${errorSummary(error)}`);
      }
      if (result.status === "refused") {
        throw new HandoffRefused(
          `the executor refused the move: ${result.detail}`,
          result.reason === "expired",
          result.reason === "limit" ? result.detail : null,
        );
      }
      return { status: "accepted" as const, txHash: result.txHash };
    },
  );
}

export function requestSignature(
  hand: Hand<"kit">,
  ports: CouncilPorts,
  draft: SignatureRequestDraft,
): Promise<{ requestId: string }> {
  return hand.use("request_signature", toJson(draft), () => ports.act.requestSignature(draft));
}

/** Only on the owner's chat request ("lower my tier"); passed to the scorer (T10), no meeting. */
export function lowerTier(
  hand: Hand<"kit">,
  ports: CouncilPorts,
  chain: ChainKey,
  vault: Hex,
  from: Tier,
  to: Tier,
  ownerMessage: string,
): Promise<{ from: Tier; to: Tier }> {
  return hand.use("lower_tier", { chain, vault, from, to }, async () => {
    if (ownerMessage.trim() === "") throw new Error("lower_tier runs only on the owner's request");
    if (to >= from) throw new Error(`Tier ${to} is not lower than Tier ${from}`);
    await ports.act.lowerTier(chain, vault, to, ownerMessage);
    return { from, to };
  });
}

/**
 * Kit's reply in the vault's chat. `from` names the agent whose words Kit relays when the owner addressed Lumen or Nyx
 * with "@" (DES-931), so the call's record says whose answer it was.
 */
export function reply(
  hand: Hand<"kit">,
  ports: CouncilPorts,
  chain: ChainKey,
  vault: Hex,
  text: string,
  from: AgentName = "kit",
): Promise<void> {
  const input = from === "kit" ? { chain, vault, text } : { chain, vault, text, from };
  return hand.use("reply", input, () => ports.act.reply(chain, vault, text));
}

function formatFact(fact: Fact): string {
  return formatValue(fact.value, fact.unit);
}
