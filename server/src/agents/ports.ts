/**
 * What the council needs from the rest of the server. Each port is implemented by the part that owns it:
 * pool and history data by the collector and replayer (T5, T6), vault state and the move calldata by the contracts and
 * executor (T2, T8), the HCS log by T9, tier changes by the scorer (T10), signature requests by T11.
 * Until those land, `fake.ts` implements them in memory for tests and the demo.
 */
import type {
  BigIntString,
  ChainKey,
  CouncilDecision,
  Hex,
  MeetingRecord,
  ReferencePriceSource,
  SignatureRequestDraft,
  TickRange,
  Tier,
} from "@familiar/shared";

export interface PoolInfo {
  decimals0: number;
  decimals1: number;
  symbol0: string;
  symbol1: string;
  /** Pool fee in hundredths of a bip (3000 = 0.30%). Our hook pools use a fixed fee. */
  feePips: number;
  tickSpacing: number;
}

/** One pool-time hour. Unichain replays mainnet at 1 minute -> 2 seconds, so 24 pool hours pass in 48 real minutes. */
export interface HourlyBar {
  /** ISO-8601 pool time at the end of the hour. */
  t: string;
  /** Closing price, token1 per token0. */
  price: number;
  /** Swap volume in the hour, USD. */
  volumeUsd: number;
  /** Last block in the hour. Bars after the snapshot's block are never used for that snapshot. */
  block: number;
}

export interface PoolData {
  info(chain: ChainKey, poolId: Hex): Promise<PoolInfo>;
  /**
   * Hourly bars, oldest first, ending at the snapshot's block (`atBlock`). A snapshot processed late must not see
   * prices from after it, or its TWAP and backtest would be cached with the future in them.
   */
  hourly(chain: ChainKey, poolId: Hex, hours: number, atBlock: number): Promise<HourlyBar[]>;
}

/** Vault state read from the vault contract. The owner can change the tier at any time, so it is read every meeting. */
export interface VaultState {
  /** The pool the vault's position is in. A meeting refuses a snapshot of any other pool. */
  poolId: Hex;
  owner: Hex;
  /** The agent wallet registered as operator (sends in-limit moves). */
  agent: Hex;
  range: TickRange;
  liquidity: BigIntString;
  /** Tokens the vault holds outside the position, raw amounts. They count toward its value, as in the contract. */
  idle: { amount0: BigIntString; amount1: BigIntString };
  tier: Tier;
  /** Tier limits as the contract holds them. */
  limits: { shareBps: number; maxShift: number | null; cooldownSec: number | null };
  /** ISO time of the last executed move, or null. */
  lastMoveAt: string | null;
}

export interface VaultReader {
  read(chain: ChainKey, vault: Hex): Promise<VaultState>;
}

/** Same shape as the replayer's `ReferencePrice` (DES-821). */
export interface ReferenceQuote {
  source: ReferencePriceSource;
  price: number;
  /** ISO time of the price. Pyth: its publishTime. Mainnet replay: the original mainnet minute being replayed. */
  at: string;
}

/**
 * Hedera: the latest Pyth (Hermes) value the replayer follows; it posts to the on-chain Pyth contract only when the
 * pool drifts, so the on-chain publishTime is often older than a minute. Unichain: the replay source price.
 * null when there is none.
 */
export interface ReferencePrices {
  read(chain: ChainKey, poolId: Hex): Promise<ReferenceQuote | null>;
}

export interface MoveIntent {
  chain: ChainKey;
  vault: Hex;
  /** Sender: the vault's agent wallet. */
  from: Hex;
  to: TickRange;
  /** The rebalancing swap the economics priced; the DES-816 `SwapIntent` is built from it. */
  swap: { zeroForOne: boolean; amountUsd: number };
}

/**
 * The vault's move transaction (DES-816 `rebalance(MoveRequest)`), built once per candidate: Nyx simulates exactly
 * these bytes and Kit hands the same bytes to the executor, which simulates them once more right before sending.
 */
export interface PreparedMove {
  intent: MoveIntent;
  to: Hex;
  data: Hex;
  value: BigIntString;
}

export type SimulationResult = { ok: true; gasUsed: number | null } | { ok: false; data: Hex };

/** Builds the move transaction and runs it with eth_call. */
export interface MoveSimulator {
  prepare(intent: MoveIntent): Promise<PreparedMove>;
  simulate(move: PreparedMove): Promise<SimulationResult>;
}

/** V4Quoter (eth_call). Optional: without it the slippage is estimated from the active liquidity. */
export interface SlippageQuoter {
  /** Price-impact loss in USD for an exact-output rebalancing swap, excluding the pool fee. */
  slippageUsd(
    chain: ChainKey,
    poolId: Hex,
    swap: { amountUsd: number; zeroForOne: boolean },
    price: number,
  ): Promise<number>;
}

export interface CostModel {
  /** Gas for one range move (remove, swap, add), in USD. */
  moveGasUsd(chain: ChainKey): Promise<number>;
}

export interface ScoredResult {
  meetingId: string;
  /** Result minus "had we held", as a fraction of vault value. */
  vsHold: number;
}

/** The vault's recent scored decisions (T10). Not per-agent scores: those only go to ERC-8004. */
export interface TrackRecord {
  recent(chain: ChainKey, vault: Hex, count: number): Promise<ScoredResult[]>;
}

/** Kit's side effects. */
export interface Actuators {
  /** Sends the prepared (and simulated) move transaction as it is. */
  execute(decision: CouncilDecision, move: PreparedMove): Promise<{ txHash: Hex | null }>;
  requestSignature(draft: SignatureRequestDraft): Promise<{ requestId: string }>;
  logDecision(record: MeetingRecord): Promise<{ ref: string | null }>;
  lowerTier(chain: ChainKey, vault: Hex, toTier: Tier, reason: string): Promise<void>;
  reply(chain: ChainKey, vault: Hex, text: string): Promise<void>;
}

export interface MeetingStore {
  latest(chain: ChainKey, vault: Hex): Promise<MeetingRecord | null>;
  save(record: MeetingRecord): Promise<void>;
}

export interface CouncilPorts {
  pools: PoolData;
  vaults: VaultReader;
  reference: ReferencePrices;
  simulator: MoveSimulator;
  quoter: SlippageQuoter | null;
  costs: CostModel;
  record: TrackRecord;
  act: Actuators;
  meetings: MeetingStore;
}
