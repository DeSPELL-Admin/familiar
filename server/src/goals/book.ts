/**
 * The owners' goals (DES-932, `@familiar/shared` goal.ts): what each vault's owner set, where the vault stands against
 * it, and setting a new one.
 *
 * The server keeps no store of its own. A goal goes to the HCS topic first (`goal` entry) and only then counts; after a
 * restart each vault's last goal comes back from the topic as the Mirror Node serves it (`GoalTopic`). Until the topic
 * has been read to its end the book does not know whether a vault has a goal, so it refuses to set one: it cannot tell
 * a tightening from a loosening, nor keep the first goal's baseline.
 *
 * Where a vault stands (`GoalStatus`) is measured from the vault's tokens now (its position at the pool price plus what
 * it holds outside it) against the baseline's tokens at the same price. Fees not yet collected into the vault are not
 * counted, so the vault reads a little further behind holding than it is.
 */
import {
  type ChainKey,
  type GoalRecord,
  type GoalRules,
  type GoalStatus,
  goalLoosens,
  goalRules,
  goalState,
  type Hex,
  sameGoal,
  type VaultGoal,
} from "@familiar/shared";

/** A vault's tokens at one pool snapshot, in token units (not raw). */
export interface GoalReading {
  amount0: number;
  amount1: number;
  decimals0: number;
  decimals1: number;
  symbol0: string;
  symbol1: string;
  /** Pool price, token1 per token0. */
  price: number;
  snapshotHash: Hex;
}

export interface GoalReader {
  read(chain: ChainKey, vault: Hex): Promise<GoalReading>;
}

/** The HCS topic as read back from the Mirror Node (`MirrorTopicReader`). */
export interface GoalTopic {
  readonly caughtUp: boolean;
  lastGoal(chain: ChainKey, vault: string): GoalRecord | null;
}

export interface GoalLog {
  logGoal(record: GoalRecord): Promise<{ ref: string }>;
}

/** A goal the book would not set, with the HTTP status and body the route answers. */
export class GoalRefused extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;

  constructor(status: number, message: string, more: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.body = { error: message, ...more };
  }
}

export interface GoalBookOptions {
  /** null when HCS reading is off: the book knows only the goals set since it started. */
  topic: GoalTopic | null;
  /** null when HCS writing is off: a goal is kept in memory only, and says so in the log. */
  log: GoalLog | null;
  reader: GoalReader;
  now?: () => number;
  logLine?: (line: string) => void;
}

export interface GoalSet {
  record: GoalRecord;
  rules: GoalRules;
  /** Where the goal went on the topic (`<topic>@<sequence>`), or null when it was not written (HCS off, unchanged). */
  hcs: string | null;
  /** The owner sent the goal the vault already has: nothing was written. */
  unchanged: boolean;
}

const key = (chain: ChainKey, vault: string) => `${chain}:${vault.toLowerCase()}`;

/** Raw integer amount for a token amount (floor), as the baseline keeps it. */
export function toRaw(amount: number, decimals: number): string {
  if (!(amount > 0)) return "0";
  return BigInt(Math.floor(amount * 10 ** decimals)).toString();
}

function fromRaw(raw: string, decimals: number): number {
  return Number(BigInt(raw)) / 10 ** decimals;
}

/** Where the vault stands against its goal now. Null when the baseline is worth nothing at today's price. */
export function measureGoal(record: GoalRecord, now: GoalReading, at: string): GoalStatus | null {
  const b0 = fromRaw(record.baseline.amount0, now.decimals0);
  const b1 = fromRaw(record.baseline.amount1, now.decimals1);
  const p = now.price;
  const hold = b0 * p + b1;
  if (!(hold > 0) || !(p > 0)) return null;
  const value = now.amount0 * p + now.amount1;
  const vsHold = value / hold - 1;
  const used = Math.max(0, -vsHold) / record.goal.lossLimit;
  let endToken: GoalStatus["endToken"] = null;
  const p0 = record.baseline.price;
  if (record.goal.endToken !== "any" && p0 > 0) {
    const inToken0 = record.goal.endToken === "token0";
    const from = inToken0 ? b0 + b1 / p0 : b0 * p0 + b1;
    const to = inToken0 ? now.amount0 + now.amount1 / p : value;
    endToken =
      from > 0
        ? {
            token: record.goal.endToken,
            symbol: inToken0 ? now.symbol0 : now.symbol1,
            from,
            to,
            change: to / from - 1,
          }
        : null;
  }
  return { vsHold, used, state: goalState(used), endToken, snapshotHash: now.snapshotHash, at };
}

export class GoalBook {
  readonly #o: GoalBookOptions;
  readonly #now: () => number;
  readonly #logLine: (line: string) => void;
  /** Goals set since this process started. The topic has them too, once it is read past them. */
  readonly #set = new Map<string, GoalRecord>();
  readonly #status = new Map<string, GoalStatus>();
  /** The goal (its `at`) each kept status was measured against. */
  readonly #measuredFor = new Map<string, string>();
  /** One set at a time per vault, so two quick changes are checked one against the other. */
  readonly #lanes = new Map<string, Promise<unknown>>();

  constructor(options: GoalBookOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#logLine = options.logLine ?? ((line) => console.log(line));
  }

  /** False while the topic is still being read: the book does not know every vault's goal yet. */
  get ready(): boolean {
    return this.#o.topic === null || this.#o.topic.caughtUp;
  }

