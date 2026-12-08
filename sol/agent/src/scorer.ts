/**
 * The scorer: takes in newly scored results and moves each job's tier along its ladder.
 *
 * A tier change by results is sent to the program with the agent key (lowering is always allowed; raising only up to
 * the owner's cap, which the program checks again) and logged as a Memo. A tier the owner changed in their wallet is
 * noticed on the next read and restarts that job's count, like any other change.
 */
import { ladderStep } from "./ladder.ts";
import type { MemoLog } from "./memo.ts";
import type { Clock, PreparedTx, VaultProgram, VaultState } from "./ports.ts";
import type { AgentStore } from "./store.ts";
import { JOBS, type Job, type JobTier, type JobTiers, type ScoredResult, type TierChange } from "./types.ts";

export class Scorer {
  readonly #program: VaultProgram;
  readonly #store: AgentStore;
  readonly #memo: MemoLog;
  readonly #clock: Clock;
  #seq = 0;

  constructor(options: { program: VaultProgram; store: AgentStore; memo: MemoLog; clock: Clock }) {
    this.#program = options.program;
    this.#store = options.store;
    this.#memo = options.memo;
    this.#clock = options.clock;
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
      this.#store.pendingTier.delete(key);
      if (pending && now === pending.to && (!known || known[job] !== now)) {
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
        this.#store.scoredUntil.set(vault.address, pending.result.at);
        changes.push(change);
      } else if (known && known[job] !== now) {
        changes.push(this.#record(vault.address, job, known[job], now, "owner", "Set by the owner", [], null));
      }
    }
    this.#remember(vault);
    return changes;
  }

  /**
   * Takes in results, oldest first, and applies the ladder after each. Returns the tier changes it made; `vault` is
   * updated in place so the meeting that follows uses the new tiers.
   */
  async apply(vault: VaultState, results: readonly ScoredResult[]): Promise<TierChange[]> {
    const changes: TierChange[] = [];
    for (const result of results) {
      if (result.vault !== vault.address || this.#store.taken.has(resultKey(result))) continue;
      this.#store.results.push(result);
      const job = result.job;
      const current: JobTier = this.tiers(vault)[job];
      const step = ladderStep(current, result, this.#window(vault.address, job));
      if (step.kind !== "stay") {
        const sent = await this.#sendTier(vault, job, step.to);
        if (!sent.ok) {
          // The tier did not change on chain (as far as we know): give the result back and stop, so the next meeting
          // takes it in again (in order) and retries. A single loss over 1% must not be lost to a failed send.
          this.#store.results.pop();
          if (sent.maybeSent) {
            // The send threw: it may land later. The next read tells, and then it is this result's change.
            const resultIds = step.results.map((r) => `${r.meeting}:${r.job}`);
            this.#store.pendingTier.set(`${vault.address}:${job}`, {
              from: step.from,
              to: step.to,
              reason: step.reason,
              results: resultIds,
              result,
            });
          }
          break;
        }
        vault.tiers[job].tier = step.to;
        const resultIds = step.results.map((r) => `${r.meeting}:${r.job}`);
        const change = this.#record(vault.address, job, step.from, step.to, "results", step.reason, resultIds, null);
        await this.#log(vault, change, sent.signature);
        changes.push(change);
      }
      this.#store.taken.add(resultKey(result));
      this.#store.scoredUntil.set(vault.address, result.at);
    }
    this.#remember(vault);
    return changes;
  }

  /** One Memo per tier change. The hash covers the record without its own memo field, like a meeting's. */
  async #log(vault: VaultState, change: TierChange, signature: string | null): Promise<void> {
    const tx = signature ? ` tx ${signature.slice(0, 8)}` : "";
    const memo = await this.#memo.write(
      "tier",
      vault.address,
      { ...change, memo: undefined },
      `${vault.name} ${change.job} Tier ${change.from}→${change.to} by results${tx}`,
    );
    change.memo = { seq: memo.seq, signature: memo.signature, explorer: memo.explorer, hash: memo.hash, at: memo.at };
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
      at: this.#clock.now(),
      memo,
    };
    this.#store.tierChanges.push(change);
    this.#store.windowStart.set(`${vault}:${job}`, this.#store.results.length);
    return change;
  }

  #remember(vault: VaultState): void {
    const tiers = {} as Record<Job, VaultState["tiers"][Job]["tier"]>;
    for (const job of JOBS) tiers[job] = vault.tiers[job].tier;
    this.#store.knownTiers.set(vault.address, tiers);
  }
}

function resultKey(r: ScoredResult): string {
  return `${r.vault}:${r.meeting}:${r.job}`;
}
