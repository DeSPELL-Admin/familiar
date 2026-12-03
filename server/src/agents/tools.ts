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
  type CandidateId,
  CHAINS,
  type ChainKey,
  type CouncilDecision,
  type DecodedRevert,
  type Fact,
  type FactUnit,
  type Gate,
  type Hex,
  type Json,
  type MeetingRecord,
  type PoolSnapshot,
  type SignatureRequestDraft,
  type TickRange,
  type Tier,
  type ToolCallRecord,
  type ToolName,
} from "@familiar/shared";
import { FactBook, formatValue } from "./facts.ts";
import {
  backtestInRange,
  type Economics,
  feeMultipleVsWide,
  geometricTwap,
  humanLiquidity,
  moveThreshold,
  realizedVolatility,
  scoreCandidate,
  tickToPrice,
} from "./math.ts";
import type {
  CouncilPorts,
  HourlyBar,
  MoveIntent,
  PoolInfo,
  PreparedMove,
  ReferenceQuote,
  ScoredResult,
  VaultState,
} from "./ports.ts";
import { decodeRevert, errorSummary, explainError } from "./revert.ts";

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
  price: Fact;
  /** The reference price recorded in the snapshot (Pyth on Hedera, mainnet replay on Unichain). */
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
        price: fact("pool price", snapshot.price, "price"),
        snapshotReference: fact("reference price in the snapshot", snapshot.reference.price, "price"),
        feeRate: fact("pool fee rate", info.feePips / 1_000_000, "ratio"),
        volume1hRatio: fact("last-hour volume vs usual", snapshot.volume1hRatio, "multiple"),
      };
    },
  );
}

