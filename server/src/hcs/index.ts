/**
 * The HCS decision log (DES-820): settings from the environment, the writer for the council and scorer, and the
 * Mirror Node reader the scorecard reads from.
 */
import { HcsLog } from "./log.ts";
import { type LoggedEntry, MirrorReadError, MirrorTopicReader } from "./mirror.ts";
import { SdkTopicSubmitter, testnetClient } from "./sdk.ts";

export { COMPRESSED, decodeFromTopic, encodeForTopic } from "./codec.ts";
export { HcsLog, type Submitted, type TopicSubmitter } from "./log.ts";
export { MemoryTopic } from "./memory.ts";
export {
  type LoggedEntry,
  lastMeetingOn,
  MirrorReadError,
  MirrorTopicReader,
  PENDING_WINDOW,
  type ServedDecision,
  type ServedVaultLog,
  servedVaultLog,
  type TopicReaderStatus,
  type VaultLog,
} from "./mirror.ts";
export { createTopic, SdkTopicSubmitter, testnetClient } from "./sdk.ts";

export const DEFAULT_MIRROR_NODE_URL = "https://testnet.mirrornode.hedera.com";
const ACCOUNT_ID = /^0\.0\.\d+$/;

export interface HcsSettings {
  topicId: string;
  mirrorUrl: string;
  /** Our account: pays for the log and is the only payer the reader trusts. */
  accountId: string;
  /** Seconds between Mirror Node reads. */
  pollSeconds: number;
}

/**
 * null when HEDERA_TOPIC_ID is unset: the log is off. Throws on a malformed value, a missing HEDERA_ACCOUNT_ID (the
 * reader would otherwise trust any payer) or a Mirror Node of another network (writes always go to testnet).
 */
export function loadHcsSettings(env: NodeJS.ProcessEnv = process.env): HcsSettings | null {
  const topicId = env.HEDERA_TOPIC_ID?.trim();
  if (!topicId) return null;
  if (!ACCOUNT_ID.test(topicId)) throw new Error(`HEDERA_TOPIC_ID must look like 0.0.123, got "${topicId}"`);
  const accountId = env.HEDERA_ACCOUNT_ID?.trim();
  if (!accountId) throw new Error("HEDERA_ACCOUNT_ID is not set (the only payer the reader trusts)");
  if (!ACCOUNT_ID.test(accountId)) throw new Error(`HEDERA_ACCOUNT_ID must look like 0.0.123, got "${accountId}"`);
  const pollSeconds = Number(env.HCS_POLL_SECONDS?.trim() || "10");
  if (!Number.isFinite(pollSeconds) || pollSeconds < 1) throw new Error("HCS_POLL_SECONDS must be a number >= 1");
  const mirrorUrl = env.HEDERA_MIRROR_NODE_URL?.trim() || DEFAULT_MIRROR_NODE_URL;
  if (/mainnet|previewnet/i.test(mirrorUrl)) {
    throw new Error(`HEDERA_MIRROR_NODE_URL must be a testnet Mirror Node (the log is written to testnet)`);
  }
  return { topicId, mirrorUrl, accountId, pollSeconds };
}

/** Like `loadHcsSettings`, but a bad setting turns the log off with a reason instead of stopping the server. */
export function loadHcsSettingsOrOff(
  env: NodeJS.ProcessEnv = process.env,
): { settings: HcsSettings } | { settings: null; reason: string } {
  try {
    const settings = loadHcsSettings(env);
    return settings ? { settings } : { settings: null, reason: "HEDERA_TOPIC_ID is not set" };
  } catch (error) {
    return { settings: null, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The writer, for the council's `logDecision` and the scorer's `logTierChange`. Needs HEDERA_ACCOUNT_ID and the
 * account's ECDSA key in HEDERA_OPERATOR_KEY (scripts run through `scripts/with-key.mjs` get it as
 * DEPLOYER_PRIVATE_KEY instead).
 */
export function hcsLogFromEnv(settings: HcsSettings, env: NodeJS.ProcessEnv = process.env): HcsLog {
  const privateKey = env.HEDERA_OPERATOR_KEY?.trim() || env.DEPLOYER_PRIVATE_KEY?.trim();
  if (!privateKey) throw new Error("HEDERA_OPERATOR_KEY is not set");
  const client = testnetClient({ accountId: settings.accountId, privateKey });
  return new HcsLog({
    topicId: settings.topicId,
    submitter: new SdkTopicSubmitter(client),
    close: () => client.close(),
  });
}

export function topicReader(settings: HcsSettings, fetchFn?: typeof fetch): MirrorTopicReader {
  return new MirrorTopicReader({
    mirrorUrl: settings.mirrorUrl,
    topicId: settings.topicId,
    payer: settings.accountId,
    ...(fetchFn ? { fetch: fetchFn } : {}),
  });
}

/** Reads the topic on a timer so the scorecard data stays current. */
export class TopicFollower {
  readonly reader: MirrorTopicReader;
  readonly #pollMs: number;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;
  #lastError: string | null = null;
  /** Bumped by stop(), so a poll still in flight from an earlier start() does not schedule another loop. */
  #generation = 0;

  constructor(reader: MirrorTopicReader, pollSeconds: number) {
    this.reader = reader;
    this.#pollMs = pollSeconds * 1000;
  }

  start(): void {
    if (this.#timer) return;
    const generation = this.#generation;
    const report = (entries: readonly LoggedEntry[]) => {
      for (const e of entries)
        console.log(`[hcs] read ${e.entry.kind} ${e.entry.id} (${e.sequenceNumbers.length} chunk(s))`);
    };
    const tick = () => {
      const previous = this.#running ?? Promise.resolve();
      this.#running = previous.then(() =>
        this.reader.poll().then(
          (entries) => {
            this.#lastError = null;
            report(entries);
          },
          (error: unknown) => {
            if (error instanceof MirrorReadError) report(error.entries);
            this.#lastError = error instanceof Error ? (error.message.split("\n")[0] ?? "read failed") : "read failed";
          },
        ),
      );
      void this.#running.finally(() => {
        if (this.#timer && generation === this.#generation) this.#timer = setTimeout(tick, this.#pollMs);
      });
    };
    this.#timer = setTimeout(tick, 0);
  }

  async stop(): Promise<void> {
    this.#generation++;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  status() {
    return { ...this.reader.status(), lastError: this.#lastError };
  }
}
