/**
 * The once-a-minute wake loop: for every watched vault, read it from its contract, take its pool's fresh snapshot, run
 * the wake check and queue a meeting when it says so. Every decision (wake, ignored or deferred signal, rule-only hold)
 * goes to the wake log, which GET /collector serves and the server log prints.
 */
import {
  type ChainKey,
  clampWakeOn,
  type Hex,
  isTier,
  type PoolSnapshot,
  presetById,
  type WakeReason,
} from "@familiar/shared";
import type { Address } from "viem";
import { councilPaused, type ReadClient, readVault, type VaultView } from "./chain.ts";
import type { ChainCollector } from "./collector.ts";
import type { MeetingJob, MeetingQueue } from "./queue.ts";
import {
  checkWake,
  type ExtraSignal,
  type LastMeeting,
  newVaultMemory,
  restoredMemory,
  type VaultMemory,
  type WakeLogEntry,
} from "./wake.ts";

export type WakeLogRecord = WakeLogEntry & {
  at: string;
  chain: ChainKey;
  vault: Address;
  /** Snapshot the check used. */
  snapshotHash?: Hex;
  /** Where the job stands in the queue after this entry (wake entries only). */
  queued?: "queued" | "merged" | "next";
};

/**
 * Reports extra wake signals (outside, goal) for one vault at each check, on or off. A source that throws (or rejects)
 * drops only its own signals for that check; the check goes on with the rest.
 */
export type SignalSource = (
  chain: ChainKey,
  vault: VaultView,
  snapshot: PoolSnapshot,
) => readonly ExtraSignal[] | Promise<readonly ExtraSignal[]>;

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
  /**
   * Least ms from a vault's last meeting to an automatic wake: one for every vault, or asked per vault at each check
   * (the owner's calm goal makes it an hour, DES-932). Default `MEETING_GAP_MS` (30 minutes).
   */
  meetingGapMs?: number | ((chain: ChainKey, vault: Address) => number);
  /**
   * The vault's last meeting on the decision log (HCS), asked when the loop first checks a vault, so a restart does
   * not reset the meeting gap: null when it has none, undefined while the log is not read yet. Until then the vault
   * is not checked, for at most `logWaitMs`. Without this option every vault starts with no last meeting.
   */
  lastMeeting?: (chain: ChainKey, vault: Address) => LastMeeting | null | undefined;
  /** How long a vault waits for the decision log before its first check goes ahead without it. Default 5 minutes. */
  logWaitMs?: number;
  /** Sources of extra wake signals (DES-933: outside the pool; the owner's goal). */
  signals?: readonly SignalSource[];
}

const short = (vault: string) => `${vault.slice(0, 6)}…${vault.slice(-4)}`;

/** Default `logWaitMs`. */
export const LOG_WAIT_MS = 5 * 60_000;

export class WakeLoop {
  readonly #o: WakeLoopOptions;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #memory = new Map<string, VaultMemory>();
  readonly #records: WakeLogRecord[] = [];
  readonly #read: (client: ReadClient, vault: Address) => Promise<VaultView>;
  /** When the loop began, for `logWaitMs`. */
  readonly #since: number;
  /** Vaults already logged as waiting for the decision log. */
  readonly #waiting = new Set<string>();
  /** Vaults whose council the owner paused (agent 0), logged once each time it pauses. */
  readonly #paused = new Set<string>();
  /** Signal sources failing for a vault, logged once until they report again. */
  readonly #sourceFailed = new Set<string>();

