/**
 * The agent council's decision format and meeting record (DES-819).
 *
 * Three agents meet when a vault is woken: Lumen (analysis) proposes ranges, Nyx (risk) checks and pushes back, Kit
 * (decision) picks one and acts. Every number in a decision comes from a tool result and is recorded as a `Fact` with the
 * tool that produced it; agents only interpret and choose. The executor (T8), HCS log (T9), signature flow (T11) and the
 * meeting screen (T13) read these shapes.
 */
import type { ChainKey, ReferencePriceSource } from "./chains.ts";
import type { GoalStatus, VaultGoal } from "./goal.ts";
import type { OutsideRead } from "./outside.ts";
import type { PresetId, Tier } from "./policy.ts";
import type { BigIntString, Hex } from "./snapshot.ts";

/** Plain JSON value, so records can go to HCS and the web unchanged. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export const AGENT_NAMES = ["lumen", "nyx", "kit"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];

/**
 * Which tools each agent holds. Lumen only reads, Nyx reads and simulates, and only Kit acts (execute, signature
 * request, HCS record, tier lowering, chat reply). The server refuses a call outside the caller's set.
 */
export const AGENT_TOOLS = {
  lumen: ["pool_state", "price_history", "market_stats", "outside_signals", "backtest_range", "move_economics"],
  nyx: [
    "reference_price",
    "track_record",
    "goal_status",
    "check_limits",
    "quote_slippage",
    "preview_move",
    "simulate_move",
  ],
  kit: ["execute_move", "request_signature", "log_decision", "lower_tier", "reply"],
} as const satisfies Record<AgentName, readonly string[]>;

export type ToolName = (typeof AGENT_TOOLS)[AgentName][number];

/** read: no side effects. simulate: eth_call against the chain, no state change. act: changes something. */
export type ToolKind = "read" | "simulate" | "act";

export const TOOL_KINDS: Record<ToolName, ToolKind> = {
  pool_state: "read",
  price_history: "read",
  market_stats: "read",
  outside_signals: "read",
  backtest_range: "read",
  move_economics: "read",
  reference_price: "read",
  track_record: "read",
  goal_status: "read",
  check_limits: "read",
  quote_slippage: "simulate",
  preview_move: "simulate",
  simulate_move: "simulate",
  execute_move: "act",
  request_signature: "act",
  log_decision: "act",
  lower_tier: "act",
  reply: "act",
};

/**
 * Why the agents were woken (T6 wake check, or the chat). `new-vault` is a vault's first meeting (no meeting of it on
 * the decision log yet). `routine` (a timed check) no longer wakes them (DES-828); it stays for meetings recorded
 * before. `outside` is a market signal outside the pool (DES-933: funding, open interest, the exchange price, a
 * scheduled event); `goal` is the owner's goal close to being missed.
 */
export const WAKE_REASONS = [
  "near-edge",
  "out-of-range",
  "market-shift",
  "new-vault",
  "routine",
  "user-request",
  "signature-result",
  "outside",
  "goal",
] as const;
export type WakeReason = (typeof WAKE_REASONS)[number];

/** The four kinds of wake the screen tells apart (its chip colour). */
export type WakeKind = "price" | "goal" | "outside" | "chat";

/** Which kind a wake reason is: the pool's price, the owner's goal, a signal outside the pool, or the owner. */
export function wakeKind(reason: WakeReason): WakeKind {
  switch (reason) {
    case "goal":
      return "goal";
    case "outside":
      return "outside";
    case "user-request":
    case "signature-result":
      return "chat";
    default:
      return "price";
  }
}

/** Longest `wakeOn` text, in characters. */
export const WAKE_ON_MAX = 60;

/** Cut to `WAKE_ON_MAX` characters, ending in "…" when cut. */
export function clampWakeOn(text: string): string {
  const chars = Array.from(text.trim());
  return chars.length <= WAKE_ON_MAX
    ? chars.join("")
    : `${chars
        .slice(0, WAKE_ON_MAX - 1)
        .join("")
        .trimEnd()}…`;
}

/**
 * Units of a fact. `usd` is the quote token of our pools (a USD test stablecoin); `price` is token1 per token0;
 * `ratio` is a fraction (0.82 = 82%); `hours` are pool-time hours (the Unichain replay plays 1 minute as 2 seconds).
 */
export type FactUnit = "ratio" | "usd" | "price" | "multiple" | "hours" | "seconds" | "ticks" | "count";

/** One number a tool produced. Agents cite facts by id (`{F3}`) instead of writing numbers themselves. */
export interface Fact {
  id: string;
  label: string;
  value: number;
  unit: FactUnit;
  tool: ToolName;
  /** ToolCallRecord.id that produced it. */
  call: string;
}

/** A number in the decision, with where it came from. */
export interface SourcedNumber {
  value: number;
  unit: FactUnit;
  fact: string;
  tool: ToolName;
}

