/**
 * Reading the pool ratio (SOL per test JitoSOL) from the chain, in the shape of sol/agent's StakePool port.
 *
 *   const stake = createStakePoolReader();          // devnet record in deployments/stake-devnet.json
 *   const { data } = await stake.poolRatio();       // number, or null when there is no pool yet
 */
import { type Address, address, createSolanaRpc, type GetAccountInfoApi, type Rpc } from "@solana/kit";
import { type ClusterName, resolveCluster } from "./cluster.ts";
import { readStakeDeployment } from "./deployment.ts";
import { decodeStakePool, JITO_MAINNET_STAKE_POOL, ratioOf, type StakePoolState } from "./stake-pool.ts";

/**
 * Same shape as `Sourced<T>` in sol/agent's ports.ts (DES-965), kept structural so this package does not import the
 * agent. Not sol/data's `Sourced<T>`: that one is CoinGecko-only and carries the API plan.
 */
export interface Sourced<T> {
  source: "devnet" | "mainnet-data" | "paper";
  provider: "coingecko" | "solana" | "demo";
  tool: string;
  fetchedAt: string;
  cached: boolean;
  data: T;
}

export const MAINNET_RPC_URL = "https://api.mainnet-beta.solana.com";

/** The stake pool account, or null when it does not exist. Throws on RPC errors and on a non-pool account. */
export async function readStakePool(rpc: Rpc<GetAccountInfoApi>, stakePool: Address): Promise<StakePoolState | null> {
  const { value } = await rpc.getAccountInfo(stakePool, { encoding: "base64", commitment: "confirmed" }).send();
  if (!value) return null;
  return decodeStakePool(Buffer.from(value.data[0], "base64"));
}

/** Jito's own pool ratio on mainnet (a read, no transaction): what our test pool copies at creation. */
export async function readMainnetJitoRatio(rpcUrl = MAINNET_RPC_URL): Promise<number> {
  const state = await readStakePool(createSolanaRpc(rpcUrl), JITO_MAINNET_STAKE_POOL);
  const ratio = state && ratioOf(state);
  if (!ratio) throw new Error("Could not read Jito's mainnet pool ratio");
  return ratio;
}

export interface StakePoolReaderOptions {
  /** Which record to read (default devnet). */
  cluster?: ClusterName;
  /** A stake pool address instead of the record's. */
  stakePool?: string;
  rpc?: Rpc<GetAccountInfoApi>;
  now?: () => Date;
}

/** sol/agent's StakePool port: `poolRatio()` gives SOL per test JitoSOL, null while there is no pool to read. */
export function createStakePoolReader(options: StakePoolReaderOptions = {}): {
  poolRatio(): Promise<Sourced<number | null>>;
} {
  const cluster = options.cluster ?? "devnet";
  const now = options.now ?? (() => new Date());
  let rpc = options.rpc;
  return {
    async poolRatio() {
      const fetchedAt = now().toISOString();
      const sourced = (data: number | null): Sourced<number | null> => ({
        source: "devnet",
        provider: "solana",
        // The port's sources have no localnet; a local validator stands in for devnet, and the tool says so.
        tool: cluster === "localnet" ? "solana.stake_pool.localnet" : "solana.stake_pool",
        fetchedAt,
        cached: false,
        data,
      });
      // The record is read on every call so a pool created after start-up is picked up.
      const stakePool = options.stakePool ?? readStakeDeployment(cluster)?.stakePool;
      if (!stakePool) return sourced(null);
      rpc ??= createSolanaRpc(resolveCluster(cluster).rpcUrl);
      const state = await readStakePool(rpc, address(stakePool));
      return sourced(state ? ratioOf(state) : null);
    },
  };
}
