/**
 * Gives one of our pools wide background liquidity from the replayer wallet, so replay swaps have depth to trade
 * against and earn fees for the pool. Run once per pool after DES-817 / DES-818 create it:
 *
 *   node --env-file=<server env> src/replayer/seed-liquidity.ts --chain unichain-sepolia --liquidity 1e21 [--width 4] [--dry-run]
 *
 * `--width 4` spans price/4 .. price*4 around the current pool price. `--liquidity` is the v4 liquidity amount (L).
 * `--dry-run` simulates the calls without sending. Reads the same variables as the server (see .env.example).
 */
import {
  type Chain,
  createPublicClient,
  createWalletClient,
  defineChain,
  type Hex,
  http,
  keccak256,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet, unichainSepolia } from "viem/chains";
import { PoolDriver } from "./driver.ts";
import { loadReplayerSettings } from "./index.ts";
import { poolModifyLiquidityTestAbi } from "./v4.ts";

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const chainKey = argValue("--chain");
  const liquidityText = argValue("--liquidity");
  const width = Number(argValue("--width") ?? "4");
  const dryRun = process.argv.includes("--dry-run");
  if (chainKey !== "unichain-sepolia" && chainKey !== "hedera-testnet") {
    throw new Error("--chain must be unichain-sepolia or hedera-testnet");
  }
  if (!liquidityText) throw new Error("--liquidity is required (v4 liquidity amount, e.g. 1e21)");
  const liquidity = BigInt(Number(liquidityText).toLocaleString("fullwide", { useGrouping: false }));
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
  const driver = new PoolDriver({
    pool: target.pool,
    publicClient,
    walletClient,
    maxInput: target.maxInput,
    deadband: 0,
  });
  const salt: Hex = keccak256(toHex("familiar.replayer.background"));

  const before = await driver.read();
  console.log(
    `${chainKey} pool ${driver.poolId}: price ${before.referencePrice} (reference unit), liquidity ${before.liquidity}`,
  );
  console.log(`replayer wallet ${account.address}`);

  if (dryRun) {
    // Approvals are not in place during a dry run, so simulate modifyLiquidity only to surface pool-side reverts.
    const spacing = target.pool.key.tickSpacing;
    console.log(
      `dry run: would approve routers, then add liquidity ${liquidity} over x${width} (tick spacing ${spacing})`,
    );
    try {
      await publicClient.simulateContract({
        account,
        address: target.pool.liquidityRouter,
        abi: poolModifyLiquidityTestAbi,
        functionName: "modifyLiquidity",
        args: [
          target.pool.key,
          { tickLower: -spacing * 1000, tickUpper: spacing * 1000, liquidityDelta: 1n, salt },
          "0x",
        ],
      });
      console.log("dry run: modifyLiquidity simulation passed");
    } catch (error) {
      console.log(`dry run: modifyLiquidity simulation reverted: ${(error as Error).message.split("\n")[0]}`);
    }
    return;
  }

  const approvals = await driver.ensureApprovals();
  for (const hash of approvals) console.log(`approve tx ${hash}`);
  const { txHash, tickLower, tickUpper } = await driver.addBackgroundLiquidity(liquidity, width, salt);
  const after = await driver.read();
  console.log(
    `added liquidity ${liquidity} ticks [${tickLower}, ${tickUpper}] tx ${txHash}; pool liquidity now ${after.liquidity}`,
  );
}

if (import.meta.main) {
  await main();
}
