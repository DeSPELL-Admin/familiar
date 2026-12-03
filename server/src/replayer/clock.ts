import { MINUTE_SECONDS, type PriceRecord } from "./record.ts";

/**
 * Maps wall-clock time onto a recorded price path at demo speed.
 *
 * The first `lookbackMinutes` of the record are history only: when the replay starts, agents already see that much
 * past. The rest is played at `speed` (30 = one recorded minute every 2 seconds, 7 days in 5.6 hours) and loops.
 * At the loop the target jumps from the last close back to the first replayed close in one step and history
 * timestamps rewind by a week; one pass is long enough that a demo session does not cross it.
 */
export interface ReplayClockOptions {
  record: PriceRecord;
  /** Wall-clock ms when the replay started. */
  startedAtMs: number;
  /** Recorded seconds per wall-clock second. Default 30 (1 minute -> 2 seconds). */
  speed?: number;
  /** Minutes at the start of the record kept as history. Default 7 days, capped at half the record. */
  lookbackMinutes?: number;
}

export interface ReplayPoint {
  /** Index into the record. */
  index: number;
  /** Unix seconds of this minute in the original (mainnet) history. */
  sourceMinute: number;
  price: number;
}

export const DEFAULT_SPEED = 30;
export const WEEK_MINUTES = 7 * 24 * 60;

export class ReplayClock {
  readonly record: PriceRecord;
  readonly startedAtMs: number;
  readonly speed: number;
  readonly lookbackMinutes: number;

  constructor(options: ReplayClockOptions) {
    this.record = options.record;
    this.startedAtMs = options.startedAtMs;
    this.speed = options.speed ?? DEFAULT_SPEED;
    if (!(this.speed > 0)) throw new RangeError(`speed must be positive, got ${this.speed}`);
    const half = Math.floor(this.record.prices.length / 2);
    this.lookbackMinutes = Math.min(options.lookbackMinutes ?? WEEK_MINUTES, half);
  }

  /** Number of minutes that are replayed (the part after the look-back). */
  get replayMinutes(): number {
    return this.record.prices.length - this.lookbackMinutes;
  }

  /** Wall-clock milliseconds one full pass of the replay takes. */
  get passDurationMs(): number {
    return (this.replayMinutes * MINUTE_SECONDS * 1000) / this.speed;
  }

  /** Record index playing at `nowMs`. Loops back to the start of the replay part after a full pass. */
  indexAt(nowMs: number): number {
    const elapsedMinutes = Math.floor(((Math.max(0, nowMs - this.startedAtMs) / 1000) * this.speed) / MINUTE_SECONDS);
    return this.lookbackMinutes + (elapsedMinutes % this.replayMinutes);
  }

  /** How many full passes have finished at `nowMs`. */
  passAt(nowMs: number): number {
    return Math.floor(Math.max(0, nowMs - this.startedAtMs) / this.passDurationMs);
  }

  pointAt(nowMs: number): ReplayPoint {
    return this.point(this.indexAt(nowMs));
  }

  /**
   * The `minutes` closes up to and including the one playing at `nowMs`, oldest first.
   * Before the look-back runs out this reaches into the look-back part, so a 7-day window is always full.
   */
  historyAt(nowMs: number, minutes: number): ReplayPoint[] {
    const end = this.indexAt(nowMs);
    const start = Math.max(0, end - minutes + 1);
    const points: ReplayPoint[] = [];
    for (let index = start; index <= end; index++) points.push(this.point(index));
    return points;
  }

  private point(index: number): ReplayPoint {
    const price = this.record.prices[index];
    if (price === undefined) throw new RangeError(`record index ${index} out of range`);
    return { index, sourceMinute: this.record.startMinute + index * MINUTE_SECONDS, price };
  }
}

/**
 * Realized volatility over a price series: sqrt of the sum of squared log returns, as a fraction of price.
 * Over 1-minute closes spanning 24 hours this is PoolSnapshot.volatility24h (0.031 = 3.1%).
 */
export function realizedVolatility(prices: readonly number[]): number {
  let sum = 0;
  for (let i = 1; i < prices.length; i++) {
    const previous = prices[i - 1];
    const current = prices[i];
    if (previous === undefined || current === undefined || previous <= 0 || current <= 0) continue;
    const r = Math.log(current / previous);
    sum += r * r;
  }
  return Math.sqrt(sum);
}
