/**
 * @familiar/sol-devnet: our devnet SOL/USDC pool and its price-follow bot, and our test JitoSOL stake pool.
 * sol/agent reads the pool record, the drift reading and the stake pool ratio (StakePool port) from here.
 */
export { type ClusterName, NATIVE_MINT, ORCA_DEVNET, resolveCluster, WHIRLPOOL_PROGRAM } from "./cluster.ts";
export {
  deploymentPath,
  followLogPath,
  type PoolDeployment,
  readDeployment,
  readStakeDeployment,
  requireDeployment,
  type StakePoolDeployment,
  stakeDeploymentPath,
} from "./deployment.ts";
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
export {
  decodeStakePool,
  depositSolInstruction,
  findWithdrawAuthority,
  JITO_MAINNET_STAKE_POOL,
  type PoolAccounts,
  ratioOf,
  STAKE_POOL_PROGRAM,
  type StakePoolState,
  updateStakePoolBalanceInstruction,
  withdrawSolInstruction,
} from "./stake-pool.ts";
export {
  createStakePoolReader,
  readMainnetJitoRatio,
  readStakePool,
  type Sourced,
  type StakePoolReaderOptions,
} from "./stake-ratio.ts";
export { poolAccountsOf } from "./stake-setup.ts";
