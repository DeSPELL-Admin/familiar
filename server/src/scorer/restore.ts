/**
 * Putting the scorer's ledger back after a restart (DES-828). The scorer keeps its records in memory, but what it
 * decided and scored is public already, so a new process rebuilds the ledger from there instead of from a store of its
 * own:
 *
 * - the HCS topic, read back from the Mirror Node: each move's full meeting record, each hold's summary and every tier
 *   change, with who made it and the meetings it rests on;
 * - the scorer's own ERC-8004 entries (`NewFeedback` sent by the scorer wallet): one result per agent with its value,
 *   and the HCS message it is about (`feedbackURI`), which ties it to the meeting;
 * - the vault's `Rebalanced` events: which transaction made each move, and when. The ladder counts moves from the last
 *   tier change by that time.
 *
 * Nothing public holds these, so they are not restored: a score's breakdown in USD (`numbers`), the in-range share
 * behind Lumen's accuracy, and a hold's full meeting record (a Nyx objection to a hold that was not scored before the
 * restart stays unscored).
 */
import type { AgentName, ChainKey, Hex, MeetingRecord, TickRange, TierChange } from "@familiar/shared";
import { decodeEventLog, getAddress, isAddress, pad, parseAbiItem, toEventSelector } from "viem";
import type { ChainLog, LogFilter, LogSource } from "../collector/logs.ts";
import { NEW_FEEDBACK_EVENT } from "../erc8004/registries.ts";
import { AGENT_TAGS, type FeedbackReceipt } from "../erc8004/reputation.ts";
import { txUrl } from "../executor/executor.ts";
import type { LoggedEntry, VaultLog } from "../hcs/mirror.ts";

/** How far back a restore reads. The Mirror Node answers log queries over 7 days at most. */
export const RESTORE_WINDOW_MS = 5 * 24 * 3_600_000;

/** Clock slack between a meeting's decision time (the server's clock) and its move's block time. */
export const DECISION_SKEW_MS = 2 * 60_000;

/** How long one read of the scorer's results serves the next restore, from when it ended. */
const FEEDBACK_REUSE_MS = 60_000;

/** Added to every basis rebuilt from the chain record: the words the scorer wrote at the time are not kept. */
export const RESTORED = "restored from the chain record";

/** One agent result the scorer wrote to ERC-8004, as the registry's event keeps it. */
export interface RecordedFeedback {
  chain: ChainKey;
  agent: AgentName;
  vault: Hex;
  /** The score: `value / 10^valueDecimals`. */
  value: number;
  /** The HCS message the score is about: the first chunk of its decision (or hold) entry. */
  topicId: string;
  sequenceNumber: number;
  receipt: FeedbackReceipt;
  /** When it was written, Unix ms. */
  at: number;
}

/** One range move of a vault, from its `Rebalanced` event. */
export interface RecordedMove {
  txHash: Hex;
  /** Block (consensus) time, Unix ms. */
  at: number;
  from: TickRange;
  to: TickRange;
}

/** Where the scorer reads its own past results back from. */
export interface ScoreEvidence {
  /** Every result the scorer wallet wrote on the chain since `sinceMs`, all vaults. */
  feedback(chain: ChainKey, sinceMs: number): Promise<RecordedFeedback[]>;
  /** The vault's range moves since `sinceMs`, oldest first. */
  moves(chain: ChainKey, vault: Hex, sinceMs: number): Promise<RecordedMove[]>;
}

// ------------------------------------------------------------------------------------------------------- the chain

const rebalancedEvent = parseAbiItem(
  "event Rebalanced(int24 fromLower, int24 fromUpper, int24 toLower, int24 toUpper, uint256 swapValue, uint256 vaultValue, uint8 indexed mover)",
);
const REBALANCED_TOPIC: Hex = toEventSelector(rebalancedEvent);
const NEW_FEEDBACK_TOPIC: Hex = toEventSelector(NEW_FEEDBACK_EVENT);
const AGENT_BY_TAG = new Map(Object.entries(AGENT_TAGS).map(([agent, tag]) => [tag, agent as AgentName]));
const MESSAGE_URI = /\/api\/v1\/topics\/(0\.0\.\d+)\/messages\/(\d+)$/;

