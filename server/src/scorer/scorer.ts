/**
 * The scorer (DES-828): scores each council decision against "had we held" a set time after the move, moves the vault's
 * tier up or down by that record, and carries out the owner's own tier changes.
 *
 * - A move is scored once it confirmed on chain, `horizonMs` after its block (Unichain 8 minutes = 4 pool hours of
 *   the replay, Hedera 30 minutes). The comparison runs both the moved position and the one it left on the prices that
 *   actually passed (model.ts). The starting point comes from the move transaction itself: the vault value and ranges
 *   in its `Rebalanced` event, the pool price before it, and the position it left behind.
 * - A hold is recorded and not scored. A move that never executed (refused, rejected, expired) is not scored.
 * - Each score moves the ladder (ladder.ts) and goes to ERC-8004 as three agent results (DES-831): Kit is the vault's
 *   result; Lumen the accuracy of its in-range forecast; Nyx, when it opposed, what the council did against the best
 *   move it opposed (on the same prices), and the vault's result when it passed. Agent results never feed the tier.
 * - Tier changes are written to the vault by the scorer key and to the HCS topic with who made them. The owner lowers
 *   in chat (the scorer sends `lowerTierForOwner`) and raises by sending `setTier` from their own wallet; the scorer
 *   checks that transaction and logs it. A change it did not hear about is found by comparing the vault's tier at every
 *   score.
 *
 * State lives in memory, like the executor's. After a restart, `restore` puts a vault's ledger back from what is public:
 * the HCS topic, the scorer's ERC-8004 entries and the vault's moves (restore.ts).
 */
import {
  type AgentName,
  type CandidateScore,
  type ChainKey,
  type Hex,
  type MeetingRecord,
  type TickRange,
  type Tier,
  type TierChange,
  type TierChangeBy,
  tierPolicy,
} from "@familiar/shared";
import { humanLiquidity, type QuoteToken, tickToPrice, usdPerToken1 } from "../agents/math.ts";
import type { ScoredResult, TierChangeLog, TrackRecord } from "../agents/ports.ts";
import type { FeedbackReceipt, ReputationWriter } from "../erc8004/reputation.ts";
import type { LoggedEntry, VaultLog } from "../hcs/mirror.ts";
import { poolToReferencePrice, sqrtPriceX96ToPrice } from "../replayer/pool-math.ts";
import { type LadderResult, ladderStep, PROMOTION_WINDOW, PROMOTION_WINS, percent, signedPercent } from "./ladder.ts";
import {
  compare,
  endPrice,
  type PathPoint,
  type Position,
  type PricePath,
  positionFromValue,
  valueToken1,
} from "./model.ts";
import {
  DECISION_SKEW_MS,
  entryRef,
  firstSequence,
  matchMove,
  nextSameMove,
  RESTORE_WINDOW_MS,
  type RecordedFeedback,
  type RecordedMove,
  restoredBasis,
  type SameMove,
  type ScoreEvidence,
  tierChangeKind,
} from "./restore.ts";

// ------------------------------------------------------------------------------------------------------------- ports

/** The vault's pool, as the scorer prices it. */
export interface PoolFacts {
  poolId: Hex;
  decimals0: number;
  decimals1: number;
  /** Swap fee as a fraction. */
  feeRate: number;
  quote: QuoteToken;
}

/** FamiliarVault `TierSource`. */
export type TierSource = "owner" | "score" | "owner-request";

export interface TierState {
  tier: Tier;
  ceiling: Tier;
  /** Who changed the tier last, as the vault records it. */
  source: TierSource;
  owner: Hex;
  /** The block these were read at. */
  block: bigint;
}

/** A vault's position and idle tokens, raw, with the pool price, at one block. */
export interface VaultPosition {
  range: TickRange;
  liquidity: bigint;
  /** Tokens outside the position, including the fees it earned and has not collected (a move collects them). */
  idle0: bigint;
  idle1: bigint;
  sqrtPriceX96: bigint;
  /** Block time, unix ms. */
  at: number;
  /** The block it was read at. */
  block: bigint;
}

/** What a confirmed move transaction says, read from its receipt and the chain around it. */
export interface MoveFacts {
  txHash: Hex;
  /** Block time of the move, unix ms. */
  at: number;
  from: TickRange;
  to: TickRange;
  /** `Rebalanced.vaultValue`: the vault in raw token1 before the move, at the pool price the move started from. */
  valueBefore: bigint;
  /** The vault (and pool price) at the block before the move: "had we held". */
  before: VaultPosition;
  /** The vault right after the move, at the move's block. */
  after: VaultPosition;
}

/** A tier change a transaction made, from the vault's `TierChanged` event. */
export interface TierTx {
  txHash: Hex;
  from: Tier;
  to: Tier;
  source: TierSource;
  /** The block the transaction is in. */
  block: bigint;
}

/** The transaction the owner sends from their wallet to raise the tier (`setTier`). */
export interface OwnerTransaction {
  chainId: number;
  from: Hex;
  to: Hex;
  data: Hex;
  value: "0";
}

/** The chains, through the scorer key (chain.ts). */
export interface ScorerChain {
  pool(chain: ChainKey, vault: Hex): Promise<PoolFacts>;
  tiers(chain: ChainKey, vault: Hex): Promise<TierState>;
  position(chain: ChainKey, vault: Hex): Promise<VaultPosition>;
  moveFacts(chain: ChainKey, vault: Hex, txHash: Hex): Promise<MoveFacts>;
  /** Sends `setTierByScore(to)` when the vault is still at `from`. */
  setTierByScore(chain: ChainKey, vault: Hex, from: Tier, to: Tier): Promise<TierTx>;
  /** Sends `lowerTierForOwner(to)` when the vault is still at `from`. */
  lowerTierForOwner(chain: ChainKey, vault: Hex, from: Tier, to: Tier): Promise<TierTx>;
  /** Checks a transaction the owner sent: theirs, to this vault, successful, with an owner `TierChanged`. */
  ownerTierTx(chain: ChainKey, vault: Hex, txHash: Hex): Promise<TierTx>;
  raiseTransaction(chain: ChainKey, vault: Hex, to: Tier): Promise<OwnerTransaction>;
}

/** One swap as the history source has it; liquidity raw. */
export interface RawPathPoint {
  t: number;
  price: number;
  volumeUsd: number;
  liquidity: bigint | null;
}

export type SwapPath =
  | { status: "ok"; startPrice: number; points: RawPathPoint[] }
  /** The feed has not read up to `to` yet. */
  | { status: "wait"; reason: string }
  /** The history does not hold the span (it starts later, the pool is not watched). */
  | { status: "missing"; reason: string };

/**
 * The pool's swaps between two wall-clock times (the collector's history). Swaps in blocks up to `afterBlock` (the
 * move's own block) count only toward the starting price: Hedera's log times are consensus milliseconds, later than
 * the block's whole second, so time alone would take the move's own swap into its path.
 */
export interface SwapHistory {
  swapPath(chain: ChainKey, poolId: Hex, from: number, to: number, afterBlock?: bigint): SwapPath;
}

export type MoveExecution =
  | { status: "pending" }
  | { status: "confirmed"; txHash: Hex }
  | { status: "failed"; detail: string };

/** What became of a decision's move (the executor's records). */
export interface ExecutionLookup {
  move(chain: ChainKey, vault: Hex, meetingId: string): Promise<MoveExecution>;
}

/** The ERC-8004 agent id of the vault owner's agent wallet on a chain, or null when it has none yet. */
export type IdentityLookup = (chain: ChainKey, vault: Hex) => Promise<string | null>;

/** Where each agent's score goes on chain: DES-831's `ReputationWriter` (ERC-8004 reputation), or a fake in tests. */
export type ScoreWriter = Pick<ReputationWriter, "give">;

/** A line to the owner's chat. */
export type Notify = (chain: ChainKey, vault: Hex, text: string) => Promise<void>;