  constructor(options: WakeLoopOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((message) => console.log(`[wake] ${message}`));
    this.#read = options.readVault ?? readVault;
    this.#since = this.#now();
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
    const key = `${collector.chain}:${vault.toLowerCase()}`;
    // Paused by the owner: no check until an agent is set again; the memory waits, so a signal on then is new.
    if (councilPaused(view)) {
      if (!this.#paused.has(key)) {
        this.#paused.add(key);
        this.#log(`${collector.chain} ${short(vault)}: council paused (no agent on the vault), no wake until resumed`);
      }
      return;
    }
    if (this.#paused.delete(key)) this.#log(`${collector.chain} ${short(vault)}: council resumed`);
    const snapshot = snapshots.get(view.poolId);
    if (snapshot === undefined) return; // vault on a pool outside the allow-list
    if (snapshot === null) return; // no snapshot yet (the collector status says why)
    const now = this.#now();
    let memory = this.#memory.get(key);
    if (!memory) {
      const last = this.#o.lastMeeting ? this.#o.lastMeeting(collector.chain, vault) : null;
      if (last === undefined) {
        const waitMs = this.#o.logWaitMs ?? LOG_WAIT_MS;
        if (now - this.#since < waitMs) {
          if (!this.#waiting.has(key)) {
            this.#waiting.add(key);
            this.#log(`${collector.chain} ${short(vault)}: waiting for the decision log before the first check`);
          }
          return;
        }
        this.#log(
          `${collector.chain} ${short(vault)}: decision log not read after ${waitMs / 60_000} min, checking without the last meeting`,
        );
      }
      // Null: the log was read and has no meeting of the vault, so it is new and meets once.
      memory = last
        ? restoredMemory(now, last)
        : newVaultMemory(now, last === null && this.#o.lastMeeting !== undefined);
      this.#memory.set(key, memory);
    }
    const preset = presetById(isTier(view.tierCeiling) ? view.tierCeiling : 0);
    const extra = await this.#extraSignals(collector.chain, view, snapshot);
    const result = checkWake({
      now,
      vault: view,
      snapshot,
      preset,
      memory,
      extra,
      ...this.#gapMs(collector.chain, vault),
    });
    for (const entry of result.entries) {
      const record: WakeLogRecord = {
        ...entry,
        at: new Date(now).toISOString(),
        chain: collector.chain,
        vault,
        snapshotHash: snapshot.hash,
      };
      if (entry.kind === "wake") {
        // Already lined up for these reasons and signals: they stay fresh until the meeting starts, so say it only once.
        // A signal id that turned on since joins the queued job, so the meeting records it.
        const pending = this.#o.queue.pending(collector.chain, vault);
        if (
          pending &&
          result.reasons.every((r) => pending.reasons.includes(r)) &&
          (result.signals ?? []).every((id) => pending.signals?.includes(id))
        ) {
          continue;
        }
        record.queued = this.#o.queue.enqueue({
          chain: collector.chain,
          vault,
          poolId: view.poolId,
          reasons: result.reasons,
          ...(result.wakeOn !== undefined ? { wakeOn: result.wakeOn } : {}),
          ...(result.signals?.length ? { signals: result.signals } : {}),
        });
      }
      this.#remember(record);
    }
  }

  /** The vault's meeting gap for `checkWake`, or nothing for its default. */
  #gapMs(chain: ChainKey, vault: Address): { gapMs?: number } {
    const gap = this.#o.meetingGapMs;
    if (gap === undefined) return {};
    return { gapMs: typeof gap === "number" ? gap : gap(chain, vault) };
  }

  /** Every source's signals for the vault; a failing source is logged once per failure streak and left out. */
  async #extraSignals(chain: ChainKey, view: VaultView, snapshot: PoolSnapshot): Promise<ExtraSignal[]> {
    const out: ExtraSignal[] = [];
    for (const [i, source] of (this.#o.signals ?? []).entries()) {
      const key = `${i}:${chain}:${view.vault.toLowerCase()}`;
      try {
        out.push(...(await source(chain, view, snapshot)));
        this.#sourceFailed.delete(key);
      } catch (error) {
        if (this.#sourceFailed.has(key)) continue;
        this.#sourceFailed.add(key);
        this.#log(
          `${chain} ${short(view.vault)}: signal source ${i + 1} failed, its signals left out: ${(error as Error).message.split("\n")[0]}`,
        );
      }
    }
    return out;
  }

  /**
   * Call when any meeting of the vault starts: a queued one (the queue's run) or the owner's chat (`ChatTurns`). From
   * then on the signals that are on count as handled, and the meeting gap for automatic wakes runs from now.
   *
   * Returns what to call if the meeting fails: it stops being the last meeting (the one before is again, and the gap
   * runs from it), and the signals it handled wake again from `FAILED_RETRY_MS` after the failure. A meeting that
   * started after it keeps its place.
   */
  meetingStarted(job: Pick<MeetingJob, "chain" | "vault">): () => void {
    const key = `${job.chain}:${job.vault.toLowerCase()}`;
    const now = this.#now();
    const memory = this.#memory.get(key) ?? newVaultMemory(now);
    this.#memory.set(key, memory);
    const before = memory.lastMeeting;
    const handledBefore = memory.handledAtFirstCheck;
    const started = { at: now };
    memory.lastMeeting = started;
    delete memory.failedAt;
    memory.quietFrom = now;
    // Not checked yet (just restarted): the meeting read the pool, so what is on at the first check is handled.
    if (memory.range === undefined) memory.handledAtFirstCheck = "all";
    return () => {
      if (memory.lastMeeting !== started) return;
      memory.lastMeeting = before;
      memory.failedAt = this.#now();
      memory.deferredLogged.clear();
      if (memory.range === undefined) {
        if (handledBefore === undefined) delete memory.handledAtFirstCheck;
        else memory.handledAtFirstCheck = handledBefore;
      }
    };
  }

  /** Adds a wake that did not come from the check (chat, signature result) to the same queue and log. */
  wakeFor(chain: ChainKey, vault: Address, poolId: Hex, reason: WakeReason, detail: string, wakeOn?: string): void {
    const queued = this.#o.queue.enqueue({
      chain,
      vault,
      poolId,
      reasons: [reason],
      ...(wakeOn !== undefined ? { wakeOn: clampWakeOn(wakeOn) } : {}),
    });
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
          : record.kind === "deferred"
            ? `deferred ${record.signal}: ${record.detail}`
            : `rule hold: ${record.detail}`;
    this.#log(`${record.chain} ${short(record.vault)} ${what}`);
  }

  records(): WakeLogRecord[] {
    return [...this.#records];
  }
}
