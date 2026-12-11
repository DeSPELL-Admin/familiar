/**
 * The shapes the agent's HTTP API serves (`sol/web` reads these). Plain JSON only: numbers, strings, booleans, arrays
 * and objects, so a record can go into a Memo hash, the API and a CSV unchanged.
 *
 * Every number the council shows carries where it came from (`Source`): Devnet (a transaction really ran on Solana
 * devnet), Mainnet data (computed from CoinGecko's mainnet data) or Paper (computed only, nothing sent).
 */

/** The jobs the council does for a vault. Each has its own tier, cap and track record. */
export const JOBS = ["lp", "rebalance", "hedge", "lst"] as const;
export type Job = (typeof JOBS)[number];

export const JOB_NAMES: Record<Job, string> = {
  lp: "LP range",
  rebalance: "Rebalance",
  hedge: "Hedge",
  lst: "Idle SOL → JitoSOL",
};

export type Tier = 0 | 1 | 2 | 3;
export const TIERS: readonly Tier[] = [0, 1, 2, 3];

export function isTier(value: unknown): value is Tier {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

/** Devnet: really executed on devnet. Mainnet data: computed from CoinGecko mainnet data. Paper: computed only. */
export type Source = "devnet" | "mainnet-data" | "paper";

/**
 * Who supplied a number: CoinGecko (mainnet data), a Solana RPC read, or the in-memory demo (`fake.ts`) while the
 * data layer and the program client are not wired in. The web shows "demo" numbers with a demo tag, never as mainnet.
 */
export type Provider = "coingecko" | "solana" | "demo";

/** Where and when a value came from: what the "Mainnet data" tag and the "CoinGecko ref · 12s ago" chip show. */
export interface Stamp {
  provider: Provider;
  /** ISO time of the response this value came from (a cached value keeps its first fetch time). */
  fetchedAt: string;
}

/**
 * A pool card (`GET /pools`): the mainnet pool whose data drives the scores and its last 24 h from CoinGecko. Each
 * number is null until the first good read. `fetchedAt` is the response time (null before any), kept through a failed
 * read so the card can say how old the numbers are.
 */
export interface PoolStats {
  /** Stable card id, e.g. "sol-usdc". */
  id: string;
  name: string;
  dex: string;
  network: string;
  /** The mainnet pool address. */
  pool: string;
  /** The pool's own swap fee as a fraction (0.0004 = 0.04%). */
  poolFee: number;
  volume24hUsd: number | null;
  /** The pool's liquidity in USD (CoinGecko reserve_in_usd). */
  tvlUsd: number | null;
  /** Buys plus sells in the last 24 h. */
  tradesPerDay: number | null;
  /** volume24h × poolFee × 365 / tvl: the whole pool's fee yield, not one position's. */
  feeAprEstimate: number | null;
  provider: "coingecko" | "demo";
  fetchedAt: string | null;
}

export const AGENTS = ["lumen", "nyx", "kit"] as const;
export type AgentName = (typeof AGENTS)[number];

/** Why the council met. `outside` = a CoinGecko signal (open interest, funding); `owner` = the owner asked. */
export type WakeReason = "near-edge" | "out-of-range" | "outside" | "scheduled" | "new-vault" | "owner" | "goal";

/**
 * Why a request goes to the owner whatever the tier says: JitoSOL off its pool ratio ("Depeg"), the vault at its
 * limit against just holding ("GoalLimit": every on-chain move waits for the owner), or a tier the owner asked to raise
 * in the chat ("OwnerRaise": only the owner's set_tier gives the agent more room, DES-1014).
 */
export type OwnerOnlyReason = "Depeg" | "GoalLimit" | "OwnerRaise";

/** Errors the vault program can return; the executor maps a failed simulation onto these. */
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
  // The rest of the program's errors (sol/program's ProgramErrorName; chain.ts checks the two lists agree).
  "Unauthorized",
  "OwnerOnly",
  "InvalidTier",
  "InvalidJob",
  "InvalidSettings",
  "PositionAlreadyOpen",
  "NoOpenPosition",
  "WrongPosition",
  "WrongPool",
  "WrongTokenAccount",
  "NotSolPool",
  "StakePoolNotSet",
  "SlippageExceeded",
  "MathOverflow",
  "LpSwapOutsideMove",
] as const;
export type ProgramErrorName = (typeof PROGRAM_ERRORS)[number];