export interface ScorerOptions {
  chain: ScorerChain;
  history: SwapHistory;
  executions: ExecutionLookup;
  /** Scoring time after a move, per chain, ms. A chain without one is not scored. */
  horizonMs: Partial<Record<ChainKey, number>>;
  log?: TierChangeLog | null;
  reputation?: ScoreWriter | null;
  identity?: IdentityLookup;
  notify?: Notify;
  /** How long a move decision may wait for its transaction before it counts as not executed (default 45 min). */
  executionWaitMs?: number;
  /** Where `restore` reads the scorer's past results and the vaults' moves back from (restore.ts). */
  evidence?: ScoreEvidence | null;
  now?: () => number;
  logLine?: (line: string) => void;
}

// ------------------------------------------------------------------------------------------------------------ records

export type DecisionStatus =
  /** A hold: recorded, never scored. */
  | "hold"
  /** A move waiting for its transaction. */
  | "waiting"
  /** The move never executed. */
  | "not-executed"
  /** Executed, waiting for its scoring time. */
  | "pending"
  | "scored"
  /** Could not be scored (the price history did not cover the window, the transaction was not this move). */
  | "unscorable";

export interface AgentResult {
  agent: AgentName;
  /** Kit and Nyx: share of the vault (above 0 = better than the alternative). Lumen: forecast accuracy, 0 to 1. */
  value: number;
  basis: string;
  feedback: FeedbackReceipt | null;
  feedbackError: string | null;
}

export interface DecisionRecord {
  meetingId: string;
  chain: ChainKey;
  vault: Hex;
  poolId: Hex;
  snapshotHash: Hex;
  /** The decision's HCS entry (`<topic>@<seq>[-<seq>]`), the evidence for its ERC-8004 results. */
  hcsRef: string | null;
  action: "move" | "hold";
  candidate: string;
  decidedAt: string;
  status: DecisionStatus;
  detail: string | null;
  txHash: Hex | null;
  movedAt: string | null;
  /** When it is (or was) scored. */
  dueAt: string | null;
  scoredAt: string | null;
  /** The vault's result: (moved - held) / start. null until scored, and always for holds. */
  vsHold: number | null;
  numbers: {
    startUsd: number;
    movedUsd: number;
    heldUsd: number;
    movedFeesUsd: number;
    heldFeesUsd: number;
    /**
     * The base token's price in the quote token where the scoring window ended (the reference price's terms, ETH or
     * HBAR in USD), whichever pool currency the base is.
     */
    endPrice: number;
    inRange: { forecast: number | null; actual: number };
  } | null;
  agents: AgentResult[];
  /** The tier change this score caused, if any. */
  tierChange: TierChangeRecord | null;
}

export type TierChangeKind = "score" | "owner-chat" | "owner-signature" | "owner-chain";

export interface TierChangeRecord extends TierChange {
  kind: TierChangeKind;
  hcsRef: string | null;
  hcsError: string | null;
}

/** Everything the scorer needs about one decision to score it later. */
interface Pending {
  record: DecisionRecord;
  meeting: MeetingRecord;
  observedAt: number;
  /** Executed move: the transaction's facts. */
  move: MoveFacts | null;
  /** Hold that Nyx opposed: the vault as it was when the decision was observed. */
  held: VaultPosition | null;
  attempts: number;
  /**
   * Put back by `restore`: the executor that sent its move may have restarted with the scorer, so its move is also
   * looked for among the vault's moves on chain (`#movedOnChain`). `found` is the move found there, checked again
   * against the other records each time it is used. `chainLookAt` is the last read, `lateReads` the reads after its
   * wait was over, and `settled` says those have decided it (a move or none), so a decision still without a move is
   * not executed.
   */
  restored?: boolean;
  found?: RecordedMove | undefined;
  chainLookAt?: number;
  lateReads?: number;
  settled?: boolean;
}

/** What `restore` put back for a vault. */
export interface RestoreSummary {
  chain: ChainKey;
  vault: Hex;
  /** Decisions and holds put back, and how many of them came back scored. */
  decisions: number;
  scored: number;
  /** Moves not due yet, or still within the wait for their transaction: they wait again and are scored when due. */
  waiting: number;
  changes: number;
  /** Entries that could not be put back as a record (an odd shape), left out and logged. */
  skipped: number;
}

interface Ladder {
  knownTier: Tier | null;
  ceiling: Tier | null;
  /** Unix ms of the last tier change; moves before it do not count toward the next step up. */
  lastChangeAt: number;
  changes: TierChangeRecord[];
  /**
   * The scorer's last tier step whose send failed, so whether it landed is not known. A read that finds it landed logs
   * it then, as that step (its reason, meetings and notice).
   */
  sent: SentStep | null;
  /** The latest block whose tier the scorer knows (a read, or a tier transaction of its own or the owner's). */
  tierBlock: bigint;
  /**
   * Owner changes found by a read, not yet matched to the owner's transaction: the change happened after block `after`
   * and by block `upTo`. A reported transaction in that span fills in the hash.
   */
  unreported: Map<TierChangeRecord, { after: bigint; upTo: bigint }>;
}

interface SentStep {
  record: DecisionRecord;
  from: Tier;
  to: Tier;
  reason: string;
  meetings: string[];
}

export interface VaultView {
  chain: ChainKey;
  vault: Hex;
  tier: Tier | null;
  ceiling: Tier | null;
  /** The count toward the next step up: scored moves since the last change, wins among the last 5. */
  progress: { since: string | null; scored: number; winsOfLast5: number };
  decisions: DecisionRecord[];
  changes: TierChangeRecord[];
}

const FIXED_DECIMALS = 6;

// ------------------------------------------------------------------------------------------------------------- scorer

export class Scorer implements TrackRecord {
  readonly #chain: ScorerChain;
  readonly #history: SwapHistory;
  readonly #executions: ExecutionLookup;
  readonly #horizon: Partial<Record<ChainKey, number>>;
  readonly #log: TierChangeLog | null;
  readonly #reputation: ScoreWriter | null;
  readonly #identity: IdentityLookup;
  readonly #notify: Notify;
  readonly #executionWaitMs: number;
  readonly #evidence: ScoreEvidence | null;
  readonly #now: () => number;
  readonly #line: (line: string) => void;
  readonly #pending = new Map<string, Pending>();
  readonly #records = new Map<string, DecisionRecord>();
  /** Each move decision's ranges, by record key: which decisions are for the same move. */
  readonly #moveRanges = new Map<string, { from: TickRange; to: TickRange }>();
  readonly #ladders = new Map<string, Ladder>();
  /** Per vault: scores whose tier step is not settled yet (its write failed), oldest first. Kept apart from the ladder
   * so a vault whose tier could not even be read keeps them. */
  readonly #owed = new Map<string, DecisionRecord[]>();
  readonly #queues = new Map<string, Promise<unknown>>();
  #ticking: Promise<void> | null = null;
  #timer: NodeJS.Timeout | null = null;

  constructor(options: ScorerOptions) {
    this.#chain = options.chain;
    this.#history = options.history;
    this.#executions = options.executions;
    this.#horizon = options.horizonMs;
    this.#log = options.log ?? null;
    this.#reputation = options.reputation ?? null;
    this.#identity = options.identity ?? (async () => null);
    this.#notify = options.notify ?? (async () => {});
    this.#executionWaitMs = options.executionWaitMs ?? 45 * 60_000;
    this.#evidence = options.evidence ?? null;
    this.#now = options.now ?? Date.now;
    this.#line = options.logLine ?? ((line) => console.log(`[scorer] ${line}`));
  }

