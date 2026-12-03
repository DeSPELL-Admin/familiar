/**
 * The HCS decision log (DES-820): settings from the environment, the writer for the council and scorer, and the
 * Mirror Node reader the scorecard reads from.
 */
import { HcsLog } from "./log.ts";
import { MirrorTopicReader } from "./mirror.ts";
import { SdkTopicSubmitter, testnetClient } from "./sdk.ts";

export { HcsLog, type Submitted, type TopicSubmitter } from "./log.ts";
export { MemoryTopic } from "./memory.ts";
export { type LoggedEntry, MirrorTopicReader, type TopicReaderStatus, type VaultLog } from "./mirror.ts";
export { createTopic, SdkTopicSubmitter, testnetClient } from "./sdk.ts";

export const DEFAULT_MIRROR_NODE_URL = "https://testnet.mirrornode.hedera.com";
const ACCOUNT_ID = /^0\.0\.\d+$/;

export interface HcsSettings {
  topicId: string;
  mirrorUrl: string;
  /** Our account: pays for the log and is the only payer the reader trusts. */
  accountId: string | null;
  /** Seconds between Mirror Node reads. */
  pollSeconds: number;
}

/** null when HEDERA_TOPIC_ID is unset: the log is off. Throws on a malformed value. */
export function loadHcsSettings(env: NodeJS.ProcessEnv = process.env): HcsSettings | null {
  const topicId = env.HEDERA_TOPIC_ID?.trim();
  if (!topicId) return null;
  if (!ACCOUNT_ID.test(topicId)) throw new Error(`HEDERA_TOPIC_ID must look like 0.0.123, got "${topicId}"`);
  const accountId = env.HEDERA_ACCOUNT_ID?.trim() || null;
  if (accountId && !ACCOUNT_ID.test(accountId)) {
    throw new Error(`HEDERA_ACCOUNT_ID must look like 0.0.123, got "${accountId}"`);
  }
  const pollSeconds = Number(env.HCS_POLL_SECONDS?.trim() || "10");
  if (!Number.isFinite(pollSeconds) || pollSeconds < 1) throw new Error("HCS_POLL_SECONDS must be a number >= 1");
  return {
    topicId,
    mirrorUrl: env.HEDERA_MIRROR_NODE_URL?.trim() || DEFAULT_MIRROR_NODE_URL,
    accountId,
    pollSeconds,
  };
}

/**
 * The writer, for the council's `logDecision` and the scorer's `logTierChange`. Needs HEDERA_ACCOUNT_ID and the
 * account's ECDSA key in HEDERA_OPERATOR_KEY (scripts run through `scripts/with-key.mjs` get it as
 * DEPLOYER_PRIVATE_KEY instead).
 */
export function hcsLogFromEnv(settings: HcsSettings, env: NodeJS.ProcessEnv = process.env): HcsLog {
  const privateKey = env.HEDERA_OPERATOR_KEY?.trim() || env.DEPLOYER_PRIVATE_KEY?.trim();
  if (!settings.accountId) throw new Error("HEDERA_ACCOUNT_ID is not set");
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

  constructor(reader: MirrorTopicReader, pollSeconds: number) {
    this.reader = reader;
    this.#pollMs = pollSeconds * 1000;
  }

  start(): void {
    if (this.#timer) return;
    const tick = () => {
      this.#running = this.reader.poll().then(
        (entries) => {
          this.#lastError = null;
          for (const e of entries)
            console.log(`[hcs] read ${e.entry.kind} ${e.entry.id} (${e.sequenceNumbers.length} chunk(s))`);
        },
        (error: unknown) => {
          this.#lastError = error instanceof Error ? (error.message.split("\n")[0] ?? "read failed") : "read failed";
        },
      );
      void this.#running.finally(() => {
        if (this.#timer) this.#timer = setTimeout(tick, this.#pollMs);
      });
    };
    this.#timer = setTimeout(tick, 0);
  }

  async stop(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  status() {
    return { ...this.reader.status(), lastError: this.#lastError };
  }
}
