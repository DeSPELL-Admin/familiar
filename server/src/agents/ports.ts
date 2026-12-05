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
  ReferencePrice,
  SignatureRequestDraft,
  TickRange,
  Tier,
  TierChange,
} from "@familiar/shared";
import type { OutsidePort } from "../outside/feed.ts";

export interface PoolInfo {
  decimals0: number;
  decimals1: number;
  symbol0: string;
  symbol1: string;
  /** Pool fee in hundredths of a bip (3000 = 0.30%). Our hook pools use a fixed fee. */
  feePips: number;
  tickSpacing: number;
  /**
   * Which currency is the base asset of the reference price (ETH in ETH/USD), as in the replayer's pool config. The
   * other one is the USD-like quote. Addresses decide the order, so USDC can be token0.
   */
  base: "currency0" | "currency1";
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

/** The replayer's reference price (DES-821 `ReferencePrice`, served in `GET /replay`): quote per base. */
export type ReferenceQuote = ReferencePrice;

/**
 * Hedera: the latest Chainlink HBAR/USD round the replayer read (`at` = its updatedAt; a quiet market updates it once
 * per 24 h heartbeat). Unichain: the replay source price. null when there is none.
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
  swap: SwapPlan;
}

export interface SwapPlan {
  /** true: the vault sells token0. */
  zeroForOne: boolean;
  /** Raw amount of the sold token (DES-816 `SwapIntent.amountIn`). */
  amountIn: BigIntString;
  /** The same swap in USD, for the record and the quoter. */
  amountUsd: number;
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

/**
 * DES-816 `FamiliarVault.previewRebalance(MoveRequest)` (a view call): the limit the agent's move would run into and the
 * vault's own valuation, at the pool price now.
 */
export interface MovePreview {
  /** The ABI-encoded limit error the move would revert with, or "0x" when it passes. */
  violation: Hex;
  /** The swap input in raw token1, rounded up as the vault's check rounds it. */
  swapValue: BigIntString;
  /** The vault (position plus idle balances) in raw token1, rounded down. */
  vaultValue: BigIntString;
}

/** Builds the move transaction and runs it with eth_call. */
export interface MoveSimulator {
  prepare(intent: MoveIntent): Promise<PreparedMove>;
  simulate(move: PreparedMove): Promise<SimulationResult>;
  /**
   * The vault's own limit check for a prepared move, without sending anything: `previewRebalance` with the same
   * `MoveRequest` the move transaction carries.
   */
  preview(move: PreparedMove): Promise<MovePreview>;
}

/** V4Quoter (eth_call). Optional: without it the slippage is estimated from the active liquidity. */
export interface SlippageQuoter {
  /** Price-impact loss in USD for the rebalancing swap, excluding the pool fee. */
  slippageUsd(chain: ChainKey, poolId: Hex, swap: SwapPlan, price: number): Promise<number>;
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

/** What the executor must hold to when it sends a handed-over move. */
export interface HandoffTerms {
  /**
   * ISO time after which the move must not be sent: the reference price it was checked against expires then
   * (Chainlink: its time + 90 000 s, shared `referenceValidUntilMs`). null when the reference does not expire (the Unichain replay price).
   */
  notAfter: string | null;
}

/**
 * The executor's answer. `refused` is definite: nothing was sent. `expired` means `notAfter` had passed when the
 * executor checked; `limit` means the vault's tier limits, read again from the contract right before sending, no
 * longer let the agent send it alone (the owner lowered the tier, another move started the cooldown). Either way the
 * move then goes to the owner; `detail` says why in plain English.
 */
export type HandoffResult =
  | { status: "accepted"; txHash: Hex | null }
  | { status: "refused"; reason: "expired" | "limit" | "other"; detail: string };

/** Kit's side effects. */
export interface Actuators {
  /**
   * Hands the prepared (and simulated) move transaction to the executor (T8), which sends it as it is, never after
   * `terms.notAfter`. The meeting id is the idempotency key: the same meeting never sends twice.
   */
  execute(decision: CouncilDecision, move: PreparedMove, terms: HandoffTerms): Promise<HandoffResult>;
  /**
   * What became of the hand-off for this meeting. Asked when `execute` failed, since a lost answer does not mean
   * nothing was sent: accepted, refused because `notAfter` had passed, or never seen.
   */
  handoffStatus(chain: ChainKey, meetingId: string): Promise<"accepted" | "expired" | "not-found">;
  requestSignature(draft: SignatureRequestDraft): Promise<{ requestId: string }>;
  /**
   * Writes the meeting's public copy to the HCS topic (T9, `server/src/hcs` `HcsLog`). Over 1024 bytes it goes out in
   * chunks under one first transaction id. The ref is `<topicId>@<first sequence>[-<last>]`.
   */
  logDecision(record: MeetingRecord): Promise<{ ref: string | null }>;
  lowerTier(chain: ChainKey, vault: Hex, toTier: Tier, reason: string): Promise<void>;
  reply(chain: ChainKey, vault: Hex, text: string): Promise<void>;
}

/**
 * Tier changes on the same HCS topic (T9), with who made them: the scorer (T10) when it lowers or proposes a tier from
 * scored decisions, the signature flow (T11) or the chat when the owner changes it. `HcsLog` implements it.
 */
export interface TierChangeLog {
  logTierChange(change: TierChange): Promise<{ ref: string | null }>;
}

export interface MeetingStore {
  latest(chain: ChainKey, vault: Hex): Promise<MeetingRecord | null>;
  save(record: MeetingRecord): Promise<void>;
}

export interface CouncilPorts {
  /** Market signals outside the pool (DES-933); absent or null: none on any chain. */
  outside?: OutsidePort | null;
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