export interface PriceHistory {
  bars: HourlyBar[];
  prices: number[];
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
      const last = prices.at(-1);
      const dayAgo = prices.at(-25);
      return {
        bars,
        prices,
        hours: fact("hours of price history", prices.length, "hours"),
        twap24h: prices.length > 0 ? fact("24h TWAP", geometricTwap(prices.slice(-24)), "price") : null,
        change24h: last && dayAgo ? fact("24h price change", last / dayAgo - 1, "ratio") : null,
        high: prices.length > 0 ? fact("history high", Math.max(...prices), "price") : null,
        low: prices.length > 0 ? fact("history low", Math.min(...prices), "price") : null,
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
    const last = history.prices.at(-1);
    const prev = history.prices.at(-2);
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
    const P = pool.price.value;
    const Pa = tickToPrice(range.tickLower, pool.info);
    const Pb = tickToPrice(range.tickUpper, pool.info);
    const vol = market.hourlyVol.value;
    const result = backtestInRange(history.prices, Pa / P, Pb / P, horizonHours, vol);
    const wide = backtestInRange(history.prices, 0.9, 1.1, horizonHours, vol);
    return {
      id,
      priceLower: fact(`${id}: lower price`, Pa, "price"),
      priceUpper: fact(`${id}: upper price`, Pb, "price"),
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

export interface CandidateEconomics {
  id: CandidateId;
  raw: Economics;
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
): Promise<CandidateEconomics> {
  const { id } = candidate;
  const isHold = id === "hold";
  return hand.use(
    "move_economics",
    { candidate: id, horizonHours },
    async (fact) => {
      const raw = scoreCandidate({
        price: pool.price.value,
        liquidity: humanLiquidity(vault.liquidity, pool.info),
        idle: {
          amount0: Number(BigInt(vault.idle.amount0)) / 10 ** pool.info.decimals0,
          amount1: Number(BigInt(vault.idle.amount1)) / 10 ** pool.info.decimals1,
        },
        current: {
          Pa: tickToPrice(vault.range.tickLower, pool.info),
          Pb: tickToPrice(vault.range.tickUpper, pool.info),
        },
        candidate: { Pa: backtest.priceLower.value, Pb: backtest.priceUpper.value },
        hold: isHold,
        inRangeRatio: backtest.inRange.value,
        activeLiquidity: pool.activeLiquidity,
        volumePerHourUsd: market.volumePerHour.value,
        feeRate: pool.feeRate.value,
        hourlyVol: market.hourlyVol.value,
        horizonHours,
        gasUsd: isHold ? 0 : await ports.costs.moveGasUsd(pool.chain),
      });
      const gain = hold ? raw.score - hold.raw.score : 0;
      const threshold = isHold ? 0 : moveThreshold(raw.moveCost, raw.vaultValue);
      return {
        id,
        raw,
        vaultValue: fact(isHold ? "vault value" : `${id}: vault value`, raw.vaultValue, "usd"),
        expectedFees: fact(`${id}: expected fees`, raw.expectedFees, "usd"),
        expectedLvr: fact(`${id}: expected LVR`, raw.expectedLvr, "usd"),
        moveCost: fact(`${id}: move cost`, raw.moveCost, "usd"),
        score: fact(`${id}: score`, raw.score, "usd"),
        swapAmount: fact(`${id}: rebalancing swap`, raw.swap.amountUsd, "usd"),
        gainOverHold: fact(`${id}: gain over hold`, gain, "usd"),
        threshold: fact(`${id}: move threshold`, threshold, "usd"),
        exitHours: fact(`${id}: expected time in range`, raw.expectedExitHours, "hours"),
      };
    },
    (out) => ({
      candidate: out.id,
      vaultValue: out.raw.vaultValue,
      swap: out.raw.swap,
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
    }),
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Nyx (risk): read and simulate only.

export interface ReferenceLimits {
  /** Largest pool-vs-reference gap before Nyx suspects manipulation (0.02 = 2%). */
  maxDeviation: number;
  /** Oldest Pyth price Nyx accepts, in seconds. Only Pyth is checked: the Unichain replay price is historic by design. */
  maxAgeSec: number;
}

export interface ReferenceCheck {
  quote: ReferenceQuote | null;
  price: Fact | null;
  /** |pool price / reference - 1|. null when there is no usable reference. */
  deviation: Fact | null;
  ageSec: Fact | null;
  status: "ok" | "missing" | "stale" | "deviates";
  /** reference-missing (forces a signature) and, with a usable reference, reference-deviation (forces hold). */
  gates: Gate[];
}

/** A Pyth publish time this far ahead of our clock is still taken as fresh (clock skew between hosts). */
const CLOCK_SKEW_SEC = 5;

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
    let ageSec: Fact | null = null;
    if (quote.source === "pyth") {
      // Age at the moment of reading. An unreadable timestamp, or one ahead of our clock by more than a little skew,
      // counts as no reference.
      const age = (now() - Date.parse(quote.at)) / 1000;
      if (!Number.isFinite(age) || age < -CLOCK_SKEW_SEC) {
        return {
          quote,
          price,
          deviation: null,
          ageSec: null,
          status: "stale",
          gates: [
            {
              id: "reference-missing",
              candidate: null,
              passed: false,
              effect: "signature",
              reason:
                "The Pyth price has no usable publish time, so there is no fresh reference and the agents will not move alone",
              facts: [price.id],
            },
          ],
        };
      }
      ageSec = fact("Pyth price age", Math.max(0, age), "seconds");
      const maxAge = fact("oldest Pyth price allowed", limits.maxAgeSec, "seconds");
      if (!(ageSec.value <= limits.maxAgeSec)) {
        return {
          quote,
          price,
          deviation: null,
          ageSec,
          status: "stale",
          gates: [
            {
              id: "reference-missing",
              candidate: null,
              passed: false,
              effect: "signature",
              reason: `The Pyth price is ${formatFact(ageSec)} old (limit ${formatFact(maxAge)}), so there is no fresh reference and the agents will not move alone`,
              facts: [ageSec.id, maxAge.id],
            },
          ],
        };
      }
    }
    const deviation = fact("pool price vs reference", Math.abs(pool.price.value / quote.price - 1), "ratio");
    const maxDeviation = fact("largest gap allowed", limits.maxDeviation, "ratio");
    const deviates = deviation.value > limits.maxDeviation;
    return {
      quote,
      price,
      deviation,
      ageSec,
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
            ? `Pool price deviates ${formatFact(deviation)} from the reference (${formatFact(price)}), more than ${formatFact(maxDeviation)}; possible manipulation, so the agents hold`
            : `Pool price is within ${formatFact(deviation)} of the reference`,
          facts: [deviation.id, maxDeviation.id, price.id],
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

export interface LimitFailure {
  error: "SignatureRequired" | "CooldownActive" | "WidthChanged" | "MoveWidthExceeded" | "TierShareExceeded";
  args: string[];
  reason: string;
}

export interface LimitCheck {
  id: CandidateId;
  /** What the vault would revert with, in the contract's order; the first one is the revert. */
  failures: LimitFailure[];
  share: Fact;
  shareLimit: Fact;
  shift: Fact;
  shiftLimit: Fact | null;
  /** Unix ms the cooldown ends, or null when no cooldown applies. */
  readyAt: number | null;
  /** The tier limits (signature, width, shift, share). Cooldown is the separate `cooldown` gate. */
  gate: Gate;
  cooldown: Gate;
}

/**
 * The same checks as the FamiliarLimits library (DES-816), in its order: SignatureRequired -> CooldownActive ->
 * WidthChanged -> MoveWidthExceeded -> TierShareExceeded. The share is rounded up to a basis point like the contract.
 * The chain stays the authority: `simulate_move` runs the real transaction.
 */
export function checkLimits(
  hand: Hand<"nyx">,
  vault: VaultState,
  candidate: CandidateRange,
  economics: CandidateEconomics,
  now: number,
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
    const shareBps = vaultValue > 0 ? Math.ceil((economics.raw.swap.amountUsd / vaultValue) * 10_000 - 1e-9) : 0;
    const lastMove = vault.lastMoveAt ? Date.parse(vault.lastMoveAt) : null;
    const readyAt =
      lastMove !== null && vault.limits.cooldownSec !== null ? lastMove + vault.limits.cooldownSec * 1000 : null;

    const share = fact(`${id}: swap share of the vault`, shareBps / 10_000, "ratio");
    const shareLimit = fact(`Tier ${vault.tier} share limit`, vault.limits.shareBps / 10_000, "ratio");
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
    if (vault.tier !== 0 && shareBps > vault.limits.shareBps) {
      fail("TierShareExceeded", [BigInt(shareBps), BigInt(vault.limits.shareBps)]);
    }

    const tierFailures = failures.filter((f) => f.error !== "CooldownActive");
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
            : `Within Tier ${vault.tier} limits: swap ${formatFact(share)} of the vault (limit ${formatFact(shareLimit)})`,
        facts: [share.id, shareLimit.id, shift.id, ...(shiftLimit ? [shiftLimit.id] : [])],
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
  const { id, raw } = economics;
  return hand.use(
    "quote_slippage",
    { candidate: id, amountUsd: raw.swap.amountUsd, zeroForOne: raw.swap.zeroForOne },
    async (fact) => {
      if (!ports.quoter) throw new Error("no quoter configured");
      const quoted = await ports.quoter.slippageUsd(pool.chain, pool.poolId, raw.swap, pool.price.value);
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
        threshold: fact(`${id}: move threshold with quoted slippage`, moveThreshold(moveCost, raw.vaultValue), "usd"),
      };
    },
  );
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

/** Runs the exact move transaction with eth_call. A revert is decoded and its reason goes on the signature card as-is. */
export function simulateMove(
  hand: Hand<"nyx">,
  ports: CouncilPorts,
  id: CandidateId,
  intent: MoveIntent,
): Promise<Simulation> {
  return hand.use(
    "simulate_move",
    { candidate: id, vault: intent.vault, from: intent.from, ...intent.to },
    async (fact) => {
      const move = await ports.simulator.prepare(intent);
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
 * Hands an in-limit move to the executor (T8): the same prepared transaction Nyx simulated, which the executor
 * simulates once more right before sending.
 */
export function executeMove(
  hand: Hand<"kit">,
  ports: CouncilPorts,
  decision: CouncilDecision,
  move: PreparedMove,
): Promise<{ txHash: Hex | null }> {
  const { intent } = move;
  return hand.use("execute_move", { meetingId: decision.meetingId, vault: intent.vault, ...intent.to }, () => {
    if (decision.action !== "move" || decision.route !== "execute" || !decision.to) {
      throw new Error("execute_move only takes a move decision routed to execute");
    }
    const same =
      intent.chain === decision.chain &&
      intent.vault.toLowerCase() === decision.vault.toLowerCase() &&
      intent.to.tickLower === decision.to.tickLower &&
      intent.to.tickUpper === decision.to.tickUpper;
    if (!same) throw new Error("execute_move got a transaction for a different vault or range than the decision");
    return ports.act.execute(decision, move);
  });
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

export function reply(
  hand: Hand<"kit">,
  ports: CouncilPorts,
  chain: ChainKey,
  vault: Hex,
  text: string,
): Promise<void> {
  return hand.use("reply", { chain, vault, text }, () => ports.act.reply(chain, vault, text));
}

function formatFact(fact: Fact): string {
  return formatValue(fact.value, fact.unit);
}