export interface ToolCallRecord {
  id: string;
  agent: AgentName;
  tool: ToolName;
  input: Json;
  output: Json;
  /** Fact ids this call produced. */
  facts: string[];
  ok: boolean;
  error?: string;
}

export interface TickRange {
  tickLower: number;
  tickUpper: number;
}

/**
 * Range candidates. Every move keeps the width the owner chose; only the center differs: the pool's current price, its
 * 24-hour TWAP, or the reference price. "hold" keeps the current range.
 */
export const CANDIDATE_IDS = ["hold", "spot", "twap", "reference"] as const;
export type CandidateId = (typeof CANDIDATE_IDS)[number];

/** One candidate scored by `move_economics`: score = expected fees - expected LVR - move cost. */
export interface CandidateScore {
  id: CandidateId;
  range: TickRange;
  priceLower: SourcedNumber;
  priceUpper: SourcedNumber;
  /** Share of the horizon the price is expected to stay in range (`backtest_range`). */
  inRangeRatio: SourcedNumber;
  /** Fees per dollar relative to a wide ±10% range (`backtest_range`). */
  feeMultiple: SourcedNumber;
  expectedFees: SourcedNumber;
  expectedLvr: SourcedNumber;
  /** Gas + swap fee + slippage of the rebalancing swap. 0 for hold. */
  moveCost: SourcedNumber;
  score: SourcedNumber;
  /** Rebalancing swap a move needs, in USD. 0 for hold. */
  swapAmount: SourcedNumber;
  /** Score minus the hold score. 0 for hold. */
  gainOverHold: SourcedNumber;
  /** Minimum gain over hold for a move: max(2 x move cost, 0.1% of the vault). 0 for hold. */
  threshold: SourcedNumber;
}

/** `goal-loss`: the vault has fallen 80% of the way to the owner's goal loss limit (DES-932). */
export type GateId =
  | "reference-deviation"
  | "reference-missing"
  | "cooldown"
  | "economics"
  | "limits"
  | "simulation"
  | "goal-loss";

/**
 * A deterministic check Nyx (or the meeting) ran. When it fails, `effect` says what it forces: keep the range
 * ("hold") or hand the move to the owner ("signature"). The agents cannot override a failed gate.
 */
export interface Gate {
  id: GateId;
  /** The candidate it was checked for, or null for checks on the whole vault (reference price, cooldown). */
  candidate: CandidateId | null;
  passed: boolean;
  effect: "hold" | "signature" | "none";
  /** Plain-English reason with the numbers filled in. Shown on the signature card as-is. */
  reason: string;
  facts: string[];
}

/** A revert decoded from `eth_call` (v4 `WrappedError` unwrapped down to our hook's error). */
export interface DecodedRevert {
  /** Innermost error name, e.g. "TierShareExceeded". */
  error: string;
  args: Record<string, string>;
  /** Where it came from: "hook" (inside a v4 WrappedError), "vault", "pool-manager" or "unknown". */
  origin: "hook" | "vault" | "pool-manager" | "unknown";
  /** Plain-English reason. The signature card shows this string unchanged. */
  reason: string;
  /** Raw revert data. */
  data: Hex;
}

/** Text an agent said. `template` cites facts as `{F3}`; `text` has the values; `annotated` adds the tool name. */
export interface AgentStatement {
  agent: AgentName;
  model: string;
  template: string;
  text: string;
  annotated: string;
  citations: SourcedNumber[];
  /** Set when the meeting used a code-written statement instead of the model's (model error, or unsourced numbers). */
  fallback?: string;
}

export type MarketRead = "trend-up" | "trend-down" | "spike" | "range-bound" | "unclear";

/** Lumen's pool-level analysis. Runs once per pool and snapshot and is shared by every vault on that pool. */
export interface PoolAnalysis {
  /** `<chain>:<poolId>:<snapshotHash>`. */
  key: string;
  read: MarketRead;
  /** Candidate centers Lumen proposes (hold is always scored too). */
  proposed: Exclude<CandidateId, "hold">[];
  statement: AgentStatement;
}

export type DecisionAction = "move" | "hold";
/** execute: in limits, the agent wallet sends it. signature: the owner must sign. none: nothing to send (hold). */
export type DecisionRoute = "execute" | "signature" | "none";

/** The council's one decision for one vault. */
export interface CouncilDecision {
  version: 1;
  meetingId: string;
  chain: ChainKey;
  poolId: Hex;
  vault: Hex;
  snapshotHash: Hex;
  wake: WakeReason;
  preset: PresetId;
  tier: Tier;
  action: DecisionAction;
  route: DecisionRoute;
  candidate: CandidateId;
  from: TickRange;
  /** New range, or null for hold. Same width as `from`. */
  to: TickRange | null;
  widthTicks: number;
  numbers: {
    inRangeRatio: SourcedNumber | null;
    feeMultiple: SourcedNumber | null;
    /** Rebalancing swap the move needs (USD). */
    moveAmount: SourcedNumber | null;
    /** The tier's share limit from `check_limits` (the vault's own, from `preview_move`, when it named another). */
    limit: SourcedNumber | null;
    scoreGain: SourcedNumber | null;
    threshold: SourcedNumber | null;
  };
  reasons: Record<AgentName, string>;
  /** Failed gates only. */
  blocks: Gate[];
  /** Set when the chosen move reverted in simulation. */
  revert: DecodedRevert | null;
  decidedAt: string;
}

