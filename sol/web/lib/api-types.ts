/**
 * The part of the agent API's types (`@familiar/sol-agent/types`, sol/agent/src/types.ts) that the setup screens use,
 * copied field for field. Replace with an import of that package once sol/agent is merged into this branch.
 */

export type Job = "lp" | "rebalance" | "hedge" | "lst";

export type Tier = 0 | 1 | 2 | 3;

/** Devnet: really executed on devnet. Mainnet data: computed from CoinGecko mainnet data. Paper: computed only. */
export type Source = "devnet" | "mainnet-data" | "paper";

/**
 * Who supplied a number: CoinGecko (mainnet data), a Solana RPC read, or the in-memory demo while the data layer and
 * the program client are not wired in. The web shows "demo" numbers with a demo tag, never as mainnet.
 */
export type Provider = "coingecko" | "solana" | "demo";

/** Where and when a value came from: what the "Mainnet data" tag and the "CoinGecko ref · 12s ago" chip show. */
export interface Stamp {
  provider: Provider;
  /** ISO time of the response this value came from (a cached value keeps its first fetch time). */
  fetchedAt: string;
}

export interface MemoRef {
  /** Sequence number in this agent's Memo log (#214). */
  seq: number;
  /** Transaction signature, or null when the memo is kept off-chain (no RPC configured). */
  signature: string | null;
  explorer: string | null;
  /** SHA-256 (hex, first 16 bytes) of the full record the memo stands for; the API serves the record. */
  hash: string;
  at: string;
}

export interface VaultSummary {
  id: string;
  name: string;
  valueUsd: number;
  tiers: Record<Job, Tier>;
  pendingSignatures: number;
  lastMeetingAt: string | null;
}
