import type { ReferencePriceSource } from "@familiar/shared";
import type { Address, Chain, Hex, PublicClient, Transport } from "viem";
import type { PoolDriver } from "./driver.ts";
import { type HermesClient, pythAbi } from "./pyth.ts";

/** One reading of a live reference price. */
export interface FeedPrice {
  /** Quote per base, e.g. USD per HBAR. */
  price: number;
  /** Unix seconds the source published it; staleness is measured from here. */
  publishTime: number;
}

/**
 * Where a live-following chain gets its reference price. The follower only needs `latest()`; a pull oracle (Pyth)
 * also implements `post()` to put the same price on-chain before each swap, a push oracle (e.g. Chainlink, already
 * on-chain) leaves it out. Swapping the Hedera source means writing another LiveFeed, not touching the follower.
 */
export interface LiveFeed<P extends FeedPrice = FeedPrice> {
  /** Name in log lines and pause reasons, e.g. "Pyth HBAR/USD". */
  readonly label: string;
  /** Name of what `latest()` calls, for "unavailable" reasons, e.g. "Pyth Hermes". */
  readonly endpoint: string;
  /** Short name for the `post()` transaction in logs, e.g. "pyth". */
  readonly postName: string;
  readonly source: ReferencePriceSource;
  /** Throws when the source cannot be read; the follower pauses with the message. */
  latest(): Promise<P>;
  /**
   * Posts `price` on-chain from the replayer wallet and returns the transaction. `beforeWrite` must be passed to
   * `driver.send` so a price that ages out while the transaction is prepared or signed is never broadcast.
   */
  post?(price: P, driver: PoolDriver, beforeWrite: () => void): Promise<Hex>;
}

export interface PythFeedOptions {
  hermes: HermesClient;
  feedId: Hex;
  /** Pyth contract on the chain the pool is on. */
  pyth: Address;
  publicClient: PublicClient<Transport, Chain>;
  /**
   * Multiplier from the contract's fee unit to the transaction value unit. Hedera contracts see tinybars while the
   * JSON-RPC relay takes weibars (1 tinybar = 10^10 weibar) and rejects a nonzero value under one tinybar, so Hedera
   * uses 10^10 (https://docs.hedera.com/evm/differences/hbar-decimals.md).
   */
  feeValueScale: bigint;
  label?: string;
}

export interface PythFeedPrice extends FeedPrice {
  /** Signed Hermes update to pass to `updatePriceFeeds`. */
  updateData: Hex[];
}

/** Pyth pull oracle: reads the signed price from Hermes and posts it with `updatePriceFeeds`. */
export class PythFeed implements LiveFeed<PythFeedPrice> {
  readonly label: string;
  readonly endpoint = "Pyth Hermes";
  readonly postName = "pyth";
  readonly source = "pyth" as const;
  private readonly options: PythFeedOptions;

  constructor(options: PythFeedOptions) {
    this.options = options;
    this.label = options.label ?? "Pyth HBAR/USD";
  }

  async latest(): Promise<PythFeedPrice> {
    const update = await this.options.hermes.latest(this.options.feedId);
    return { price: update.price.price, publishTime: update.price.publishTime, updateData: update.updateData };
  }

  async post(price: PythFeedPrice, driver: PoolDriver, beforeWrite: () => void): Promise<Hex> {
    const { pyth, publicClient, feeValueScale } = this.options;
    const fee = await publicClient.readContract({
      address: pyth,
      abi: pythAbi,
      functionName: "getUpdateFee",
      args: [price.updateData],
    });
    return driver.send(
      {
        address: pyth,
        abi: pythAbi,
        functionName: "updatePriceFeeds",
        args: [price.updateData],
        value: fee * feeValueScale,
      },
      beforeWrite,
    );
  }
}
