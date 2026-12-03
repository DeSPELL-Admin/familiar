import { setTimeout as sleep } from "node:timers/promises";
import type { ChainKey, ReplayerChainStatus } from "@familiar/shared";
import type { Address, Chain, Hex, PublicClient, Transport } from "viem";
import type { ReplayClock } from "./clock.ts";
import type { PoolDriver } from "./driver.ts";
import { type HermesClient, MAX_PRICE_AGE_SECONDS, priceAgeSeconds, pythAbi } from "./pyth.ts";

export type Log = (message: string) => void;

/** Shared status bookkeeping: logs only when the state or reason changes, so a long pause is one line, not hundreds. */
export abstract class Follower {
  status: ReplayerChainStatus;
  protected readonly log: Log;
  protected readonly now: () => number;

  constructor(chain: ChainKey, log: Log, now: () => number) {
    this.status = { chain, state: "following", updatedAt: new Date(now()).toISOString() };
    this.log = log;
    this.now = now;
  }

  protected pause(reason: string): void {
    if (this.status.state !== "paused" || this.status.reason !== reason) {
      this.log(`paused, not swapping: ${reason}`);
    }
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

export interface PythFollowerOptions {
  driver: PoolDriver;
  publicClient: PublicClient<Transport, Chain>;
  hermes: HermesClient;
  feedId: Hex;
  pyth: Address;
  /**
   * Multiplier from the contract's fee unit to the transaction value unit. Hedera contracts see tinybars while the
   * JSON-RPC relay takes weibars (1 tinybar = 10^10 weibar) and rejects a nonzero value under one tinybar, so Hedera
   * uses 10^10 (https://docs.hedera.com/evm/differences/hbar-decimals.md).
   */
  feeValueScale: bigint;
  maxAgeSeconds?: number;
  log: Log;
  now?: () => number;
}

/**
 * Hedera: follows the live Pyth HBAR/USD price. Before each swap the same wallet posts the Hermes update on-chain
 * (`updatePriceFeeds`), then swaps toward exactly that price. The update is posted only when a swap is due (each one
 * costs HBAR), so between swaps the on-chain value can be older than 60 s; the latest Hermes price is in `status`.
 * A stale (> 60 s) or missing Hermes price pauses swapping until a fresh one arrives.
 */
export class PythFollower extends Follower {
  private readonly options: PythFollowerOptions;
  private readonly maxAgeSeconds: number;

  constructor(options: PythFollowerOptions) {
    super(options.driver.pool.chain, options.log, options.now ?? Date.now);
    this.options = options;
    this.maxAgeSeconds = options.maxAgeSeconds ?? MAX_PRICE_AGE_SECONDS;
  }

  /** Throws StalePriceError when `price` is older than the limit right now; passed to the driver as `beforeWrite`. */
  private freshOrThrow(what: string, price: Parameters<typeof priceAgeSeconds>[0]): () => void {
    return () => {
      const age = priceAgeSeconds(price, this.now());
      if (age > this.maxAgeSeconds) {
        throw new StalePriceError(
          `Pyth HBAR/USD went stale before ${what}: published ${age} s ago (limit ${this.maxAgeSeconds} s)`,
        );
      }
    };
  }

  /** Pauses and returns true when `price` is older than the limit right now. */
  private staleBefore(what: string, price: Parameters<typeof priceAgeSeconds>[0]): boolean {
    const age = priceAgeSeconds(price, this.now());
    if (age <= this.maxAgeSeconds) return false;
    this.pause(`Pyth HBAR/USD went stale before ${what}: published ${age} s ago (limit ${this.maxAgeSeconds} s)`);
    return true;
  }

  async step(): Promise<void> {
    const { driver, hermes, feedId, pyth, publicClient, feeValueScale } = this.options;
    let update: Awaited<ReturnType<HermesClient["latest"]>>;
    try {
      update = await hermes.latest(feedId);
    } catch (error) {
      this.pause(`Pyth Hermes unavailable: ${shortError(error)}`);
      return;
    }
    const age = priceAgeSeconds(update.price, this.now());
    const reference = {
      source: "pyth" as const,
      price: update.price.price,
      at: new Date(update.price.publishTime * 1000).toISOString(),
    };
    this.status = { ...this.status, reference };
    if (age > this.maxAgeSeconds) {
      this.pause(`Pyth HBAR/USD is stale: published ${age} s ago (limit ${this.maxAgeSeconds} s)`);
      return;
    }
    try {
      await this.refillBackground(driver);
      const { before, plan } = await driver.prepare(update.price.price);
      this.resume();
      this.status = { ...this.status, poolPrice: before.referencePrice, updatedAt: this.stamp() };
      if (!plan) return;
      // Check the swap would go through before paying for the Pyth update, so a failing swap costs nothing.
      await driver.simulateSwap(plan);
      // The checks above take time; do not post a price that went stale meanwhile.
      if (this.staleBefore("posting it", update.price)) return;
      const fee = await publicClient.readContract({
        address: pyth,
        abi: pythAbi,
        functionName: "getUpdateFee",
        args: [update.updateData],
      });
      const pythTx = await driver.send(
        {
          address: pyth,
          abi: pythAbi,
          functionName: "updatePriceFeeds",
          args: [update.updateData],
          value: fee * feeValueScale,
        },
        this.freshOrThrow("posting it", update.price),
      );
      this.status = { ...this.status, lastPythUpdateTx: pythTx, updatedAt: this.stamp() };
      // Re-plan from a fresh read: the pool may have moved while the Pyth transaction was mined.
      const fresh = await driver.prepare(update.price.price);
      if (!fresh.plan) {
        this.log(
          `Pyth ${update.price.price.toPrecision(6)} posted, pool already within the deadband; pyth tx ${pythTx}`,
        );
        return;
      }
      // Mining the Pyth update takes time too; do not trade on a price that went stale while it did.
      if (this.staleBefore(`swapping (pyth tx ${pythTx} posted)`, update.price)) return;
      // Checked again inside the driver, after the last simulation and right before signing.
      const swapTx = await driver.swap(
        fresh.plan,
        this.freshOrThrow(`swapping (pyth tx ${pythTx} posted)`, update.price),
      );
      const after = await driver.read();
      this.status = { ...this.status, poolPrice: after.referencePrice, lastSwapTx: swapTx, updatedAt: this.stamp() };
      this.log(
        `Pyth ${update.price.price.toPrecision(6)} (age ${age} s) pool ${before.referencePrice.toPrecision(6)} -> ${after.referencePrice.toPrecision(6)} pyth tx ${pythTx} swap tx ${swapTx}`,
      );
    } catch (error) {
      const message = shortError(error);
      const own = error instanceof StalePriceError || message.startsWith("background liquidity");
      this.pause(own ? message : `update or swap failed: ${message}`);
    }
  }
}

/** The price aged past the limit between the checks and the transaction; nothing was sent. */
export class StalePriceError extends Error {}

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
