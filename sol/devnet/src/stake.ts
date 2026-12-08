/**
 * Our test JitoSOL pool from the command line:
 *
 *   node sol/devnet/src/stake.ts ratio    --cluster localnet           # what StakePool.poolRatio() returns
 *   node sol/devnet/src/stake.ts deposit  --cluster localnet --sol 0.5 # SOL -> test JitoSOL (DepositSol)
 *   node sol/devnet/src/stake.ts withdraw --cluster localnet --jitosol 0.2  # test JitoSOL -> SOL (WithdrawSol)
 *   node sol/devnet/src/stake.ts update   --cluster localnet           # UpdateStakePoolBalance for this epoch
 *
 * Deposits and withdrawals need the pool updated in the current epoch; deposit and withdraw add the update
 * when it is due. The vault program must do the same (or something must run `update` once per epoch).
 */
import { address } from "@solana/kit";
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstruction } from "@solana-program/token";
import { type Chain, connect, describeError, explorerLink, loadSigner, sendInstructions } from "./chain.ts";
import { parseClusterName, readFlags, resolveCluster } from "./cluster.ts";
import { readStakeDeployment, type StakePoolDeployment, stakeDeploymentPath } from "./deployment.ts";
import {
  depositSolInstruction,
  ratioOf,
  TOKEN_PROGRAM,
  updateStakePoolBalanceInstruction,
  withdrawSolInstruction,
} from "./stake-pool.ts";
import { createStakePoolReader, readStakePool } from "./stake-ratio.ts";
import { poolAccountsOf } from "./stake-setup.ts";

function log(step: string, detail = ""): void {
  console.log(`[stake] ${step}${detail ? `  ${detail}` : ""}`);
}

async function updateIfDue(chain: Chain, deployment: StakePoolDeployment) {
  const state = await readStakePool(chain.rpc, address(deployment.stakePool));
  if (!state) throw new Error(`Stake pool ${deployment.stakePool} is not on chain`);
  const { epoch } = await chain.rpc.getEpochInfo({ commitment: "confirmed" }).send();
  return state.lastUpdateEpoch < epoch ? [updateStakePoolBalanceInstruction(poolAccountsOf(deployment))] : [];
}

async function tokenBalance(chain: Chain, account: string): Promise<number> {
  const info = await chain.rpc.getAccountInfo(address(account), { encoding: "base64" }).send();
  if (!info.value) return 0;
  const result = await chain.rpc.getTokenAccountBalance(address(account), { commitment: "confirmed" }).send();
  return Number(result.value.amount) / 1e9;
}

async function main(): Promise<void> {
  const [command = "ratio", ...rest] = process.argv.slice(2);
  const flags = readFlags(rest);
  const cluster = resolveCluster(parseClusterName(flags.get("cluster")));

  if (command === "ratio") {
    console.log(JSON.stringify(await createStakePoolReader({ cluster: cluster.name }).poolRatio(), null, 2));
    return;
  }

  const chain = connect(cluster);
  const deployment = readStakeDeployment(cluster.name);
  if (!deployment) throw new Error(`No stake pool on ${cluster.name} (${stakeDeploymentPath(cluster.name)})`);
  const pool = poolAccountsOf(deployment);
  const signer = await loadSigner(cluster);
  const [holder] = await findAssociatedTokenPda({
    owner: signer.address,
    mint: pool.poolMint,
    tokenProgram: TOKEN_PROGRAM,
  });

  let instructions: Parameters<typeof sendInstructions>[2];
  if (command === "deposit") {
    const sol = Number(flags.get("sol"));
    if (!(sol > 0)) throw new Error("deposit needs --sol <amount>");
    instructions = [
      ...(await updateIfDue(chain, deployment)),
      getCreateAssociatedTokenIdempotentInstruction({
        payer: signer,
        ata: holder,
        owner: signer.address,
        mint: pool.poolMint,
      }),
      depositSolInstruction(pool, signer, holder, BigInt(Math.round(sol * 1e9))),
    ];
  } else if (command === "withdraw") {
    const jitosol = Number(flags.get("jitosol"));
    if (!(jitosol > 0)) throw new Error("withdraw needs --jitosol <amount>");
    instructions = [
      ...(await updateIfDue(chain, deployment)),
      withdrawSolInstruction(pool, signer, holder, signer.address, BigInt(Math.round(jitosol * 1e9))),
    ];
  } else if (command === "update") {
    instructions = [updateStakePoolBalanceInstruction(pool)];
  } else {
    throw new Error(`Unknown command ${command}: ratio, deposit, withdraw or update`);
  }

  const solBefore = (await chain.rpc.getBalance(signer.address).send()).value;
  const tokensBefore = await tokenBalance(chain, holder);
  const signature = await sendInstructions(chain, signer, instructions);
  const solAfter = (await chain.rpc.getBalance(signer.address).send()).value;
  const tokensAfter = await tokenBalance(chain, holder);
  const state = await readStakePool(chain.rpc, pool.stakePool);
  log(
    command,
    `SOL ${(Number(solAfter - solBefore) / 1e9).toFixed(9)} · test JitoSOL ${(tokensAfter - tokensBefore).toFixed(9)} ` +
      `(holds ${tokensAfter.toFixed(9)}) · ratio ${state ? ratioOf(state) : "?"}`,
  );
  log("tx", explorerLink(cluster, "tx", signature));
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[stake] failed: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