  /** The chains it scores. */
  chains(): ChainKey[] {
    return Object.keys(this.#horizon) as ChainKey[];
  }

  /** Scores what is due every `intervalMs`. */
  start(intervalMs = 5_000): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.tick(), intervalMs);
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#ticking;
  }

  // ------------------------------------------------------------------------------------------------------ decisions

  /**
   * A meeting's decision, right after the meeting (with the ref `logDecision` returned). Idempotent per meeting.
   * A hold is recorded; a move waits for its transaction, then for its scoring time.
   */
  async observe(meeting: MeetingRecord, hcsRef: string | null): Promise<DecisionRecord> {
    const d = meeting.decision;
    const key = recordKey(d.chain, d.meetingId);
    const known = this.#records.get(key);
    if (known) return known;
    const record: DecisionRecord = {
      meetingId: d.meetingId,
      chain: d.chain,
      vault: d.vault,
      poolId: d.poolId,
      snapshotHash: d.snapshotHash,
      hcsRef,
      action: d.action,
      candidate: d.candidate,
      decidedAt: d.decidedAt,
      status: d.action === "hold" ? "hold" : "waiting",
      detail: null,
      txHash: null,
      movedAt: null,
      dueAt: null,
      scoredAt: null,
      vsHold: null,
      numbers: null,
      agents: [],
      tierChange: null,
    };
    this.#records.set(key, record);
    if (d.action !== "hold" && d.to) this.#moveRanges.set(key, { from: d.from, to: d.to });
    const horizon = this.#horizon[d.chain];
    if (horizon === undefined) {
      record.detail = `${d.chain} is not scored (no scoring time set)`;
      if (record.status === "waiting") record.status = "unscorable";
      return record;
    }
    try {
      await this.#serial(vaultKey(d.chain, d.vault), async () => {
        await this.#ladderFor(d.chain, d.vault).catch(() => undefined);
        const pending: Pending = { record, meeting, observedAt: this.#now(), move: null, held: null, attempts: 0 };
        if (d.action === "hold") {
          // Holds are not scored. Nyx's objection is: what the hold did against the move it opposed.
          if (meeting.nyx.verdict !== "oppose" || !originalProposal(meeting)) return;
          pending.held = await this.#chain.position(d.chain, d.vault);
          record.dueAt = iso(pending.held.at + horizon);
          record.detail = "hold: not scored; Nyx's objection is scored";
        }
        this.#pending.set(key, pending);
      });
    } catch (error) {
      // Not kept half made (recorded but never scored): observing the meeting again starts over.
      this.#records.delete(key);
      throw error;
    }
    this.#line(`observed ${d.chain} ${d.vault} ${d.meetingId}: ${record.status}`);
    return record;
  }

  /**
   * After a restart: puts a vault's ledger back from its HCS entries (`log`, the topic read back), the scorer's own
   * ERC-8004 results and the vault's moves on chain (restore.ts). A decision with results on record comes back scored,
   * a hold as a hold, and each tier change as logged, with the last one's tier as the tier the scorer knew. A move not
   * due yet (so not scored before the restart) waits again and is scored when due; a move without a transaction yet
   * waits for one as long as a live one would. A move already due with no result on record is not scored again: it may
   * have been scored without one (reputation off, a failed write), and scoring it twice could step the tier twice.
   * What is not public (a score's breakdown in USD) stays null. Records the scorer already has stay as they are, so
   * restoring twice changes nothing. Entries older than `RESTORE_WINDOW_MS` are left out. The chain is read before the
   * vault's turn, so a slow read holds up none of its scoring.
   */
  async restore(chain: ChainKey, vault: Hex, log: VaultLog): Promise<RestoreSummary> {
    const summary: RestoreSummary = { chain, vault, decisions: 0, scored: 0, waiting: 0, changes: 0, skipped: 0 };
    const horizon = this.#horizon[chain];
    if (horizon === undefined) return summary;
    const since = this.#now() - RESTORE_WINDOW_MS;
    const decisions = log.decisions.filter((e) => Date.parse(e.entry.record.decision.decidedAt) >= since);
    const holds = log.holds.filter((e) => Date.parse(e.entry.hold.decidedAt) >= since);
    const unknown = <T extends { entry: { id: string } }>(list: T[]) =>
      list.filter((e) => !this.#records.has(recordKey(chain, e.entry.id)));

    // Read first, outside the vault's turn.
    let feedback: RecordedFeedback[] = [];
    let moves: RecordedMove[] = [];
    let poolId: Hex | null = null;
    const times = [
      ...unknown(decisions).map((e) => e.entry.record.decision.decidedAt),
      ...unknown(holds).map((e) => e.entry.hold.decidedAt),
    ].map((t) => Date.parse(t));
    if (times.length > 0) {
      if (!this.#evidence) throw new Error("the scorer has no chain evidence to restore from");
      const from = Math.min(...times) - DECISION_SKEW_MS;
      [feedback, moves] = await Promise.all([
        this.#evidence.feedback(chain, from),
        unknown(decisions).length > 0 ? this.#evidence.moves(chain, vault, from) : Promise.resolve<RecordedMove[]>([]),
      ]);
      if (unknown(holds).length > 0) {
        poolId = decisions[0]?.entry.record.decision.poolId ?? (await this.#chain.pool(chain, vault)).poolId;
      }
    }

    return this.#serial(vaultKey(chain, vault), async () => {
      const now = this.#now();
      const newDecisions = unknown(decisions);
      const newHolds = unknown(holds);
      const results = new Map<string, RecordedFeedback[]>();
      for (const f of feedback) {
        if (!sameAddress(f.vault, vault)) continue;
        const key = `${f.topicId}@${f.sequenceNumber}`;
        // A result written twice (a retried send) counts once: the first.
        const list = results.get(key) ?? [];
        if (!list.some((r) => r.agent === f.agent)) list.push(f);
        results.set(key, list);
      }
      const resultsOf = (e: LoggedEntry) => results.get(`${e.topicId}@${firstSequence(e)}`) ?? [];

      // Which move is whose. A decision that never ran and a later one for the same move share their ranges, and a
      // move after the later one is the later one's: so each decision looks only up to the next decision for the same
      // move (`nextSameMove`). Decisions with results on record pick first, as their move certainly happened (an
      // owner may sign an older request after a newer one), bounded only by later ones with results; then the rest.
      // Each pass goes newest first, and moves the scorer already holds are taken.
      const known = this.#vaultRecords(chain, vault);
      const taken = new Set(known.flatMap((r) => (r.txHash ? [r.txHash] : [])));
      const others: (SameMove & { scored: boolean })[] = [
        ...decisions.flatMap((e) => {
          const d = e.entry.record.decision;
          if (d.action === "hold" || !d.to) return [];
          return [{ from: d.from, to: d.to, at: Date.parse(d.decidedAt), scored: resultsOf(e).length > 0 }];
        }),
        ...known.flatMap((r) => {
          const m = this.#moveRanges.get(recordKey(chain, r.meetingId));
          return m ? [{ ...m, at: Date.parse(r.decidedAt), scored: r.status === "scored" }] : [];
        }),
      ];
      const matched = new Map<string, RecordedMove>();
      const newestFirst = newDecisions
        .filter((e) => e.entry.record.decision.action !== "hold")
        .sort((a, b) => Date.parse(b.entry.record.decision.decidedAt) - Date.parse(a.entry.record.decision.decidedAt));
      for (const withResults of [true, false]) {
        const later = withResults ? others.filter((o) => o.scored) : others;
        for (const e of newestFirst) {
          if (resultsOf(e).length > 0 !== withResults) continue;
          const d = e.entry.record.decision;
          const move = matchMove(moves, d, taken, nextSameMove(d, later));
          if (!move) continue;
          taken.add(move.txHash);
          matched.set(d.meetingId, move);
        }
      }

      for (const e of newDecisions) {
        try {
          const meeting = e.entry.record;
          const d = meeting.decision;
          const record = restoredRecord({
            meetingId: d.meetingId,
            chain,
            vault: d.vault,
            poolId: d.poolId,
            snapshotHash: d.snapshotHash,
            hcsRef: entryRef(e),
            action: d.action,
            candidate: d.candidate,
            decidedAt: d.decidedAt,
          });
          const scored = resultsOf(e);
          let pending: Pending | null = null;
          if (d.action === "hold") {
            // A hold logged as a full meeting record (as before hold summaries).
            this.#restoreHold(record, scored);
          } else {
            const move = matched.get(d.meetingId) ?? null;
            if (move) {
              record.txHash = move.txHash;
              record.movedAt = iso(move.at);
              record.dueAt = iso(move.at + horizon);
            }
            const again = (): Pending => ({
              record,
              meeting,
              observedAt: Date.parse(d.decidedAt),
              move: null,
              held: null,
              attempts: 0,
              restored: true,
              ...(move ? { found: move } : {}),
            });
            if (scored.length > 0) {
              this.#putScore(record, scored, meeting);
              summary.scored++;
            } else if (move && now < move.at + horizon) {
              // Moved and not due yet, so not scored before the restart: it is scored when due.
              record.status = "waiting";
              pending = again();
            } else if (!move && now - Date.parse(d.decidedAt) <= this.#executionWaitMs) {
              // No move yet, still within the wait for one (an owner's signature, say): it waits again.
              record.status = "waiting";
              pending = again();
            } else if (move) {
              record.status = "unscorable";
              record.detail =
                "its scoring time came before the restart and no score of it is on record, so it is not scored again (it could count twice)";
            } else {
              record.status = "not-executed";
              record.detail = "no move on chain matches this decision";
            }
          }
          const key = recordKey(chain, d.meetingId);
          this.#records.set(key, record);
          if (d.action !== "hold" && d.to) this.#moveRanges.set(key, { from: d.from, to: d.to });
          if (pending) {
            this.#pending.set(key, pending);
            summary.waiting++;
          }
          summary.decisions++;
        } catch (error) {
          summary.skipped++;
          this.#line(`restore skipped ${entryRef(e)}: ${errorText(error)}`);
        }
      }

      for (const e of newHolds) {
        try {
          const h = e.entry.hold;
          const record = restoredRecord({
            meetingId: e.entry.id,
            chain,
            vault: e.entry.vault,
            poolId: poolId as Hex,
            snapshotHash: h.snapshotHash,
            hcsRef: entryRef(e),
            action: "hold",
            candidate: "hold",
            decidedAt: h.decidedAt,
          });
          this.#restoreHold(record, resultsOf(e));
          this.#records.set(recordKey(chain, e.entry.id), record);
          summary.decisions++;
        } catch (error) {
          summary.skipped++;
          this.#line(`restore skipped ${entryRef(e)}: ${errorText(error)}`);
        }
      }

      const key = vaultKey(chain, vault);
      const ladder = this.#ladders.get(key) ?? emptyLadder();
      this.#ladders.set(key, ladder);
      const loggedRefs = new Set(ladder.changes.map((c) => c.hcsRef).filter((r): r is string => r !== null));
      const restored: TierChangeRecord[] = log.tierChanges
        .filter((e) => !loggedRefs.has(entryRef(e)))
        .map((e) => ({
          ...e.entry.change,
          meetings: Array.isArray(e.entry.change.meetings) ? e.entry.change.meetings : [],
          kind: tierChangeKind(e.entry.change),
          hcsRef: entryRef(e),
          hcsError: null,
        }));
      if (restored.length > 0) {
        ladder.changes = [...restored, ...ladder.changes].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
        ladder.lastChangeAt = Math.max(ladder.lastChangeAt, Date.parse(ladder.changes.at(-1)?.at ?? ""));
        summary.changes = restored.length;
        for (const change of restored) {
          // A scorer step names the moves it rests on, the one that made it last.
          if (change.by !== "scorer") continue;
          const last = change.meetings.at(-1);
          const record = last ? this.#records.get(recordKey(chain, last)) : undefined;
          if (record) record.tierChange = change;
        }
      }
      // The tier the scorer knew is the last one logged, so a change made while it was down (the owner's, or a step
      // of its own that landed before it was logged) is found by the read below and logged as a change.
      const seeded = ladder.knownTier === null && ladder.changes.length > 0;
      if (seeded) ladder.knownTier = ladder.changes.at(-1)?.to ?? null;
      try {
        await this.#ladderFor(chain, vault, true);
      } catch (error) {
        // Not read after all: the scorer does not know the tier yet, so an owner's transaction is refused until it does.
        if (seeded && ladder.tierBlock === 0n) ladder.knownTier = null;
        throw error;
      }
      this.#line(
        `restored ${chain} ${vault}: ${summary.decisions} decisions (${summary.scored} scored, ${summary.waiting} waiting again), ${summary.changes} tier changes${summary.skipped > 0 ? `, ${summary.skipped} entries skipped` : ""}`,
      );
      return summary;
    });
  }

  /** A restored hold: not scored, with Nyx's objection to it if that was scored before the restart. */
  #restoreHold(record: DecisionRecord, results: RecordedFeedback[]): void {
    const nyx = results.filter((r) => r.agent === "nyx");
    if (nyx.length > 0) this.#putScore(record, nyx, null);
    record.status = "hold";
    record.detail = nyx.length > 0 ? "hold: not scored; Nyx's objection is scored" : "hold: not scored";
  }

  /** A restored decision's results, as the chain keeps them: Kit's value is the vault's result against holding. */
  #putScore(record: DecisionRecord, results: RecordedFeedback[], meeting: MeetingRecord | null): void {
    const order: AgentName[] = ["kit", "lumen", "nyx"];
    const original = meeting ? originalProposal(meeting) : null;
    record.agents = [...results]
      .sort((a, b) => order.indexOf(a.agent) - order.indexOf(b.agent))
      .map((r) => ({
        agent: r.agent,
        value: r.value,
        basis: restoredBasis(r.agent, meeting, original),
        feedback: r.receipt,
        feedbackError: null,
      }));
    record.status = "scored";
    record.vsHold = results.find((r) => r.agent === "kit")?.value ?? null;
    record.scoredAt = iso(Math.max(...results.map((r) => r.at)));
    record.detail = "restored after a restart from the HCS record and the scorer's ERC-8004 entries";
  }

  /** Moves waiting decisions along: finds their transactions and scores those that are due. */
  tick(): Promise<void> {
    if (this.#ticking) return this.#ticking;
    const run = (async () => {
      const byVault = new Map<string, Pending[]>();
      for (const p of this.#pending.values()) {
        const key = vaultKey(p.record.chain, p.record.vault);
        byVault.set(key, [...(byVault.get(key) ?? []), p]);
      }
      for (const key of this.#owed.keys()) if (!byVault.has(key)) byVault.set(key, []);
      await Promise.all(
        [...byVault.entries()].map(([key, list]) =>
          this.#serial(key, async () => {
            const owed = this.#owed.get(key)?.[0];
            if (owed) {
              await this.#settleSteps(owed.chain, owed.vault).catch((error) =>
                this.#line(`tier step retry: ${errorText(error)}`),
              );
            }
            for (const p of list) await this.#advance(p);
          }),
        ),
      );
    })();
    this.#ticking = run.finally(() => {
      this.#ticking = null;
    });
    return this.#ticking;
  }

  async #advance(p: Pending): Promise<void> {
    const { record } = p;
    const key = recordKey(record.chain, record.meetingId);
    try {
      // A move found on chain may turn out to be another decision's (one made after the restart for the same move).
      if (p.found && !this.#ownMove(p, p.found)) this.#dropFound(p);
      if (record.status === "waiting") {
        let execution = await this.#executions.move(record.chain, record.vault, record.meetingId);
        if (execution.status === "pending" && p.restored) execution = (await this.#movedOnChain(p)) ?? execution;
        if (execution.status === "pending") {
          if (this.#now() - p.observedAt > this.#executionWaitMs && (!p.restored || p.settled)) {
            this.#finish(key, "not-executed", "no confirmed transaction for this move");
          }
          return;
        }
        if (execution.status === "failed") {
          this.#finish(key, "not-executed", execution.detail);
          return;
        }
        const facts = await this.#chain.moveFacts(record.chain, record.vault, execution.txHash);
        const decided = p.meeting.decision.to;
        if (!decided || !sameRange(decided, facts.to) || !sameRange(p.meeting.decision.from, facts.from)) {
          this.#finish(key, "unscorable", `transaction ${execution.txHash} did not make this decision's move`);
          return;
        }
        p.move = facts;
        record.status = "pending";
        record.txHash = facts.txHash;
        record.movedAt = iso(facts.at);
        record.dueAt = iso(facts.at + (this.#horizon[record.chain] ?? 0));
        this.#line(`move ${record.meetingId} confirmed (${facts.txHash}); scoring at ${record.dueAt}`);
      }
      if (!record.dueAt || this.#now() < Date.parse(record.dueAt)) return;
      await this.#score(p);
    } catch (error) {
      p.attempts++;
      record.detail = `retrying: ${errorText(error)}`;
      this.#line(`${record.meetingId}: ${record.detail}`);
    }
  }

  /**
   * A restored decision's move from the chain: the one found for it before while it is still its own, or one read
   * from the vault's moves, at most once a minute. Once the wait is over, one more read settles it (a move, or none);
   * a read that fails is logged and tried again a minute later, and after three such reads the decision is settled
   * without a move.
   */
  async #movedOnChain(p: Pending): Promise<MoveExecution | null> {
    if (p.found) {
      if (this.#ownMove(p, p.found)) return { status: "confirmed", txHash: p.found.txHash };
      this.#dropFound(p);
    }
    const now = this.#now();
    const over = now - p.observedAt > this.#executionWaitMs;
    if (!this.#evidence) {
      if (over) p.settled = true;
      return null;
    }
    const firstLate = over && p.lateReads === undefined;
    if (!firstLate && p.chainLookAt !== undefined && now - p.chainLookAt < 60_000) return null;
    p.chainLookAt = now;
    if (over) p.lateReads = (p.lateReads ?? 0) + 1;
    const d = p.meeting.decision;
    let moves: RecordedMove[];
    try {
      moves = await this.#evidence.moves(d.chain, d.vault, Date.parse(d.decidedAt) - DECISION_SKEW_MS);
    } catch (error) {
      this.#line(`${p.record.meetingId}: the vault's moves could not be read (${errorText(error)})`);
      if (over && (p.lateReads ?? 0) >= 3) p.settled = true;
      return null;
    }
    if (over) p.settled = true;
    const move = moves.find((m) => this.#ownMove(p, m));
    if (!move) return null;
    p.found = move;
    return { status: "confirmed", txHash: move.txHash };
  }

  /** Lets go of a move found on chain that is another decision's: this decision waits for its own again. */
  #dropFound(p: Pending): void {
    const { record } = p;
    this.#line(`${record.meetingId}: ${p.found?.txHash} is another decision's move; waiting for its own`);
    p.found = undefined;
    p.move = null;
    record.status = "waiting";
    record.txHash = null;
    record.movedAt = null;
    record.dueAt = null;
  }

  /**
   * Whether a move on chain is this decision's as the records stand now: its ranges, from its decision on, held by no
   * other record, and before the next decision for the same move.
   */
  #ownMove(p: Pending, move: RecordedMove): boolean {
    const d = p.meeting.decision;
    const others = this.#vaultRecords(d.chain, d.vault).filter((r) => r.meetingId !== d.meetingId);
    const taken = new Set(others.flatMap((r) => (r.txHash ? [r.txHash] : [])));
    const later = others.flatMap((r) => {
      const m = this.#moveRanges.get(recordKey(r.chain, r.meetingId));
      return m ? [{ ...m, at: Date.parse(r.decidedAt) }] : [];
    });
    return matchMove([move], d, taken, nextSameMove(d, later)) !== null;
  }

  #finish(key: string, status: DecisionStatus, detail: string | null): void {
    const p = this.#pending.get(key);
    if (!p) return;
    p.record.status = status;
    p.record.detail = detail;
    this.#pending.delete(key);
    this.#line(`${p.record.meetingId}: ${status}${detail ? ` (${detail})` : ""}`);
  }

  async #score(p: Pending): Promise<void> {
    const { record, meeting } = p;
    const key = recordKey(record.chain, record.meetingId);
    const pool = await this.#chain.pool(record.chain, record.vault);
    const terms = { feeRate: pool.feeRate, quote: pool.quote };
    const start = p.move ? p.move.at : (p.held?.at ?? Date.parse(record.decidedAt));
    const due = Date.parse(record.dueAt ?? record.decidedAt);
    const startBlock = p.move ? p.move.after.block : p.held?.block;
    const raw = this.#history.swapPath(record.chain, pool.poolId, start, due, startBlock);
    if (raw.status === "wait") {
      record.detail = `waiting for prices: ${raw.reason}`;
      return;
    }
    if (raw.status === "missing") {
      this.#finish(key, "unscorable", `no price history for the scoring window: ${raw.reason}`);
      return;
    }
    const path: PricePath = {
      from: start,
      to: due,
      startPrice: raw.startPrice,
      points: raw.points.map(
        (q): PathPoint => ({
          t: q.t,
          price: q.price,
          volumeUsd: q.volumeUsd,
          liquidity: q.liquidity === null ? null : humanLiquidity(q.liquidity, pool),
        }),
      ),
    };
    const range = (r: TickRange) => ({ Pa: tickToPrice(r.tickLower, pool), Pb: tickToPrice(r.tickUpper, pool) });
    const original = originalProposal(meeting);
    const agents: AgentResult[] = [];

    if (p.move) {
      const f = p.move;
      const P0 = sqrtPriceX96ToPrice(f.before.sqrtPriceX96, pool.decimals0, pool.decimals1);
      const held = positionOf(f.before, pool);
      const V0 = valueToken1(held, P0);
      const startUsd = V0 * usdPerToken1(P0, terms.quote);
      const moved = positionOf(f.after, pool);
      const vault = compare(moved, held, startUsd, path, terms, moved);
      record.vsHold = vault.difference;
      const forecast = chosenCandidate(meeting)?.inRangeRatio.value ?? null;
      record.numbers = {
        startUsd,
        movedUsd: vault.actual.totalUsd,
        heldUsd: vault.other.totalUsd,
        movedFeesUsd: vault.actual.feesUsd,
        heldFeesUsd: vault.other.feesUsd,
        endPrice: basePrice(endPrice(path), pool.quote),
        inRange: { forecast, actual: vault.actual.inRangeShare },
      };
      agents.push(agentResult("kit", vault.difference, "the vault's result against holding"));
      if (forecast !== null) {
        const accuracy = 1 - Math.abs(forecast - vault.actual.inRangeShare);
        agents.push(
          agentResult(
            "lumen",
            accuracy,
            `forecast ${percent(forecast)} of the time in range, actual ${percent(vault.actual.inRangeShare)}`,
          ),
        );
      }
      if (meeting.nyx.verdict === "pass") {
        agents.push(agentResult("nyx", vault.difference, "passed the move: follows the vault's result"));
      } else if (original && original.id === meeting.decision.candidate) {
        agents.push(
          agentResult("nyx", -vault.difference, "opposed the move the council made anyway: holding against it"),
        );
      } else if (original) {
        const proposed = hypothetical(original, V0, P0, terms.quote, range(original.range));
        const nyx = compare(moved, proposed, startUsd, path, terms, moved);
        agents.push(
          agentResult("nyx", nyx.difference, `opposed ${original.id}: the move made against the one it opposed`),
        );
      }
    } else if (p.held && original) {
      // A hold Nyx argued for: the vault as it stayed, against the move Nyx opposed.
      const heldPosition = positionOf(p.held, pool);
      const P0 = sqrtPriceX96ToPrice(p.held.sqrtPriceX96, pool.decimals0, pool.decimals1);
      const V0 = valueToken1(heldPosition, P0);
      const startUsd = V0 * usdPerToken1(P0, terms.quote);
      const proposed = hypothetical(original, V0, P0, terms.quote, range(original.range));
      const nyx = compare(heldPosition, proposed, startUsd, path, terms, heldPosition);
      agents.push(agentResult("nyx", nyx.difference, `opposed ${original.id}: holding against that move`));
    }

    record.agents = agents;
    record.scoredAt = iso(this.#now());
    this.#pending.delete(key);
    if (record.action === "move") {
      record.status = "scored";
      record.detail = null;
      this.#line(`scored ${record.meetingId}: ${signedPercent(record.vsHold ?? 0)} against holding`);
      await this.#climb(record).catch((error) => {
        // Still owed: the next tick tries again.
        record.detail = `tier step not written yet: ${errorText(error)}`;
      });
    } else {
      record.detail = "hold: not scored; Nyx's objection scored";
    }
    await this.#giveFeedback(record);
  }

  /**
   * Moves the ladder after a vault score. The score's step is owed until it is settled (written, or nothing to do);
   * owed steps are settled in score order, and one whose write failed is tried again at the next tick, so a later
   * score never skips an earlier one's step (a drop after a loss over 1% in particular). A change the owner makes
   * meanwhile stands: it drops every owed step.
   */
  async #climb(record: DecisionRecord): Promise<void> {
    const key = vaultKey(record.chain, record.vault);
    const owed = this.#owed.get(key) ?? [];
    if (!owed.includes(record)) owed.push(record);
    this.#owed.set(key, owed);
    await this.#settleSteps(record.chain, record.vault);
  }

  async #settleSteps(chain: ChainKey, vault: Hex): Promise<void> {
    const key = vaultKey(chain, vault);
    // A fresh read first: it also logs a step of ours that landed after its send failed.
    const ladder = await this.#ladderFor(chain, vault, true);
    for (let record = this.#owed.get(key)?.[0]; record; record = this.#owed.get(key)?.[0]) {
      if (!(await this.#step(ladder, record))) return;
      this.#dropOwed(key, record);
    }
  }

  #dropOwed(key: string, record?: DecisionRecord): void {
    const owed = (this.#owed.get(key) ?? []).filter((r) => record && r !== record);
    if (owed.length > 0) this.#owed.set(key, owed);
    else this.#owed.delete(key);
  }

  /** One score's step. False when its write failed (the step stays owed). */
  async #step(ladder: Ladder, record: DecisionRecord): Promise<boolean> {
    const { chain, vault } = record;
    if (ladder.knownTier === null || ladder.ceiling === null || record.vsHold === null || record.movedAt === null) {
      return true;
    }
    // The count as it stood when this score came in: moves since the last change, up to this one.
    const movedAt = Date.parse(record.movedAt);
    const window = this.#vaultRecords(chain, vault)
      .filter(
        (r) =>
          r.status === "scored" &&
          r.vsHold !== null &&
          r.movedAt !== null &&
          Date.parse(r.movedAt) >= ladder.lastChangeAt &&
          Date.parse(r.movedAt) <= movedAt,
      )
      .sort((a, b) => Date.parse(a.movedAt ?? "") - Date.parse(b.movedAt ?? ""))
      .map((r): LadderResult => ({ meetingId: r.meetingId, vsHold: r.vsHold ?? 0 }));
    const step = ladderStep({
      tier: ladder.knownTier,
      ceiling: ladder.ceiling,
      latest: { meetingId: record.meetingId, vsHold: record.vsHold },
      window,
    });
    if (step.kind === "stay") {
      this.#line(`${chain} ${vault} stays at Tier ${ladder.knownTier}: ${step.reason}`);
      return true;
    }
    ladder.sent = { record, from: step.from, to: step.to, reason: step.reason, meetings: step.meetings };
    let tx: TierTx;
    try {
      tx = await this.#send(chain, () => this.#chain.setTierByScore(chain, vault, step.from, step.to));
    } catch (error) {
      if (error instanceof Error && error.name === "TierMoved") {
        // Checked before sending, so nothing went out. The owner changed the tier since it was read: the read logs
        // their change, which stands, and the count starts again.
        ladder.sent = null;
        await this.#ladderFor(chain, vault, true);
        this.#line(`${chain} ${vault}: step to Tier ${step.to} not sent: ${error.message}`);
        return true;
      }
      // `sent` stays: if the transaction went out and lands, the next read logs it as this step.
      record.detail = `tier step to Tier ${step.to} not written yet: ${errorText(error)}`;
      this.#line(`${record.meetingId}: ${record.detail}`);
      return false;
    }
    ladder.sent = null;
    record.detail = null;
    if (tx.from === tx.to) return true;
    const isRace = tx.from !== step.from;
    let change = await this.#recordChange(chain, vault, tx, {
      by: "scorer",
      kind: "score",
      reason: isRace ? raced(step, tx) : step.reason,
      meetings: step.meetings,
    });
    if (isRace) {
      // The owner changed the tier in the moment between the scorer's check and its transaction, and the step landed
      // on their tier instead: put their tier back (down is always allowed; up only one step to the ceiling).
      const back = await this.#send(chain, () => this.#chain.setTierByScore(chain, vault, tx.to, tx.from)).catch(
        () => null,
      );
      if (back && back.from !== back.to) {
        change = await this.#recordChange(chain, vault, back, {
          by: "scorer",
          kind: "score",
          reason: `Restored Tier ${back.to}, which the owner set just before the scorer's step landed`,
          meetings: step.meetings,
        });
      }
    }
    record.tierChange = change;
    await this.#stepNotice(record, change, isRace);
    return true;
  }

  /** Tells the owner in chat what a scorer step did. */
  async #stepNotice(record: DecisionRecord, change: TierChangeRecord, isRace = false): Promise<void> {
    const text = isRace
      ? `The tier changed at the same moment as the scorer's step: it is now Tier ${change.to}.`
      : change.to < change.from
        ? `A move did ${percent(-(record.vsHold ?? 0))} worse than holding, more than 1%, so the tier dropped one step: Tier ${change.from} -> Tier ${change.to}. Raising it again is your call.`
        : `${PROMOTION_WINS} of the last ${PROMOTION_WINDOW} scored moves beat holding, so the tier rose one step: Tier ${change.from} -> Tier ${change.to}. The agents may now move up to ${percent(tierPolicy(change.to).share)} of the vault alone.`;
    await this.#notify(record.chain, record.vault, text).catch((error) =>
      this.#line(`chat notice failed: ${errorText(error)}`),
    );
  }

  async #giveFeedback(record: DecisionRecord): Promise<void> {
    if (record.agents.length === 0) return;
    if (!this.#reputation) {
      for (const a of record.agents) a.feedbackError = "the ERC-8004 writer is not connected";
      return;
    }
    const evidence = parseHcsRef(record.hcsRef);
    let why = !evidence ? "the decision has no HCS record" : null;
    let agentId: string | null = null;
    if (!why) {
      try {
        agentId = await this.#identity(record.chain, record.vault);
        if (agentId === null) why = "the owner's agent wallet has no ERC-8004 identity on this chain";
      } catch (error) {
        why = `the agent identity could not be read: ${errorText(error)}`;
      }
    }
    for (const a of record.agents) {
      if (why || agentId === null) {
        a.feedbackError = why ?? "no agent identity";
        continue;
      }
      try {
        const writer = this.#reputation;
        a.feedback = await this.#send(record.chain, () =>
          writer.give({
            chain: record.chain,
            agentId,
            agent: a.agent,
            vault: record.vault,
            value: BigInt(Math.round(a.value * 10 ** FIXED_DECIMALS)),
            decimals: FIXED_DECIMALS,
            record: evidence as { topicId: string; sequenceNumber: number },
            snapshotHash: record.snapshotHash,
          }),
        );
      } catch (error) {
        a.feedbackError = errorText(error);
      }
    }
  }

  // ------------------------------------------------------------------------------------------------------- the owner

  /**
   * The owner asked in chat to lower the tier (`Actuators.lowerTier`): the scorer sends `lowerTierForOwner`, which can
   * only lower. The fourth argument is the owner's own message; it is never logged (the HCS log is public).
   */
  lowerTier(chain: ChainKey, vault: Hex, toTier: Tier, _ownerMessage?: string): Promise<void> {
    return this.#serial(vaultKey(chain, vault), async () => {
      for (let attempt = 0; ; attempt++) {
        const ladder = await this.#ladderFor(chain, vault, true);
        const from = ladder.knownTier;
        if (from === null) throw new Error("the vault's tier could not be read");
        if (toTier >= from) throw new Error(`Tier ${toTier} is not below the current Tier ${from}`);
        let tx: TierTx;
        try {
          tx = await this.#send(chain, () => this.#chain.lowerTierForOwner(chain, vault, from, toTier));
        } catch (error) {
          if (error instanceof Error && error.name === "TierMoved" && attempt === 0) continue;
          throw error;
        }
        if (tx.from === tx.to) return;
        await this.#recordChange(chain, vault, tx, {
          by: "owner",
          kind: "owner-chat",
          reason: `The owner asked in chat to lower the tier to Tier ${tx.to}`,
          meetings: [],
        });
        return;
      }
    });
  }

  /**
   * The `setTier` transaction the owner signs and sends to raise the tier (the signature card, DES-829). Reading the
   * tier here also starts the vault's ladder, so the transaction the owner then reports is newer than the scorer's look.
   */
  raiseTransaction(chain: ChainKey, vault: Hex, toTier: Tier): Promise<OwnerTransaction> {
    return this.#serial(vaultKey(chain, vault), async () => {
      const current = (await this.#ladderFor(chain, vault, true)).knownTier;
      if (current === null) throw new Error("the vault's tier could not be read");
      if (toTier <= current) throw new Error(`Tier ${toTier} is not above the current Tier ${current}`);
      return this.#chain.raiseTransaction(chain, vault, toTier);
    });
  }

  /**
   * The owner sent a tier change from their wallet (raising takes their signature): checks the transaction and logs it
   * with its hash. Idempotent per transaction; null when it set the tier it already had.
   *
   * Anyone can report a hash, so only a change the scorer has not counted yet is taken: a transaction after the latest
   * block whose tier the scorer knows, or one inside the span where a read found an owner change without its hash. An
   * older transaction (a replay) is refused; it would log a stale change and restart the count toward the next step.
   */
  ownerTierChange(chain: ChainKey, vault: Hex, txHash: Hex): Promise<TierChangeRecord | null> {
    return this.#serial(vaultKey(chain, vault), async () => {
      const tx = await this.#chain.ownerTierTx(chain, vault, txHash);
      const key = vaultKey(chain, vault);
      const known = this.#ladders.get(key)?.changes.find((c) => c.txHash?.toLowerCase() === tx.txHash.toLowerCase());
      if (known) return known;
      if (tx.from === tx.to) return null;
      if (this.#ladders.get(key)?.knownTier == null) {
        throw new Error(
          "the scorer had not read this vault's tier before the transaction, so it cannot tell a new change from an old one",
        );
      }
      const ladder = await this.#ladderFor(chain, vault);
      // Found by a read before the owner's app reported it: already counted, so only add the transaction.
      for (const [seen, span] of ladder.unreported) {
        if (seen.from !== tx.from || seen.to !== tx.to || tx.block <= span.after || tx.block > span.upTo) continue;
        seen.txHash = tx.txHash;
        ladder.unreported.delete(seen);
        return seen;
      }
      if (tx.block <= ladder.tierBlock) {
        throw new Error(
          `transaction ${tx.txHash} (block ${tx.block}) is not newer than the tier the scorer knows (block ${ladder.tierBlock})`,
        );
      }
      const change = await this.#recordChange(chain, vault, tx, {
        by: "owner",
        kind: "owner-signature",
        reason:
          tx.to > tx.from
            ? `The owner raised the tier to Tier ${tx.to} with a signed transaction`
            : `The owner set the tier to Tier ${tx.to} with a signed transaction`,
        meetings: [],
      });
      // The owner may have changed it again since: take the tier the vault has now.
      await this.#ladderFor(chain, vault, true);
      return change;
    });
  }

  // ------------------------------------------------------------------------------------------------------------ views

  /** The vault's latest scored moves, oldest first (`TrackRecord` for Nyx's `track_record`). */
  async recent(chain: ChainKey, vault: Hex, count: number): Promise<ScoredResult[]> {
    return this.#vaultRecords(chain, vault)
      .filter((r) => r.status === "scored" && r.vsHold !== null)
      .sort((a, b) => Date.parse(a.movedAt ?? "") - Date.parse(b.movedAt ?? ""))
      .slice(-count)
      .map((r) => ({ meetingId: r.meetingId, vsHold: r.vsHold ?? 0 }));
  }

  vault(chain: ChainKey, vault: Hex): VaultView {
    const ladder = this.#ladders.get(vaultKey(chain, vault));
    const since = ladder?.lastChangeAt ?? 0;
    const counted = this.#vaultRecords(chain, vault)
      .filter((r) => r.status === "scored" && r.movedAt !== null && Date.parse(r.movedAt) >= since)
      .sort((a, b) => Date.parse(a.movedAt ?? "") - Date.parse(b.movedAt ?? ""));
    return {
      chain,
      vault,
      tier: ladder?.knownTier ?? null,
      ceiling: ladder?.ceiling ?? null,
      progress: {
        since: since > 0 ? iso(since) : null,
        scored: counted.length,
        winsOfLast5: counted.slice(-5).filter((r) => (r.vsHold ?? 0) > 0).length,
      },
      decisions: this.#vaultRecords(chain, vault).sort((a, b) => Date.parse(b.decidedAt) - Date.parse(a.decidedAt)),
      changes: [...(ladder?.changes ?? [])].reverse(),
    };
  }

  status(): { vaults: number; waiting: number; pending: number; scored: number } {
    const all = [...this.#records.values()];
    return {
      vaults: this.#ladders.size,
      waiting: all.filter((r) => r.status === "waiting").length,
      pending: all.filter((r) => r.status === "pending" || (r.status === "hold" && r.dueAt && !r.scoredAt)).length,
      scored: all.filter((r) => r.status === "scored").length,
    };
  }

  // ---------------------------------------------------------------------------------------------------------- helpers

  #vaultRecords(chain: ChainKey, vault: Hex): DecisionRecord[] {
    return [...this.#records.values()].filter((r) => r.chain === chain && sameAddress(r.vault, vault));
  }

  /**
   * The vault's ladder, its tier read again from the chain when `refresh` (or the first time). A tier that differs
   * from the last one the scorer saw was changed since: by the owner from their wallet (`setTier`, or a lower
   * ceiling), or by a transaction of the scorer's whose send failed and that landed anyway. That change is recorded and
   * logged, and the count toward the next step starts again. A vault enters the map only once its tier was read.
   */
  async #ladderFor(chain: ChainKey, vault: Hex, refresh = false): Promise<Ladder> {
    const key = vaultKey(chain, vault);
    const cached = this.#ladders.get(key);
    if (cached && !refresh) return cached;
    const state = await this.#chain.tiers(chain, vault);
    let ladder = this.#ladders.get(key);
    if (!ladder) {
      ladder = emptyLadder();
      this.#ladders.set(key, ladder);
    }
    // A read older than what the scorer already knows (a lagging RPC node) changes nothing.
    if (ladder.knownTier !== null && state.block < ladder.tierBlock) return ladder;
    ladder.ceiling = state.ceiling;
    if (ladder.knownTier !== null && state.tier !== ladder.knownTier) {
      const from = ladder.knownTier;
      const tx = { txHash: null, from, to: state.tier, source: state.source, block: state.block };
      if (state.source === "score") {
        // The scorer's own transaction, sent but never confirmed to it: log it now, as the step it was when known.
        const sent = ladder.sent;
        ladder.sent = null;
        const mine = sent && sent.from === from && sent.to === state.tier ? sent : null;
        const change = await this.#recordChange(chain, vault, tx, {
          by: "scorer",
          kind: "score",
          reason: mine ? mine.reason : `The scorer's step to Tier ${state.tier} landed after its send failed`,
          meetings: mine ? mine.meetings : [],
        });
        if (mine) {
          mine.record.tierChange = change;
          mine.record.detail = null;
          this.#dropOwed(key, mine.record);
          await this.#stepNotice(mine.record, change);
        }
      } else {
        const after = ladder.tierBlock;
        const asked = state.source === "owner-request";
        const change = await this.#recordChange(chain, vault, tx, {
          by: "owner",
          kind: asked ? "owner-chat" : "owner-chain",
          reason: asked
            ? `The owner asked in chat to lower the tier to Tier ${state.tier}`
            : `The owner set the tier to Tier ${state.tier} from their wallet`,
          meetings: [],
        });
        if (!asked) ladder.unreported.set(change, { after, upTo: state.block });
      }
    }
    ladder.knownTier = state.tier;
    if (state.block > ladder.tierBlock) ladder.tierBlock = state.block;
    return ladder;
  }

  async #recordChange(
    chain: ChainKey,
    vault: Hex,
    tx: { txHash: Hex | null; from: Tier; to: Tier; source: TierSource; block: bigint },
    what: { by: TierChangeBy; kind: TierChangeKind; reason: string; meetings: string[] },
  ): Promise<TierChangeRecord> {
    const ladder = this.#ladders.get(vaultKey(chain, vault)) ?? emptyLadder();
    this.#ladders.set(vaultKey(chain, vault), ladder);
    // Two changes in the same millisecond (a step and its restore) keep distinct times: the HCS entry id carries it.
    const last = ladder.changes.at(-1);
    const now = Math.max(this.#now(), last ? Date.parse(last.at) + 1 : 0);
    const change: TierChange = {
      chain,
      vault,
      from: tx.from,
      to: tx.to,
      by: what.by,
      reason: what.reason,
      meetings: what.meetings,
      txHash: tx.txHash,
      at: iso(now),
    };
    const record: TierChangeRecord = { ...change, kind: what.kind, hcsRef: null, hcsError: null };
    ladder.changes.push(record);
    ladder.knownTier = tx.to;
    ladder.lastChangeAt = now;
    // The owner's change stands: steps the scorer still owed from earlier scores are dropped.
    if (what.by === "owner") this.#dropOwed(vaultKey(chain, vault));
    if (tx.block > ladder.tierBlock) ladder.tierBlock = tx.block;
    this.#line(`${chain} ${vault}: Tier ${tx.from} -> Tier ${tx.to} by ${what.by} (${what.reason})`);
    if (!this.#log) {
      record.hcsError = "the HCS log is off";
    } else {
      try {
        record.hcsRef = (await this.#log.logTierChange(change)).ref;
      } catch (error) {
        record.hcsError = errorText(error);
        this.#line(`HCS tier change not written: ${record.hcsError}`);
      }
    }
    return record;
  }

  /**
   * One scorer-key transaction per chain at a time. Tier writes (the chain port) and ERC-8004 feedback (the reputation
   * writer) are sent by the same key from two places, each waiting for its receipt; one lane keeps their nonces apart.
   */
  #send<T>(chain: ChainKey, run: () => Promise<T>): Promise<T> {
    return this.#serial(`send:${chain}`, run);
  }

  #serial<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    this.#queues.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }
}

