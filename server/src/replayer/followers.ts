import { setTimeout as sleep } from "node:timers/promises";
import { type ChainKey, type ReplayerChainStatus, referenceFreshness } from "@familiar/shared";
import type { ReplayClock } from "./clock.ts";
import type { PoolDriver } from "./driver.ts";
import type { FeedPrice, LiveFeed } from "./feeds.ts";

export type Log = (message: string) => void;

/**
 * Shared status bookkeeping: logs only when the state or the kind of pause changes, so a long pause is one line, not
 * hundreds, even when its reason carries a number that moves every step (a stale price's age).
 */
export abstract class Follower {
  status: ReplayerChainStatus;
  protected readonly log: Log;
  protected readonly now: () => number;
  private pauseKey: string | undefined;

  constructor(chain: ChainKey, log: Log, now: () => number) {
    this.status = { chain, state: "following", updatedAt: new Date(now()).toISOString() };
    this.log = log;
    this.now = now;
  }

  /** `logKey` names the kind of pause for logging (default: the reason itself); the status always gets the new reason. */
  protected pause(reason: string, logKey: string = reason): void {
    if (this.status.state !== "paused" || this.pauseKey !== logKey) {
      this.log(`paused, not swapping: ${reason}`);
    }
    this.pauseKey = logKey;
    this.status = { ...this.status, state: "paused", reason, updatedAt: this.stamp() };
  }

  protected resume(): void {
    if (this.status.state === "paused") this.log(`resumed following (was paused: ${this.status.reason})`);
    const { reason: _reason, ...rest } = this.status;
    this.status = { ...rest, state: "following", updatedAt: this.stamp() };
  }

  /** Tops the background liquidity up when it has thinned out; errors are labelled so the pause reason says so. */
  protected async refillBackground(driver: PoolDriver): Promise<void> {
    let refilled: Awaited<ReturnType<PoolDriver["refillIfThin"]>>;
    try {
      refilled = await driver.refillIfThin();
    } catch (error) {
      throw new Error(`background liquidity refill failed: ${shortError(error)}`);
    }
    if (refilled) {
      this.log(
        `background liquidity was ${refilled.before}, under half the configured amount; added it again, tx ${refilled.txHash}`,
      );
    }
  }

  protected stamp(): string {
    return new Date(this.now()).toISOString();
  }

  abstract step(): Promise<void>;
}

/** Unichain: steers the pool along the recorded mainnet ETH/USDC path at demo speed. */
export class HistoryFollower extends Follower {
  private readonly driver: PoolDriver;
  private readonly clock: ReplayClock;

  constructor(options: { driver: PoolDriver; clock: ReplayClock; log: Log; now?: () => number }) {
    super(options.driver.pool.chain, options.log, options.now ?? Date.now);
    this.driver = options.driver;
    this.clock = options.clock;
  }

  async step(): Promise<void> {
    const nowMs = this.now();
    const point = this.clock.pointAt(nowMs);
    const reference = {
      source: "mainnet-replay" as const,
      price: point.price,
      at: new Date(point.sourceMinute * 1000).toISOString(),
    };
    const replay = {
      speed: this.clock.speed,
      minute: point.index,
      totalMinutes: this.clock.record.prices.length,
      pass: this.clock.passAt(nowMs),
    };
    try {
      await this.refillBackground(this.driver);
      const result = await this.driver.stepTowards(point.price);
      this.resume();
      const poolPrice = (result.after ?? result.before).referencePrice;
      this.status = { ...this.status, reference, replay, poolPrice, updatedAt: this.stamp() };
      if (result.txHash) {
        this.status.lastSwapTx = result.txHash;
        this.log(
          `minute ${point.index} target ${point.price} pool ${result.before.referencePrice.toPrecision(6)} -> ${poolPrice.toPrecision(6)} tx ${result.txHash}`,
        );
      }
    } catch (error) {
      this.status = { ...this.status, reference, replay };
      const message = shortError(error);
      this.pause(message.startsWith("background liquidity") ? message : `swap failed: ${message}`);
    }
  }
}

export interface LiveFeedFollowerOptions {
  driver: PoolDriver;
  feed: LiveFeed;
  /** Overrides the source's limit from `REFERENCE_MAX_AGE_SEC` (tests). */
  maxAgeSeconds?: number;
  log: Log;
  now?: () => number;
}

/**
 * Follows a live reference price (Hedera: Chainlink HBAR/USD). Each step reads the feed and swaps the pool toward that
 * price. A price that no longer counts under the shared reference rule (`referenceFreshness`: too old, or timed ahead
 * of our clock) or a feed that cannot be read pauses swapping until a usable price arrives. The rule is checked when
 * the price is read, again before swapping, and inside the driver right before the transaction is signed and sent.
 */
export class LiveFeedFollower extends Follower {
  private readonly driver: PoolDriver;
  private readonly feed: LiveFeed;
  private readonly maxAgeSeconds: number | undefined;

