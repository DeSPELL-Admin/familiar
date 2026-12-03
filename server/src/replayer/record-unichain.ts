/**
 * Records the Unichain mainnet ETH/USDC price path that the Unichain Sepolia pool replays.
 *
 *   node src/replayer/record-unichain.ts [--days 14] [--concurrency 2] [--rpc https://mainnet.unichain.org] [--out data/unichain-eth-usdc-1m.csv]
 *
 * Source: every Swap event of the Uniswap v4 ETH/USDC 0.05% pool on Unichain mainnet (chain 130), read from public
 * RPC logs. Each Swap carries the post-trade sqrtPriceX96; the last one in each minute is that minute's close.
 * The first half of the record is look-back (so agents always see 7 days of history), the second half is replayed.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, type Hex, http } from "viem";
import { sqrtPriceX96ToPrice } from "./pool-math.ts";
import { bucketByMinute, formatRecord, MINUTE_SECONDS } from "./record.ts";
import { swapEvent } from "./v4.ts";

export const UNICHAIN_MAINNET = {
  chainId: 130,
  poolManager: "0x1f98400000000000000000000000000000000004",
  /** ETH (native, currency0, 18 decimals) / USDC 0x078D782b760474a361dDA0AF3839290b0EF57AD6 (currency1, 6), fee 500, spacing 10, no hooks. */
  ethUsdcPoolId: "0x3258f413c7a88cda2fa8709a589d221a80f6574f63df5a5b6774485d8acc39d9",
  decimals0: 18,
  decimals1: 6,
} as const;

const MAX_BLOCK_RANGE = 1000n; // public RPC limit for eth_getLogs

function argValue(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

async function withRetry<T>(label: string, run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= 10) throw error;
      const waitMs = Math.min(30_000, 1000 * 2 ** attempt);
      console.warn(`${label}: attempt ${attempt} failed (${(error as Error).message.split("\n")[0]}), retrying`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

async function main(): Promise<void> {
  const days = Number(argValue("--days", "14"));
  // The public RPC rate-limits per IP; two workers stay under it.
  const concurrency = Number(argValue("--concurrency", "2"));
  const rpc = argValue("--rpc", "https://mainnet.unichain.org");
  const out = argValue("--out", fileURLToPath(new URL("../../data/unichain-eth-usdc-1m.csv", import.meta.url)));
  const client = createPublicClient({ transport: http(rpc) });

  const chainId = await client.getChainId();
  if (chainId !== UNICHAIN_MAINNET.chainId) throw new Error(`RPC is chain ${chainId}, expected Unichain mainnet 130`);

  const latest = await client.getBlock({ blockTag: "finalized" });
  // Unichain produces one block per second; find the start block from that, then read its real timestamp.
  const spanSeconds = BigInt(Math.round(days * 86400));
  const fromBlock = latest.number - spanSeconds;
  const first = await client.getBlock({ blockNumber: fromBlock });
  const blockSeconds = Number(latest.timestamp - first.timestamp) / Number(latest.number - fromBlock);
  const timestampOf = (block: bigint): number =>
    Number(first.timestamp) + Math.round(Number(block - fromBlock) * blockSeconds);
  console.log(`blocks ${fromBlock}..${latest.number}, ${blockSeconds.toFixed(4)} s per block`);

  const ranges: [bigint, bigint][] = [];
  for (let start = fromBlock; start <= latest.number; start += MAX_BLOCK_RANGE) {
    const end = start + MAX_BLOCK_RANGE - 1n;
    ranges.push([start, end > latest.number ? latest.number : end]);
  }

  const trades: { timestamp: number; price: number }[] = [];
  let done = 0;
  let next = 0;
  async function worker(): Promise<void> {
    while (next < ranges.length) {
      const range = ranges[next++];
      if (!range) return;
      const [start, end] = range;
      const logs = await withRetry(`blocks ${start}-${end}`, () =>
        client.getLogs({
          address: UNICHAIN_MAINNET.poolManager,
          event: swapEvent,
          args: { id: UNICHAIN_MAINNET.ethUsdcPoolId as Hex },
          fromBlock: start,
          toBlock: end,
        }),
      );
      for (const log of logs) {
        if (log.blockNumber === null || log.args.sqrtPriceX96 === undefined) continue;
        trades.push({
          timestamp: timestampOf(log.blockNumber),
          price: sqrtPriceX96ToPrice(log.args.sqrtPriceX96, UNICHAIN_MAINNET.decimals0, UNICHAIN_MAINNET.decimals1),
        });
      }
      done++;
      if (done % 50 === 0) console.log(`${done}/${ranges.length} ranges, ${trades.length} swaps`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));

  const fromMinute = Math.ceil(Number(first.timestamp) / MINUTE_SECONDS) * MINUTE_SECONDS;
  const toMinute = Math.floor(Number(latest.timestamp) / MINUTE_SECONDS) * MINUTE_SECONDS - MINUTE_SECONDS;
  const prices = bucketByMinute(trades, fromMinute, toMinute);
  const record = {
    startMinute: fromMinute,
    prices,
    notes: [
      "Familiar price record: one row per minute, the last swap price in that minute (USD per ETH).",
      `Source: Uniswap v4 PoolManager ${UNICHAIN_MAINNET.poolManager} Swap events on Unichain mainnet (chain 130),`,
      `pool ${UNICHAIN_MAINNET.ethUsdcPoolId} (ETH/USDC, fee 0.05%).`,
      `Blocks ${fromBlock}-${latest.number}, ${trades.length} swaps, recorded ${new Date().toISOString()}.`,
      "Minutes without a swap repeat the previous close. Regenerate with: node src/replayer/record-unichain.ts",
    ],
  };
  writeFileSync(out, formatRecord(record));
  console.log(`wrote ${prices.length} minutes (${(prices.length / 1440).toFixed(2)} days) to ${out}`);
}

if (import.meta.main) {
  await main();
}
