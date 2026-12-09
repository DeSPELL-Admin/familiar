/**
 * The state file (SOL_AGENT_STATE_DIR): the agent's records kept across a restart, so the vault page still shows its
 * meetings, signature requests and Track record after a deploy or a VM reboot.
 *
 * One JSON file, `state.json`, written whole after each meeting and each signature answer (and once a minute when
 * something else changed), through a temporary file and a rename, so a crash mid-write leaves the last good copy.
 *
 * On start it is read back and checked against the Memo log: each meeting and tier change carries the hash its Memo
 * transaction holds, and the hash is worked out again from the record read. A file that does not match (edited, from
 * an older format) or is from another cluster is not loaded: it is moved aside (`state.json.rejected-<time>`) and the
 * agent starts empty, so it never serves a history its Memos do not back. Only the Memo log's next number is kept
 * from it, so a new memo never repeats a number already on chain.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordHash } from "./memo.ts";
import type { MeetingRecord, TierChange } from "./types.ts";

export const STATE_FILE = "state.json";
export const STATE_VERSION = 1;

/** A part of the agent with state of its own: written as `dump()` returns it, given back to `restore()`. */
export interface StatePart {
  dump(): unknown;
  restore(saved: never): void;
  /**
   * What the part keeps from a file that is not loaded but was written for this chain and program (its records do
   * not check out, or its format is older): the owner's settings, which are no record and must not be lost with one.
   */
  keep?(saved: unknown): void;
}

export interface StateFileOptions {
  dir: string;
  /**
   * Which records these are: the chain ("devnet", or the localnet RPC) and the vault program (demo or chain). A file
   * from another one is not loaded.
   */
  cluster: string;
  /** `store` first: the others are checked against it. */
  parts: Record<string, StatePart>;
  now: () => string;
  log?: (line: string) => void;
}

export interface LoadResult {
  loaded: boolean;
  meetings: number;
  /** Why the file was not loaded, when it was there. */
  rejected: string | null;
}

interface SavedFile {
  version: number;
  cluster: string;
  savedAt: string;
  parts: Record<string, unknown>;
}

export class StateFile {
  readonly #o: StateFileOptions;
  readonly #path: string;
  /** Hash of the last body written, so an unchanged state is not written again. */
  #last: string | null = null;

  constructor(options: StateFileOptions) {
    this.#o = options;
    this.#path = join(options.dir, STATE_FILE);
  }

  get path(): string {
    return this.#path;
  }

  /**
   * Reads the file into the parts. Call once, before the agent meets or serves. A file that does not check out is
   * moved aside and the agent starts empty. One that checks out but a part cannot take (a hand edit, a missing field)
   * is moved aside too and this throws: some parts may already hold its records, so the process must start again,
   * and the next start finds no file.
   */
  load(): LoadResult {
    if (!existsSync(this.#path)) return { loaded: false, meetings: 0, rejected: null };
    let file: SavedFile;
    try {
      file = JSON.parse(readFileSync(this.#path, "utf8")) as SavedFile;
      if (file === null || typeof file !== "object" || file.parts === null || typeof file.parts !== "object") {
        throw new Error("not a state file");
      }
    } catch (error) {
      return this.#reject(`unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Rejected records are not served, but the Memo numbers they used stay used: the chain already has them.
    this.#keepMemoNumbers(file);
    // So are the owners' settings (the goals, DES-1000), for this chain and program.
    if (file.cluster === this.#o.cluster) {
      for (const [name, part] of Object.entries(this.#o.parts)) {
        try {
          part.keep?.(file.parts[name]);
        } catch {
          // Settings that cannot be read are no worse than no file.
        }
      }
    }
    if (file.version !== STATE_VERSION)
      return this.#reject(`format ${file.version}, this agent reads ${STATE_VERSION}`);
    if (file.cluster !== this.#o.cluster)
      return this.#reject(`records for ${file.cluster}, this agent is on ${this.#o.cluster}`);
    const store = file.parts.store as { meetings?: MeetingRecord[]; tierChanges?: TierChange[] } | undefined;
    if (!store || !Array.isArray(store.meetings) || !Array.isArray(store.tierChanges)) return this.#reject("no store");
    let wrong: string[];
    try {
      wrong = memoMismatches(store.meetings, store.tierChanges);
    } catch (error) {
      return this.#reject(`unreadable records: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (wrong.length > 0) return this.#reject(`does not match its Memo hashes: ${wrong.slice(0, 3).join(", ")}`);
    try {
      for (const [name, part] of Object.entries(this.#o.parts)) {
        if (name in file.parts) part.restore(file.parts[name] as never);
      }
    } catch (error) {
      const why = `a part could not take it: ${error instanceof Error ? error.message : String(error)}`;
      this.#reject(why);
      throw new Error(`state file ${why}; moved aside, start again to begin empty`);
    }
    this.#last = digest(JSON.stringify(file.parts));
    return { loaded: true, meetings: store.meetings.length, rejected: null };
  }

  /** Writes the parts when they changed since the last write. Returns whether it wrote. */
  save(): boolean {
    const parts: Record<string, unknown> = {};
    for (const [name, part] of Object.entries(this.#o.parts)) parts[name] = part.dump();
    const body = JSON.stringify(parts);
    const hash = digest(body);
    if (hash === this.#last) return false;
    mkdirSync(this.#o.dir, { recursive: true });
    const file = `{"version":${STATE_VERSION},"cluster":${JSON.stringify(this.#o.cluster)},"savedAt":${JSON.stringify(this.#o.now())},"parts":${body}}`;
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, file, { mode: 0o600 });
    renameSync(tmp, this.#path);
    this.#last = hash;
    return true;
  }

  /** Like save, but a failed write is logged and not thrown: the agent keeps serving from memory. */
  trySave(): void {
    try {
      this.save();
    } catch (error) {
      this.#o.log?.(`could not write ${this.#path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #keepMemoNumbers(file: SavedFile): void {
    const next = (file.parts?.memo as { nextSeq?: unknown } | undefined)?.nextSeq;
    if (typeof next === "number" && Number.isSafeInteger(next) && next > 0) {
      try {
        this.#o.parts.memo?.restore({ entries: [], nextSeq: next } as never);
      } catch {
        // A counter that cannot be read is no worse than no file.
      }
    }
  }

  #reject(why: string): LoadResult {
    const aside = `${this.#path}.rejected-${this.#o.now().replace(/[:.]/g, "-")}`;
    try {
      renameSync(this.#path, aside);
      this.#o.log?.(`not loading ${this.#path} (${why}); moved to ${aside}, starting empty`);
    } catch (error) {
      // Not moved: the next save overwrites it.
      this.#o.log?.(`not loading ${this.#path} (${why}); could not move it (${String(error)}), starting empty`);
    }
    return { loaded: false, meetings: 0, rejected: why };
  }
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Meetings and tier changes whose record no longer hashes to the hash in their Memo. Every kept meeting has a memo
 * (off-chain too), so one without is wrong as well.
 */
export function memoMismatches(meetings: MeetingRecord[], tierChanges: TierChange[]): string[] {
  const wrong: string[] = [];
  for (const m of meetings) {
    if (!m.memo || recordHash({ ...m, memo: undefined }) !== m.memo.hash) wrong.push(m.id);
  }
  for (const c of tierChanges) {
    if (c.memo && recordHash({ ...c, memo: undefined }) !== c.memo.hash) wrong.push(c.id);
  }
  return wrong;
}