  constructor(options: LiveFeedFollowerOptions) {
    super(options.driver.pool.chain, options.log, options.now ?? Date.now);
    this.driver = options.driver;
    this.feed = options.feed;
    this.maxAgeSeconds = options.maxAgeSeconds;
  }

  /**
   * Null when `price` counts right now, else why not (suffixed with `what` when given) and a log key that stays the same
   * while the problem does (the age in the reason grows every step).
   */
  private unusable(price: FeedPrice, what?: string): { reason: string; key: string } | null {
    const quote = { source: this.feed.source, at: isoFromUnixSeconds(price.updatedAt) };
    const freshness =
      this.maxAgeSeconds === undefined
        ? referenceFreshness(quote, this.now())
        : referenceFreshness(quote, this.now(), this.maxAgeSeconds);
    if (freshness.ok) return null;
    return what
      ? { reason: `${freshness.reason}, checked before ${what}`, key: `${freshness.problem} before ${what}` }
      : { reason: freshness.reason, key: freshness.problem };
  }

  /** Throws StalePriceError when `price` no longer counts; passed to the driver as `beforeWrite`. */
  private usableOrThrow(price: FeedPrice): () => void {
    return () => {
      const problem = this.unusable(price, "signing the swap");
      if (problem) throw new StalePriceError(problem.reason, problem.key);
    };
  }

  async step(): Promise<void> {
    const { driver, feed } = this;
    let latest: FeedPrice;
    try {
      latest = await feed.latest();
    } catch (error) {
      // No price now: drop the last one so the collector and Nyx do not keep serving it as the reference.
      this.dropReference();
      this.pause(shortError(error));
      return;
    }
    const age = Math.floor(this.now() / 1000) - latest.updatedAt;
    const at = isoFromUnixSeconds(latest.updatedAt);
    const unusable = this.unusable(latest);
    if (!at) {
      this.dropReference();
      this.pause(unusable?.reason ?? "the feed's update time is out of range");
      return;
    }
    // A stale price stays visible with its time; every consumer applies the same freshness rule to it.
    this.status = { ...this.status, reference: { source: feed.source, price: latest.price, at } };
    if (unusable) {
      this.pause(unusable.reason, unusable.key);
      return;
    }
    try {
      await this.refillBackground(driver);
      const { before, plan } = await driver.prepare(latest.price);
      this.resume();
      this.status = { ...this.status, poolPrice: before.referencePrice, updatedAt: this.stamp() };
      if (!plan) return;
      // Reading the pool and refilling take time; do not trade on a price that stopped counting meanwhile.
      const late = this.unusable(latest, "swapping");
      if (late) {
        this.pause(late.reason, late.key);
        return;
      }
      // Checked again inside the driver, after the last simulation and right before signing.
      const swapTx = await driver.swap(plan, this.usableOrThrow(latest));
      const after = await driver.read();
      this.status = { ...this.status, poolPrice: after.referencePrice, lastSwapTx: swapTx, updatedAt: this.stamp() };
      this.log(
        `${feed.label} ${latest.price.toPrecision(6)} (updated ${age} s ago) pool ${before.referencePrice.toPrecision(6)} -> ${after.referencePrice.toPrecision(6)} swap tx ${swapTx}`,
      );
    } catch (error) {
      const message = shortError(error);
      const own = error instanceof StalePriceError || message.startsWith("background liquidity");
      this.pause(own ? message : `swap failed: ${message}`, error instanceof StalePriceError ? error.key : undefined);
    }
  }

  private dropReference(): void {
    const { reference: _reference, ...rest } = this.status;
    this.status = rest;
  }
}

/** ISO-8601 for unix seconds, or "" when out of the Date range or not a number (the freshness rule then says no-time). */
function isoFromUnixSeconds(seconds: number): string {
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "";
}

/** The price stopped counting between the checks and the transaction; nothing was sent. */
export class StalePriceError extends Error {
  /** The kind of problem, for logging a repeated pause once. */
  readonly key: string;

  constructor(reason: string, key: string) {
    super(reason);
    this.key = key;
  }
}

export function shortError(error: unknown): string {
  const message =
    error instanceof Error ? ((error as { shortMessage?: string }).shortMessage ?? error.message) : String(error);
  return message.split("\n")[0] ?? message;
}

/** Runs `step` every `intervalMs` without overlapping runs, until the signal aborts. */
export function runEvery(intervalMs: number, step: () => Promise<void>, signal: AbortSignal): Promise<void> {
  return (async () => {
    while (!signal.aborted) {
      const started = Date.now();
      await step();
      const wait = Math.max(0, intervalMs - (Date.now() - started));
      try {
        await sleep(wait, undefined, { signal });
      } catch {
        // aborted: the while condition ends the loop
      }
    }
  })();
}
