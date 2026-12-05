/**
 * The meeting queue (docs/plan.md "Burst control"): when one price move wakes many vaults they wait here and at most
 * `concurrency` meetings run at once. Out-of-range vaults go first, then near edge and sudden change; ties go in
 * arrival order. Each vault has at most one meeting at a time: a wake for a vault already queued merges into its
 * entry, and a wake for a vault in a meeting waits as that vault's next meeting.
 */
import type { ChainKey, Hex, WakeReason } from "@familiar/shared";
import { sortReasons, wakeRank } from "./wake.ts";

export interface MeetingJob {
  chain: ChainKey;
  vault: Hex;
  poolId: Hex;
  /** Highest priority first. */
  reasons: WakeReason[];
  /** The "Woke on" text of the first reason, when its wake gave one (`MeetingRecord.wakeOn`). */
  wakeOn?: string;
  /** Extra signal ids on when it was woken (`MeetingRecord.signals`). */
  signals?: string[];
  /** Wall ms of the first wake that put this job in the queue. */
  enqueuedAt: number;
}

export type EnqueueResult = "queued" | "merged" | "next";

export interface MeetingQueueOptions {
  /** Runs one meeting. A rejection is logged; the vault is free again either way. */
  run: (job: MeetingJob) => Promise<void>;
  concurrency?: number;
  now?: () => number;
  log?: (message: string) => void;
}

const keyOf = (chain: ChainKey, vault: Hex) => `${chain}:${vault.toLowerCase()}`;
const short = (vault: Hex) => `${vault.slice(0, 6)}…${vault.slice(-4)}`;

export function compareJobs(a: MeetingJob, b: MeetingJob): number {
  const rank = wakeRank(a.reasons[0] ?? "routine") - wakeRank(b.reasons[0] ?? "routine");
  return rank !== 0 ? rank : a.enqueuedAt - b.enqueuedAt;
}

export class MeetingQueue {
  readonly #run: (job: MeetingJob) => Promise<void>;
  readonly #concurrency: number;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #waiting = new Map<string, MeetingJob>();
  readonly #running = new Map<string, MeetingJob>();
  /** Wakes that arrived while their vault was in a meeting. */
  readonly #next = new Map<string, MeetingJob>();
  readonly #inflight = new Set<Promise<void>>();
  #held = 0;

  constructor(options: MeetingQueueOptions) {
    this.#run = options.run;
    this.#concurrency = Math.max(1, options.concurrency ?? 2);
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((message) => console.log(`[queue] ${message}`));
  }

  enqueue(job: Omit<MeetingJob, "enqueuedAt">): EnqueueResult {
    const key = keyOf(job.chain, job.vault);
    const full: MeetingJob = { ...job, reasons: sortReasons(job.reasons), enqueuedAt: this.#now() };
    let result: EnqueueResult;
    if (this.#running.has(key)) {
      this.#next.set(key, merge(this.#next.get(key), full));
      result = "next";
    } else if (this.#waiting.has(key)) {
      this.#waiting.set(key, merge(this.#waiting.get(key), full));
      result = "merged";
    } else {
      this.#waiting.set(key, full);
      result = "queued";
    }
    this.#pump();
    return result;
  }

  /**
   * Holds meetings from starting until `release`. The wake loop holds the queue for one pass over every vault, so
   * vaults woken by the same price move start in priority order even when a meeting slot is free.
   */
  hold(): void {
    this.#held++;
  }

  release(): void {
    this.#held = Math.max(0, this.#held - 1);
    this.#pump();
  }

  /** The job a vault already has lined up (waiting, or next after its running meeting), if any. */
  pending(chain: ChainKey, vault: Hex): MeetingJob | undefined {
    const key = keyOf(chain, vault);
    return this.#waiting.get(key) ?? this.#next.get(key);
  }

  /** Waiting jobs in the order they will start. */
  order(): MeetingJob[] {
    return [...this.#waiting.values()].sort(compareJobs);
  }

  running(): MeetingJob[] {
    return [...this.#running.values()];
  }

  /** Jobs held back because their vault is in a meeting. */
  deferred(): MeetingJob[] {
    return [...this.#next.values()];
  }

  /** Resolves when nothing is running or waiting (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
  }

  #pump(): void {
    while (this.#held === 0 && this.#running.size < this.#concurrency) {
      const job = this.order()[0];
      if (!job) return;
      const key = keyOf(job.chain, job.vault);
      this.#waiting.delete(key);
      this.#running.set(key, job);
      const rest = this.order();
      this.#log(
        `start ${job.chain} ${short(job.vault)} (${job.reasons.join(", ")})` +
          (rest.length ? `; waiting: ${rest.map((j) => `${short(j.vault)} ${j.reasons[0]}`).join(", ")}` : ""),
      );
      const p = this.#run(job)
        .catch((error: unknown) => {
          this.#log(
            `meeting for ${short(job.vault)} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => {
          this.#running.delete(key);
          this.#inflight.delete(p);
          const next = this.#next.get(key);
          if (next) {
            this.#next.delete(key);
            this.#waiting.set(key, merge(this.#waiting.get(key), next));
          }
          this.#pump();
        });
      this.#inflight.add(p);
    }
  }
}

function merge(existing: MeetingJob | undefined, incoming: MeetingJob): MeetingJob {
  if (!existing) return incoming;
  const reasons = sortReasons([...existing.reasons, ...incoming.reasons]);
  // The text goes with the first reason: the newer wake's when it has that reason, else the older one's.
  const top = incoming.reasons[0] === reasons[0] ? incoming : existing;
  const signals = [...new Set([...(existing.signals ?? []), ...(incoming.signals ?? [])])];
  const { wakeOn: _, signals: __, ...rest } = existing;
  return {
    ...rest,
    poolId: incoming.poolId,
    reasons,
    ...(top.wakeOn !== undefined ? { wakeOn: top.wakeOn } : {}),
    ...(signals.length ? { signals } : {}),
    enqueuedAt: Math.min(existing.enqueuedAt, incoming.enqueuedAt),
  };
}
