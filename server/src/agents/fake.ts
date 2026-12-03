/**
 * In-memory stand-ins for the council's ports, used by the tests and the demo until the collector, replayer, contracts,
 * executor, HCS log and signature flow are wired in. The fake vault enforces the tier limits the way FamiliarLimits
 * (DES-816) does and reverts through a v4 hook, so the simulation path decodes real revert bytes.
 */
import {
  type AgentName,
  type ChainKey,
  type CouncilDecision,
  type Fact,
  type Hex,
  type MeetingRecord,
  type PoolSnapshot,
  type SignatureRequestDraft,
  type Tier,
  tierPolicy,
} from "@familiar/shared";
import { encodeErrorResult, encodeFunctionData, keccak256, maxUint160, toFunctionSelector, toHex } from "viem";
import {
  centeredRange,
  positionAmounts,
  priceToTick,
  realizedVolatility,
  slippageToken1,
  tickToPrice,
  usdPerToken1,
  valuePerLiquidity,
} from "./math.ts";
import { type ModelRequest, ScriptedModel } from "./model.ts";
import type {
  CouncilPorts,
  HandoffTerms,
  HourlyBar,
  MoveIntent,
  MovePreview,
  PoolInfo,
  PreparedMove,
  ReferenceQuote,
  ScoredResult,
  SimulationResult,
  VaultState,
} from "./ports.ts";
import { FAMILIAR_ERRORS, V4_ERRORS } from "./revert.ts";
import { VAULT_MOVE_ABI } from "./simulate.ts";
import { quoteToken } from "./tools.ts";

export const DEMO_POOL: PoolInfo = {
  decimals0: 18,
  decimals1: 6,
  symbol0: "tWETH",
  symbol1: "tUSDC",
  feePips: 3000,
  tickSpacing: 60,
  base: "currency0",
};

const Q64 = 2n ** 64n;

/** Last step's absolute log return divided by the average one over the series (1 when flat or too short). */
function hourlyMoveRatio(prices: readonly number[]): number {
  const moves: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    const [a, b] = [prices[i - 1], prices[i]];
    if (a && b && a > 0 && b > 0) moves.push(Math.abs(Math.log(b / a)));
  }
  const usual = moves.reduce((s, m) => s + m, 0) / Math.max(1, moves.length);
  const last = moves.at(-1);
  return last === undefined || usual === 0 ? 1 : last / usual;
}

/** a * b / d rounded down or up (FullMath.mulDiv / mulDivRoundingUp). */
function mulDiv(a: bigint, b: bigint, d: bigint, roundUp: boolean): bigint {
  const q = (a * b) / d;
  return roundUp && (a * b) % d !== 0n ? q + 1n : q;
}

/**
 * DES-816 `_token0ValueX64`: amount0 in token1 times 2^64 at a sqrt price, rounded once below sqrt price 2^128 and
 * twice in the same direction above it.
 */
function token0ValueX64(amount0: bigint, sqrtPriceX96: bigint, roundUp: boolean): bigint {
  const s = sqrtPriceX96;
  if (s < 2n ** 128n) return mulDiv(amount0, s * s, Q64 * Q64, roundUp);
  return mulDiv(amount0, mulDiv(s, s, Q64, roundUp), Q64, roundUp);
}

/** DES-816 `_valuation`: the swap input (rounded up) and the vault (rounded down) in token1 times 2^64. */
export function vaultValuation(
  holdings: { amount0: bigint; amount1: bigint },
  sqrtPriceX96: bigint,
  swap: { zeroForOne: boolean; amountIn: bigint },
): { swapX64: bigint; vaultX64: bigint } {
  return {
    vaultX64: token0ValueX64(holdings.amount0, sqrtPriceX96, false) + holdings.amount1 * Q64,
    swapX64: swap.zeroForOne ? token0ValueX64(swap.amountIn, sqrtPriceX96, true) : swap.amountIn * Q64,
  };
}