// ------------------------------------------------------------------------------------------------------ tiers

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

export interface TierChange {
  id: string;
  vault: string;
  job: Job;
  from: Tier;
  to: Tier;
  by: "results" | "owner";
  reason: string;
  /** Scored results that caused it (meeting id + job), oldest first. */
  results: string[];
  /** When it changed: the owner's signed transaction's block time when there is one (DES-1038), else when seen. */
  at: string;
  memo: MemoRef | null;
  /** The owner's own set_tier transaction that made this change, signed on the sign screen (DES-1038). */
  tx?: { signature: string; explorer: string | null };
}

// ------------------------------------------------------------------------------------------------------ facts

/** "sol" is an amount of the vault's base token: SOL, or `Fact.token` when that is another ("JUP"). */
export type FactUnit = "usd" | "price" | "ratio" | "sol" | "count" | "minutes" | "days" | "multiple";

/** Tools that produce numbers. CoinGecko tools read mainnet data; the rest compute from them or read the vault. */
export const TOOL_NAMES = [
  "token_safety",
  "simple_price",
  "outside_signals",
  "pool_ohlcv",
  "pool_trades",
  "vault_state",
  "move_economics",
  "rebalance_economics",
  "hedge_paper",
  "lst_economics",
  "stake_pool",
  "check_limits",
  "simulate",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** One number a tool produced. Agents cite facts by id (`{F3}`) and never write digits themselves. */
export interface Fact {
  id: string;
  label: string;
  value: number;
  unit: FactUnit;
  tool: ToolName;
  source: Source;
  provider: Provider;
  fetchedAt: string;
  /** A "sol" amount's token when the vault's base is not SOL ("JUP"); absent = SOL. */
  token?: string;
  /** Present on the fact that marks a rehearsal's forced choice (`SOL_AGENT_FORCE_ACTION`). */
  forced?: true;
}

/** The action a rehearsal forces once (`SOL_AGENT_FORCE_ACTION`), and the reason every record of it carries. */
export const FORCE_ACTIONS = ["range_move"] as const;
export type ForceAction = (typeof FORCE_ACTIONS)[number];
export const FORCED_REASON = "forced (rehearsal)";

// ------------------------------------------------------------------------------------------------------ meetings

/** What an agent said, with citations already filled in (`text`) and as written (`template`). */
export interface AgentTurn {
  agent: AgentName;
  /** Which job the turn is about, or null for the whole meeting. */
  job: Job | null;
  text: string;
  template: string;
  /**
   * The model that wrote it: the Claude model id that answered, "scripted" when SOL_AGENT_MODEL=scripted (no API
   * call), or "rules" when the turn came from code (a model failed, or a fixed check).
   */
  model: string;
}

/** The council's choice for one job. */
export type JobChoice =
  | { kind: "hold" }
  | {
      kind: "move_range";
      candidate: string;
      lower: number;
      upper: number;
      widthChange: boolean;
      /** false: reopened with the position's own tokens, no swap. */
      swap?: false;
    }
  /** Close the LP position and keep its tokens idle (DES-991): the council's exit when no range pays its LVR. */
  | { kind: "close_range"; candidate: "exit" }
  | { kind: "swap"; side: "sell_sol" | "buy_sol"; amountUsd: number }
  | { kind: "hedge_resize"; fromSol: number; toSol: number; trigger: HedgeTrigger }
  | { kind: "stake"; sol: number }
  | { kind: "unstake"; sol: number };

/**
 * A tier raise the owner asked for in the chat (DES-1014): the owner's own set_tier, sent from the sign screen like any
 * request. Never a council decision.
 */
export interface OwnerTierChoice {
  kind: "set_tier";
  job: Job;
  from: Tier;
  tier: Tier;
}

export type HedgeTrigger = "after-move" | "drift" | "out-of-range" | "funding" | "risk-signal" | "unwind";

/** What became of a choice. */
export type Outcome =
  /** Nothing to do. */
  | { status: "held"; reason: string }
  /** Inside the tier: the agent key sent it (Devnet), or it was recorded (Paper). */
  | { status: "executed"; source: Source; signature: string | null; explorer: string | null }
  /** Over the tier, a narrower width, a stale reference or a depeg: it waits for the owner. */
  | { status: "needs-signature"; request: string; reason: ProgramErrorName | OwnerOnlyReason }
  /** The tier allows it but the job's wait has not passed. */
  | { status: "waiting"; until: string }
  /** Nothing was sent: a simulation or send failed. */
  | { status: "failed"; reason: string }
  /** A check before the meeting stopped it (token safety, stale data). */
  | { status: "blocked"; reason: string };

export interface JobDecision {
  job: Job;
  tier: Tier;
  /** The options the formula and the binding checks allowed Kit to choose from. */
  options: string[];
  choice: JobChoice;
  /** Size of the action in USD (or SOL for the hedge, in `sizeSol`), and what the tier allows alone. */
  sizeUsd: number;
  limitUsd: number;
  /** Nyx's verdict for this job. */
  nyx: "pass" | "oppose" | "skip";
  outcome: Outcome;
  /** Fact ids behind the decision. */
  facts: string[];
  /** The tools' cost estimate of the action, USD (swap fee and slippage, an unstake's exit cost); absent for a hold. */
  costUsd?: number;
  /**
   * A range move: the LP value it closes and reopens, USD, and how far it shifts the range in range widths. A move
   * swaps nothing, so `sizeUsd` (what the tier share measures, as the program does) is 0; the program's limit on it is
   * the shift, at most 1/2/4 widths at Tier 1/2/3.
   */
  movedUsd?: number;
  shiftWidths?: number;
  /**
   * A rehearsal forced this choice instead of the formula (`SOL_AGENT_FORCE_ACTION`); the tier, limits and the owner's
   * signature still apply. Never scored, so it moves no tier.
   */
  forced?: true;
  forcedReason?: typeof FORCED_REASON;
}

/** How many turns each vault's chat keeps. */
export const CHAT_KEEP_TURNS = 50;

/**
 * What a chat line was taken as (DES-1010): a question Kit answers read-only, the owner's "Move it now" that opens a
 * meeting (DES-1011), a tier lowered at once or a raise for the owner to sign, or a goal for the owner to apply
 * (DES-1012, sorted by `routeMessage`, DES-1014).
 */
export type ChatKind = "question" | "move" | "lower" | "raise" | "goal";

/**
 * One line the vault's owner wrote in the vault page's chat, and the council's answer (DES-1010).
 *
 *   question  Kit answers read-only: `cites` are the labels of the facts the answer cites, `meetingId` the meeting
 *             whose facts it read (null before the first). A model that failed, or wrote an answer that did not check
 *             out twice, gives `failed` and a fixed sentence.
 *   move      the owner's "Move it now" (DES-1011): a meeting for the vault, `running` until it ends, then `answered`
 *             with Kit's statement from that meeting (`meetingId`), or `failed`. The page asks again by the turn's id.
 *   lower     a job's tier lowered with the agent's key at once (DES-1012): `lower` once it is sent.
 *   raise     a job's tier raise for the owner to sign (DES-1012): `raise.signatureId`, a signature request.
 *   goal      a goal proposal for the owner to apply from a card (POST /vaults/:v/goal) (DES-1012): `goal`.
 * Each of the last three answers in fixed words (`model: "rules"`); with no job named it asks which.
 */
export interface ChatTurn {
  id: string;
  vault: string;
  askedAt: string;
  question: string;
  /** Absent in turns kept before DES-1011: those are questions. */
  kind: ChatKind;
  /** Who answered: Kit, or the agent the owner named with @ (DES-1013). */
  agent: AgentName;
  /** Who the owner named with @, or null (an instruction is Kit's whoever is named). */
  to: AgentName | null;
  answer: string;
  cites: string[];
  meetingId: string | null;
  /** The Claude model that answered, "scripted" (no API call) or "rules" (the fixed sentence, or no model at all). */
  model: string;
  status: "running" | "answered" | "failed";
  /** When a running turn last changed (its end). */
  updatedAt?: string;
  /** A lowered tier, sent: the agent's set_tier transaction. */
  lower?: { job: Job; from: Tier; to: Tier; tx: string };
  /** A raise for the owner to sign: the signature request on the vault page. */
  raise?: { job: Job; from: Tier; to: Tier; signatureId: string };
  /** A goal for the owner to apply from the card; `current` is the goal it was proposed against. */
  goal?: { proposal: GoalChoice; current: GoalChoice };
}

/** A goal as the card shows it: the loss limit, the pace and the end token (`OwnerGoal` without when it was saved). */
export type GoalChoice = Pick<OwnerGoal, "maxBehindHold" | "move" | "end">;

export interface MeetingRecord {
  id: string;
  vault: string;
  /** 1, 2, 3 … per vault. */
  number: number;
  /** What woke it. `details` lists every outside signal that went off when there was more than the first. */
  wake: { reason: WakeReason; detail: string; details?: string[] };
  startedAt: string;
  endedAt: string;
  /** Token safety and reference checks that ran first. */
  checks: SafetyCheck[];
  facts: Fact[];
  turns: AgentTurn[];
  decisions: JobDecision[];
  /**
   * Tier changes from newly scored results, in order: lowerings (and owner changes) from the start of the meeting,
   * before the actions; raises from its end, after them (DES-961: a raise restarts the job's wait).
   */
  tierChanges: TierChange[];
  /** The vault as the meeting found it, before acting: what each action is scored from once its window has passed. */
  state: VaultSnapshot;
  memo: MemoRef | null;
  /**
   * Set when the scoring tools read a replayed mainnet hour instead of today's market (DES-1042, market-replay.ts):
   * the vault, its prices and every transaction are still live devnet.
   */
  marketReplay?: MarketReplayStamp;
}

/** The replayed mainnet hour a meeting's move, rebalance and LST economics read (DES-1042). */
export interface MarketReplayStamp {
  /** The mainnet pool replayed, e.g. "SOL / USDC (mainnet)". */
  pool: string;
  poolAddress: string;
  /** The replayed hour this meeting read (ISO). */
  at: string;
  /** The window: its first and last replayable hours (ISO). */
  from: string;
  to: string;
  /** 1 for the window's first hour: one hour on per meeting. */
  hour: number;
  /** The mainnet price at `at`, and the devnet pool price the path was scaled to. */
  replayPrice: number;
  scaledTo: number;
  /** The window ran out: the meeting read its last hour again. */
  ended: boolean;
}

export interface VaultSnapshot {
  price: number;
  valueUsd: number;
  /** After the position was closed (`positionOpen: false`), the last range. */
  range: { lower: number; upper: number };
  /** false: out of the pool, every token idle (DES-991). The council leaves it out while the position is open. */
  positionOpen?: boolean;
  holdings: Holdings;
  targetSolShare: number;
  readAt: string;
  /** Fees the vault's LP has earned so far, USD (collected across moves plus uncollected). */
  feesUsd?: number;
  /** The kept range's expected LVR over the next 24 h, USD (move_economics); null when the vault has no range. */
  lvr24hUsd?: number | null;
  /** Who read the vault ("demo" for the in-memory vault). */
  provider?: Provider;
}

export interface MeetingSummary {
  id: string;
  number: number;
  wake: { reason: WakeReason; detail: string };
  endedAt: string;
  /**
   * One line per job: "LP move · executed"; `forced` on a rehearsal's forced choice ("forced (rehearsal)"); `explorer`
   * the agent's own transaction on an executed devnet line, for the card's link (DES-1042).
   */
  lines: { job: Job; choice: JobChoice["kind"]; status: Outcome["status"]; forced?: true; explorer?: string }[];
  memo: MemoRef | null;
  /** The replayed mainnet hour its scoring read (DES-1042); absent on a meeting of today's market. */
  marketReplay?: MarketReplayStamp;
}

export interface SafetyCheck {
  /** token-safety: one per token (sol/data's verdict, DES-969); the rest are the meeting's own checks. */
  name: "token-safety" | "reference-fresh" | "reference-near-pool" | "depeg";
  subject: string;
  ok: boolean;
  detail: string;
}

// ------------------------------------------------------------------------------------------------------ memo log

export interface MemoRef {
  /** Sequence number in this agent's Memo log (#214). */
  seq: number;
  /** Transaction signature, or null when the memo is kept off-chain (no RPC configured). */
  signature: string | null;
  explorer: string | null;
  /** SHA-256 (hex, first 16 bytes) of the full record the memo stands for; the API serves the record. */
  hash: string;
  at: string;
  /**
   * The transaction was sent but its confirmation could not be read (an RPC error, no answer in time): the signature
   * is kept to look up on Explorer, and the memo is never sent again. Absent when confirmed or off-chain.
   */
  unconfirmed?: true;
}

export interface MemoEntry extends MemoRef {
  kind: "meeting" | "tier" | "signature";
  vault: string;
  /** The memo text as sent. */
  text: string;
}

// ------------------------------------------------------------------------------------------------------ signatures

export interface SignatureRequest {
  id: string;
  vault: string;
  meeting: string;
  job: Job;
  /** The council's choice, or a tier raise the owner asked for in the chat (`set_tier`). */
  choice: JobChoice | OwnerTierChoice;
  /** Why the agent cannot do it alone, in program terms (shown as the red line on the sign screen). */
  reason: ProgramErrorName | OwnerOnlyReason;
  detail: string;
  sizeUsd: number;
  limitUsd: number;
  /**
   * An LP move without a swap: how far it shifts the range and how far the tier lets the agent shift it alone, in range
   * widths. Its `sizeUsd` is the swap (0), so a request over the shift limit is read from this, not from size and limit.
   */
  shift?: { widths: number; allowed: number };
  /**
   * The unsigned transaction for the owner's wallet (base64), when the program client could build one. Its blockhash
   * runs out after about a minute: the sign screen asks for a fresh one (POST /signatures/:id/tx) when it opens.
   */
  transaction: string | null;
  /**
   * About when `transaction` stops being accepted; null when unknown. The agent always sends it; optional only so a
   * client written before it still compiles.
   */
  transactionExpiresAt?: string | null;
  status: "pending" | "signed" | "rejected" | "expired";
  createdAt: string;
  /** After the owner signed: their transaction signature. */
  signature: string | null;
  /** When the agent saw the owner's answer confirmed; the move landed between `createdAt` and this. */
  signedAt?: string | null;
  /** The owner's transaction's block time (the chain's clock), when the chain gave one. */
  landedAt?: string | null;
  /** A tier raise's change in the tier history (`TierChange.id`), once recorded: never recorded twice. */
  tierChange?: string;
  /** A rehearsal's forced choice (`SOL_AGENT_FORCE_ACTION`), not the formula's: the sign screen says "forced (rehearsal)". */
  forced?: true;
}

// ------------------------------------------------------------------------------------------------------ vaults

/**
 * The vault's pool pair (DES-991). The field names that say "sol" (`lpSol`, `idleSol`, `targetSolShare`, `deltaSol`,
 * `mints.sol`) keep their names and mean the pool's base token: SOL in a SOL/USDC vault, JUP in a JUP/USDC vault. The
 * screens name the token from `base`.
 */
export interface Pair {
  /** "sol-usdc", "jup-usdc": the pool card's id. */
  id: string;
  /** Base and quote symbols ("JUP", "USDC"). */
  base: string;
  quote: string;
  /** The base token's CoinGecko id: the reference price, the perps and the outside signals. */
  coinId: string;
  decimals: { base: number; quote: number };
}

export interface Holdings {
  /** The base token (SOL, or JUP in a JUP/USDC vault) in the LP position. */
  lpSol: number;
  /** USDC in the LP position plus idle USDC. */
  usdc: number;
  /**
   * The LP position's own USDC, when the reader knows it (the chain adapter does). Without it the split is inferred from
   * the position's SOL, which says nothing above the range (all USDC there).
   */
  lpUsdc?: number;
  /** JitoSOL held for idle SOL, and its value in SOL. */
  jitoSol: number;
  jitoSolInSol: number;
  /** The base token outside the position (and, for SOL, not staked). */
  idleSol: number;
}

/**
 * Where `VaultView.depositUsd` comes from: the chain's deposit and withdrawal events (`chain`), the vault's value at
 * its first meeting (`first-meeting`, before the chain record is read), its value now (`current-value`, nothing else
 * known: "since deposit" is then zero by construction), or the demo vault's own figure (`demo`).
 */
export type DepositBasis = "chain" | "first-meeting" | "current-value" | "demo";

export interface VaultView {
  id: string;
  name: string;
  owner: string;
  /** The agent key: fee payer only, can't withdraw. */
  agent: string;
  program: string;
  pool: string;
  /**
   * The pool's pair: names the base token wherever a field says "sol". The agent always sends it; optional so a page
   * built before DES-991 (or its own demo vault) still type-checks, and absent reads as SOL/USDC.
   */
  pair?: Pair;
  feeBps: number;
  /** USDC per base token. */
  price: number;
  /** CoinGecko <base>/USD and its chip: "CoinGecko ref · 12s ago", or "CoinGecko stale · 3m" past two minutes. */
  /** `price` and `at` are null when CoinGecko could not be read; the chip then says so and counts as stale. */
  reference: { price: number | null; at: string | null; stale: boolean; ageSec: number | null; label: string } & Stamp;
  valueUsd: number;
  /**
   * What the owner put in, net of withdrawals, USD; `depositSource` says how it was worked out. From the chain's record,
   * the flows up to the read `gainValueUsd` is (DES-1031).
   */
  depositUsd: number;
  /** Optional only so the web's demo views compile without it; the agent always sends it. */
  depositSource?: DepositBasis;
  /**
   * The value the gain line ("since deposit") holds against `depositUsd` (DES-1031). With the chain's record, the
   * vault's value at the newest read that record is complete through, and `depositUsd` counts the flows up to that
   * read: a deposit or withdrawal the record has not read yet (it lists at most once a minute) is neither a gain nor a
   * loss. null with the record but no such read yet (the page just opened, the agent just restarted, an add seconds
   * ago): the gain is not known and the line is hidden. Else `valueUsd`. Optional so the demo views and an older agent
   * still type-check; absent reads as `valueUsd`.
   */
  gainValueUsd?: number | null;
  feesUsd: number;
  /** After the position was closed (`positionOpen: false`), the last range. */
  range: { lower: number; upper: number };
  /**
   * false: out of the pool (DES-991), the position closed and every token idle; true while a position is open.
   * Optional only so the web's demo views compile without it; the agent always sends it.
   */
  positionOpen?: boolean;
  holdings: Holdings;
  /** Target SOL share of value (0.5 = 50/50). */
  targetSolShare: number;
  tiers: JobTiers;
  hedge: { deltaSol: number; paperShortSol: number; targetRatio: number; on: boolean };
  /**
   * vsHold: over just holding, minus 1 (−0.008 = 0.8% behind); null while it cannot be measured yet. `source`: the
   * owner's saved goal or the default −3% (DES-1000); `chosen` is the owner's saved goal, null when none. Both optional
   * only so the web's demo views compile without them; the agent always sends them.
   */
  goal: { maxBehindHold: number; vsHold: number | null; source?: "owner" | "default"; chosen?: OwnerGoal | null };
  paused: boolean;
  lastMoveAt: string | null;
  pendingSignatures: number;
}

/** The loss limits the new-vault flow offers, as `maxBehindHold` (−0.03 = 3% behind just holding). */
export const GOAL_LIMITS = [-0.01, -0.03, -0.05] as const;
export const GOAL_MOVES = ["normal", "calm"] as const;
/** Which token to end with: no preference, more of the base token (SOL, JUP), or more dollars. */
export const GOAL_ENDS = ["any", "base", "usd"] as const;

/**
 * The goal the owner picked, saved with the agent (DES-1000): the chain keeps none. Only the loss limit changes what
 * the council does; `move` and `end` are kept and shown back, not used yet.
 */
export interface OwnerGoal {
  maxBehindHold: (typeof GOAL_LIMITS)[number];
  move: (typeof GOAL_MOVES)[number];
  end: (typeof GOAL_ENDS)[number];
  /** When the agent saved it. */
  setAt: string;
}

export interface VaultSummary {
  id: string;
  name: string;
  valueUsd: number;
  tiers: Record<Job, Tier>;
  pendingSignatures: number;
  lastMeetingAt: string | null;
}

// ------------------------------------------------------------------------------------------------------ record

/** One scored action: how it did against the job's baseline (LP = hold, Rebalance = no swap, Hedge = unhedged LP, LST = plain SOL). */
export interface ScoredResult {
  vault: string;
  meeting: string;
  job: Job;
  /** Result minus baseline, as a share of vault value (+0.0031 = +0.31%). */
  vsBaseline: number;
  source: Source;
  at: string;
}

export interface TrackRecord {
  vault: string;
  results: ScoredResult[];
  byJob: Record<Job, { scored: number; beat: number }>;
  tierChanges: TierChange[];
  memos: MemoEntry[];
  /**
   * The Track record's history fields, worked out from the meetings' vault snapshots (`ledger.ts`). Each is null until
   * the history can fill it. Optional only so a client written before it still compiles; the agent always sends it.
   */
  ledger?: TrackLedger;
}

// ------------------------------------------------------------------------------------------------- track record

/**
 * One Track record field and where it came from: `source` is the screen's tag (Devnet, Mainnet data, Paper) and
 * `provider` "demo" marks the in-memory vault's numbers. null while the vault's history cannot fill the field.
 */
export type Stamped<T> = { data: T; source: Source; provider: Provider; fetchedAt: string } | null;

/** The vault's value path and the price path it is compared on: evenly spaced points, oldest first. */
export interface ValueSeries {
  start: string;
  /** Days the series covers. */
  days: number;
  /** SOL/USD (our pool's price) at each point. */
  price: number[];
  /** Vault value at each point, USD. */
  vaultUsd: number[];
  /** SOL share of value when the vault started: "just holding" keeps this mix. */
  startSolShare: number;
}

/**
 * Where the gap to just holding came from, USD. The parts add up to the series' last vault value minus just holding
 * (the start mix at the last price). The paper hedge is not in it.
 */
export interface Breakdown {
  /** Fees the LP earned. */
  fees: number;
  /** The left-over once the other parts are counted, when it is a loss: the LP's loss to arbitrage. Never above 0. */
  lvr: number;
  /** Scored rebalancing swaps against not swapping, their cost included. */
  rebalance: number;
  /** JitoSOL staking yield earned (the stake pool's yield on the JitoSOL held). */
  lstYield: number;
  /** The tools' cost estimates of the LP moves and unstakes the agent sent (negative). */
  costs: number;
  /**
   * The left-over when it came out as a gain (never below 0): price noise over a short stretch, the devnet pool against
   * the mainnet path, an owner's deposit. All six parts add up to the gap to just holding. The agent always sends it;
   * optional only so a client written before it still compiles.
   */
  other?: number;
}

export interface RangeHistory {
  start: string;
  hours: number;
  /** Our pool's price, evenly spaced over `hours`. */
  price: number[];
  /** The range from each hour on, with the Memo seq of the meeting that moved it (null: found moved on chain). */
  /** `forced`: a rehearsal's forced move (`SOL_AGENT_FORCE_ACTION`), not the formula's. */
  /** `out`: out of the pool from that hour (DES-991), the position closed; the bounds are the last range's. */
  ranges: { h: number; lower: number; upper: number; memo: number | null; forced?: true; out?: true }[];
  /** LP moves that failed, or that Nyx held, with their meeting's Memo seq. */
  events: { h: number; kind: "failed" | "held"; memo: number; text: string }[];
  /** Paper short size from each hour on; "shadow" while the hedge is at Tier 0 (scored only). */
  shorts: { h: number; sol: number; shadow: boolean }[];
}

/** LVR per day, USD (a loss is positive): what the range model expected against what the vault's value shows. */
export interface LvrDay {
  /** "12-08" (UTC). */
  day: string;
  expected: number;
  realized: number;
  /** Some of `expected` is from meetings on the mainnet market replay (DES-1042): not today's market. */
  replayed?: true;
}

/** The paper short's P&L per day, USD: price move, funding and cost (none modelled), and its swing change. */
export interface HedgeDay {
  day: string;
  shortSol: number;
  price: number;
  funding: number;
  cost: number;
  /** Swing change against the unhedged LP (−0.23 = 23% less swing). */
  swing: number;
}

export interface HedgeSummary {
  /** Swing of the vault with the paper short against without it, minus 1 (−0.18 = 18% less swing). */
  swingCut: number;
  /** Largest drop from a high, as a share, without and with the paper short. */
  ddFrom: number;
  ddTo: number;
}

export interface AgentScores {
  lumen: { said: number; was: number };
  nyx: { right: number; of: number; savedUsd: number };
}

export interface TrackLedger {
  /** Vault value at the first meeting, USD. */
  startUsd: Stamped<number>;
  series: Stamped<ValueSeries>;
  breakdown: Stamped<Breakdown>;
  hedge: Stamped<HedgeSummary>;
  range: Stamped<RangeHistory>;
  lvr: Stamped<LvrDay[]>;
  hedgePnl: Stamped<HedgeDay[]>;
  /** Not scored yet (Lumen's in-range calls and Nyx's holds have no result to check against): null. */
  agents: Stamped<AgentScores>;
}

// ------------------------------------------------------------------------------------------------------ signals

export interface SignalsView {
  vault: string;
  at: string;
  /**
   * SOL perp open interest change in the last hour, as a ratio (+0.24 = +24%). CoinGecko keeps no history, so sol/data's
   * collector samples it; null until an hour of samples matches. A null signal never wakes the council.
   */
  openInterestChange1h: number | null;
  /** Funding per hour as a ratio (−0.00004 = −0.004%/h; negative = shorts pay longs); null when no venue reported. */
  fundingHourly: number | null;
  /** Funding now over its 7-day average; null until the average covers seven days (see `fundingVsAverage`). */
  fundingVs7d: number | null;
  /*
   * The fields below are newer (DES-970). The agent always sends them; they are optional only so a client written
   * before them still compiles.
   */
  /** Funding now over its average so far, and the hours that average covers (24 at least, 168 = 7 days). */
  fundingVsAverage?: number | null;
  fundingAverageHours?: number | null;
  /** The pool's last-hour volatility over the day's; null when its candles could not be read. */
  volatilityVsDay?: number | null;
  /** Each signal as sol/data judges it, with why it has no value yet ("needs an hour of samples: 35 min so far"). */
  signals?: {
    kind: "open-interest" | "funding" | "volatility";
    on: boolean;
    value: number | null;
    threshold: number;
    text: string | null;
    waiting: string | null;
  }[];
  /** A risk signal is on: it wakes the council and makes it more careful, never raises a limit. */
  risk: boolean;
  /** The first signal that is on, in the chip's words ("open interest +24% in 1h"); null when none is. */
  wakeOn: string | null;
  source: "mainnet-data";
  provider: Provider;
  fetchedAt: string;
}
