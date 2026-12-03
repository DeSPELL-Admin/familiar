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
  readonly #byKey = new Map<string, FeedbackReceipt>();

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
    return receipt;
  }
}
