/**
 * Where the scorer hands each agent's score to ERC-8004 reputation (DES-831 writes it on chain).
 *
 * The shape is DES-831's `ReputationWriter` (server/src/erc8004/reputation.ts on its branch), restated here until that
 * branch is on main; then the scorer takes the real writer and this file keeps only `MemoryReputation` for tests.
 * One agent identity (the owner's agent wallet) holds all three agents' results, told apart by `agent` (tag1); the
 * vault is tag2, the decision's HCS record is the evidence and its snapshot hash the feedback hash.
 */
import type { AgentName, ChainKey, Hex } from "@familiar/shared";

export interface ScoreFeedback {
  chain: ChainKey;
  /** The agent identity's id in the chain's Identity registry, base 10 (ids start at 0). */
  agentId: string;
  agent: AgentName;
  vault: Hex;
  /** Signed fixed-point score: value / 10^decimals. */
  value: string | bigint;
  decimals: number;
  /** The decision's HCS entry: topic and the sequence number of its first chunk. */
  record: { topicId: string; sequenceNumber: number };
  snapshotHash: Hex;
}

export interface FeedbackReceipt {
  txHash: Hex;
  feedbackIndex: string;
  link: string;
}

export interface ReputationWriter {
  /** Writes one score. The same score twice is one transaction. */
  give(score: ScoreFeedback): Promise<FeedbackReceipt>;
}

/** In-memory writer for tests and for running without DES-831: keeps what it was given, one entry per score. */
export class MemoryReputation implements ReputationWriter {
  readonly given: ScoreFeedback[] = [];
  readonly #byKey = new Map<string, FeedbackReceipt>();

  async give(score: ScoreFeedback): Promise<FeedbackReceipt> {
    const key = [score.chain, score.agentId, score.agent, score.vault.toLowerCase(), score.snapshotHash].join(":");
    const known = this.#byKey.get(key);
    if (known) return known;
    this.given.push(score);
    const receipt: FeedbackReceipt = {
      txHash: `0x${this.given.length.toString(16).padStart(64, "0")}`,
      feedbackIndex: String(this.given.length),
      link: `memory://reputation/${this.given.length}`,
    };
    this.#byKey.set(key, receipt);
    return receipt;
  }
}
