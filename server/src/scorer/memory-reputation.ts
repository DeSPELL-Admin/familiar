/**
 * An in-memory stand-in for DES-831's `ReputationWriter` (server/src/erc8004/reputation.ts), for tests: it keeps what it
 * was given and, like the real writer, answers the same score twice with the same receipt.
 */
import type { Hex } from "@familiar/shared";
import type { FeedbackReceipt, ScoreFeedback } from "../erc8004/reputation.ts";
import type { ScoreWriter } from "./scorer.ts";

const SCORER: Hex = "0x000000000000000000000000000000000000dEaD";
const REGISTRY: Hex = "0x0000000000000000000000000000000000008004";

export class MemoryReputation implements ScoreWriter {
  readonly given: ScoreFeedback[] = [];
  /** Per entry of `given`: its receipt and when it was written (as a chain would keep them). */
  readonly receipts: FeedbackReceipt[] = [];
  readonly givenAt: number[] = [];
  readonly #byKey = new Map<string, FeedbackReceipt>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async give(score: ScoreFeedback): Promise<FeedbackReceipt> {
    const key = [score.chain, score.agentId, score.agent, score.vault.toLowerCase(), score.snapshotHash].join(":");
    const known = this.#byKey.get(key);
    if (known) return known;
    this.given.push(score);
    const n = this.given.length;
    const receipt: FeedbackReceipt = {
      chain: score.chain,
      agentId: score.agentId,
      agent: score.agent,
      vault: score.vault,
      scorer: SCORER,
      reputationRegistry: REGISTRY,
      feedbackIndex: String(n),
      feedbackUri: `memory://reputation/${n}`,
      feedbackHash: score.snapshotHash,
      txHash: `0x${n.toString(16).padStart(64, "0")}`,
      link: `memory://reputation/${n}`,
    };
    this.#byKey.set(key, receipt);
    this.receipts.push(receipt);
    this.givenAt.push(this.#now());
    return receipt;
  }
}