  /** The vault's goal now: the newer of the one set here and the last one on the topic. */
  current(chain: ChainKey, vault: Hex): GoalRecord | null {
    const mine = this.#set.get(key(chain, vault)) ?? null;
    const topic = this.#o.topic?.caughtUp ? this.#o.topic.lastGoal(chain, vault) : null;
    if (!mine) return topic;
    if (!topic) return mine;
    return topic.at > mine.at ? topic : mine;
  }

  rules(chain: ChainKey, vault: Hex): GoalRules {
    return goalRules(this.current(chain, vault)?.goal ?? null);
  }

  /** Where the vault stood at the last `refresh`, or null (no goal, or not measured yet). */
  status(chain: ChainKey, vault: Hex): GoalStatus | null {
    const record = this.current(chain, vault);
    const status = this.#status.get(key(chain, vault)) ?? null;
    // A status measured against an older goal would use the old limit.
    return record && status && this.#measuredFor.get(key(chain, vault)) === record.at ? status : null;
  }

  /** Measures where the vault stands now and keeps it for `status`. Null without a goal. */
  async refresh(chain: ChainKey, vault: Hex): Promise<GoalStatus | null> {
    const record = this.current(chain, vault);
    if (!record) return null;
    const reading = await this.#o.reader.read(chain, vault);
    const status = measureGoal(record, reading, new Date(this.#now()).toISOString());
    const k = key(chain, vault);
    if (status) {
      this.#status.set(k, status);
      this.#measuredFor.set(k, record.at);
    } else {
      this.#status.delete(k);
      this.#measuredFor.delete(k);
    }
    return status;
  }

  /** Measures every vault in `vaults` that has a goal. A vault whose read fails keeps its last status. */
  async refreshAll(vaults: readonly { chain: ChainKey; vault: Hex }[]): Promise<void> {
    for (const { chain, vault } of vaults) {
      if (!this.current(chain, vault)) continue;
      try {
        await this.refresh(chain, vault);
      } catch (error) {
        const why = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
        this.#logLine(`[goal] ${chain} ${vault}: not measured: ${why.slice(0, 200)}`);
      }
    }
  }

  /**
   * Sets the vault's goal: refused when it loosens the current one (409), when the vault holds nothing to measure
   * against (409), while the topic is still being read (503) or when the topic write fails (502). The first goal takes
   * the vault's tokens now as the baseline; a later one keeps it.
   */
  set(chain: ChainKey, vault: Hex, goal: VaultGoal): Promise<GoalSet> {
    const k = key(chain, vault);
    const run = (this.#lanes.get(k) ?? Promise.resolve()).then(() => this.#setNow(chain, vault, goal));
    const lane = run.catch(() => undefined);
    this.#lanes.set(k, lane);
    void lane.then(() => {
      if (this.#lanes.get(k) === lane) this.#lanes.delete(k);
    });
    return run;
  }

  async #setNow(chain: ChainKey, vault: Hex, goal: VaultGoal): Promise<GoalSet> {
    if (!this.ready) throw new GoalRefused(503, "the goal log is still being read; try again in a minute");
    const previous = this.current(chain, vault);
    const loosens = goalLoosens(previous?.goal ?? null, goal);
    if (loosens.length > 0) {
      throw new GoalRefused(409, "a goal can only be tightened for now", { reason: "loosens", fields: loosens });
    }
    if (previous && sameGoal(previous.goal, goal)) {
      return { record: previous, rules: goalRules(goal), hcs: null, unchanged: true };
    }
    let baseline = previous?.baseline;
    let reading: GoalReading | null = null;
    if (!baseline) {
      reading = await this.#o.reader.read(chain, vault);
      if (!(reading.amount0 * reading.price + reading.amount1 > 0)) {
        throw new GoalRefused(409, "the vault holds nothing yet; set a goal after the deposit", { reason: "empty" });
      }
      baseline = {
        amount0: toRaw(reading.amount0, reading.decimals0),
        amount1: toRaw(reading.amount1, reading.decimals1),
        price: reading.price,
        at: new Date(this.#now()).toISOString(),
      };
    }
    const at = new Date(Math.max(this.#now(), previous ? Date.parse(previous.at) + 1 : 0)).toISOString();
    const record: GoalRecord = { chain, vault, goal, previous: previous?.goal ?? null, baseline, at };
    let hcs: string | null = null;
    if (this.#o.log) {
      try {
        hcs = (await this.#o.log.logGoal(record)).ref;
      } catch (error) {
        const why = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
        throw new GoalRefused(502, `the goal was not written to the HCS log, so it is not set: ${why.slice(0, 200)}`);
      }
    } else {
      this.#logLine(`[goal] ${chain} ${vault}: HCS writing is off, so this goal lasts until the server restarts`);
    }
    this.#set.set(key(chain, vault), record);
    this.#logLine(
      `[goal] ${chain} ${vault}: loss limit ${goal.lossLimit}, ${goal.pace}, end token ${goal.endToken}${hcs ? `, ${hcs}` : ""}`,
    );
    // The status card shows the new limit at once; a failed read leaves it to the next refresh.
    if (reading) {
      const status = measureGoal(record, reading, record.at);
      if (status) {
        this.#status.set(key(chain, vault), status);
        this.#measuredFor.set(key(chain, vault), record.at);
      }
    } else {
      await this.refresh(chain, vault).catch(() => null);
    }
    return { record, rules: goalRules(goal), hcs, unchanged: false };
  }
}
