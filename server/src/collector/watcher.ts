/**
 * The once-a-minute wake loop: for every watched vault, read it from its contract, take its pool's fresh snapshot, run
 * the wake check and queue a meeting when it says so. Every decision (wake, ignored signal, routine hold) goes to the
 * wake log, which GET /collector serves and the server log prints.
 */
import { type ChainKey, type Hex, isTier, type PoolSnapshot, presetById, type WakeReason } from "@familiar/shared";
import type { Address } from "viem";
import { type ReadClient, readVault, type VaultView } from "./chain.ts";
import type { ChainCollector } from "./collector.ts";
import type { MeetingJob, MeetingQueue } from "./queue.ts";
import { checkWake, newVaultMemory, type VaultMemory, type WakeLogEntry } from "./wake.ts";

export type WakeLogRecord = WakeLogEntry & {
  at: string;
  chain: ChainKey;
  vault: Address;
  /** Snapshot the check used. */
  snapshotHash?: Hex;
  /** Where the job stands in the queue after this entry (wake entries only). */
  queued?: "queued" | "merged" | "next";
};

export interface WatchedChain {
  collector: ChainCollector;
  client: ReadClient;
}

export interface WakeLoopOptions {
  chains: WatchedChain[];
  queue: MeetingQueue;
  now?: () => number;
  log?: (message: string) => void;
  /** Records kept for GET /collector. */
  keep?: number;
  /** Vault reader; defaults to the contract reads in chain.ts. */
  readVault?: (client: ReadClient, vault: Address) => Promise<VaultView>;
}

const short = (vault: string) => `${vault.slice(0, 6)}…${vault.slice(-4)}`;

export class WakeLoop {
  readonly #o: WakeLoopOptions;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #memory = new Map<string, VaultMemory>();
  readonly #records: WakeLogRecord[] = [];
  readonly #read: (client: ReadClient, vault: Address) => Promise<VaultView>;
  /** Vault state at the moment each queued job was last woken, for the meeting-start bookkeeping. */
  readonly #lastView = new Map<string, { view: VaultView; snapshot: PoolSnapshot; swapBlock: number }>();

  constructor(options: WakeLoopOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((message) => console.log(`[wake] ${message}`));
    this.#read = options.readVault ?? readVault;
  }

  /** One pass over every vault on every chain. */
  async tick(): Promise<void> {
    this.#o.queue.hold();
    try {
      await this.#tick();
    } finally {
      this.#o.queue.release();
    }
  }

  async #tick(): Promise<void> {
    for (const { collector, client } of this.#o.chains) {
      if (!collector.started) continue;
      const snapshots = new Map<string, PoolSnapshot | null>();
      for (const poolId of collector.poolIds()) {
        try {
          snapshots.set(poolId.toLowerCase(), await collector.refresh(poolId));
        } catch (error) {
          this.#log(`${collector.chain} pool ${poolId}: refresh failed: ${(error as Error).message.split("\n")[0]}`);
        }
      }
      for (const vault of collector.vaults()) {
        try {
          await this.#checkVault(collector, client, vault, snapshots);
        } catch (error) {
          this.#log(`${collector.chain} ${short(vault)}: check failed: ${(error as Error).message.split("\n")[0]}`);
        }
      }
    }
  }

  async #checkVault(
    collector: ChainCollector,
    client: ReadClient,
    vault: Address,
    snapshots: Map<string, PoolSnapshot | null>,
  ): Promise<void> {
    const view = await this.#read(client, vault);
    const snapshot = snapshots.get(view.poolId);
    if (snapshot === undefined) return; // vault on a pool outside the allow-list
    if (snapshot === null) return; // no snapshot yet (the collector status says why)
    const key = `${collector.chain}:${vault.toLowerCase()}`;
    const now = this.#now();
    let memory = this.#memory.get(key);
    if (!memory) {
      memory = newVaultMemory(now);
      this.#memory.set(key, memory);
    }
    const preset = presetById(isTier(view.tierCeiling) ? view.tierCeiling : 0);
    const swapBlock = collector.lastSwapBlock(view.poolId);
    const result = checkWake({ now, vault: view, snapshot, preset, lastSwapBlock: swapBlock, memory });
    for (const entry of result.entries) {
      const record: WakeLogRecord = {
        ...entry,
        at: new Date(now).toISOString(),
        chain: collector.chain,
        vault,
        snapshotHash: snapshot.hash,
      };
      if (entry.kind === "wake") {
        // Already lined up for these reasons: the signal stays fresh until the meeting starts, so say it only once.
        const pending = this.#o.queue.pending(collector.chain, vault);
        if (pending && result.reasons.every((r) => pending.reasons.includes(r))) continue;
        this.#lastView.set(key, { view, snapshot, swapBlock });
        record.queued = this.#o.queue.enqueue({
          chain: collector.chain,
          vault,
          poolId: view.poolId,
          reasons: result.reasons,
        });
      }
      this.#remember(record);
    }
  }

  /**
   * Call when a queued meeting starts: from then on its signals count as handled and the routine interval restarts.
   * Uses the vault state and snapshot of the wake that queued it.
   */
  meetingStarted(job: MeetingJob): void {
    const key = `${job.chain}:${job.vault.toLowerCase()}`;
    const now = this.#now();
    const memory = this.#memory.get(key) ?? newVaultMemory(now);
    this.#memory.set(key, memory);
    // The wake that queued this job, used once: a later meeting the check did not call must not reuse it.
    const seen = this.#lastView.get(key);
    this.#lastView.delete(key);
    // The meeting reads the pool's latest snapshot, so it has seen every swap up to now.
    const collector = this.#o.chains.find((c) => c.collector.chain === job.chain)?.collector;
    // A meeting the check did not call (chat, signature result) still handles the signals that are on. Without a
    // vault reading of our own the range and tier are unknown, so the next routine check counts them as changed.
    memory.lastMeeting = {
      at: now,
      swapBlock: collector?.lastSwapBlock(job.poolId) ?? seen?.swapBlock ?? 0,
      tickLower: seen?.view.tickLower ?? Number.NaN,
      tickUpper: seen?.view.tickUpper ?? Number.NaN,
      tier: seen?.view.tier ?? Number.NaN,
    };
    memory.routineFrom = now;
  }

  /** Adds a wake that did not come from the check (chat, signature result) to the same queue and log. */
  wakeFor(chain: ChainKey, vault: Address, poolId: Hex, reason: WakeReason, detail: string): void {
    const queued = this.#o.queue.enqueue({ chain, vault, poolId, reasons: [reason] });
    this.#remember({
      kind: "wake",
      reasons: [reason],
      detail,
      at: new Date(this.#now()).toISOString(),
      chain,
      vault,
      queued,
    });
  }

  #remember(record: WakeLogRecord): void {
    this.#records.push(record);
    const keep = this.#o.keep ?? 200;
    if (this.#records.length > keep) this.#records.splice(0, this.#records.length - keep);
    const what =
      record.kind === "wake"
        ? `woke ${record.reasons.join(" + ")} -> ${record.queued}: ${record.detail}`
        : record.kind === "ignored"
          ? `ignored ${record.signal}: ${record.detail}`
          : `routine hold: ${record.detail}`;
    this.#log(`${record.chain} ${short(record.vault)} ${what}`);
  }

  records(): WakeLogRecord[] {
    return [...this.#records];
  }
}
