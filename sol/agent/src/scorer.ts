/**
 * The scorer: takes in newly scored results and moves each job's tier along its ladder.
 *
 * A tier change by results is sent to the program with the agent key (lowering is always allowed; raising only up to
 * the owner's cap, which the program checks again) and logged as a Memo. A tier the owner changed in their wallet is
 * noticed on the next read and restarts that job's count, like any other change. One the owner signed on the sign
 * screen is recorded at its block's time with its transaction and a Memo of ours (DES-1038).
 */
import { defaultReadyAt } from "./jobs.ts";
import { ladderStep } from "./ladder.ts";
import type { MemoLog } from "./memo.ts";
import type { Clock, PreparedTx, VaultProgram, VaultState } from "./ports.ts";
import type { AgentStore } from "./store.ts";
import {
  JOBS,
  type Job,
  type JobTier,
  type JobTiers,
  type OwnerTierChoice,
  type ScoredResult,
  type SignatureRequest,
  type Tier,
  type TierChange,
} from "./types.ts";

/** The reason of a tier the owner lowered from the chat, in the tier history and its Memo. */
export const OWNER_CHAT_REASON = "The owner lowered it in the chat";

/** The reason of a tier the owner raised by signing on the sign screen (Change tier, DES-1014). */
export const OWNER_SIGNED_REASON = "The owner raised it with their signature";

/**
 * How long a set_tier whose answer was lost may still land: its blockhash's life (~60 s) and some. Until then a read
 * that finds the old tier keeps waiting for it; after, it is given up.
 */
export const PENDING_TIER_MS = 120_000;

/**
 * A block's time is whole seconds on the chain's clock and a recorded change's is this machine's to the millisecond:
 * a raise that lands within this of the job's last change still counts as after it.
 */
export const BLOCK_CLOCK_SLACK_MS = 2_000;

/** How long after a lost chat lower landed "one step" still means that one (said went through, not sent again). */
export const LANDED_TELL_MS = 15 * 60_000;

/** What the owner's lowering did (`Scorer.lowerForOwner`). */
export type OwnerLower =
  | { ok: true; from: Tier; to: Tier; signature: string }
  | { ok: false; maybeSent: boolean }
  | { ok: false; waiting: true }
  | { ok: false; already: Tier; landed?: true };

export class Scorer {
  readonly #program: VaultProgram;
  readonly #store: AgentStore;
  readonly #memo: MemoLog;
  readonly #clock: Clock;
  readonly #explorer: (signature: string) => string | null;
  #seq = 0;
  /** `<vault>:<job>` whose set_tier failed or lost its answer in this meeting: retried by the next one, not at its end. */
  readonly #retryNext = new Set<string>();
  /**
   * `<vault>:<job>` whose raise waited out a running wait at the end of a meeting. The next meeting raises it at its
   * start if the wait has passed by then, before acting: otherwise a job that acts every meeting would never rise.
   */
  readonly #raiseWaited = new Set<string>();

  constructor(options: {
    program: VaultProgram;
    store: AgentStore;
    memo: MemoLog;
    clock: Clock;
    /** A transaction's explorer link, for the owner's signed set_tier on its tier change. */
    explorer?: (signature: string) => string;
  }) {
    this.#program = options.program;
    this.#store = options.store;
    this.#memo = options.memo;
    this.#clock = options.clock;
    this.#explorer = options.explorer ?? (() => null);
  }