/** A log feed over `filters` that starts `lookbackMs` back (the collector's, per chain); null for a chain it does not read. */
export type LogSourceFor = (chain: ChainKey, filters: LogFilter[], lookbackMs: number) => LogSource | null;

export interface ChainScoreEvidenceOptions {
  sources: LogSourceFor;
  /** The scorer wallet: only its entries count. */
  scorer: Hex;
  /** Each chain's ERC-8004 ReputationRegistry. A chain without one has no results to read. */
  registries: Partial<Record<ChainKey, Hex>>;
  now?: () => number;
  /** Reads per query before it gives up (a long backfill comes in parts). Default 500. */
  maxCalls?: number;
}

/** Reads the evidence with the collector's log feeds: `eth_getLogs` on Unichain, the Mirror Node on Hedera. */
export class ChainScoreEvidence implements ScoreEvidence {
  readonly #o: ChainScoreEvidenceOptions;
  readonly #now: () => number;
  readonly #feedback = new Map<ChainKey, { since: number; doneAt: number | null; list: Promise<RecordedFeedback[]> }>();

  constructor(options: ChainScoreEvidenceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  /**
   * A restore reads the results once per vault, and they are the scorer's results on every vault: a read that starts
   * no later serves the next one while it runs and for a minute after it ends. A failed read is not kept.
   */
  feedback(chain: ChainKey, sinceMs: number): Promise<RecordedFeedback[]> {
    const cached = this.#feedback.get(chain);
    if (
      cached &&
      cached.since <= sinceMs &&
      (cached.doneAt === null || this.#now() - cached.doneAt < FEEDBACK_REUSE_MS)
    ) {
      return cached.list.then((list) => list.filter((f) => f.at >= sinceMs));
    }
    const entry = { since: sinceMs, doneAt: null as number | null, list: this.#readFeedback(chain, sinceMs) };
    this.#feedback.set(chain, entry);
    entry.list.then(
      () => {
        entry.doneAt = this.#now();
      },
      () => {
        if (this.#feedback.get(chain) === entry) this.#feedback.delete(chain);
      },
    );
    return entry.list;
  }

  async #readFeedback(chain: ChainKey, sinceMs: number): Promise<RecordedFeedback[]> {
    const registry = this.#o.registries[chain];
    if (!registry) return [];
    const scorer = pad(this.#o.scorer.toLowerCase() as Hex, { size: 32 });
    const logs = await this.#read(chain, [{ address: registry, topics: [NEW_FEEDBACK_TOPIC, null, scorer] }], sinceMs);
    return logs.map((log) => feedbackOf(chain, log)).filter((f): f is RecordedFeedback => f !== null);
  }

  async moves(chain: ChainKey, vault: Hex, sinceMs: number): Promise<RecordedMove[]> {
    const logs = await this.#read(chain, [{ address: vault, topics: [REBALANCED_TOPIC] }], sinceMs);
    return logs.map(moveOf).filter((m): m is RecordedMove => m !== null);
  }

  async #read(chain: ChainKey, filters: LogFilter[], sinceMs: number): Promise<ChainLog[]> {
    const source = this.#o.sources(chain, filters, Math.max(0, this.#now() - sinceMs));
    if (!source) throw new Error(`no log feed on ${chain}`);
    const logs: ChainLog[] = [];
    for (let call = 0; call < (this.#o.maxCalls ?? 500); call++) {
      logs.push(...(await source.next()));
      if (source.caughtUp) return logs;
    }
    throw new Error(`${chain} logs were not read to the head in ${this.#o.maxCalls ?? 500} calls`);
  }
}

/** A `NewFeedback` log as a result of the scorer's, or null for one this scorer did not write in this shape. */
export function feedbackOf(chain: ChainKey, log: ChainLog): RecordedFeedback | null {
  let args: {
    agentId: bigint;
    clientAddress: Hex;
    feedbackIndex: bigint;
    value: bigint;
    valueDecimals: number;
    tag1: string;
    tag2: string;
    feedbackURI: string;
    feedbackHash: Hex;
  };
  try {
    args = decodeEventLog({ abi: [NEW_FEEDBACK_EVENT], data: log.data, topics: log.topics as [Hex, ...Hex[]] })
      .args as typeof args;
  } catch {
    return null;
  }
  const agent = AGENT_BY_TAG.get(args.tag1);
  const uri = MESSAGE_URI.exec(args.feedbackURI);
  if (!agent || !uri || !isAddress(args.tag2, { strict: false })) return null;
  const vault = getAddress(args.tag2);
  return {
    chain,
    agent,
    vault,
    value: Number(args.value) / 10 ** args.valueDecimals,
    topicId: uri[1] as string,
    sequenceNumber: Number(uri[2]),
    receipt: {
      chain,
      agentId: args.agentId.toString(),
      agent,
      vault,
      scorer: getAddress(args.clientAddress),
      reputationRegistry: getAddress(log.address),
      feedbackIndex: args.feedbackIndex.toString(),
      feedbackUri: args.feedbackURI,
      feedbackHash: args.feedbackHash,
      txHash: log.txHash,
      link: txUrl(chain, log.txHash),
    },
    at: log.timestampMs,
  };
}

/** A `Rebalanced` log as a move, or null for one that does not decode. */
export function moveOf(log: ChainLog): RecordedMove | null {
  try {
    const { args } = decodeEventLog({ abi: [rebalancedEvent], data: log.data, topics: log.topics as [Hex, ...Hex[]] });
    return {
      txHash: log.txHash,
      at: log.timestampMs,
      from: { tickLower: Number(args.fromLower), tickUpper: Number(args.fromUpper) },
      to: { tickLower: Number(args.toLower), tickUpper: Number(args.toUpper) },
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------- pure bits

/** An entry's ref as the log wrote it: `<topic>@<seq>`, or `<topic>@<lowest>-<highest>` for a chunked entry. */
export function entryRef(e: LoggedEntry): string {
  const low = Math.min(...e.sequenceNumbers);
  const high = Math.max(...e.sequenceNumbers);
  return low === high ? `${e.topicId}@${low}` : `${e.topicId}@${low}-${high}`;
}

/** The sequence number a score's `feedbackURI` points at: the entry's first (lowest) chunk. */
export function firstSequence(e: LoggedEntry): number {
  return Math.min(...e.sequenceNumbers);
}

/** What kind of change a logged tier change was, from who made it and the words the scorer wrote for it. */
export function tierChangeKind(change: TierChange): "score" | "owner-chat" | "owner-signature" | "owner-chain" {
  if (change.by === "scorer") return "score";
  if (/asked in chat/u.test(change.reason)) return "owner-chat";
  if (/signed transaction/u.test(change.reason)) return "owner-signature";
  return "owner-chain";
}

/**
 * The first move not taken yet that made this decision's move: same ranges, at or after the decision and before
 * `before` (from `nextSameMove`: a later move with the same ranges belongs to the later decision).
 */
export function matchMove(
  moves: readonly RecordedMove[],
  decision: { from: TickRange; to: TickRange | null; decidedAt: string },
  taken: ReadonlySet<Hex> = new Set(),
  before = Infinity,
): RecordedMove | null {
  const to = decision.to;
  if (!to) return null;
  const after = Date.parse(decision.decidedAt) - DECISION_SKEW_MS;
  return (
    moves.find(
      (m) =>
        !taken.has(m.txHash) &&
        m.at >= after &&
        m.at < before &&
        m.from.tickLower === decision.from.tickLower &&
        m.from.tickUpper === decision.from.tickUpper &&
        m.to.tickLower === to.tickLower &&
        m.to.tickUpper === to.tickUpper,
    ) ?? null
  );
}

/** Another move decision on the vault, as `nextSameMove` compares it. */
export interface SameMove {
  from: TickRange;
  to: TickRange;
  /** Decision time, Unix ms. */
  at: number;
}

/**
 * Where a decision's move can end: the next decision on the vault for the same move (same ranges), less the clock
 * slack, or Infinity. A decision for another move cannot have made this one's, so it does not end it.
 */
export function nextSameMove(
  decision: { from: TickRange; to: TickRange | null; decidedAt: string },
  others: readonly SameMove[],
): number {
  const to = decision.to;
  if (!to) return Infinity;
  const t = Date.parse(decision.decidedAt);
  const same = others.filter((o) => o.at > t && sameTicks(o.from, decision.from) && sameTicks(o.to, to));
  return Math.min(Infinity, ...same.map((o) => o.at)) - DECISION_SKEW_MS;
}

function sameTicks(a: TickRange, b: TickRange): boolean {
  return a.tickLower === b.tickLower && a.tickUpper === b.tickUpper;
}

/**
 * The words for a restored agent result. Kit's and Nyx's follow from the meeting record as the scorer wrote them;
 * Lumen's keeps the forecast, since the in-range share it was scored on is not on record.
 */
export function restoredBasis(
  agent: AgentName,
  meeting: MeetingRecord | null,
  original: { id: string } | null,
): string {
  if (agent === "kit") return `the vault's result against holding (${RESTORED})`;
  if (agent === "lumen") {
    const forecast = meeting?.candidates.find((c) => c.id === meeting.decision.candidate)?.inRangeRatio.value;
    return forecast === undefined
      ? `forecast accuracy (${RESTORED})`
      : `forecast ${Math.round(forecast * 100)}% of the time in range (${RESTORED}; the actual share is not kept)`;
  }
  if (!meeting) return `opposed the move: holding against it (${RESTORED})`;
  if (meeting.nyx.verdict === "pass") return `passed the move: follows the vault's result (${RESTORED})`;
  if (original && original.id === meeting.decision.candidate) {
    return `opposed the move the council made anyway: holding against it (${RESTORED})`;
  }
  return original
    ? `opposed ${original.id}: the move made against the one it opposed (${RESTORED})`
    : `opposed the move (${RESTORED})`;
}

// ------------------------------------------------------------------------------------------------------ at start-up

/**
 * Restores every vault that has entries on the topic, on the chains the scorer scores, once the topic has been read to
 * its end. A vault whose restore failed (a log query that did not answer) is tried again `retryMs` later, up to
 * `attempts` times in all.
 */
export function restoreWhenRead(
  scorer: { chains(): ChainKey[]; restore(chain: ChainKey, vault: Hex, log: VaultLog): Promise<unknown> },
  reader: {
    readonly caughtUp: boolean;
    entries(): readonly LoggedEntry[];
    vault(chain: ChainKey, vault: string): VaultLog;
  },
  options: { pollMs?: number; retryMs?: number; attempts?: number; log?: (line: string) => void } = {},
): { stop(): void } {
  const line = options.log ?? ((text: string) => console.log(`[scorer] ${text}`));
  const attempts = options.attempts ?? 10;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const later = (run: () => void, ms: number) => {
    if (!stopped) timer = setTimeout(run, ms);
  };
  const run = async (vaults: { chain: ChainKey; vault: Hex }[], attempt: number) => {
    const failed: typeof vaults = [];
    for (const v of vaults) {
      if (stopped) return;
      try {
        await scorer.restore(v.chain, v.vault, reader.vault(v.chain, v.vault));
      } catch (error) {
        failed.push(v);
        const reason = error instanceof Error ? (error.message.split("\n")[0] ?? "error") : String(error);
        line(`restore of ${v.chain} ${v.vault} failed (try ${attempt} of ${attempts}): ${reason}`);
      }
    }
    if (failed.length > 0 && attempt < attempts) later(() => void run(failed, attempt + 1), options.retryMs ?? 60_000);
  };
  const start = () => {
    if (!reader.caughtUp) return later(start, options.pollMs ?? 2_000);
    const scored = new Set(scorer.chains());
    const vaults = new Map<string, { chain: ChainKey; vault: Hex }>();
    for (const { entry } of reader.entries()) {
      if (scored.has(entry.chain))
        vaults.set(`${entry.chain}:${entry.vault.toLowerCase()}`, { chain: entry.chain, vault: entry.vault });
    }
    void run([...vaults.values()], 1);
  };
  start();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