/**
 * The tier share as FamiliarVault (DES-816) computes it: the swap input valued in token1 rounded up, the vault (position
 * plus idle, raw amounts) rounded down, the share in basis points rounded up (`FamiliarLimits.checkShare`).
 */
export function vaultShareBps(
  holdings: { amount0: bigint; amount1: bigint },
  sqrtPriceX96: bigint,
  swap: { zeroForOne: boolean; amountIn: bigint },
): bigint {
  if (swap.amountIn === 0n) return 0n;
  const { swapX64, vaultX64 } = vaultValuation(holdings, sqrtPriceX96, swap);
  return vaultX64 === 0n ? BigInt(Number.MAX_SAFE_INTEGER) : mulDiv(swapX64, 10_000n, vaultX64, true);
}

/** sqrtPriceX96 for a human price (token1 per token0), as the fake snapshot reports it. */
function sqrtPriceX96(price: number, info: PoolInfo): bigint {
  return BigInt(Math.round(Math.sqrt(price * 10 ** (info.decimals1 - info.decimals0)) * 2 ** 96));
}

const raw = (amount: number, decimals: number) => BigInt(Math.floor(Math.max(0, amount) * 10 ** decimals));

/** Human liquidity -> raw v4 liquidity for an 18/6 pool. */
const LIQUIDITY_SCALE = (info: PoolInfo) => 10 ** ((info.decimals0 + info.decimals1) / 2);

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface HistoryOptions {
  hours: number;
  endPrice: number;
  /** ISO time of the last bar. */
  endTime: string;
  hourlyVol: number;
  /** Log drift per hour over the last `trendHours` hours. */
  drift?: number;
  trendHours?: number;
  volumeUsd: number;
  seed?: number;
  /** Replaces the last hour's move (a spike), as a fraction. */
  lastHourMove?: number;
  /** Block of the last bar (the snapshot's block); 2-second blocks before it. */
  endBlock?: number;
}

/** Block number of the fake snapshots. */
export const SNAPSHOT_BLOCK = 1_000_000;
const BLOCKS_PER_HOUR = 1800;

/** Deterministic hourly bars ending at `endPrice`. */
export function syntheticHistory(o: HistoryOptions): HourlyBar[] {
  const rand = mulberry32(o.seed ?? 7);
  const normal = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  const trendFrom = o.hours - (o.trendHours ?? 24);
  const prices: number[] = [1];
  for (let i = 1; i < o.hours; i++) {
    const drift = i >= trendFrom ? (o.drift ?? 0) : 0;
    prices.push((prices[i - 1] as number) * Math.exp(drift + o.hourlyVol * normal()));
  }
  if (o.lastHourMove !== undefined && prices.length >= 2) {
    prices[prices.length - 1] = (prices.at(-2) as number) * (1 + o.lastHourMove);
  }
  const scale = o.endPrice / (prices.at(-1) as number);
  const end = Date.parse(o.endTime);
  const endBlock = o.endBlock ?? SNAPSHOT_BLOCK;
  return prices.map((p, i) => ({
    t: new Date(end - (o.hours - 1 - i) * 3_600_000).toISOString(),
    price: p * scale,
    volumeUsd: o.volumeUsd * (0.7 + 0.6 * rand()),
    block: endBlock - (o.hours - 1 - i) * BLOCKS_PER_HOUR,
  }));
}

interface FakePool {
  chain: ChainKey;
  poolId: Hex;
  info: PoolInfo;
  price: number;
  bars: HourlyBar[];
  reference: ReferenceQuote | null;
  /** Other LPs' active liquidity at the current price, human units. */
  othersLiquidity: number;
}

interface FakeVault extends VaultState {
  chain: ChainKey;
  poolId: Hex;
}

export interface AddVault {
  chain: ChainKey;
  poolId: Hex;
  address: Hex;
  tier: Tier;
  /** Center price of the current range. */
  center: number;
  widthTicks: number;
  valueUsd: number;
  /** Extra quote tokens (USD) the vault holds outside the position. */
  idleUsd?: number;
  lastMoveAt?: string | null;
}