  /** For the state file: the tier change counter and the raises and retries carried to the next meeting. */
  dump(): { seq: number; retryNext: string[]; raiseWaited: string[] } {
    return { seq: this.#seq, retryNext: [...this.#retryNext], raiseWaited: [...this.#raiseWaited] };
  }

  restore(saved: { seq: number; retryNext: string[]; raiseWaited: string[] }): void {
    this.#seq = Math.max(this.#seq, saved.seq);
    for (const key of saved.retryNext) this.#retryNext.add(key);
    for (const key of saved.raiseWaited) this.#raiseWaited.add(key);
  }

  /** The vault's tiers with who set them and when. */
  tiers(vault: VaultState): JobTiers {
    const out = {} as JobTiers;
    for (const job of JOBS) {
      const last = this.#store.tierChangesOf(vault.address, job).at(-1);
      const tier = vault.tiers[job].tier;
      // A tier that no longer matches the last recorded change was set in the owner's wallet since then.
      const recorded = last && last.to === tier;
      out[job] = {
        job,
        tier,
        cap: vault.tiers[job].cap,
        setBy: recorded ? last.by : "owner",
        changedAt: recorded ? last.at : "",
      };
    }
    return out;
  }

  /**
   * Records tier changes made outside this meeting so they restart that job's count: the owner's (their wallet), or
   * an earlier set_tier of ours whose answer was lost and that landed after all.
   */
  async syncOwnerChanges(vault: VaultState): Promise<TierChange[]> {
    const known = this.#store.knownTiers.get(vault.address);
    const changes: TierChange[] = [];
    for (const job of JOBS) {
      const now = vault.tiers[job].tier;
      const key = `${vault.address}:${job}`;
      const pending = this.#store.pendingTier.get(key);
      const unchanged = known !== undefined && known[job] === now;
      if (pending && unchanged && this.#fresh(pending.at)) continue; // not landed yet; it still may
      this.#store.pendingTier.delete(key);
      if (pending && now === pending.to && (!known || known[job] !== now) && pending.result === null) {
        // The owner's lower from the chat whose answer was lost landed: the owner's change, with its Memo.
        const change = this.#record(vault.address, job, pending.from, now, "owner", pending.reason, [], null);
        await this.#log(vault, change, null);
        this.#store.lowerLanded.set(key, this.#clock.now());
        changes.push(change);
      } else if (pending?.result && now === pending.to && (!known || known[job] !== now)) {
        // Our lost set_tier landed: it is the result's change, and the result is taken in now (never applied again).
        this.#store.results.push(pending.result);
        const change = this.#record(
          vault.address,
          job,
          pending.from,
          now,
          "results",
          pending.reason,
          pending.results,
          null,
        );
        await this.#log(vault, change, null);
        this.#store.taken.add(resultKey(pending.result));
        // Never forward past an earlier result still waiting (another job's failed send or held raise).
        const cur = this.#store.scoredUntil.get(vault.address);
        if (cur === undefined || pending.result.at < cur) this.#store.scoredUntil.set(vault.address, pending.result.at);
        changes.push(change);
      } else if (known && known[job] !== now) {
        const signed = this.#signedRaise(vault.address, job, now);
        changes.push(
          signed
            ? await this.#recordSigned(vault, job, known[job], now, signed)
            : this.#record(vault.address, job, known[job], now, "owner", "Set by the owner", [], null),
        );
      } else {
        // The chain shows a tier the history does not, though the agent already knew it: a signed raise that landed
        // during a meeting, whose end read took the new tier in without a record. Recorded now, as it would have been.
        const lastTo = this.#store.tierChangesOf(vault.address, job).at(-1)?.to;
        const signed = lastTo === now ? null : this.#signedRaise(vault.address, job, now);
        if (signed) {
          const from = lastTo ?? (signed.request.choice as OwnerTierChoice).from;
          changes.push(await this.#recordSigned(vault, job, from, now, signed));
        }
      }
    }
    this.#remember(vault);
    return changes;
  }

  /**
   * Takes in results, oldest first, and applies the ladder after each. Returns the tier changes it made; `vault` is
   * updated in place so what follows uses the new tiers.
   *
   * The program (DES-961) lets the agent lower a tier at any time, but raise it only once the job's wait at its
   * current tier has passed, and a raise starts the new tier's wait. So the meeting calls this three times:
   *   "start"  first thing: lowerings only, so this meeting already acts under the lower limit.
   *   "safe"   once the safety checks pass, before acting: a raise that waited out a running wait at the end of an
   *            earlier meeting, now that the wait has passed (so a job that acts every meeting still rises; its
   *            action then waits instead). Never while a check blocks: no limit goes up on an unsafe vault.
   *   "end"    after the actions: raises whose wait has passed. One that would hit a running wait is not sent: that
   *            job's results stay out (from that one on), and a later meeting takes them in again, in order.
   */
  async apply(
    vault: VaultState,
    results: readonly ScoredResult[],
    options: { phase: "start" | "safe" | "end" },
  ): Promise<TierChange[]> {
    const changes: TierChange[] = [];
    /** Jobs whose next result waits for a later call; their later results wait too, so the order holds. */
    const deferred = new Set<Job>();
    let firstDeferred: string | null = null;
    let lastTaken: string | null = null;
    // A failed send is retried by the next meeting, never twice in one.
    if (options.phase === "start") for (const job of JOBS) this.#retryNext.delete(`${vault.address}:${job}`);
    for (const job of JOBS) if (this.#retryNext.has(`${vault.address}:${job}`)) deferred.add(job);
    const defer = (result: ScoredResult) => {
      deferred.add(result.job);
      if (firstDeferred === null || result.at < firstDeferred) firstDeferred = result.at;
    };
    for (const result of results) {
      if (result.vault !== vault.address || this.#store.taken.has(resultKey(result))) continue;
      if (deferred.has(result.job)) {
        defer(result);
        continue;
      }
      this.#store.results.push(result);
      const job = result.job;
      const current: JobTier = this.tiers(vault)[job];
      const step = ladderStep(current, result, this.#window(vault.address, job));
      if (step.kind === "up") {
        const key = `${vault.address}:${job}`;
        const allowed = options.phase === "end" || (options.phase === "safe" && this.#raiseWaited.has(key));
        if (!allowed || !this.#ready(vault, job)) {
          if (options.phase === "end") this.#raiseWaited.add(key);
          this.#store.results.pop();
          defer(result);
          continue;
        }
        this.#raiseWaited.delete(key);
      }
      if (step.kind !== "stay") {
        const sent = await this.#sendTier(vault, job, step.to);
        if (!sent.ok) {
          // The tier did not change on chain (as far as we know): give the result back, so the next meeting takes it
          // in again (in order) and retries. A single loss over 1% must not be lost to a failed send.
          this.#store.results.pop();
          this.#retryNext.add(`${vault.address}:${job}`);
          if (sent.maybeSent) {
            // The send threw: it may land later. The next read tells, and then it is this result's change.
            const resultIds = step.results.map((r) => `${r.meeting}:${r.job}`);
            this.#store.pendingTier.set(`${vault.address}:${job}`, {
              from: step.from,
              to: step.to,
              reason: step.reason,
              results: resultIds,
              result,
              at: this.#clock.now(),
            });
          }
          defer(result);
          continue;
        }
        vault.tiers[job].tier = step.to;
        // Like the program: a raise starts the new tier's wait (a lowering leaves the clock alone).
        if (step.to > step.from) {
          // Until the next read brings the chain's own readyAt: the new tier's default wait from now.
          vault.lastActionAt[job] = this.#clock.now();
          vault.readyAt[job] = defaultReadyAt(job, step.to, vault.lastActionAt[job]);
        }
        const resultIds = step.results.map((r) => `${r.meeting}:${r.job}`);
        const change = this.#record(vault.address, job, step.from, step.to, "results", step.reason, resultIds, null);
        await this.#log(vault, change, sent.signature);
        changes.push(change);
      }
      this.#store.taken.add(resultKey(result));
      if (lastTaken === null || result.at > lastTaken) lastTaken = result.at;
    }
    // Results are fetched again from here: never past one that waits.
    const until = firstDeferred ?? lastTaken;
    if (until !== null) this.#store.scoredUntil.set(vault.address, until);
    this.#remember(vault);
    return changes;
  }

  /**
   * The owner's lowering from the chat (DES-1012): set_tier from the agent's key at once (the program lets the agent
   * lower a tier at any time), recorded as the owner's change with its own Memo. `tier` null: one step down. The caller
   * holds the vault (no meeting runs meanwhile) and passes a fresh read. Changes made outside a meeting since the last
   * one (the owner's wallet, a lost set_tier that landed) are recorded first, as a meeting would, so this one never
   * hides them. `maybeSent`: the send's answer was lost, so the next read tells whether it landed (and records it as
   * the owner's). `waiting`: an earlier set_tier of that job may still land, so nothing is sent. `already`: the job is
   * at `tier` or lower, nothing sent.
   */
  async lowerForOwner(vault: VaultState, job: Job, tier: Tier | null): Promise<OwnerLower> {
    await this.syncOwnerChanges(vault);
    const from = vault.tiers[job].tier;
    const key = `${vault.address}:${job}`;
    // An earlier lower whose answer was lost has landed since (this read or a meeting's saw it): "one step" again
    // would be a second step the owner never saw. Told once.
    const landedAt = this.#store.lowerLanded.get(key);
    this.#store.lowerLanded.delete(key);
    const landed = landedAt !== undefined && Date.parse(this.#clock.now()) - Date.parse(landedAt) < LANDED_TELL_MS;
    if (landed && tier === null) return { ok: false, already: from, landed: true };
    // One still on its way (the owner's or a meeting's): another would step twice once it lands. Nothing is sent.
    if (this.#store.pendingTier.has(key)) return { ok: false, waiting: true };
    if (from === 0) return { ok: false, already: from };
    const to = tier ?? ((from - 1) as Tier);
    if (to >= from) return { ok: false, already: from };
    tier = to;
    const sent = await this.#sendTier(vault, job, tier);
    if (!sent.ok) {
      if (sent.maybeSent) {
        // It may land later: the next read records it as the owner's lower, with its Memo.
        this.#store.pendingTier.set(key, {
          from,
          to: tier,
          reason: OWNER_CHAT_REASON,
          results: [],
          result: null,
          at: this.#clock.now(),
        });
        this.#remember(vault);
      }
      return sent;
    }
    vault.tiers[job].tier = tier;
    const change = this.#record(vault.address, job, from, tier, "owner", OWNER_CHAT_REASON, [], null);
    await this.#log(vault, change, sent.signature);
    this.#remember(vault);
    return { ok: true, from, to: tier, signature: sent.signature };
  }

  /** The owner's raise from the sign screen: at its block's time, with its transaction and a Memo (DES-1038). */
  async #recordSigned(
    vault: VaultState,
    job: Job,
    from: Tier,
    to: Tier,
    signed: { request: SignatureRequest; signature: string; at: string },
  ): Promise<TierChange> {
    const change = this.#record(vault.address, job, from, to, "owner", OWNER_SIGNED_REASON, [], null, {
      at: signed.at,
      tx: { signature: signed.signature, explorer: this.#explorer(signed.signature) },
    });
    signed.request.tierChange = change.id;
    await this.#log(vault, change, signed.signature);
    return change;
  }

  /**
   * The owner's signed raise to `tier` that made this change: a confirmed set_tier from the sign screen not yet in the
   * tier history, landed after the job's last recorded change (an older one answered a change recorded before). The
   * latest such one; its time is the block's, or when the agent saw it confirmed. Without the block's time it landed
   * somewhere between the ask and the answer, so it counts only when the job had no change since the ask: a late answer
   * must not claim a later change of the job.
   */
  #signedRaise(
    vault: string,
    job: Job,
    tier: Tier,
  ): { request: SignatureRequest; signature: string; at: string } | null {
    const last = this.#store.tierChangesOf(vault, job).at(-1);
    const after = last ? Date.parse(last.at) : Number.NEGATIVE_INFINITY;
    let found: { request: SignatureRequest; signature: string; at: string } | null = null;
    for (const request of this.#store.signatures) {
      const choice = request.choice;
      if (request.vault !== vault || request.job !== job || request.status !== "signed") continue;
      const signature = request.signature;
      if (choice.kind !== "set_tier" || choice.tier !== tier || !signature || request.tierChange) continue;
      const at = request.landedAt ?? request.signedAt;
      // Without the block's time it landed somewhere after the ask; the ask is the agent's own clock, so no slack.
      const since = request.landedAt
        ? Date.parse(request.landedAt) + BLOCK_CLOCK_SLACK_MS
        : Date.parse(request.createdAt);
      if (!at || since <= after) continue;
      if (!found || Date.parse(at) > Date.parse(found.at)) found = { request, signature, at };
    }
    return found;
  }

  /** The job's wait at its current tier has passed (the program's check before an agent raise). */
  #ready(vault: VaultState, job: Job): boolean {
    const ready = vault.readyAt[job];
    return ready === null || Date.parse(this.#clock.now()) >= Date.parse(ready);
  }

  /** One Memo per tier change. The hash covers the record without its own memo field, like a meeting's. */
  async #log(vault: VaultState, change: TierChange, signature: string | null): Promise<void> {
    const tx = signature ? ` tx ${signature.slice(0, 8)}` : "";
    const memo = await this.#memo.write(
      "tier",
      vault.address,
      { ...change, memo: undefined },
      `${vault.name} ${change.job} Tier ${change.from}→${change.to} by ${change.by === "owner" ? "the owner" : "results"}${tx}`,
    );
    change.memo = {
      seq: memo.seq,
      signature: memo.signature,
      explorer: memo.explorer,
      hash: memo.hash,
      at: memo.at,
      ...(memo.unconfirmed ? { unconfirmed: true as const } : {}),
    };
  }

  /** This job's results since its last tier change. */
  #window(vault: string, job: Job): ScoredResult[] {
    const start = this.#store.windowStart.get(`${vault}:${job}`) ?? 0;
    return this.#store.results.slice(start).filter((r) => r.vault === vault && r.job === job);
  }

  async #sendTier(
    vault: VaultState,
    job: Job,
    tier: VaultState["tiers"][Job]["tier"],
  ): Promise<{ ok: true; signature: string } | { ok: false; maybeSent: boolean }> {
    let tx: PreparedTx;
    try {
      tx = await this.#program.prepare(vault.address, { kind: "set_tier", job, tier }, "agent", null);
      const simulation = await this.#program.simulate(tx);
      if (!simulation.ok) return { ok: false, maybeSent: false };
    } catch {
      return { ok: false, maybeSent: false };
    }
    try {
      const { signature } = await this.#program.send(tx);
      return { ok: true, signature };
    } catch {
      // The answer was lost, not necessarily the transaction.
      return { ok: false, maybeSent: true };
    }
  }

  #record(
    vault: string,
    job: Job,
    from: TierChange["from"],
    to: TierChange["to"],
    by: TierChange["by"],
    reason: string,
    results: string[],
    memo: TierChange["memo"],
    signed?: { at: string; tx: NonNullable<TierChange["tx"]> },
  ): TierChange {
    const change: TierChange = {
      id: `tier-${vault.slice(0, 6)}-${++this.#seq}`,
      vault,
      job,
      from,
      to,
      by,
      reason,
      results,
      at: signed?.at ?? this.#clock.now(),
      memo,
      ...(signed ? { tx: signed.tx } : {}),
    };
    this.#store.tierChanges.push(change);
    this.#store.windowStart.set(`${vault}:${job}`, this.#store.results.length);
    // A newer change of the job: an earlier landed lower is no longer what "one step" would repeat, and a lost send
    // still waited for is no longer what a later read would find.
    this.#store.lowerLanded.delete(`${vault}:${job}`);
    this.#store.pendingTier.delete(`${vault}:${job}`);
    return change;
  }

  /** A lost set_tier sent at `at` may still land (a state file from before has no time: given up). */
  #fresh(at: string | undefined): boolean {
    return at !== undefined && Date.parse(this.#clock.now()) - Date.parse(at) < PENDING_TIER_MS;
  }

  #remember(vault: VaultState): void {
    const known = this.#store.knownTiers.get(vault.address);
    const tiers = {} as Record<Job, VaultState["tiers"][Job]["tier"]>;
    for (const job of JOBS) {
      // A set_tier whose answer was lost keeps the tier we knew, so the next read can tell whether it landed.
      const pending = this.#store.pendingTier.has(`${vault.address}:${job}`);
      tiers[job] = pending && known ? known[job] : vault.tiers[job].tier;
    }
    this.#store.knownTiers.set(vault.address, tiers);
  }
}

function resultKey(r: ScoredResult): string {
  return `${r.vault}:${r.meeting}:${r.job}`;
}