// ---------------------------------------------------------------------------------------------------------- pure bits

/** A decision record as `restore` starts it, before its results. */
function restoredRecord(
  base: Pick<
    DecisionRecord,
    "meetingId" | "chain" | "vault" | "poolId" | "snapshotHash" | "hcsRef" | "action" | "candidate" | "decidedAt"
  >,
): DecisionRecord {
  return {
    ...base,
    status: "waiting",
    detail: null,
    txHash: null,
    movedAt: null,
    dueAt: null,
    scoredAt: null,
    vsHold: null,
    numbers: null,
    agents: [],
    tierChange: null,
  };
}

function emptyLadder(): Ladder {
  return {
    knownTier: null,
    ceiling: null,
    lastChangeAt: 0,
    changes: [],
    sent: null,
    tierBlock: 0n,
    unreported: new Map(),
  };
}

/** The move the council would have made on the numbers alone: the best move whose gain cleared its threshold. */
export function originalProposal(meeting: MeetingRecord): CandidateScore | null {
  const moves = meeting.candidates
    .filter((c) => c.id !== "hold" && c.gainOverHold.value > c.threshold.value)
    .sort((a, b) => b.gainOverHold.value - a.gainOverHold.value);
  return moves[0] ?? null;
}

function chosenCandidate(meeting: MeetingRecord): CandidateScore | null {
  return meeting.candidates.find((c) => c.id === meeting.decision.candidate) ?? null;
}