const key = (chain: ChainKey, id: Hex) => `${chain}:${id.toLowerCase()}`;
const HOOK: Hex = "0x0000000000000000000000000000000000000a80";
const BEFORE_ADD = toFunctionSelector(
  "beforeAddLiquidity(address,(address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)",
);

/** Wrap a FamiliarLimits error the way the v4 PoolManager wraps a reverting hook. */
export function hookRevert(errorName: string, args: readonly bigint[]): Hex {
  const inner = encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName, args } as Parameters<typeof encodeErrorResult>[0]);
  return encodeErrorResult({
    abi: V4_ERRORS,
    errorName: "WrappedError",
    args: [HOOK, BEFORE_ADD, inner, encodeErrorResult({ abi: V4_ERRORS, errorName: "HookCallFailed" })],
  });
}

/** One fake world: pools, vaults, a fake vault contract and recorders for Kit's side effects. */
export class FakeWorld {
  now: number;
  gasUsd = 0.4;
  /** Set to quote slippage as this multiple of the constant-liquidity estimate; null = no quoter. */
  quoterFactor: number | null = null;
  readonly pools = new Map<string, FakePool>();
  readonly vaults = new Map<string, FakeVault>();
  readonly scored = new Map<string, ScoredResult[]>();
  readonly executed: { decision: CouncilDecision; intent: MoveIntent; move: PreparedMove; terms: HandoffTerms }[] = [];
  /**
   * Make the executor call fail: "before" it took the move, or "after" (it took the move but the answer was lost).
   * `statusFails` makes the follow-up status question fail too.
   */
  executeFails: "before" | "after" | null = null;
  statusFails = false;
  /** Runs inside `execute` before anything else (for example to move the clock). */
  onExecute: (() => void) | null = null;
  readonly signatures: SignatureRequestDraft[] = [];
  readonly logged: MeetingRecord[] = [];
  readonly lowered: { vault: Hex; toTier: Tier; reason: string }[] = [];
  readonly replies: { vault: Hex; text: string }[] = [];
  readonly meetings: MeetingRecord[] = [];
  /** Prepared moves simulated and previewed, in order: the exact bytes. */
  readonly simulated: PreparedMove[] = [];
  readonly previewed: PreparedMove[] = [];
  /** Hand-offs the executor refused, by meeting id. */
  readonly refused = new Map<string, "expired">();
  /** The vault's sqrt price for its own checks, when a test needs one the human price cannot express. */
  sqrtPriceOverride: bigint | null = null;

  constructor(now: number) {
    this.now = now;
  }

  addPool(pool: FakePool): void {
    this.pools.set(key(pool.chain, pool.poolId), pool);
  }

  pool(chain: ChainKey, poolId: Hex): FakePool {
    const pool = this.pools.get(key(chain, poolId));
    if (!pool) throw new Error(`no pool ${poolId}`);
    return pool;
  }

  vault(chain: ChainKey, address: Hex): FakeVault {
    const vault = this.vaults.get(key(chain, address));
    if (!vault) throw new Error(`no vault ${address}`);
    return vault;
  }

