/**
 * The scorer: takes in newly scored results and moves each job's tier along its ladder.
 *
 * A tier change by results is sent to the program with the agent key (lowering is always allowed; raising only up to
 * the owner's cap, which the program checks again) and logged as a Memo. A tier the owner changed in their wallet is
 * noticed on the next read and restarts that job's count, like any other change.
 */
import { ladderStep } from "./ladder.ts";
import type { MemoLog } from "./memo.ts";
import type { Clock, VaultProgram, VaultState } from "./ports.ts";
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
      out[job] = {
        job,
        tier: vault.tiers[job].tier,
        cap: vault.tiers[job].cap,
        setBy: last?.by ?? "owner",
        changedAt: last?.at ?? "",
      };
    }
    return out;
  }

  /** Records tier changes the owner made outside the agent (their wallet), so they restart that job's count. */
  syncOwnerChanges(vault: VaultState): TierChange[] {
    const known = this.#store.knownTiers.get(vault.address);
    const changes: TierChange[] = [];
    if (known) {
      for (const job of JOBS) {
        const now = vault.tiers[job].tier;
        if (known[job] !== now) {
          changes.push(this.#record(vault.address, job, known[job], now, "owner", "Set by the owner", [], null));
        }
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
          // The tier did not change on chain: give the result back and stop, so the next meeting takes it in again
          // (in order) and retries the change. A single loss over 1% must not be lost to a failed send.
          this.#store.results.pop();
          break;
        }
        vault.tiers[job].tier = step.to;
        const resultIds = step.results.map((r) => `${r.meeting}:${r.job}`);
        const change = this.#record(vault.address, job, step.from, step.to, "results", step.reason, resultIds, null);
        const memo = await this.#memo.write(
          "tier",
          vault.address,
          change,
          `${vault.name} ${job} Tier ${step.from}→${step.to} by results tx ${sent.signature.slice(0, 8)}`,
        );
        change.memo = {
          seq: memo.seq,
          signature: memo.signature,
          explorer: memo.explorer,
          hash: memo.hash,
          at: memo.at,
        };
        changes.push(change);
      }
      this.#store.taken.add(resultKey(result));
      this.#store.scoredUntil.set(vault.address, result.at);
    }
    this.#remember(vault);
    return changes;
  }

  /** This job's results since its last tier change. */
  #window(vault: string, job: Job): ScoredResult[] {
    const start = this.#store.windowStart.get(`${vault}:${job}`) ?? 0;
    return this.#store.results.slice(start).filter((r) => r.vault === vault && r.job === job);
  }

  async #sendTier(vault: VaultState, job: Job, tier: VaultState["tiers"][Job]["tier"]) {
    try {
      const tx = await this.#program.prepare(vault.address, { kind: "set_tier", job, tier }, "agent", null);
      const simulation = await this.#program.simulate(tx);
      if (!simulation.ok) return { ok: false as const };
      const { signature } = await this.#program.send(tx);
      return { ok: true as const, signature };
    } catch {
      return { ok: false as const };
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
