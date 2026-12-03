/**
 * The scorer (DES-828) and its connections to the rest of the server: the executor's records tell it what became of
 * each move, the collector's swap history is the price path, the HCS log takes its tier changes.
 */
import type { ChainKey, Hex } from "@familiar/shared";
import type { ExecutionRecord, SignatureRequestRecord } from "../executor/executor.ts";
import type { ExecutionLookup, IdentityLookup, MoveExecution } from "./scorer.ts";

export { type ScorerChainLink, TierMoved, ViemScorerChain } from "./chain.ts";
export { loadScorerSettings, type ScorerSettings } from "./config.ts";
export { DEMOTION_LOSS, ladderStep, PROMOTION_WINDOW, PROMOTION_WINS } from "./ladder.ts";
export { type FeedbackReceipt, MemoryReputation, type ReputationWriter, type ScoreFeedback } from "./reputation-port.ts";
export { handleScorerRoute, type ScorerView } from "./routes.ts";
export * from "./scorer.ts";

/** What the lookup needs from the executor (DES-826). */
export interface ExecutorRecords {
  executions(filter?: { chain?: ChainKey; vault?: Hex }): ExecutionRecord[];
  signatureRequests(filter?: { chain?: ChainKey; vault?: Hex }): SignatureRequestRecord[];
}

/**
 * What became of a decision's move, from the executor: the agent's own transaction, or (over the tier's limit) the
 * move the owner signed and the agent wallet sent.
 */
export function executorExecutions(executor: ExecutorRecords): ExecutionLookup {
  return {
    async move(chain, vault, meetingId): Promise<MoveExecution> {
      const own = executor.executions({ chain, vault }).find((r) => r.meetingId === meetingId);
      if (own?.status === "confirmed" && own.txHash) return { status: "confirmed", txHash: own.txHash };
      if (own && (own.status === "checking" || own.status === "sent")) return { status: "pending" };
      if (own?.status === "reverted") return { status: "failed", detail: `the move reverted (${own.txHash})` };
      const signed = executor
        .signatureRequests({ chain, vault })
        .find((r) => r.kind === "move" && r.meetingId === meetingId);
      if (signed?.status === "confirmed" && signed.txHash) return { status: "confirmed", txHash: signed.txHash };
      if (signed && (signed.status === "pending" || signed.status === "sent")) return { status: "pending" };
      if (signed) return { status: "failed", detail: `the owner's signature request ended ${signed.status}` };
      if (own?.status === "refused" && own.refusal !== "limit") {
        return { status: "failed", detail: `the executor refused the move: ${own.detail ?? own.refusal}` };
      }
      return { status: "pending" };
    },
  };
}

/** The owner's agent wallet's ERC-8004 agent id on the chain, as the executor knows it (null until registered). */
export function executorIdentity(
  executor: { agentStatus(owner: Hex): Promise<{ chains: ({ chain: ChainKey; agentId?: string | null } | object)[] }> },
  owner: (chain: ChainKey, vault: Hex) => Promise<Hex>,
): IdentityLookup {
  return async (chain, vault) => {
    const status = await executor.agentStatus(await owner(chain, vault));
    const entry = status.chains.find((c) => "chain" in c && c.chain === chain);
    return entry && "agentId" in entry ? (entry.agentId ?? null) : null;
  };
}