  addVault(v: AddVault): FakeVault {
    const pool = this.pool(v.chain, v.poolId);
    const range = centeredRange(priceToTick(v.center, pool.info), v.widthTicks, pool.info.tickSpacing);
    const perL = valuePerLiquidity(
      pool.price,
      tickToPrice(range.tickLower, pool.info),
      tickToPrice(range.tickUpper, pool.info),
    );
    const quote = quoteToken(pool.info);
    const L = v.valueUsd / (perL * usdPerToken1(pool.price, quote));
    const idleRaw = raw(v.idleUsd ?? 0, quote === "token1" ? pool.info.decimals1 : pool.info.decimals0).toString();
    const policy = tierPolicy(v.tier);
    const vault: FakeVault = {
      chain: v.chain,
      poolId: v.poolId,
      owner: "0x00000000000000000000000000000000000000a1",
      agent: "0x00000000000000000000000000000000000000b2",
      range,
      liquidity: BigInt(Math.round(L * LIQUIDITY_SCALE(pool.info))).toString(),
      idle: quote === "token1" ? { amount0: "0", amount1: idleRaw } : { amount0: idleRaw, amount1: "0" },
      tier: v.tier,
      limits: {
        shareBps: Math.round(policy.share * 10_000),
        maxShift: policy.maxShift,
        cooldownSec: policy.cooldownMin === null ? null : policy.cooldownMin * 60,
      },
      lastMoveAt: v.lastMoveAt ?? null,
    };
    this.vaults.set(key(v.chain, v.address), vault);
    return vault;
  }

  /** The pool as the collector would snapshot it now. */
  snapshot(chain: ChainKey, poolId: Hex, hash?: Hex): PoolSnapshot {
    const pool = this.pool(chain, poolId);
    const { info, price } = pool;
    let ours = 0;
    for (const v of this.vaults.values()) {
      if (v.chain !== chain || v.poolId.toLowerCase() !== poolId.toLowerCase()) continue;
      const Pa = tickToPrice(v.range.tickLower, info);
      const Pb = tickToPrice(v.range.tickUpper, info);
      if (price > Pa && price < Pb) ours += Number(BigInt(v.liquidity)) / LIQUIDITY_SCALE(info);
    }
    const prices = pool.bars.map((b) => b.price);
    const day = pool.bars.slice(-24);
    const usual = day.reduce((s, b) => s + b.volumeUsd, 0) / Math.max(1, day.length);
    const body = {
      chain,
      poolId,
      blockNumber: SNAPSHOT_BLOCK,
      observedAt: new Date(this.now).toISOString(),
      sqrtPriceX96: sqrtPriceX96(price, info).toString(),
      tick: Math.floor(priceToTick(price, info)),
      liquidity: BigInt(Math.round((pool.othersLiquidity + ours) * LIQUIDITY_SCALE(info))).toString(),
      price,
      reference: pool.reference ?? {
        source: chain === "hedera-testnet" ? ("pyth" as const) : ("mainnet-replay" as const),
        // Quote per base, like the replayer.
        price: info.base === "currency0" ? price : 1 / price,
        at: new Date(this.now).toISOString(),
      },
      volume1hRatio: usual > 0 ? (pool.bars.at(-1)?.volumeUsd ?? 0) / usual : 0,
      volatility24h: realizedVolatility(prices.slice(-25)) * Math.sqrt(24),
      // Hourly bars only: last hour's absolute log return against the day's average one.
      volatility1hRatio: hourlyMoveRatio(prices.slice(-25)),
    };
    return { ...body, hash: hash ?? keccak256(toHex(JSON.stringify(body))) };
  }

  /** The vault's move transaction as the executor would encode it (here: a hash of the intent). */
  /** `FamiliarVault.rebalance(MoveRequest)` for the intent, with an open price window and no minimum out. */
  prepare(intent: MoveIntent): PreparedMove {
    const data = encodeFunctionData({
      abi: VAULT_MOVE_ABI,
      functionName: "rebalance",
      args: [
        {
          tickLower: intent.to.tickLower,
          tickUpper: intent.to.tickUpper,
          swap: { zeroForOne: intent.swap.zeroForOne, amountIn: BigInt(intent.swap.amountIn), minAmountOut: 0n },
          minSqrtPriceX96: 0n,
          maxSqrtPriceX96: maxUint160,
        },
      ],
    });
    return { intent, to: intent.vault, data, value: "0" };
  }

