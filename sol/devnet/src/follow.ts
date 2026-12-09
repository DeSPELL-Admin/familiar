/**
 * The price-follow bot's logic, free of chain and network details so it can be tested with fakes:
 * each tick reads the pool and the CoinGecko reference, swaps toward the reference when the gap is over the
 * deadband, reads the pool again and appends one record.
 */
import { driftPct, type FollowPoolState, type FollowSwap, planFollowSwap, sqrtPriceX64ToPrice } from "./pool-math.ts";
import type { ReferencePrice } from "./reference.ts";

/** Token A of our pools ("SOL", "JUP"), or the test USDC they are quoted in. */
export type SwapSymbol = "SOL" | "JUP" | "USDC";

/** One line of the bot's JSON-lines log. */
export interface FollowRecord {
  /** Tick time, ISO-8601. */
  t: string;
  pool: string;
  /** USD per token A from CoinGecko; null if none has been fetched yet. */
  referencePrice: number | null;
  referenceUpdatedAt: string | null;
  referenceAgeSec: number | null;
  /** USDC per token A in our pool before any swap this tick. */
  poolPriceBefore: number;
  /** Signed gap before the swap, percent (+ = pool above the reference). */
  driftBeforePct: number | null;
  /** dry-run: a swap was due but the bot only reads (`swap` holds the plan, with no signature). */
  action: "hold" | "swap" | "dry-run" | "stale-reference" | "error";
  /** `input`: token A's symbol or "USDC". */
  swap?: { input: SwapSymbol; amount: number; capped: boolean; signature: string };
  poolPriceAfter?: number;
  driftAfterPct?: number;
  error?: string;
}

export interface FollowSettings {
  pool: string;
  /** Swap only when |drift| is over this (percent). */
  deadbandPct: number;
  /** Don't swap toward a reference older than this. */
  maxReferenceAgeMs: number;
  /** Fetch the reference again when the cached one was fetched longer ago than this. */
  referenceRefreshMs: number;
  /** Token A's symbol in the log (default "SOL"). */
  symbolA?: "SOL" | "JUP";
  /** Largest single swap, raw units of token A (lamports for SOL) and USDC base units. */
  maxInputA: bigint;
  maxInputB: bigint;
  /** Plan swaps but never send them (no key needed). */
  dryRun?: boolean;
}

export interface FollowDeps {
  readPool: () => Promise<FollowPoolState>;
  fetchReference: () => Promise<ReferencePrice>;
  executeSwap: (swap: FollowSwap) => Promise<string>;
  now: () => number;
}

const round = (value: number, digits: number): number => Number(value.toFixed(digits));
const appendError = (existing: string | undefined, next: string): string => (existing ? `${existing}; ${next}` : next);

export class FollowBot {
  private reference: ReferencePrice | null = null;
  private lastAttemptMs: number | null = null;
  private readonly settings: FollowSettings;
  private readonly deps: FollowDeps;

  constructor(settings: FollowSettings, deps: FollowDeps) {
    this.settings = settings;
    this.deps = deps;
  }

  /**
   * The cached reference, refreshed when due. A failed refresh keeps the old one (its age then shows staleness)
   * and waits the same refresh time before trying again, so a rate-limited API is not hit every tick.
   */
  private async currentReference(): Promise<{ reference: ReferencePrice | null; fetchError?: string }> {
    const now = this.deps.now();
    const due = this.lastAttemptMs === null || now - this.lastAttemptMs >= this.settings.referenceRefreshMs;
    if (!due) return { reference: this.reference };
    this.lastAttemptMs = now;
    try {
      this.reference = await this.deps.fetchReference();
      return { reference: this.reference };
    } catch (error) {
      return { reference: this.reference, fetchError: error instanceof Error ? error.message : String(error) };
    }
  }

  async tick(): Promise<FollowRecord> {
    const now = this.deps.now();
    const base = { t: new Date(now).toISOString(), pool: this.settings.pool };
    let pool: FollowPoolState;
    try {
      pool = await this.deps.readPool();
    } catch (error) {
      return {
        ...base,
        referencePrice: this.reference?.price ?? null,
        referenceUpdatedAt: this.reference ? new Date(this.reference.updatedAtMs).toISOString() : null,
        referenceAgeSec: this.reference ? round((now - this.reference.updatedAtMs) / 1000, 1) : null,
        poolPriceBefore: Number.NaN,
        driftBeforePct: null,
        action: "error",
        error: `read pool: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const poolPriceBefore = sqrtPriceX64ToPrice(pool.sqrtPriceX64, pool.decimalsA, pool.decimalsB);
    const { reference, fetchError } = await this.currentReference();
    const record: FollowRecord = {
      ...base,
      referencePrice: reference?.price ?? null,
      referenceUpdatedAt: reference ? new Date(reference.updatedAtMs).toISOString() : null,
      referenceAgeSec: reference ? round((now - reference.updatedAtMs) / 1000, 1) : null,
      poolPriceBefore: round(poolPriceBefore, 6),
      driftBeforePct: reference ? round(driftPct(poolPriceBefore, reference.price), 4) : null,
      action: "hold",
    };
    if (fetchError) record.error = `reference: ${fetchError}`;
    if (!reference || now - reference.updatedAtMs > this.settings.maxReferenceAgeMs) {
      record.action = "stale-reference";
      return record;
    }

    const plan = planFollowSwap(pool, reference.price, {
      deadbandPct: this.settings.deadbandPct,
      maxInputA: this.settings.maxInputA,
      maxInputB: this.settings.maxInputB,
    });
    if (!plan) return record;
    if (this.settings.dryRun) {
      const decimals = plan.input === "a" ? pool.decimalsA : pool.decimalsB;
      record.action = "dry-run";
      record.swap = {
        input: plan.input === "a" ? (this.settings.symbolA ?? "SOL") : "USDC",
        amount: round(Number(plan.amount) / 10 ** decimals, decimals),
        capped: plan.capped,
        signature: "",
      };
      return record;
    }

    let signature: string;
    try {
      signature = await this.deps.executeSwap(plan);
    } catch (error) {
      record.action = "error";
      record.error = appendError(record.error, `swap: ${error instanceof Error ? error.message : String(error)}`);
      return record;
    }
    const decimals = plan.input === "a" ? pool.decimalsA : pool.decimalsB;
    record.action = "swap";
    record.swap = {
      input: plan.input === "a" ? (this.settings.symbolA ?? "SOL") : "USDC",
      amount: round(Number(plan.amount) / 10 ** decimals, decimals),
      capped: plan.capped,
      signature,
    };
    // The swap landed; a failed read afterwards only leaves the after-price out.
    try {
      const after = await this.deps.readPool();
      const poolPriceAfter = sqrtPriceX64ToPrice(after.sqrtPriceX64, after.decimalsA, after.decimalsB);
      record.poolPriceAfter = round(poolPriceAfter, 6);
      record.driftAfterPct = round(driftPct(poolPriceAfter, reference.price), 4);
    } catch (error) {
      record.error = appendError(
        record.error,
        `read pool after swap: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return record;
  }
}

/** The gap the pool is left at after a tick: after the swap if there was one, else before. */
export function settledDriftPct(record: FollowRecord): number | null {
  return record.driftAfterPct ?? record.driftBeforePct;
}
