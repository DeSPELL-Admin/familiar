/**
 * The agent's own records, in memory: meetings, scored results, tier changes, signature requests, the paper hedge and
 * the executor's idempotency keys. The Memo log is the public copy; this is what the API serves.
 */
import type { Job, MeetingRecord, Outcome, ScoredResult, SignatureRequest, Tier, TierChange } from "./types.ts";

export interface PaperHedge {
  on: boolean;
  /** The owner's target, share of LP delta. */
  targetRatio: number;
  shortSol: number;
  updatedAt: string | null;
}

export class AgentStore {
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
   */
  readonly pendingTier = new Map<
    string,
    { from: Tier; to: Tier; reason: string; results: string[]; result: ScoredResult }
  >();
  /**
   * When the LP range last moved, per vault (an agent move sent, or an owner-signed move confirmed). Not the program's
   * `lastActionAt.lp`, which a tier raise also restarts (DES-961).
   */
  readonly lastMoveAt = new Map<string, string>();
  /** Index into `results` where each `<vault>:<job>` count restarts (its last tier change). */
  readonly windowStart = new Map<string, number>();
  /** Executor results by `<meeting>:<job>`: the same meeting never acts twice. */
  readonly handled = new Map<string, { outcome: Outcome; limit: number }>();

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