  /** The fake vault contract: FamiliarLimits checks in the library's order, reverting through the hook. */
  simulate(move: PreparedMove): SimulationResult {
    const { intent } = move;
    if (move.data !== this.prepare(intent).data) throw new Error("calldata does not match the intent");
    this.simulated.push(move);
    const { violation } = this.#check(intent);
    return violation ? { ok: false, data: hookRevert(violation.name, violation.args) } : { ok: true, gasUsed: 412_000 };
  }

  /** FamiliarVault.previewRebalance: the limit error (unwrapped, as the vault returns it) and its own valuation. */
  preview(move: PreparedMove): MovePreview {
    const { intent } = move;
    if (move.data !== this.prepare(intent).data) throw new Error("calldata does not match the intent");
    this.previewed.push(move);
    const { violation, swapX64, vaultX64 } = this.#check(intent);
    return {
      violation: violation
        ? encodeErrorResult({
            abi: FAMILIAR_ERRORS,
            errorName: violation.name,
            args: violation.args,
          } as Parameters<typeof encodeErrorResult>[0])
        : "0x",
      // `_inToken1`: the swap rounded up, the vault down.
      swapValue: (swapX64 / Q64 + (swapX64 % Q64 === 0n ? 0n : 1n)).toString(),
      vaultValue: (vaultX64 / Q64).toString(),
    };
  }

