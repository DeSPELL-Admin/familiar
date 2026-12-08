/**
 * Creates our test JitoSOL: an SPL Stake Pool with its own pool mint, whose ratio (SOL per pool token) is set to
 * Jito's mainnet pool ratio at creation. Prints the stake pool address and writes the record.
 *
 *   node sol/devnet/src/stake-setup.ts --cluster localnet
 *   node --env-file=<team key file> sol/devnet/src/stake-setup.ts --cluster devnet
 *
 * Flags: --seed <sol> SOL in the reserve at creation (localnet 1, devnet 0.05) · --ratio <r> instead of Jito's
 * mainnet ratio · --force make a new pool even if one is recorded.
 *
 * How the ratio is set: the reserve starts with `seed` SOL, which Initialize mints 1:1 as pool tokens to the
 * manager. Then `seed × (ratio − 1)` SOL is sent to the reserve and UpdateStakePoolBalance counts it, as it would
 * count staking rewards (the epoch fee is 0, so the manager takes none). The pool then holds seed × ratio SOL
 * against seed pool tokens. No validator is added: every deposit stays in the reserve, so the ratio stays put
 * and WithdrawSol can always pay out.
 */
import { address, generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { getCreateAccountInstruction, getTransferSolInstruction } from "@solana-program/system";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getInitializeMint2Instruction,
  getMintSize,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { type Chain, connect, describeError, explorerLink, loadSigner, sendInstructions } from "./chain.ts";
import { parseClusterName, readFlags, resolveCluster, safeUrl } from "./cluster.ts";
import {
  readStakeDeployment,
  type StakePoolDeployment,
  stakeDeploymentPath,
  writeStakeDeployment,
} from "./deployment.ts";
import { ensureLocalBalance } from "./setup.ts";
import {
  findWithdrawAuthority,
  initializeInstruction,
  POOL_MINT_DECIMALS,
  type PoolAccounts,
  ratioOf,
  STAKE_ACCOUNT_SIZE,
  STAKE_POOL_PROGRAM,
  STAKE_POOL_SIZE,
  STAKE_PROGRAM,
  stakeInitializeInstruction,
  updateStakePoolBalanceInstruction,
  validatorListSize,
} from "./stake-pool.ts";
import { readMainnetJitoRatio, readStakePool } from "./stake-ratio.ts";

/** Room for a few validators later; none are added now. */
const MAX_VALIDATORS = 4;
/** Rent and fees on top of seed × ratio (about 0.012 SOL of rent for five accounts) plus a margin. */
const SETUP_RENT_SOL = 0.03;

function log(step: string, detail = ""): void {
  console.log(`[stake-setup] ${step}${detail ? `  ${detail}` : ""}`);
}

export function poolAccountsOf(deployment: StakePoolDeployment): PoolAccounts {
  return {
    stakePool: address(deployment.stakePool),
    withdrawAuthority: address(deployment.withdrawAuthority),
    validatorList: address(deployment.validatorList),
    reserveStake: address(deployment.reserveStake),
    poolMint: address(deployment.poolMint),
    managerFeeAccount: address(deployment.managerFeeAccount),
  };
}

/** Lamports to send to the reserve so total / supply reaches `ratio`. 0 when the pool is already there. */
export function topUpLamports(totalLamports: bigint, poolTokenSupply: bigint, ratio: number): bigint {
  const scale = 1_000_000_000_000n;
  const target = (poolTokenSupply * BigInt(Math.round(ratio * 1e12)) + scale - 1n) / scale;
  return target > totalLamports ? target - totalLamports : 0n;
}

export interface StakeSetupOptions {
  chain: Chain;
  manager: KeyPairSigner;
  seedLamports: bigint;
  ratio: number;
  ratioSource: string;
}

export async function createStakePool(options: StakeSetupOptions): Promise<StakePoolDeployment> {
  const { chain, manager, seedLamports, ratio } = options;
  const [stakePool, validatorList, reserve, mint] = await Promise.all([
    generateKeyPairSigner(),
    generateKeyPairSigner(),
    generateKeyPairSigner(),
    generateKeyPairSigner(),
  ]);
  const withdrawAuthority = await findWithdrawAuthority(stakePool.address);
  const [managerFeeAccount] = await findAssociatedTokenPda({
    owner: manager.address,
    mint: mint.address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const pool: PoolAccounts = {
    stakePool: stakePool.address,
    withdrawAuthority,
    validatorList: validatorList.address,
    reserveStake: reserve.address,
    poolMint: mint.address,
    managerFeeAccount,
  };
  const rent = async (size: number) =>
    (await chain.rpc.getMinimumBalanceForRentExemption(BigInt(size)).send()) as bigint;
  const listSize = validatorListSize(MAX_VALIDATORS);

  // 1. Pool mint (authority: the pool's withdraw authority), the reserve stake account holding the seed,
  //    and the manager's pool token account.
  const mintSignature = await sendInstructions(chain, manager, [
    getCreateAccountInstruction({
      payer: manager,
      newAccount: mint,
      lamports: await rent(getMintSize()),
      space: getMintSize(),
      programAddress: TOKEN_PROGRAM_ADDRESS,
    }),
    getInitializeMint2Instruction({
      mint: mint.address,
      decimals: POOL_MINT_DECIMALS,
      mintAuthority: withdrawAuthority,
      freezeAuthority: null,
    }),
    getCreateAccountInstruction({
      payer: manager,
      newAccount: reserve,
      lamports: (await rent(STAKE_ACCOUNT_SIZE)) + seedLamports,
      space: STAKE_ACCOUNT_SIZE,
      programAddress: STAKE_PROGRAM,
    }),
    stakeInitializeInstruction(reserve.address, withdrawAuthority),
    getCreateAssociatedTokenIdempotentInstruction({
      payer: manager,
      ata: managerFeeAccount,
      owner: manager.address,
      mint: mint.address,
    }),
  ]);
  log("test JitoSOL mint", `${mint.address}  9 decimals · reserve ${reserve.address} · ${mintSignature}`);

  // 2. The pool and its validator list, initialized with every fee at 0.
  const poolSignature = await sendInstructions(chain, manager, [
    getCreateAccountInstruction({
      payer: manager,
      newAccount: stakePool,
      lamports: await rent(STAKE_POOL_SIZE),
      space: STAKE_POOL_SIZE,
      programAddress: STAKE_POOL_PROGRAM,
    }),
    getCreateAccountInstruction({
      payer: manager,
      newAccount: validatorList,
      lamports: await rent(listSize),
      space: listSize,
      programAddress: STAKE_POOL_PROGRAM,
    }),
    initializeInstruction(pool, manager, { maxValidators: MAX_VALIDATORS }),
  ]);
  log("stake pool", `${stakePool.address}  seed ${Number(seedLamports) / 1e9} SOL at 1:1 · ${poolSignature}`);

  // 3. Raise the ratio to the target: SOL into the reserve, counted by UpdateStakePoolBalance.
  //    The program on devnet leaves pool_token_supply at 0 after Initialize and takes it from the mint on the next
  //    UpdateStakePoolBalance, so one update runs alone first (no new SOL, so no fee) and the top-up is computed
  //    from the synced supply.
  const syncSignature = await sendInstructions(chain, manager, [updateStakePoolBalanceInstruction(pool)]);
  log("pool token supply synced from the mint", syncSignature);
  const before = await readStakePool(chain.rpc, stakePool.address);
  if (!before || before.poolTokenSupply === 0n) throw new Error("The stake pool has no pool tokens after Initialize");
  const topUp = topUpLamports(before.totalLamports, before.poolTokenSupply, ratio);
  const ratioSignature = await sendInstructions(chain, manager, [
    getTransferSolInstruction({ source: manager, destination: reserve.address, amount: topUp }),
    updateStakePoolBalanceInstruction(pool),
  ]);
  const after = await readStakePool(chain.rpc, stakePool.address);
  const reached = after && ratioOf(after);
  if (!reached) throw new Error("Could not read the pool ratio after the top-up");
  log("ratio", `${reached} SOL per test JitoSOL (target ${ratio}, +${Number(topUp) / 1e9} SOL) · ${ratioSignature}`);

  return {
    cluster: chain.cluster.name,
    createdAt: new Date().toISOString(),
    program: STAKE_POOL_PROGRAM,
    stakePool: stakePool.address,
    poolMint: mint.address,
    withdrawAuthority,
    reserveStake: reserve.address,
    validatorList: validatorList.address,
    managerFeeAccount,
    manager: manager.address,
    initialRatio: reached,
    ratioSource: options.ratioSource,
  };
}

async function main(): Promise<void> {
  const flags = readFlags(process.argv.slice(2));
  const cluster = resolveCluster(parseClusterName(flags.get("cluster")));
  const chain = connect(cluster);
  const existing = readStakeDeployment(cluster.name);
  if (existing && flags.get("force") !== "true") {
    if (await readStakePool(chain.rpc, address(existing.stakePool))) {
      log("stake pool already set up", `${existing.stakePool}  (${stakeDeploymentPath(cluster.name)}; --force)`);
      console.log(`STAKE_POOL=${existing.stakePool}`);
      return;
    }
    log("recorded stake pool not found on chain, making a new one", existing.stakePool);
  }

  const manager = await loadSigner(cluster);
  const seedSol = Number(flags.get("seed") ?? (cluster.name === "localnet" ? 1 : 0.05));
  if (!(seedSol > 0)) throw new Error("--seed must be > 0");
  log("cluster", `${cluster.name} ${safeUrl(cluster.rpcUrl)} · manager ${manager.address}`);

  const ratioFlag = flags.get("ratio");
  const ratio = ratioFlag ? Number(ratioFlag) : await readMainnetJitoRatio();
  if (!(ratio >= 1)) throw new Error(`The ratio must be at least 1, got ${ratio}`);
  const ratioSource = ratioFlag ? "--ratio" : "Jito mainnet pool (Jito4APy…Awbb)";
  log("target ratio", `${ratio} SOL per JitoSOL (${ratioSource})`);

  const seedLamports = BigInt(Math.round(seedSol * 1e9));
  const needLamports = BigInt(Math.round((seedSol * ratio + SETUP_RENT_SOL) * 1e9));
  if (cluster.name === "localnet") {
    await ensureLocalBalance(chain, manager, needLamports + 10n * 1_000_000_000n);
  } else {
    const { value } = await chain.rpc.getBalance(manager.address).send();
    if (value < needLamports) {
      throw new Error(`${manager.address} has ${Number(value) / 1e9} SOL; needs about ${Number(needLamports) / 1e9}`);
    }
  }

  const balanceBefore = (await chain.rpc.getBalance(manager.address).send()).value;
  const deployment = await createStakePool({ chain, manager, seedLamports, ratio, ratioSource });
  const balanceAfter = (await chain.rpc.getBalance(manager.address).send()).value;
  log("SOL spent", `${(Number(balanceBefore - balanceAfter) / 1e9).toFixed(6)} (seed × ratio + rent + fees)`);
  writeStakeDeployment(deployment);
  log("record", stakeDeploymentPath(cluster.name));
  log("explorer", explorerLink(cluster, "address", deployment.stakePool));
  console.log(`STAKE_POOL=${deployment.stakePool}`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[stake-setup] failed: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
