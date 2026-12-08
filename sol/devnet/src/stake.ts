/**
 * Our test JitoSOL pool from the command line:
 *
 *   node sol/devnet/src/stake.ts ratio    --cluster localnet           # what StakePool.poolRatio() returns
 *   node sol/devnet/src/stake.ts deposit  --cluster localnet --sol 0.5 # SOL -> test JitoSOL (DepositSol)
 *   node sol/devnet/src/stake.ts withdraw --cluster localnet --jitosol 0.2  # test JitoSOL -> SOL (WithdrawSol)
 *   node sol/devnet/src/stake.ts update   --cluster localnet           # UpdateStakePoolBalance for this epoch
 *
 * Deposits and withdrawals need the pool updated in the current epoch, so deposit and withdraw always put
 * UpdateStakePoolBalance first (no signer, no fee, harmless to repeat; an epoch can turn between building and
 * landing the transaction). The vault program should do the same before its CPI.
 */
import { address } from "@solana/kit";
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstruction } from "@solana-program/token";
import { type Chain, connect, describeError, explorerLink, loadSigner, sendInstructions } from "./chain.ts";
import { parseClusterName, readFlags, resolveCluster } from "./cluster.ts";
import { readStakeDeployment, stakeDeploymentPath } from "./deployment.ts";
import {
  depositSolInstruction,
  poolAccountsOf,
  ratioOf,
  TOKEN_PROGRAM,
  updateStakePoolBalanceInstruction,
  withdrawSolInstruction,
} from "./stake-pool.ts";
import { createStakePoolReader, readStakePool } from "./stake-ratio.ts";

function log(step: string, detail = ""): void {
  console.log(`[stake] ${step}${detail ? `  ${detail}` : ""}`);
}

const COMMANDS = ["ratio", "deposit", "withdraw", "update"];

async function tokenBalance(chain: Chain, account: string): Promise<number> {
  const info = await chain.rpc.getAccountInfo(address(account), { encoding: "base64" }).send();
  if (!info.value) return 0;
  const result = await chain.rpc.getTokenAccountBalance(address(account), { commitment: "confirmed" }).send();
  return Number(result.value.amount) / 1e9;
}

async function main(): Promise<void> {
  // pnpm passes a leading "--"; the command is the first word that is not a flag or a flag's value.
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const flags = readFlags(args);
  const command = args.find((arg, i) => !arg.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "ratio";
  if (!COMMANDS.includes(command)) throw new Error(`Unknown command ${command}: ${COMMANDS.join(", ")}`);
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
      updateStakePoolBalanceInstruction(pool),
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
      updateStakePoolBalanceInstruction(pool),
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