  /** FamiliarLimits.check for the agent's move, in its order, with the vault's integer valuation. */
  #check(intent: MoveIntent): {
    violation: { name: string; args: bigint[] } | null;
    swapX64: bigint;
    vaultX64: bigint;
  } {
    const v = this.vault(intent.chain, intent.vault);
    const pool = this.pool(v.chain, v.poolId);
    const { info, price } = pool;
    const L = Number(BigInt(v.liquidity)) / LIQUIDITY_SCALE(info);
    const Pa = tickToPrice(v.range.tickLower, info);
    const Pb = tickToPrice(v.range.tickUpper, info);
    const inPosition = positionAmounts(L, price, Pa, Pb);
    // Like FamiliarVault: the value counts the idle balances too.
    const holdings = {
      amount0: raw(inPosition.amount0, info.decimals0) + BigInt(v.idle.amount0),
      amount1: raw(inPosition.amount1, info.decimals1) + BigInt(v.idle.amount1),
    };
    const sqrtPrice = this.sqrtPriceOverride ?? sqrtPriceX96(price, info);
    const swap = { zeroForOne: intent.swap.zeroForOne, amountIn: BigInt(intent.swap.amountIn) };
    const { swapX64, vaultX64 } = vaultValuation(holdings, sqrtPrice, swap);
    const found = (name: string, args: bigint[]) => ({ violation: { name, args }, swapX64, vaultX64 });

    const oldWidth = v.range.tickUpper - v.range.tickLower;
    const newWidth = intent.to.tickUpper - intent.to.tickLower;
    if (v.tier === 0) return found("SignatureRequired", []);
    if (v.lastMoveAt && v.limits.cooldownSec !== null) {
      const readyAt = Math.floor(Date.parse(v.lastMoveAt) / 1000) + v.limits.cooldownSec;
      if (this.now / 1000 < readyAt) return found("CooldownActive", [BigInt(readyAt)]);
    }
    if (newWidth !== oldWidth) return found("WidthChanged", [BigInt(newWidth), BigInt(oldWidth)]);
    const shift = Math.max(
      Math.abs(intent.to.tickLower - v.range.tickLower),
      Math.abs(intent.to.tickUpper - v.range.tickUpper),
    );
    if (v.limits.maxShift !== null && shift > v.limits.maxShift * oldWidth) {
      return found("MoveWidthExceeded", [BigInt(shift), BigInt(v.limits.maxShift * oldWidth)]);
    }
    const shareBps = vaultShareBps(holdings, sqrtPrice, swap);
    if (shareBps > BigInt(v.limits.shareBps)) return found("TierShareExceeded", [shareBps, BigInt(v.limits.shareBps)]);
    return { violation: null, swapX64, vaultX64 };
  }

  ports(): CouncilPorts {
    return {
      pools: {
        info: async (chain, poolId) => this.pool(chain, poolId).info,
        hourly: async (chain, poolId, hours, atBlock) =>
          this.pool(chain, poolId)
            .bars.filter((b) => b.block <= atBlock)
            .slice(-hours),
      },
      vaults: {
        read: async (chain, vault) => {
          const { chain: _c, ...state } = this.vault(chain, vault);
          return structuredClone(state);
        },
      },
      reference: { read: async (chain, poolId) => this.pool(chain, poolId).reference },
      simulator: {
        prepare: async (intent) => this.prepare(intent),
        simulate: async (move) => this.simulate(move),
        preview: async (move) => this.preview(move),
      },
      quoter:
        this.quoterFactor === null
          ? null
          : {
              slippageUsd: async (chain, poolId, swap, price) => {
                // V4Quoter quotes the exact input the vault sends: the raw amount of the sold token.
                const { info } = this.pool(chain, poolId);
                const usd = usdPerToken1(price, quoteToken(info));
                const sold = Number(BigInt(swap.amountIn)) / 10 ** (swap.zeroForOne ? info.decimals0 : info.decimals1);
                const amount1 = swap.zeroForOne ? sold * price : sold;
                const lost = slippageToken1(
                  { zeroForOne: swap.zeroForOne, amount1, amountIn: sold },
                  price,
                  this.pool(chain, poolId).othersLiquidity,
                );
                return lost * usd * (this.quoterFactor ?? 1);
              },
            },
      costs: { moveGasUsd: async () => this.gasUsd },
      record: { recent: async (chain, vault, count) => (this.scored.get(key(chain, vault)) ?? []).slice(-count) },
      act: {
        execute: async (decision, move, terms) => {
          this.onExecute?.();
          if (this.executeFails === "before") throw new Error("executor unreachable");
          if (terms.notAfter !== null && this.now > Date.parse(terms.notAfter)) {
            this.refused.set(decision.meetingId, "expired");
            if (this.executeFails === "after") throw new Error("connection reset");
            return { status: "refused" as const, reason: "expired" as const, detail: `past ${terms.notAfter}` };
          }
          this.executed.push({ decision, intent: move.intent, move, terms });
          if (this.executeFails === "after") throw new Error("connection reset");
          return { status: "accepted" as const, txHash: keccak256(toHex(`tx:${decision.meetingId}`)) };
        },
        handoffStatus: async (_chain, meetingId) => {
          if (this.statusFails) throw new Error("executor unreachable");
          if (this.executed.some((e) => e.decision.meetingId === meetingId)) return "accepted";
          return this.refused.get(meetingId) ?? "not-found";
        },
        requestSignature: async (draft) => {
          this.signatures.push(draft);
          return { requestId: `sig-${this.signatures.length}` };
        },
        logDecision: async (record) => {
          this.logged.push(record);
          return { ref: `0.0.5001@${this.logged.length}` };
        },
        lowerTier: async (_chain, vault, toTier, reason) => {
          this.lowered.push({ vault, toTier, reason });
        },
        reply: async (_chain, vault, text) => {
          this.replies.push({ vault, text });
        },
      },
      meetings: {
        latest: async (chain, vault) =>
          this.meetings.findLast((m) => m.chain === chain && m.vault.toLowerCase() === vault.toLowerCase()) ?? null,
        save: async (record) => {
          this.meetings.push(record);
        },
      },
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// A scripted model for the demo and tests: plausible statements that cite facts by id, chosen from the facts' labels.

const byLabel = (facts: readonly Fact[], label: string) => facts.find((f) => f.label === label);
/**
 * A citation. A statement never goes out with an empty slot: a missing fact fails the model call, and the council
 * writes its code statement from the facts instead.
 */
const ref = (fact: Fact | undefined) => {
  if (!fact) throw new Error("the statement needs a fact the meeting does not have");
  return `{${fact.id}}`;
};

/**
 * The final numbers per candidate, as the council lists them in the prompt (`spot: ticks …, fees {F7}, …`), by name:
 * the quoted cost and gain when there is a quote, the trimmed swap when the vault trimmed it.
 */
function candidateFacts(prompt: string, facts: readonly Fact[]): Map<string, Map<string, Fact>> {
  const byId = new Map(facts.map((f) => [f.id, f]));
  const out = new Map<string, Map<string, Fact>>();
  for (const line of prompt.matchAll(/^([a-z]+): ticks [^\n]*$/gm)) {
    const named = new Map<string, Fact>();
    for (const part of line[0].split(", ")) {
      const m = /^([a-z][a-zA-Z' -]*?) \{([A-Z]\d+)\}/.exec(part);
      const fact = m && byId.get(m[2] as string);
      if (m && fact) named.set(m[1] as string, fact);
    }
    out.set(line[1] as string, named);
  }
  return out;
}

/** The candidate with the largest final gain over hold, and its final numbers. */
function bestCandidate(lines: Map<string, Map<string, Fact>>): Map<string, Fact> | undefined {
  let best: Map<string, Fact> | undefined;
  for (const [id, named] of lines) {
    const gain = named.get("gain over hold");
    if (id === "hold" || !gain) continue;
    if (!best || gain.value > (best.get("gain over hold")?.value ?? Number.NEGATIVE_INFINITY)) best = named;
  }
  return best;
}

function failedGates(prompt: string): { id: string; candidate: string | null }[] {
  return [...prompt.matchAll(/^FAILED ([a-z-]+)(?: \(([a-z]+)\))?:/gm)].map((m) => ({
    id: m[1] as string,
    candidate: m[2] ?? null,
  }));
}

export function demoAnswer(request: ModelRequest): unknown {
  const { facts, prompt } = request;
  const f = (label: string) => byLabel(facts, label);
  const lines = candidateFacts(prompt, facts);
  switch (request.task) {
    case "analysis": {
      const change = f("24h price change");
      const lastHour = f("last-hour price move");
      const hourly = f("hourly volatility");
      const spike = lastHour && hourly && Math.abs(lastHour.value) > 3 * hourly.value;
      if (spike) {
        return {
          read: "spike",
          proposed: ["twap", "reference"],
          statement: `The price jumped ${ref(lastHour)} in the last hour against hourly volatility of ${ref(hourly)}. I would not chase it: scoring ranges centered on the TWAP ${ref(f("24h TWAP"))} and the reference ${ref(f("reference price in the snapshot (token1 per token0)"))}.`,
        };
      }
      const daily = f("daily volatility");
      const trending = change && daily && Math.abs(change.value) > daily.value;
      return {
        read: trending ? (change.value > 0 ? "trend-up" : "trend-down") : "range-bound",
        proposed: ["spot", "twap", "reference"],
        statement: `The price moved ${ref(change)} over the last day against daily volatility of ${ref(daily)}, and trades at ${ref(f("pool price"))}. I propose re-centering on spot, the TWAP ${ref(f("24h TWAP"))} or the reference.`,
      };
    }
    case "risk": {
      const failed = failedGates(prompt);
      const has = (id: string) => failed.find((g) => g.id === id);
      const worthIt = [...prompt.matchAll(/^passed economics \(([a-z]+)\)/gm)].map((m) => m[1] as string);
      if (has("reference-deviation")) {
        return {
          verdict: "oppose",
          statement: `The pool sits ${ref(f("pool price vs reference"))} away from the reference; that looks like a pushed price, not a market move. Hold.`,
        };
      }
      if (has("reference-missing")) {
        return {
          verdict: "oppose",
          statement: `The Pyth price is ${ref(f("Pyth price age"))} old, so we have no fresh reference. The owner should sign any move.`,
        };
      }
      if (has("cooldown")) {
        return {
          verdict: "oppose",
          statement: `The last move was too recent; the cooldown has ${ref(f("cooldown left"))} left.`,
        };
      }
      const blocked =
        failed.find((g) => g.id === "simulation") ??
        failed.find((g) => g.id === "limits" && g.candidate !== null && worthIt.includes(g.candidate));
      if (blocked?.candidate) {
        const c = lines.get(blocked.candidate);
        return {
          verdict: "oppose",
          statement: `Moving to ${blocked.candidate} swaps ${ref(c?.get("share"))} of the vault, over the ${ref(c?.get("share limit"))} this tier may move alone, and the simulation reverted. The owner has to sign it.`,
        };
      }
      if (worthIt.length === 0) {
        const best = bestCandidate(lines);
        return {
          verdict: "oppose",
          statement: `The best move gains only ${ref(best?.get("gain over hold"))} against a ${ref(best?.get("threshold"))} threshold. Being out of range alone is no reason to pay for a swap.`,
        };
      }
      const pick = worthIt[0] as string;
      return {
        verdict: "pass",
        statement: `Moving to ${pick} costs ${ref(lines.get(pick)?.get("move cost"))}; if the ${ref(f("24h price change"))} run reverses we pay to re-center again, but the gain clears the bar and the simulation went through.`,
      };
    }
    case "decision": {
      const choice = request.options?.[0] ?? "hold";
      const failed = failedGates(prompt);
      if (choice === "hold") {
        if (failed.some((g) => g.id === "reference-deviation")) {
          return {
            choice,
            statement: `Holding: the pool is ${ref(f("pool price vs reference"))} off the reference, so a move now would follow a pushed price.`,
          };
        }
        if (failed.some((g) => g.id === "cooldown")) {
          return {
            choice,
            statement: `Holding until the contract cooldown ends, ${ref(f("cooldown left"))} from now.`,
          };
        }
        const best = bestCandidate(lines);
        return {
          choice,
          statement: `Holding: the best move gains ${ref(best?.get("gain over hold"))} over holding, under the ${ref(best?.get("threshold"))} threshold, even though the price has left the range.`,
        };
      }
      const signing = failed.some(
        (g) =>
          (g.id === "limits" || g.id === "simulation" || g.id === "reference-missing") &&
          (g.candidate === choice || g.candidate === null),
      );
      const c = lines.get(choice);
      return {
        choice,
        statement: signing
          ? `Re-centering on ${choice} gains ${ref(c?.get("gain over hold"))} over holding, above the ${ref(c?.get("threshold"))} threshold, but it is outside what the agents may do alone, so I am asking you to sign.`
          : `Re-centering on ${choice}: it gains ${ref(c?.get("gain over hold"))} over holding against a ${ref(c?.get("threshold"))} threshold, with ${ref(c?.get("in range"))} expected time in range.`,
      };
    }
    case "answer": {
      // The decision's own numbers, as the council lists them for the answer.
      const line = /^The decision's numbers: (.*)$/m.exec(prompt)?.[1] ?? "";
      const cited = (name: string) => {
        const id = new RegExp(`${name} \\{([A-Z]\\d+)\\}`).exec(line)?.[1];
        return facts.find((x) => x.id === id);
      };
      const gain = cited("gain over hold");
      return {
        reply: gain
          ? `In the last meeting the chosen range gained ${ref(gain)} over holding, against a ${ref(cited("threshold"))} threshold.`
          : `The last meeting found the pool at ${ref(f("pool price"))} and held.`,
      };
    }
  }
}

export function demoModel(): ScriptedModel {
  return new ScriptedModel(demoAnswer);
}

/** Model calls per agent, for tests. */
export function callsBy(model: ScriptedModel): Record<AgentName, number> {
  const counts: Record<AgentName, number> = { lumen: 0, nyx: 0, kit: 0 };
  for (const call of model.calls) counts[call.agent]++;
  return counts;
}
