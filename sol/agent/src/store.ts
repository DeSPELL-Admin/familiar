/**
 * The agent's own records: meetings, scored results, tier changes, signature requests, the paper hedge and the
 * executor's idempotency keys. The Memo log is the public copy; this is what the API serves. In memory, and in the
 * state file when SOL_AGENT_STATE_DIR is set (`state.ts`), so a restart keeps them.
 */

import { parseOwnerGoal } from "./goal.ts";
import type { Clock } from "./ports.ts";
import type {
  AgentName,
  ChatKind,
  ChatTurn,
  Job,
  MeetingRecord,
  Outcome,
  OwnerGoal,
  ScoredResult,
  SignatureRequest,
  Tier,
  TierChange,
} from "./types.ts";
import { AGENTS, CHAT_KEEP_TURNS } from "./types.ts";

export interface PaperHedge {
  on: boolean;
  /** The owner's target, share of LP delta. */
  targetRatio: number;
  shortSol: number;
  updatedAt: string | null;
}

type Entries<M> = M extends Map<infer K, infer V> ? [K, V][] : never;

export interface SavedStore {
  meetings: MeetingRecord[];
  results: ScoredResult[];
  tierChanges: TierChange[];
  signatures: SignatureRequest[];
  hedges: Entries<AgentStore["hedges"]>;
  knownTiers: Entries<AgentStore["knownTiers"]>;
  scoredUntil: Entries<AgentStore["scoredUntil"]>;
  taken: string[];
  pendingTier: Entries<AgentStore["pendingTier"]>;
  lastMoveAt: Entries<AgentStore["lastMoveAt"]>;
  windowStart: Entries<AgentStore["windowStart"]>;
  handled: Entries<AgentStore["handled"]>;
  /** Missing in a state file from before DES-1000. */
  goals?: Entries<AgentStore["goals"]>;
  /** Missing in a state file from before this field. */
  lowerLanded?: Entries<AgentStore["lowerLanded"]>;
  /** Missing in a state file from before DES-1010. */
  chats?: Entries<AgentStore["chats"]>;
}

export class AgentStore {
  /** The agent's clock, for the time a restored turn ended; the wall clock without one. */
  readonly #now: () => string;

  constructor(clock?: Clock) {
    this.#now = clock ? () => clock.now() : () => new Date().toISOString();
  }

  readonly meetings: MeetingRecord[] = [];
  readonly results: ScoredResult[] = [];
  readonly tierChanges: TierChange[] = [];
  readonly signatures: SignatureRequest[] = [];
  readonly hedges = new Map<string, PaperHedge>();
  /** The tiers the agent last saw for each vault, to notice changes the owner made in their wallet. */
  readonly knownTiers = new Map<string, Record<Job, Tier>>();
  /** Up to which time scored results were already taken in, per vault. */
  readonly scoredUntil = new Map<string, string>();
  /** Scored results already taken in, by `<vault>:<meeting>:<job>`: a result is counted once, whatever its time. */
  readonly taken = new Set<string>();
  /**
   * A set_tier whose send threw: it may still land. By `<vault>:<job>`, with the result that caused it, so a landing
   * seen on a later read is recorded as that result's change (not the owner's) and the result is not applied twice.
   * `result` null: the owner's lower from the chat (DES-1012), recorded as the owner's with its reason and Memo.
   */
  readonly pendingTier = new Map<
    string,
    {
      from: Tier;
      to: Tier;
      reason: string;
      results: string[];
      result: ScoredResult | null;
      /** When it was sent; missing in a state file from before. Kept through reads for the blockhash's life. */
      at?: string;
    }
  >();
  /**
   * The owner's chat lowers whose answer was lost and that landed later, by `<vault>:<job>`, until the owner hears of it
   * (DES-1012): "one step" asked again then says it went through instead of stepping twice. Any later change of that
   * job's tier clears it, and it is let go a while after it landed (when it was recorded, here).
   */
  readonly lowerLanded = new Map<string, string>();
  /**
   * When the LP range last moved, per vault (an agent move sent, or an owner-signed move confirmed). Not the program's
   * `lastActionAt.lp`, which a tier raise also restarts (DES-961).
   */
  readonly lastMoveAt = new Map<string, string>();
  /** Index into `results` where each `<vault>:<job>` count restarts (its last tier change). */
  readonly windowStart = new Map<string, number>();
  /** Executor results by `<meeting>:<job>`: the same meeting never acts twice. */
  readonly handled = new Map<string, { outcome: Outcome; limit: number }>();
  /** The goal each vault's owner picked (DES-1000); a vault with none keeps the adapter's −3%. */
  readonly goals = new Map<string, OwnerGoal>();
  /** The vault page's chat per vault, oldest first, the last 50 (DES-1010, `chat.ts`). */
  readonly chats = new Map<string, ChatTurn[]>();