/** A move that was not made: the vault's value less the move's cost, all in the candidate's range. */
function hypothetical(
  candidate: CandidateScore,
  value1: number,
  price: number,
  quote: QuoteToken,
  range: { Pa: number; Pb: number },
): Position {
  const cost1 = candidate.moveCost.value / usdPerToken1(price, quote);
  return positionFromValue(Math.max(0, value1 - cost1), price, range.Pa, range.Pb);
}

/** A pool price (token1 per token0, as the model works in) as the base token's price in the quote token. */
function basePrice(poolPrice: number, quote: QuoteToken): number {
  return poolToReferencePrice(poolPrice, quote === "token1" ? "currency0" : "currency1");
}

function positionOf(v: VaultPosition, pool: PoolFacts): Position {
  return {
    Pa: tickToPrice(v.range.tickLower, pool),
    Pb: tickToPrice(v.range.tickUpper, pool),
    liquidity: humanLiquidity(v.liquidity, pool),
    idle0: Number(v.idle0) / 10 ** pool.decimals0,
    idle1: Number(v.idle1) / 10 ** pool.decimals1,
  };
}

function agentResult(agent: AgentName, value: number, basis: string): AgentResult {
  return { agent, value, basis, feedback: null, feedbackError: null };
}

function raced(step: { from: Tier; to: Tier; reason: string }, tx: TierTx): string {
  return `${step.reason}; the tier was changed at the same moment, so the transaction moved Tier ${tx.from} to Tier ${tx.to}`;
}

/** `<topicId>@<first>[-<last>]` to the topic and the lowest sequence number. */
export function parseHcsRef(ref: string | null): { topicId: string; sequenceNumber: number } | null {
  const m = ref ? /^(0\.0\.\d+)@(\d+)(?:-\d+)?$/.exec(ref) : null;
  if (!m) return null;
  return { topicId: m[1] as string, sequenceNumber: Number(m[2]) };
}

function sameRange(a: TickRange, b: TickRange): boolean {
  return a.tickLower === b.tickLower && a.tickUpper === b.tickUpper;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function recordKey(chain: ChainKey, meetingId: string): string {
  return `${chain}:${meetingId}`;
}

function vaultKey(chain: ChainKey, vault: Hex): string {
  return `${chain}:${vault.toLowerCase()}`;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function errorText(error: unknown): string {
  return shortReason(error);
}

/** The first line of an error's message. */
export function shortReason(error: unknown): string {
  return error instanceof Error ? (error.message.split("\n")[0] ?? "error") : String(error);
}
