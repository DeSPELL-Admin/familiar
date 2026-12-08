/**
 * The part of the agent API's types (`@familiar/sol-agent/types`, sol/agent/src/types.ts) that the screens use,
 * copied field for field. Replace with an import of that package once sol/agent is merged into this branch.
 */

export type Job = "lp" | "rebalance" | "hedge" | "lst";

export type Tier = 0 | 1 | 2 | 3;

/** Devnet: really executed on devnet. Mainnet data: computed from CoinGecko mainnet data. Paper: computed only. */
export type Source = "devnet" | "mainnet-data" | "paper";

/**
 * Who supplied a number: CoinGecko (mainnet data), a Solana RPC read, or the in-memory demo while the data layer and
 * the program client are not wired in. The web shows "demo" numbers with a demo tag, never as mainnet.
 */
export type Provider = "coingecko" | "solana" | "demo";

/** Where and when a value came from: what the "Mainnet data" tag and the "CoinGecko ref · 12s ago" chip show. */
export interface Stamp {
  provider: Provider;
  /** ISO time of the response this value came from (a cached value keeps its first fetch time). */
  fetchedAt: string;
}

export interface MemoRef {
  /** Sequence number in this agent's Memo log (#214). */
  seq: number;
  /** Transaction signature, or null when the memo is kept off-chain (no RPC configured). */
  signature: string | null;
  explorer: string | null;
  /** SHA-256 (hex, first 16 bytes) of the full record the memo stands for; the API serves the record. */
  hash: string;
  at: string;
}

export interface VaultSummary {
  id: string;
  name: string;
  valueUsd: number;
  tiers: Record<Job, Tier>;
  pendingSignatures: number;
  lastMeetingAt: string | null;
}

export type AgentName = "lumen" | "nyx" | "kit";

/**
 * The vault program's errors the agent acts on (sol/program, DES-961: codes 6000-6004 are the five the screen names,
 * then 6005 ReferenceMismatch, 6008 AgentPaused, 6010 TierRaiseNotAllowed, 6011 CapRaiseNeedsOwner).
 */
export const PROGRAM_ERRORS = [
  "OverTierLimit",
  "CooldownActive",
  "ProgramNotAllowed",
  "StaleReference",
  "WidthNeedsOwner",
  "ReferenceMismatch",
  "AgentPaused",
  "TierRaiseNotAllowed",
  "CapRaiseNeedsOwner",
] as const;
export type ProgramErrorName = (typeof PROGRAM_ERRORS)[number];

export interface JobTier {
  job: Job;
  tier: Tier;
  /** The owner's ceiling: results never raise the tier above it. */
  cap: Tier;
  /** Who set the current tier: the track record, or the owner. */
  setBy: "results" | "owner";
  /** ISO time of the last change. */
  changedAt: string;
}

export type JobTiers = Record<Job, JobTier>;

export type HedgeTrigger = "after-move" | "drift" | "out-of-range" | "funding" | "risk-signal" | "unwind";

/** The council's choice for one job. */
export type JobChoice =
  | { kind: "hold" }
  | { kind: "move_range"; candidate: string; lower: number; upper: number; widthChange: boolean }
  | { kind: "swap"; side: "sell_sol" | "buy_sol"; amountUsd: number }
  | { kind: "hedge_resize"; fromSol: number; toSol: number; trigger: HedgeTrigger }
  | { kind: "stake"; sol: number }
  | { kind: "unstake"; sol: number };

export interface SignatureRequest {
  id: string;
  vault: string;
  meeting: string;
  job: Job;
  choice: JobChoice;
  /** Why the agent cannot do it alone, in program terms (shown as the red line on the sign screen). */
  reason: ProgramErrorName | "Depeg";
  detail: string;
  sizeUsd: number;
  limitUsd: number;
  /** The unsigned transaction for the owner's wallet (base64), when the program client could build one. */
  transaction: string | null;
  status: "pending" | "signed" | "rejected" | "expired";
  createdAt: string;
  /** After the owner signed: their transaction signature. */
  signature: string | null;
}

export interface Holdings {
  /** SOL in the LP position. */
  lpSol: number;
  /** USDC in the LP position plus idle USDC. */
  usdc: number;
  /** JitoSOL held for idle SOL, and its value in SOL. */
  jitoSol: number;
  jitoSolInSol: number;
  /** SOL outside the position and not staked. */
  idleSol: number;
}

export interface VaultView {
  id: string;
  name: string;
  owner: string;
  /** The agent key: fee payer only, can't withdraw. */
  agent: string;
  program: string;
  pool: string;
  feeBps: number;
  price: number;
  /** CoinGecko SOL/USD and its chip: "CoinGecko ref · 12s ago", or "CoinGecko stale · 3m" past two minutes. */
  /** `price` and `at` are null when CoinGecko could not be read; the chip then says so and counts as stale. */
  reference: { price: number | null; at: string | null; stale: boolean; ageSec: number | null; label: string } & Stamp;
  valueUsd: number;
  depositUsd: number;
  feesUsd: number;
  range: { lower: number; upper: number };
  holdings: Holdings;
  /** Target SOL share of value (0.5 = 50/50). */
  targetSolShare: number;
  tiers: JobTiers;
  hedge: { deltaSol: number; paperShortSol: number; targetRatio: number; on: boolean };
  goal: { maxBehindHold: number; vsHold: number };
  paused: boolean;
  lastMoveAt: string | null;
  pendingSignatures: number;
}

export interface SignalsView {
  vault: string;
  at: string;
  /**
   * CoinGecko derivatives: open interest change in the last hour, as a ratio (+0.24 = +24%). null until the data
   * layer has an hour of samples (CoinGecko keeps no history); a null signal never wakes the council.
   */
  openInterestChange1h: number | null;
  /** Funding per hour as a ratio (−0.00004 = −0.004%/h; negative = shorts pay longs); null when no venue reported. */
  fundingHourly: number | null;
  /** Funding now over its 7-day average; null until there are seven days of samples. */
  fundingVs7d: number | null;
  /** A risk signal is on: it wakes the council and makes it more careful, never raises a limit. */
  risk: boolean;
  /** The line that woke the council, if a signal did ("open interest +24% in 1h"). */
  wakeOn: string | null;
  source: "mainnet-data";
  provider: Provider;
  fetchedAt: string;
}