  /** Everything above as plain JSON, for the state file (SOL_AGENT_STATE_DIR). */
  dump(): SavedStore {
    return {
      meetings: this.meetings,
      results: this.results,
      tierChanges: this.tierChanges,
      signatures: this.signatures,
      hedges: [...this.hedges],
      knownTiers: [...this.knownTiers],
      scoredUntil: [...this.scoredUntil],
      taken: [...this.taken],
      pendingTier: [...this.pendingTier],
      lowerLanded: [...this.lowerLanded],
      lastMoveAt: [...this.lastMoveAt],
      windowStart: [...this.windowStart],
      handled: [...this.handled],
      goals: [...this.goals],
      chats: [...this.chats],
    };
  }

  /** Into an empty store, at start. */
  restore(saved: SavedStore): void {
    if (this.meetings.length > 0 || this.signatures.length > 0) throw new Error("the store already has records");
    // Loops, not spreads: a long history is more arguments than a call takes.
    for (const m of saved.meetings) this.meetings.push(m);
    for (const r of saved.results) this.results.push(r);
    for (const c of saved.tierChanges) this.tierChanges.push(c);
    for (const s of saved.signatures) this.signatures.push(s);
    for (const [k, v] of saved.hedges) this.hedges.set(k, v);
    for (const [k, v] of saved.knownTiers) this.knownTiers.set(k, v);
    for (const [k, v] of saved.scoredUntil) this.scoredUntil.set(k, v);
    for (const k of saved.taken) this.taken.add(k);
    for (const [k, v] of saved.pendingTier) this.pendingTier.set(k, v);
    for (const entry of Array.isArray(saved.lowerLanded) ? saved.lowerLanded : []) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
        this.lowerLanded.set(entry[0], entry[1]);
      }
    }
    for (const [k, v] of saved.lastMoveAt) this.lastMoveAt.set(k, v);
    for (const [k, v] of saved.windowStart) this.windowStart.set(k, v);
    // A meeting cut off mid-action left "in progress": it never acts again, so it stays failed.
    // JSON wrote the in-progress limit (NaN) as null.
    for (const [k, v] of saved.handled) this.handled.set(k, { ...v, limit: v.limit ?? Number.NaN });
    this.#restoreGoals(saved.goals);
    // The chat cites the meetings it read: it comes back only with them (a rejected file keeps neither).
    for (const entry of Array.isArray(saved.chats) ? saved.chats : []) {
      const [k, v] = Array.isArray(entry) ? entry : [];
      if (typeof k !== "string" || !Array.isArray(v)) continue;
      const turns = v.filter(isChatTurn).map((t) => restoredTurn(t, this.#now()));
      if (turns.length < v.length) console.warn(`[state] ${v.length - turns.length} chat turn(s) for ${k} left out`);
      if (turns.length > 0) this.chats.set(k, turns.slice(-CHAT_KEEP_TURNS));
    }
  }

  /** From a file that is not loaded (see StatePart.keep): only the owners' goals. */
  keep(saved: unknown): void {
    if (saved !== null && typeof saved === "object") this.#restoreGoals((saved as { goals?: unknown }).goals);
  }

  /**
   * Checked as the POST checks it: an entry that is not one of the flow's choices (a hand edit) is left out, so the
   * vault falls back to the default limit rather than to none.
   */
  #restoreGoals(entries: unknown): void {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const [k, v] = Array.isArray(entry) ? entry : [];
      if (typeof k !== "string" || v === null || typeof v !== "object") {
        console.warn("[state] a goal entry left out: not [vault, goal]");
        continue;
      }
      const setAt = (v as { setAt?: unknown }).setAt;
      const parsed = parseOwnerGoal(v as Record<string, unknown>, typeof setAt === "string" ? setAt : "");
      if (parsed.goal) this.goals.set(k, parsed.goal);
      else console.warn(`[state] goal for ${k} left out: ${parsed.error}`);
    }
  }

  meetingsOf(vault: string): MeetingRecord[] {
    return this.meetings.filter((m) => m.vault === vault);
  }

  meeting(id: string): MeetingRecord | undefined {
    return this.meetings.find((m) => m.id === id);
  }

  lastMeeting(vault: string): MeetingRecord | undefined {
    return this.meetingsOf(vault).at(-1);
  }

  resultsOf(vault: string, job?: Job): ScoredResult[] {
    return this.results.filter((r) => r.vault === vault && (!job || r.job === job));
  }

  tierChangesOf(vault: string, job?: Job): TierChange[] {
    return this.tierChanges.filter((c) => c.vault === vault && (!job || c.job === job));
  }

  signature(id: string): SignatureRequest | undefined {
    return this.signatures.find((s) => s.id === id);
  }

  signaturesOf(vault: string): SignatureRequest[] {
    return this.signatures.filter((s) => s.vault === vault);
  }

  hedge(vault: string): PaperHedge {
    let hedge = this.hedges.get(vault);
    if (!hedge) {
      hedge = { on: true, targetRatio: 0.25, shortSol: 0, updatedAt: null };
      this.hedges.set(vault, hedge);
    }
    return hedge;
  }
}

