/**
 * @familiar/sol-devnet: our devnet SOL/USDC pool and its price-follow bot.
 * sol/agent reads the pool record and the drift reading from here.
 */
export { type ClusterName, NATIVE_MINT, ORCA_DEVNET, resolveCluster, WHIRLPOOL_PROGRAM } from "./cluster.ts";
export { deploymentPath, followLogPath, type PoolDeployment, readDeployment, requireDeployment } from "./deployment.ts";
export {
  BOT_LATE_SEC,
  computeDrift,
  type DriftReading,
  type DriftStatus,
  driftStatus,
  FOLLOW_PCT,
  GUARD_PCT,
  REFERENCE_STALE_SEC,
  type ReadDriftOptions,
  readDrift,
  readLastRecords,
} from "./drift.ts";
export type { FollowRecord } from "./follow.ts";
export { driftPct, priceToSqrtPriceX64, sqrtPriceX64ToPrice } from "./pool-math.ts";
export { fetchSolUsd, type ReferencePrice } from "./reference.ts";
