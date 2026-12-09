/**
 * Our two devnet pools seen the same way by the bot, drift and nudge: SOL/USDC (setup.ts) and JUP/USDC
 * (jup-setup.ts). Both quote token B = our test USDC, so prices read USDC per token A, as on mainnet.
 */
import type { ClusterName } from "./cluster.ts";
import {
  type JupPoolDeployment,
  jupDeploymentPath,
  type PoolDeployment,
  readJupDeployment,
  requireDeployment,
} from "./deployment.ts";

export type { PoolDeployment };

export type PairId = "sol" | "jup";

export interface PoolPair {
  id: PairId;
  cluster: ClusterName;
  /** Token A's symbol in logs ("SOL", "JUP"). Token B is always our test USDC. */
  symbolA: string;
  /** CoinGecko coin id of token A, for the reference price (USD per token A). */
  coinId: string;
  pool: string;
  mintA: string;
  decimalsA: number;
  mintB: string;
  decimalsB: number;
  /** The pool's fee in hundredths of a basis point, as Orca stores it (2000 = 0.20%), read back at setup. */
  feeRate: number;
  tickSpacing: number;
  /** The key that created the pool and holds its background position. */
  authority: string;
  initialPrice: number;
}

export const SOL_COIN_ID = "solana";
export const JUP_COIN_ID = "jupiter-exchange-solana";

export function parsePairId(value: string | undefined): PairId {
  const id = value ?? "sol";
  if (id !== "sol" && id !== "jup") throw new Error(`Unknown pair "${id}": use sol or jup`);
  return id;
}

export function solPair(deployment: PoolDeployment): PoolPair {
  return {
    id: "sol",
    cluster: deployment.cluster,
    symbolA: "SOL",
    coinId: SOL_COIN_ID,
    pool: deployment.pool,
    mintA: deployment.solMint,
    decimalsA: 9,
    mintB: deployment.usdcMint,
    decimalsB: deployment.usdcDecimals,
    feeRate: deployment.feeRate,
    tickSpacing: deployment.tickSpacing,
    authority: deployment.authority,
    initialPrice: deployment.initialPrice,
  };
}

export function jupPair(deployment: JupPoolDeployment): PoolPair {
  return {
    id: "jup",
    cluster: deployment.cluster,
    symbolA: "JUP",
    coinId: JUP_COIN_ID,
    pool: deployment.pool,
    mintA: deployment.jupMint,
    decimalsA: deployment.jupDecimals,
    mintB: deployment.usdcMint,
    decimalsB: deployment.usdcDecimals,
    feeRate: deployment.feeRate,
    tickSpacing: deployment.tickSpacing,
    authority: deployment.authority,
    initialPrice: deployment.initialPrice,
  };
}

/** The recorded pool for a pair; throws when its setup has not run on the cluster. */
export function requirePair(cluster: ClusterName, id: PairId): PoolPair {
  if (id === "sol") return solPair(requireDeployment(cluster));
  const jup = readJupDeployment(cluster);
  if (!jup) throw new Error(`No JUP/USDC pool on ${cluster} yet (${jupDeploymentPath(cluster)}). Run jup-setup first.`);
  return jupPair(jup);
}
