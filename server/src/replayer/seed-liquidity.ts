/**
 * Gives one of our pools wide background liquidity from the replayer wallet, so replay swaps have depth to trade
 * against and earn fees for the pool. Run once per pool after DES-817 / DES-818 create it:
 *
 *   node --env-file=<server env> src/replayer/seed-liquidity.ts --chain unichain-sepolia --liquidity 1e21 [--width 4] [--dry-run]
 *
 * `--width 4` spans price/4 .. price*4 around the current pool price. `--liquidity` is the v4 liquidity amount (L).
 * `--dry-run` sends nothing and prints the wallet's token balances and router approvals. Reads the same variables as the server (see .env.example).
 */
import { type Chain, createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet, unichainSepolia } from "viem/chains";
import { PoolDriver } from "./driver.ts";
import { loadReplayerSettings, resolvePool } from "./index.ts";
import { BACKGROUND_SALT, BACKGROUND_WIDTH, erc20Abi, parseLiquidityAmount } from "./v4.ts";

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

export function parseLiquidity(text: string): bigint {
  return parseLiquidityAmount(text, "--liquidity");
}

async function main(): Promise<void> {
  const chainKey = argValue("--chain");
  const liquidityText = argValue("--liquidity");
  const width = Number(argValue("--width") ?? String(BACKGROUND_WIDTH));
  const dryRun = process.argv.includes("--dry-run");
  if (chainKey !== "unichain-sepolia" && chainKey !== "hedera-testnet") {
    throw new Error("--chain must be unichain-sepolia or hedera-testnet");
  }
  if (!liquidityText) throw new Error("--liquidity is required (v4 liquidity amount, e.g. 1e21)");
  const liquidity = parseLiquidity(liquidityText);
  if (!(width > 1)) throw new Error("--width must be greater than 1");

  const settings = loadReplayerSettings();
  if (!settings.privateKey) throw new Error("REPLAYER_PRIVATE_KEY is not set");
  const target = chainKey === "unichain-sepolia" ? settings.unichain : settings.hedera;
  if (!target) throw new Error(`${chainKey === "unichain-sepolia" ? "UNICHAIN" : "HEDERA"}_REPLAY_POOL is not set`);
  const base: Chain = chainKey === "unichain-sepolia" ? unichainSepolia : hederaTestnet;
  const chain = defineChain({
    id: base.id,
    name: base.name,
    nativeCurrency: base.nativeCurrency,
    rpcUrls: base.rpcUrls,
  });
  const transport = http(target.rpcUrl);
  const account = privateKeyToAccount(settings.privateKey);
  const publicClient = createPublicClient({ chain, transport });
  const walletClient = createWalletClient({ chain, transport, account });
  const { pool, maxInput } = await resolvePool(publicClient, target.spec);
  const driver = new PoolDriver({ pool, publicClient, walletClient, maxInput, deadband: 0 });

  const before = await driver.read();
  console.log(
    `${chainKey} pool ${driver.poolId}: price ${before.referencePrice} (reference unit), liquidity ${before.liquidity}`,
  );
  console.log(`replayer wallet ${account.address}`);

  if (dryRun) {
    // Nothing is sent. Report what the real run needs: token balances and router approvals (it approves first).
    console.log(`dry run: would add liquidity ${liquidity} over x${width} around the current price`);
    for (const token of [pool.key.currency0, pool.key.currency1]) {
      const balance = await publicClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      });
      const allowance = await publicClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, pool.liquidityRouter],
      });
      console.log(
        `dry run: ${token} balance ${balance}, liquidity router allowance ${allowance > 2n ** 200n ? "max" : allowance}`,
      );
    }
    return;
  }

  const approvals = await driver.ensureApprovals();
  for (const hash of approvals) console.log(`approve tx ${hash}`);
  const { txHash, tickLower, tickUpper } = await driver.addBackgroundLiquidity(liquidity, width, BACKGROUND_SALT);
  const after = await driver.read();
  console.log(
    `added liquidity ${liquidity} ticks [${tickLower}, ${tickUpper}] tx ${txHash}; pool liquidity now ${after.liquidity}`,
  );
}

if (import.meta.main) {
  await main();
}
