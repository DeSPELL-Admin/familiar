import type { ReferencePriceSource } from "@familiar/shared";
import { type Address, type Chain, type PublicClient, parseAbi, type Transport } from "viem";

/** One reading of a live reference price. */
export interface FeedPrice {
  /** Quote per base, e.g. USD per HBAR. */
  price: number;
  /** Unix seconds the source last updated it; freshness is measured from here. */
  updatedAt: number;
}

/**
 * Where a live-following chain gets its reference price. Swapping the Hedera source means writing another LiveFeed,
 * not touching the follower. The feed is read-only: an on-chain push oracle (Chainlink) updates itself, so the
 * replayer sends no price transaction of its own.
 */
export interface LiveFeed {
  /** Name in log lines and pause reasons, e.g. "Chainlink HBAR/USD". */
  readonly label: string;
  readonly source: ReferencePriceSource;
  /** Throws when the source cannot be read; the follower pauses with the message. */
  latest(): Promise<FeedPrice>;
}

/** Chainlink HBAR/USD proxy on Hedera testnet (Chainlink feed list: heartbeat 86 400 s, deviation 0.5%, 8 decimals). */
export const CHAINLINK_HBAR_USD_HEDERA_TESTNET: Address = "0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a";

export const aggregatorV3Abi = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

export interface ChainlinkFeedOptions {
  publicClient: PublicClient<Transport, Chain>;
  /** The feed's proxy (AggregatorV3Interface). */
  address: Address;
  label?: string;
}

/** Reads a Chainlink price feed with `latestRoundData`; the decimals are read once. */
export class ChainlinkFeed implements LiveFeed {
  readonly label: string;
  readonly source = "chainlink" as const;
  private readonly options: ChainlinkFeedOptions;
  private decimals: number | undefined;

  constructor(options: ChainlinkFeedOptions) {
    this.options = options;
    this.label = options.label ?? "Chainlink HBAR/USD";
  }

  async latest(): Promise<FeedPrice> {
    const { publicClient, address } = this.options;
    try {
      this.decimals ??= await publicClient.readContract({ address, abi: aggregatorV3Abi, functionName: "decimals" });
      const [, answer, , updatedAt] = await publicClient.readContract({
        address,
        abi: aggregatorV3Abi,
        functionName: "latestRoundData",
      });
      if (answer <= 0n) throw new Error(`answer is ${answer}`);
      if (updatedAt === 0n) throw new Error("the round is not complete (updatedAt 0)");
      return { price: Number(answer) / 10 ** this.decimals, updatedAt: Number(updatedAt) };
    } catch (error) {
      const message = (error as { shortMessage?: string }).shortMessage ?? (error as Error).message ?? String(error);
      throw new Error(`could not read the ${this.label} feed: ${message.split("\n")[0]}`);
    }
  }
}
