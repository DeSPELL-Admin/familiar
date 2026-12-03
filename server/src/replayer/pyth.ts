import { type Hex, parseAbi } from "viem";

/** Pyth price feed ids (https://hermes.pyth.network/v2/price_feeds?query=HBAR). */
export const PYTH_FEEDS = {
  "HBAR/USD": "0x3728e591097635310e6341af53db8b7ee42da9b3a8d918f9463ce9cca886dfbd",
  "ETH/USD": "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
} as const satisfies Record<string, Hex>;

/** Pyth core contract: Hedera testnet (from the Pyth contract addresses list). */
export const PYTH_HEDERA_TESTNET = "0xA2aa501b19aff244D90cc15a4Cf739D2725B5729";

/** A reference price older than this stops the Hedera replayer (DES-821). */
export const MAX_PRICE_AGE_SECONDS = 60;

export const pythAbi = parseAbi([
  "function getUpdateFee(bytes[] updateData) view returns (uint256 feeAmount)",
  "function updatePriceFeeds(bytes[] updateData) payable",
  "function getPriceUnsafe(bytes32 id) view returns ((int64 price, uint64 conf, int32 expo, uint256 publishTime))",
]);

export interface PythPrice {
  feedId: Hex;
  /** Human price (price * 10^expo). */
  price: number;
  /** Confidence interval in the same unit. */
  conf: number;
  /** Unix seconds. */
  publishTime: number;
}

export interface HermesUpdate {
  price: PythPrice;
  /** Signed update data to pass to `updatePriceFeeds`. */
  updateData: Hex[];
}

interface HermesResponse {
  binary?: { encoding?: string; data?: string[] };
  parsed?: {
    id: string;
    price: { price: string; conf: string; expo: number; publish_time: number };
  }[];
}

export class HermesError extends Error {
  readonly reason: "unreachable" | "http" | "malformed";
  constructor(reason: HermesError["reason"], message: string) {
    super(message);
    this.name = "HermesError";
    this.reason = reason;
  }
}

export interface HermesClientOptions {
  baseUrl?: string | undefined;
  /** Pyth API key. Hermes answers 401 without one since the 2026 Pyth Core upgrade. */
  apiKey?: string | undefined;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export function scaledToNumber(value: string | bigint, expo: number): number {
  return Number(value) * 10 ** expo;
}

/** Reads the latest signed price update for one feed from Pyth Hermes. */
export class HermesClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HermesClientOptions = {}) {
    this.baseUrl = (options.baseUrl || "https://hermes.pyth.network").replace(/\/+$/, "");
    this.apiKey = options.apiKey || undefined;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async latest(feedId: Hex): Promise<HermesUpdate> {
    const url = `${this.baseUrl}/v2/updates/price/latest?ids[]=${feedId}&encoding=hex&parsed=true`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      throw new HermesError("unreachable", `Hermes did not answer: ${(error as Error).message}`);
    }
    if (!res.ok) {
      throw new HermesError(
        "http",
        `Hermes answered HTTP ${res.status}${res.status === 401 ? " (API key missing or rejected)" : ""}`,
      );
    }
    let body: HermesResponse;
    try {
      body = (await res.json()) as HermesResponse;
    } catch {
      throw new HermesError("malformed", "Hermes answered with invalid JSON");
    }
    const parsed = body.parsed?.find(
      (entry) => `0x${entry.id.replace(/^0x/, "")}`.toLowerCase() === feedId.toLowerCase(),
    );
    const data = body.binary?.data;
    if (!parsed || !data || data.length === 0)
      throw new HermesError("malformed", "Hermes answer has no update for the feed");
    return {
      price: {
        feedId,
        price: scaledToNumber(parsed.price.price, parsed.price.expo),
        conf: scaledToNumber(parsed.price.conf, parsed.price.expo),
        publishTime: parsed.price.publish_time,
      },
      updateData: data.map((hex) => (hex.startsWith("0x") ? hex : `0x${hex}`) as Hex),
    };
  }
}

/** Seconds since the price was published; positive means old. */
export function priceAgeSeconds(price: { publishTime: number }, nowMs: number): number {
  return Math.floor(nowMs / 1000) - price.publishTime;
}
