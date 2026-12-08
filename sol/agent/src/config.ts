/**
 * Settings from the environment. Keys are only read here and handed to the part that uses them; nothing logs them.
 *
 *   AGENT_HOST, AGENT_PORT          HTTP API (default 127.0.0.1:3431)
 *   AGENT_ADMIN_TOKEN               turns on the POST routes (run a meeting, answer a signature request)
 *   COUNCIL_MODEL                   claude (needs ANTHROPIC_API_KEY) or scripted (fixed answers, no model calls; default)
 *   SOLANA_RPC_URL, SOLANA_WS_URL   RPC for the Memo log (WS defaults to the next port of the RPC URL)
 *   SOLANA_CLUSTER                  devnet (default) or localnet: which Explorer links to write
 *   SOLANA_EXPLORER_RPC_URL         localnet only: the public RPC the Explorer links point at (default: the RPC URL
 *                                   without its user, password, query and fragment, so an API key never lands in a link)
 *   AGENT_SOLANA_PRIVATE_KEY        the agent key, base58 64 bytes: fee payer only, the program never lets it withdraw
 */
import type { Cluster } from "./memo.ts";
import { wsUrlFor } from "./solana.ts";

export interface AgentConfig {
  host: string;
  port: number;
  adminToken: string | null;
  model: "claude" | "scripted";
  solana: { http: string; ws: string; cluster: Cluster; secret: string } | null;
  /** Why the Memo log is off-chain, when it is. */
  memoOff: string | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const port = Number(env.AGENT_PORT ?? 3431);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("AGENT_PORT must be a port number");
  const rawModel = env.COUNCIL_MODEL?.trim().toLowerCase() || "scripted";
  if (rawModel !== "claude" && rawModel !== "scripted") throw new Error("COUNCIL_MODEL must be claude or scripted");
  if (rawModel === "claude" && !env.ANTHROPIC_API_KEY?.trim())
    throw new Error("COUNCIL_MODEL=claude needs ANTHROPIC_API_KEY");
  const rpc = env.SOLANA_RPC_URL?.trim();
  const secret = env.AGENT_SOLANA_PRIVATE_KEY?.trim();
  const clusterName = env.SOLANA_CLUSTER?.trim() || "devnet";
  if (clusterName === "mainnet-beta" || clusterName === "mainnet") throw new Error("the agent never runs on mainnet");
  if (clusterName !== "devnet" && clusterName !== "localnet")
    throw new Error("SOLANA_CLUSTER must be devnet or localnet");
  let solana: AgentConfig["solana"] = null;
  let memoOff: string | null = null;
  if (rpc && secret) {
    const cluster: Cluster =
      clusterName === "devnet" ? "devnet" : { custom: publicUrl(env.SOLANA_EXPLORER_RPC_URL?.trim() || rpc) };
    solana = { http: rpc, ws: env.SOLANA_WS_URL?.trim() || wsUrlFor(rpc), cluster, secret };
  } else {
    memoOff = !rpc ? "SOLANA_RPC_URL is not set" : "AGENT_SOLANA_PRIVATE_KEY is not set";
  }
  return {
    host: env.AGENT_HOST?.trim() || "127.0.0.1",
    port,
    adminToken: env.AGENT_ADMIN_TOKEN?.trim() || null,
    model: rawModel,
    solana,
    memoOff,
  };
}

/** The URL without user, password, query or fragment: what may be printed or put in a link. */
export function publicUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "(invalid URL)";
  }
}

/** Only the scheme and host, for logs (a provider's API key often sits in the path). */
export function hostOf(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "(invalid URL)";
  }
}
