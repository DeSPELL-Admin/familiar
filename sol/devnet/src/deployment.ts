import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ClusterName, LOCAL_LEDGER_DIR, PACKAGE_DIR } from "./cluster.ts";

/**
 * What setup created on one cluster. Other packages (sol/agent, sol/web, sol/program tests) read this
 * to find the pool. Devnet's record is committed (sol/devnet/deployments/devnet.json); the local one lives in
 * the local ledger folder because every validator reset makes new addresses.
 */
export interface PoolDeployment {
  cluster: ClusterName;
  createdAt: string;
  whirlpoolProgram: string;
  /** Orca's devnet WhirlpoolsConfig (cloned on the local validator). */
  whirlpoolsConfig: string;
  feeTier: string;
  tickSpacing: number;
  /** The pool's fee in hundredths of a basis point, read back from the pool (2000 = 0.20% on Orca's devnet tier 64). */
  feeRate: number;
  /** Token A: wrapped SOL. */
  solMint: string;
  /** Token B: our test USDC. Mint authority revoked after the supply was minted; no freeze authority. */
  usdcMint: string;
  usdcDecimals: number;
  pool: string;
  /** The background liquidity position (its NFT is held by `authority`). */
  positionMint: string;
  positionRange: { lower: number; upper: number };
  /** The key that created everything, holds the test USDC supply and runs the price-follow bot. */
  authority: string;
  initialPrice: number;
}

export function deploymentPath(cluster: ClusterName): string {
  return cluster === "localnet"
    ? join(LOCAL_LEDGER_DIR, "familiar-localnet.json")
    : join(PACKAGE_DIR, "deployments", `${cluster}.json`);
}

export function readDeployment(cluster: ClusterName, path = deploymentPath(cluster)): PoolDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as PoolDeployment;
}

export function requireDeployment(cluster: ClusterName, path = deploymentPath(cluster)): PoolDeployment {
  const deployment = readDeployment(cluster, path);
  if (!deployment) throw new Error(`No pool on ${cluster} yet (${path}). Run setup first.`);
  return deployment;
}

export function writeDeployment(deployment: PoolDeployment, path = deploymentPath(deployment.cluster)): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

/** The bot's JSON-lines record of every tick. Gitignored (*.log). */
export function followLogPath(cluster: ClusterName): string {
  return cluster === "localnet"
    ? join(LOCAL_LEDGER_DIR, "familiar-follow.log")
    : join(PACKAGE_DIR, "logs", `follow-${cluster}.log`);
}

/** What stake-setup created: our test JitoSOL stake pool. Devnet's record is committed next to the Whirlpool's. */
export interface StakePoolDeployment {
  cluster: ClusterName;
  createdAt: string;
  /** The SPL Stake Pool program (the one Jito's pool runs on). */
  program: string;
  stakePool: string;
  /** Test JitoSOL: the pool token, 9 decimals, minted only by the pool's withdraw authority. */
  poolMint: string;
  withdrawAuthority: string;
  reserveStake: string;
  validatorList: string;
  /** Manager's pool token account; all fees are 0, so it only holds the seed tokens. */
  managerFeeAccount: string;
  manager: string;
  /** SOL per test JitoSOL set at creation, and where that number came from. */
  initialRatio: number;
  ratioSource: string;
}

export function stakeDeploymentPath(cluster: ClusterName): string {
  return cluster === "localnet"
    ? join(LOCAL_LEDGER_DIR, "familiar-stake-localnet.json")
    : join(PACKAGE_DIR, "deployments", `stake-${cluster}.json`);
}

export function readStakeDeployment(
  cluster: ClusterName,
  path = stakeDeploymentPath(cluster),
): StakePoolDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as StakePoolDeployment;
}

export function writeStakeDeployment(
  deployment: StakePoolDeployment,
  path = stakeDeploymentPath(deployment.cluster),
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}
