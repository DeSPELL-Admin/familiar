import { fileURLToPath } from "node:url";
import { WhirlpoolDeployment } from "@orca-so/whirlpools-client";
import { type Address, address } from "@solana/kit";

/** Where the scripts run. The same code runs on both; only the RPC and where the records live change. */
export type ClusterName = "localnet" | "devnet";

export interface Cluster {
  name: ClusterName;
  rpcUrl: string;
  wsUrl: string;
}

/** The Orca Whirlpool program. Same address on mainnet and devnet; the local validator clones it from devnet. */
export const WHIRLPOOL_PROGRAM: Address = address("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
/**
 * Orca's devnet deployment (mainnet program, devnet WhirlpoolsConfig). The local validator clones the config and
 * its fee tier, so both clusters use the same deployment.
 */
export const ORCA_DEVNET: WhirlpoolDeployment = WhirlpoolDeployment.devnet;
/** Wrapped SOL. The pool's token A (SOL sorts before our test USDC mint, as on mainnet). */
export const NATIVE_MINT: Address = address("So11111111111111111111111111111111111111112");

/** This package's folder (sol/devnet). */
export const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
/** The local validator's ledger. Local records and the throwaway local key live here, so a reset wipes them too. */
export const LOCAL_LEDGER_DIR = fileURLToPath(new URL("../test-ledger/", import.meta.url));

export function parseClusterName(value: string | undefined): ClusterName {
  const name = value ?? "localnet";
  if (name !== "localnet" && name !== "devnet") throw new Error(`Unknown cluster "${name}": use localnet or devnet`);
  return name;
}

export function resolveCluster(name: ClusterName, env: NodeJS.ProcessEnv = process.env): Cluster {
  if (name === "localnet") {
    const port = Number(env.SOL_RPC_PORT ?? 8921);
    return { name, rpcUrl: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port + 1}` };
  }
  const rpcUrl = env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com";
  const wsUrl = env.SOLANA_DEVNET_WS_URL || rpcUrl.replace(/^http/, "ws");
  return { name, rpcUrl, wsUrl };
}

/** The URL's origin only: an RPC URL may carry an API key in its path, query or userinfo, so never log more. */
export function safeUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "(invalid URL)";
  }
}

/** Reads `--name value` flags. A flag given without a value reads as "true". */
export function readFlags(argv: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg?.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(arg.slice(2), next);
      i++;
    } else {
      flags.set(arg.slice(2), "true");
    }
  }
  return flags;
}