/** What Kit hands the signature flow (T11) when a move needs the owner. */
export interface SignatureRequestDraft {
  kind: "move" | "raise-tier";
  meetingId: string | null;
  chain: ChainKey;
  vault: Hex;
  to: TickRange | null;
  toTier: Tier | null;
  /**
   * The rebalancing swap of a move (the one the council priced), so the executor can build the exact transaction the
   * owner signs. null for a tier change, or a move without a swap.
   */
  swap: SwapDraft | null;
  /** Why it needs a signature, one line per failed gate. Includes the decoded revert reason unchanged. */
  reasons: string[];
  revert: DecodedRevert | null;
}

/** The swap of a move the owner is asked to sign (DES-816 `SwapIntent` before the executor adds `minAmountOut`). */
export interface SwapDraft {
  /** true: the vault sells token0. */
  zeroForOne: boolean;
  /** Raw amount of the sold token. */
  amountIn: BigIntString;
  /** The same swap in USD, for the card. */
  amountUsd: number;
}

/**
 * What Kit's action after the decision came to. A move decision is not a move: it may wait for a signature, and a
 * failed hand-off may or may not have reached the executor.
 * - held: hold, nothing sent.
 * - handed-over: the executor took the prepared move (whether it confirmed on chain is the executor's to report).
 * - handoff-unknown: the hand-off failed and the executor could not be asked whether it took the move.
 * - not-sent: the executor did not take the move (it refused, or the reference expired before the hand-off).
 * - signature-requested / signature-failed: the move went to the owner, or asking the owner failed.
 */
export type MeetingOutcome =
  | "held"
  | "handed-over"
  | "handoff-unknown"
  | "not-sent"
  | "signature-requested"
  | "signature-failed";

/** Full record of one meeting: what each agent said, every tool call and number, and the decision. */
export interface MeetingRecord {
  id: string;
  chain: ChainKey;
  poolId: Hex;
  vault: Hex;
  snapshotHash: Hex;
  wake: WakeReason;
  /**
   * What woke the meeting in a few words, for the screen's "Woke on" chip ("0.80% from range edge"). Written by
   * server code from numbers, at most `WAKE_ON_MAX` characters, never third-party text. Absent or null: the screen
   * names the wake reason.
   */
  wakeOn?: string | null;
  /**
   * Ids of the extra wake signals (outside, goal) that were on when the meeting was called, e.g. "outside:funding".
   * After a restart the wake check counts these as handled by this meeting.
   */
  signals?: string[];
  startedAt: string;
  userMessage: string | null;
  analysis: PoolAnalysis & {
    /** True when this vault reused an analysis another vault's meeting already ran. */
    reused: boolean;
  };
  statements: AgentStatement[];
  nyx: { verdict: "pass" | "oppose"; gates: Gate[] };
  kit: { choice: CandidateId; options: CandidateId[]; override: string | null };
  candidates: CandidateScore[];
  /**
   * The reference check the decision rests on: the re-check right before sending when there was one (earlier reads
   * stay in `toolCalls`). Price in the reference's unit (quote per base), age only for a source that can go stale (Chainlink).
   */
  reference: {
    source: ReferencePriceSource;
    price: SourcedNumber | null;
    deviation: SourcedNumber | null;
    age: SourcedNumber | null;
  } | null;
  /**
   * What Lumen read outside the pool (`outside_signals`), with its sources. Absent or null where the chain has no
   * outside signals (the Unichain replay) or for meetings from before.
   */
  outside?: OutsideRead | null;
  toolCalls: ToolCallRecord[];
  facts: Fact[];
  /**
   * Ids of facts a later tool replaced in this meeting (an estimate by a quote, a planned swap by the trimmed one, a
   * limit by the vault's own). They stay in `facts` and `toolCalls` for the audit; statements and answers cite the
   * final ones only.
   */
  superseded: string[];
  decision: CouncilDecision;
  outcome: MeetingOutcome;
  /**
   * The owner's goal the meeting judged by (DES-932) and where the vault stood against it, or null without a goal.
   * Absent on meetings recorded before goals.
   */
  goal?: {
    goal: VaultGoal;
    status: GoalStatus | null;
    /**
     * At 80% of the loss limit or past it: the same center at ±10% (`GOAL_WIDEN_TO`), offered to the owner to sign.
     * The agents may not change the width alone. Null when the vault is not behind that far, or already that wide.
     */
    widen: TickRange | null;
  } | null;
}