/** A chat turn as the state file holds one (a hand edit can hold anything). */
function isChatTurn(t: unknown): t is ChatTurn {
  if (t === null || typeof t !== "object") return false;
  const c = t as Record<string, unknown>;
  return (
    ["id", "vault", "askedAt", "question", "answer", "model"].every((k) => typeof c[k] === "string") &&
    AGENTS.includes(c.agent as AgentName) &&
    (c.kind === undefined || CHAT_KINDS.includes(c.kind as ChatKind)) &&
    (c.status === "running" || c.status === "answered" || c.status === "failed") &&
    (c.updatedAt === undefined || typeof c.updatedAt === "string") &&
    Array.isArray(c.cites) &&
    c.cites.every((x) => typeof x === "string") &&
    (c.meetingId === null || typeof c.meetingId === "string")
  );
}

const CHAT_KINDS: readonly ChatKind[] = ["question", "move", "lower", "raise", "goal"];
/** A "Move it now" running when the agent stopped: its meeting stopped with it. */
export const MOVE_CUT =
  "The agent restarted while this meeting ran. Check the meetings list and the vault before asking again.";

/** A kept turn as the chat reads it: one from before DES-1011 is a question; one still running ended with a restart. */
function restoredTurn(t: ChatTurn, now: string): ChatTurn {
  // A turn saved before a field was there: a question, no one named.
  const turn = { ...t, kind: t.kind ?? "question", to: t.to ?? null };
  if (turn.status !== "running") return turn;
  // It ended with the restart: when is not known, so it is the moment the state file is read back.
  return { ...turn, status: "failed", answer: MOVE_CUT, model: "rules", updatedAt: now };
}
