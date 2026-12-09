/**
 * @familiar/sol-devnet: our devnet SOL/USDC and JUP/USDC pools and their price-follow bot, and our test JitoSOL
 * stake pool.
 * sol/agent reads the pool record, the drift reading and the stake pool ratio (StakePool port) from here.
 */
export { type ClusterName, NATIVE_MINT, ORCA_DEVNET, resolveCluster, WHIRLPOOL_PROGRAM } from "./cluster.ts";
export {
  deploymentPath,
  followLogPath,
  type JupPoolDeployment,
  jupDeploymentPath,
  type PoolDeployment,
  readDeployment,
  readJupDeployment,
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
export {
  JUP_COIN_ID,
  jupPair,
  type PairId,
  type PoolPair,
  parsePairId,
  requirePair,
  SOL_COIN_ID,
  solPair,
} from "./pair.ts";
export { driftPct, priceToSqrtPriceX64, sqrtPriceX64ToPrice } from "./pool-math.ts";
export { fetchSolUsd, fetchUsdPrice, type ReferencePrice } from "./reference.ts";
export {
  decodeStakePool,
  depositSolInstruction,
  findWithdrawAuthority,
  JITO_MAINNET_STAKE_POOL,
  type PoolAccounts,
  poolAccountsOf,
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
