/**
 * Per-pool swap history and the market numbers a snapshot carries (volume1hRatio, volatility1hRatio, volatility24h).
 *
 * Times here are pool time in ms. On Hedera pool time is wall-clock time. On Unichain the pool replays mainnet at 30x
 * (DES-821), so one pool hour passes in two wall-clock minutes; the collector multiplies wall-clock time by the replay
 * speed before it gets here, and "the last hour" means the last pool hour on both chains.
 */
import { realizedVolatility } from "../replayer/clock.ts";

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** Full prior hours needed before "usual" means anything; until then both ratios report 1 (normal). */
export const MIN_BASELINE_HOURS = 3;
/** Ratios are capped so a first trade after a silent day stays a finite JSON number. */
export const MAX_RATIO = 100;

export interface SwapPoint {
  /** Pool time, ms. */
  t: number;
  /** Pool price after the swap (token1 per token0). */
  price: number;
  /** Swap size in USD (the quote token side). */
  volumeUsd: number;
  block: number;
  /** The pool's active liquidity after the swap, raw (the Swap event's). */
  liquidity?: bigint;
}

/** One pool hour of `PoolHistory.hourly`. */
export interface HourBar {
  /** Pool time at the end of the hour, ms. */
  end: number;
  /** Close, token1 per token0. */
  price: number;
  volumeUsd: number;
  /** Block of the last swap at or before the end (0 before any). */
  block: number;
}

export interface MarketStats {
  volume1hRatio: number;
  volatility1hRatio: number;
  volatility24h: number;
}

/**
 * Last hour against the mean of the baseline hours, capped at MAX_RATIO. `baseline` is newest first.
 *
 * The quiet hours before the pool's first activity are not part of its usual level: a pool that starts trading
 * steadily would otherwise read as 7x busier than usual for hours (23 baseline hours, 3 of them active). So the mean
 * runs from the oldest active hour. Without at least MIN_BASELINE_HOURS active baseline hours there is no usual level
 * to compare with (a pool that sat still, or traded once, would make its next swap look like a 100x change), so the
 * ratio is 1.
 */
export function ratio(last: number, baseline: readonly number[]): number {
  let end = baseline.length;
  while (end > 0 && !((baseline[end - 1] ?? 0) > 0)) end--;
  const since = baseline.slice(0, end);
  if (since.filter((x) => x > 0).length < MIN_BASELINE_HOURS) return 1;
  const usual = since.reduce((s, x) => s + x, 0) / since.length;
  return Math.min(MAX_RATIO, last / usual);
}

export class PoolHistory {
  #points: SwapPoint[] = [];
  /** Every swap after this pool time is known. Before it there is only `#anchor`. */
  #coveredFrom: number;
  /** Price at `#coveredFrom`. */
  #anchor: number;

  /**
   * @param coveredFrom pool time from which the collector has every swap (the start of its log backfill)
   * @param startPrice pool price at that time (or the price read when the pool was registered)
   */
  constructor(coveredFrom: number, startPrice: number) {
    this.#coveredFrom = coveredFrom;
    this.#anchor = startPrice;
  }

  get coveredFrom(): number {
    return this.#coveredFrom;
  }

  get size(): number {
    return this.#points.length;
  }

  /** Adds a swap. Swaps arrive in log order, which is time order; an older one is inserted in place. */
  add(point: SwapPoint): void {
    const last = this.#points.at(-1);
    if (!last || last.t <= point.t) {
      this.#points.push(point);
      return;
    }
    const at = this.#points.findIndex((p) => p.t > point.t);
    this.#points.splice(at, 0, point);
  }

  /**
   * Sets the price at the start of coverage when the first swaps were backfilled: the pool price before the earliest
   * backfilled swap is not known from the logs, so the earliest swap's price stands in for it.
   */
  setAnchor(price: number): void {
    this.#anchor = price;
  }

  /** Drops swaps older than `keepMs` before `now`, keeping the price they left as the anchor. */
  prune(now: number, keepMs = DAY_MS + 2 * HOUR_MS): void {
    const cutoff = now - keepMs;
    if (cutoff <= this.#coveredFrom) return;
    let drop = 0;
    while (drop < this.#points.length && (this.#points[drop]?.t ?? Infinity) <= cutoff) drop++;
    if (drop > 0) this.#anchor = this.#points[drop - 1]?.price ?? this.#anchor;
    this.#points.splice(0, drop);
    this.#coveredFrom = cutoff;
  }

  /** Swap volume in (from, to]. */
  volume(from: number, to: number): number {
    let sum = 0;
    for (const p of this.#points) if (p.t > from && p.t <= to) sum += p.volumeUsd;
    return sum;
  }

  /**
   * The prices that passed in (from, to]: the price at `from` and every swap after it up to `to`, oldest first. null
   * when `from` is before the history's coverage (pruned, or before the collector started).
   *
   * With `afterBlock`, swaps in that block or earlier are part of the start, not the path, whatever their time: a
   * block's time is whole seconds while Hedera's log times are consensus milliseconds a little later, so a swap inside
   * the block that `from` came from would otherwise count as after it.
   */
  between(from: number, to: number, afterBlock?: number): { startPrice: number; points: SwapPoint[] } | null {
    if (from < this.#coveredFrom) return null;
    if (afterBlock === undefined) {
      return { startPrice: this.priceAt(from), points: this.#points.filter((p) => p.t > from && p.t <= to) };
    }
    let startPrice = this.#anchor;
    const points: SwapPoint[] = [];
    for (const p of this.#points) {
      if (p.t > to) break;
      if (p.t <= from || p.block <= afterBlock) startPrice = p.price;
      else points.push(p);
    }
    return { startPrice, points };
  }

  /** Pool price at `t`: the last swap at or before it, else the anchor. */
  priceAt(t: number): number {
    let price = this.#anchor;
    for (const p of this.#points) {
      if (p.t > t) break;
      price = p.price;
    }
    return price;
  }

  /**
   * One close per minute ending at `now` and going back `minutes` minutes (minutes + 1 prices, oldest first), forward
   * filled from the last swap before each minute mark.
   */
  minuteCloses(now: number, minutes: number): number[] {
    const closes: number[] = [];
    let price = this.#anchor;
    let i = 0;
    const points = this.#points;
    for (let k = minutes; k >= 0; k--) {
      const mark = now - k * MINUTE_MS;
      while (i < points.length && (points[i]?.t ?? Infinity) <= mark) {
        price = points[i]?.price ?? price;
        i++;
      }
      closes.push(price);
    }
    return closes;
  }

  /**
   * `hours` hourly bars ending at pool time `end`, oldest first, from swaps in blocks up to `atBlock` only (a meeting
   * must not see prices from after its snapshot). A bar holds the hour's close (the last such swap at or before its
   * end, else the close before it), the hour's swap volume, and the block of that last swap (0 before any). Only bars
   * whose close is known are returned: those ending at or after the start of coverage. The oldest of them may start
   * before coverage; its volume then counts only the covered part.
   */
  hourly(end: number, hours: number, atBlock: number): HourBar[] {
    const bars: HourBar[] = [];
    const points = this.#points;
    let price = this.#anchor;
    let block = 0;
    let i = 0;
    for (let k = Math.max(0, Math.floor(hours)) - 1; k >= 0; k--) {
      const barEnd = end - k * HOUR_MS;
      let volumeUsd = 0;
      for (; i < points.length && (points[i]?.t ?? Infinity) <= barEnd; i++) {
        const p = points[i] as SwapPoint;
        if (p.block > atBlock) continue;
        if (p.t > barEnd - HOUR_MS) volumeUsd += p.volumeUsd;
        price = p.price;
        block = p.block;
      }
      if (barEnd >= this.#coveredFrom) bars.push({ end: barEnd, price, volumeUsd, block });
    }
    return bars;
  }

  /**
   * The snapshot's market numbers at pool time `now`.
   *   - volume1hRatio: volume in the last hour / mean volume of the fully covered hours among the 23 before it,
   *     counted from the oldest one with any volume.
   *   - volatility1hRatio: realized volatility of the last hour's minute closes / the same mean over those hours.
   *   - volatility24h: realized volatility of the last 24 hours' minute closes. With less than 24 hours covered it is
   *     scaled up by sqrt(24 h / covered span), the square-root-of-time rule, so a fresh collector does not report a
   *     calm market just because it has seen little.
   * Fewer than MIN_BASELINE_HOURS active baseline hours: both ratios are 1 (no baseline to call the hour unusual against).
   */
  stats(now: number): MarketStats {
    const closes = this.minuteCloses(now, 24 * 60);
    const hourCloses = (k: number) => closes.slice(closes.length - 1 - 60 * (k + 1), closes.length - 60 * k);

    const lastVolume = this.volume(now - HOUR_MS, now);
    const lastVol = realizedVolatility(hourCloses(0));
    const volumes: number[] = [];
    const vols: number[] = [];
    for (let k = 1; k < 24; k++) {
      const start = now - (k + 1) * HOUR_MS;
      if (start < this.#coveredFrom) break;
      volumes.push(this.volume(start, start + HOUR_MS));
      vols.push(realizedVolatility(hourCloses(k)));
    }

    const span = Math.min(DAY_MS, now - this.#coveredFrom);
    const coveredMinutes = Math.floor(span / MINUTE_MS);
    let volatility24h = 0;
    if (coveredMinutes >= 10) {
      const covered = closes.slice(closes.length - 1 - coveredMinutes);
      volatility24h = realizedVolatility(covered) * Math.sqrt(DAY_MS / (coveredMinutes * MINUTE_MS));
    }

    return {
      volume1hRatio: ratio(lastVolume, volumes),
      volatility1hRatio: ratio(lastVol, vols),
      volatility24h,
    };
  }
}
