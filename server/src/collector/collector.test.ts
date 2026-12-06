import assert from "node:assert/strict";
import { test } from "node:test";
import { clampWakeOn, type Hex, type PoolSnapshot, PRESETS, presetById } from "@familiar/shared";
import { type Address, encodeAbiParameters, encodeEventTopics } from "viem";
import { priceToSqrtPriceX96, priceToTick, sqrtPriceX96ToPrice } from "../replayer/pool-math.ts";
import { poolIdOf, poolLiquiditySlot } from "../replayer/v4.ts";
import type { ReadClient, VaultView } from "./chain.ts";
import { ChainCollector, type WatchedPool } from "./collector.ts";
import { HOUR_MS, MAX_RATIO, MINUTE_MS, PoolHistory } from "./history.ts";
import { CollectorService, loadCollectorSettings } from "./index.ts";
import {
  type ChainLog,
  decodeCollectorLog,
  type LogSource,
  MirrorLogSource,
  poolSwapFilter,
  RpcLogSource,
  SWAP_TOPIC,
  swapTopics,
  VAULT_CREATED_TOPIC,
  vaultCreatedEvent,
  vaultCreatedFilter,
} from "./logs.ts";
import { type MeetingJob, MeetingQueue } from "./queue.ts";
import { buildSnapshot, canonicalJson, snapshotHash } from "./snapshot.ts";
import {
  checkWake,
  type ExtraSignal,
  type LastMeeting,
  newVaultMemory,
  restoredMemory,
  toEdge,
  type VaultMemory,
} from "./wake.ts";
import { type SignalSource, WakeLoop } from "./watcher.ts";

const PM: Address = "0x00000000000000000000000000000000000000aa";
const FACTORY: Address = "0x00000000000000000000000000000000000000fa";
const SENDER: Address = "0x00000000000000000000000000000000000000bb";
const VAULT_A: Address = "0x000000000000000000000000000000000000a001";
const VAULT_B: Address = "0x000000000000000000000000000000000000b002";
const VAULT_C: Address = "0x000000000000000000000000000000000000c003";
const POOL_ID = poolIdOf({
  currency0: "0x0000000000000000000000000000000000000001",
  currency1: "0x0000000000000000000000000000000000000002",
  fee: 3000,
  tickSpacing: 60,
  hooks: "0x0000000000000000000000000000000000000000",
}).toLowerCase() as Hex;
const OTHER_POOL = `0x${"ee".repeat(32)}` as Hex;
const WATCH: WatchedPool = { poolId: POOL_ID, decimals0: 18, decimals1: 6, base: "currency0" };
const T0 = Date.parse("2026-12-04T10:00:00Z");

function swapLog(o: {
  poolId?: Hex;
  price: number;
  amount1?: bigint;
  block: number;
  at: number;
  index?: number;
  address?: Address;
}): ChainLog {
  const sqrt = priceToSqrtPriceX96(o.price, 18, 6);
  const tick = priceToTick(o.price, 18, 6);
  return {
    address: o.address ?? PM,
    topics: swapTopics(o.poolId ?? POOL_ID, SENDER),
    data: encodeAbiParameters(
      [
        { type: "int128" },
        { type: "int128" },
        { type: "uint160" },
        { type: "uint128" },
        { type: "int24" },
        { type: "uint24" },
      ],
      [10n ** 17n, -(o.amount1 ?? 200_000_000n), sqrt, 10n ** 18n, tick, 3000],
    ),
    blockNumber: o.block,
    logIndex: o.index ?? 0,
    txHash: `0x${o.block.toString(16).padStart(64, "0")}`,
    timestampMs: o.at,
  };
}

function vaultCreatedLog(vault: Address, poolId: Hex, block: number, address: Address = FACTORY): ChainLog {
  return {
    address,
    topics: encodeEventTopics({
      abi: [vaultCreatedEvent],
      eventName: "VaultCreated",
      args: { vault, owner: SENDER, agent: SENDER },
    }) as Hex[],
    data: encodeAbiParameters([{ type: "bytes32" }, { type: "uint8" }], [poolId, 2]),
    blockNumber: block,
    logIndex: 0,
    txHash: `0x${"cd".repeat(32)}`,
    timestampMs: T0,
  };
}

/** A log feed the test pushes into. */
class FakeSource implements LogSource {
  readonly label = "fake";
  queue: ChainLog[][] = [];
  /** Calls still to come before the source reports it has caught up. */
  behind = 0;
  failNext = false;
  get caughtUp(): boolean {
    return this.behind === 0;
  }
  async next(): Promise<ChainLog[]> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("feed down");
    }
    if (this.behind > 0) this.behind--;
    return this.queue.shift() ?? [];
  }
}

/** extsload answers for one pool at a given price. */
function poolClient(state: { price: number; block: number }): ReadClient {
  return {
    async getBlockNumber() {
      return BigInt(state.block);
    },
    async readContract(args: { functionName: string; args: [Hex] }) {
      if (args.functionName !== "extsload") throw new Error(`unexpected ${args.functionName}`);
      if (args.args[0] === poolLiquiditySlot(POOL_ID)) return `0x${(10n ** 18n).toString(16).padStart(64, "0")}`;
      const sqrt = priceToSqrtPriceX96(state.price, 18, 6);
      const tick = BigInt.asUintN(24, BigInt(priceToTick(state.price, 18, 6)));
      return `0x${((tick << 160n) | sqrt).toString(16).padStart(64, "0")}`;
    },
  };
}

const REFERENCE = {
  read: () => ({ source: "mainnet-replay" as const, price: 2000, at: "2026-11-01T00:00:00.000Z" }),
};

// --- swap history ------------------------------------------------------------------------------------------------

test("history: a scoring path after a block leaves that block's swaps out, though Hedera times them after it", () => {
  const h = new PoolHistory(0, 100);
  // The move's block 10 has time 1000 s; on Hedera its own swap is logged at consensus time 1000.418 s.
  h.add({ t: 998_000, price: 101, volumeUsd: 10, block: 9 });
  h.add({ t: 1_000_418, price: 102, volumeUsd: 10, block: 10 });
  h.add({ t: 1_002_100, price: 103, volumeUsd: 10, block: 11 });
  h.add({ t: 3_000_000, price: 104, volumeUsd: 10, block: 12 });
  // By time alone the move's own swap is in the path.
  assert.deepEqual(
    h.between(1_000_000, 2_000_000)?.points.map((p) => p.block),
    [10, 11],
  );
  const after = h.between(1_000_000, 2_000_000, 10);
  assert.equal(after?.startPrice, 102);
  assert.deepEqual(
    after?.points.map((p) => p.block),
    [11],
  );
});

test("history: hourly bars close each pool hour from swaps up to the snapshot's block, inside coverage only", () => {
  const h = new PoolHistory(1.5 * HOUR_MS, 100);
  h.add({ t: 1.8 * HOUR_MS, price: 101, volumeUsd: 10, block: 1 });
  h.add({ t: 2.5 * HOUR_MS, price: 102, volumeUsd: 20, block: 2 });
  h.add({ t: 2.9 * HOUR_MS, price: 103, volumeUsd: 5, block: 3 });
  // After the snapshot's block 3: its price and volume are never in that snapshot's bars.
  h.add({ t: 3.2 * HOUR_MS, price: 104, volumeUsd: 7, block: 4 });
  h.add({ t: 4.5 * HOUR_MS, price: 105, volumeUsd: 1, block: 5 });
  // Hours ending at 0 h and 1 h are before coverage (1.5 h): no known close, left out. The 2 h bar starts before
  // coverage, so its volume is the covered part only.
  assert.deepEqual(h.hourly(4 * HOUR_MS, 5, 3), [
    { end: 2 * HOUR_MS, price: 101, volumeUsd: 10, block: 1 },
    { end: 3 * HOUR_MS, price: 103, volumeUsd: 25, block: 3 },
    { end: 4 * HOUR_MS, price: 103, volumeUsd: 0, block: 3 },
  ]);
  assert.deepEqual(h.hourly(5 * HOUR_MS, 2, 5), [
    { end: 4 * HOUR_MS, price: 104, volumeUsd: 7, block: 4 },
    { end: 5 * HOUR_MS, price: 105, volumeUsd: 1, block: 5 },
  ]);
  // Before any swap the close is the anchor and the block 0.
  assert.deepEqual(new PoolHistory(0, 100).hourly(HOUR_MS, 1, 9), [
    { end: HOUR_MS, price: 100, volumeUsd: 0, block: 0 },
  ]);
  assert.deepEqual(h.hourly(4 * HOUR_MS, 0, 3), []);
});

test("history: under three covered hours both ratios stay 1", () => {
  const h = new PoolHistory(0, 100);
  h.add({ t: 30 * MINUTE_MS, price: 110, volumeUsd: 1000, block: 1 });
  const s = h.stats(2 * HOUR_MS);
  assert.equal(s.volume1hRatio, 1);
  assert.equal(s.volatility1hRatio, 1);
});

test("history: a last hour with twice the usual volume and swings reads 2x", () => {
  const h = new PoolHistory(0, 100);
  // Ten quiet hours: one $100 swap every 10 minutes, price alternating 100 / 101.
  for (let m = 5; m < 10 * 60; m += 10)
    h.add({ t: m * MINUTE_MS, price: Math.floor(m / 10) % 2 ? 101 : 100, volumeUsd: 100, block: m });
  // Hour 11: twice the volume and twice the log swing.
  for (let m = 10 * 60 + 5; m < 11 * 60; m += 10) {
    h.add({ t: m * MINUTE_MS, price: Math.floor(m / 10) % 2 ? 102.01 : 100, volumeUsd: 200, block: m });
  }
  const s = h.stats(11 * HOUR_MS);
  assert.ok(Math.abs(s.volume1hRatio - 2) < 0.01, `volume ratio ${s.volume1hRatio}`);
  // The hour's first return starts from the quiet price, so it lands a little under 2.
  assert.ok(s.volatility1hRatio > 1.8 && s.volatility1hRatio < 2.2, `volatility ratio ${s.volatility1hRatio}`);
  assert.ok(s.volatility24h > 0);
});

test("history: a pool that sat still has no usual level, so its next swap is not a sudden change", () => {
  const h = new PoolHistory(0, 100);
  h.add({ t: 5 * HOUR_MS + MINUTE_MS, price: 101, volumeUsd: 50, block: 1 });
  const s = h.stats(5 * HOUR_MS + 2 * MINUTE_MS);
  assert.equal(s.volume1hRatio, 1);
  assert.equal(s.volatility1hRatio, 1);
  // One quiet trade in the baseline is still not a usual level.
  h.add({ t: 6 * HOUR_MS, price: 101, volumeUsd: 1, block: 2 });
  assert.equal(h.stats(6 * HOUR_MS + 30 * MINUTE_MS).volume1hRatio, 1);
});

test("history: a huge swap after a thin but active baseline is capped, not Infinity", () => {
  const h = new PoolHistory(0, 100);
  for (let hour = 0; hour < 4; hour++) h.add({ t: hour * HOUR_MS + MINUTE_MS, price: 100, volumeUsd: 1, block: hour });
  h.add({ t: 4 * HOUR_MS + 10 * MINUTE_MS, price: 100, volumeUsd: 1e9, block: 9 });
  assert.equal(h.stats(4 * HOUR_MS + 20 * MINUTE_MS).volume1hRatio, MAX_RATIO);
});

test("history: steady trading that starts after a quiet stretch reads 1x, and a real shift still reads 2x", () => {
  // 24 covered hours, quiet for the first 20; then one $100 swap every 10 minutes, price alternating 100 / 101.
  const h = new PoolHistory(0, 100);
  const swap = (m: number, high: number, volumeUsd: number) =>
    h.add({ t: m * MINUTE_MS, price: Math.floor(m / 10) % 2 ? high : 100, volumeUsd, block: m });
  for (let m = 20 * 60 + 5; m < 24 * 60; m += 10) swap(m, 101, 100);
  const steady = h.stats(24 * HOUR_MS);
  assert.ok(Math.abs(steady.volume1hRatio - 1) < 0.01, `volume ratio ${steady.volume1hRatio}`);
  assert.ok(Math.abs(steady.volatility1hRatio - 1) < 0.2, `volatility ratio ${steady.volatility1hRatio}`);
  for (let m = 24 * 60 + 5; m < 25 * 60; m += 10) swap(m, 102.01, 200);
  const shift = h.stats(25 * HOUR_MS);
  assert.ok(Math.abs(shift.volume1hRatio - 2) < 0.01, `volume ratio ${shift.volume1hRatio}`);
  assert.ok(shift.volatility1hRatio > 1.8, `volatility ratio ${shift.volatility1hRatio}`);
});

test("history: prune keeps the last dropped price as the anchor", () => {
  const h = new PoolHistory(0, 100);
  h.add({ t: HOUR_MS, price: 120, volumeUsd: 1, block: 1 });
  h.add({ t: 40 * HOUR_MS, price: 130, volumeUsd: 1, block: 2 });
  h.prune(41 * HOUR_MS, 10 * HOUR_MS);
  assert.equal(h.size, 1);
  assert.equal(h.priceAt(32 * HOUR_MS), 120);
  assert.equal(h.coveredFrom, 31 * HOUR_MS);
});

// --- snapshot ----------------------------------------------------------------------------------------------------

test("snapshot hash: canonical JSON, same contents same hash, any change a new hash", () => {
  assert.equal(
    canonicalJson({ b: 1, a: { d: [1, { f: 2, e: 3 }], c: "x" } }),
    '{"a":{"c":"x","d":[1,{"e":3,"f":2}]},"b":1}',
  );
  const input = {
    chain: "unichain-sepolia" as const,
    poolId: POOL_ID,
    blockNumber: 10,
    observedAtMs: T0,
    sqrtPriceX96: priceToSqrtPriceX96(2000, 18, 6),
    tick: priceToTick(2000, 18, 6),
    liquidity: 10n ** 18n,
    price: 2000,
    reference: REFERENCE.read(),
    stats: { volume1hRatio: 1, volatility1hRatio: 1, volatility24h: 0.03 },
  };
  const a = buildSnapshot(input);
  const b = buildSnapshot({ ...input });
  assert.equal(a.hash, b.hash);
  const { hash, ...body } = a;
  assert.equal(snapshotHash(body), hash);
  assert.notEqual(buildSnapshot({ ...input, blockNumber: 11 }).hash, a.hash);
  // Same keys on both chains.
  const hedera = buildSnapshot({
    ...input,
    chain: "hedera-testnet",
    reference: { ...input.reference, source: "chainlink" },
  });
  assert.deepEqual(Object.keys(hedera).sort(), Object.keys(a).sort());
});

// --- logs --------------------------------------------------------------------------------------------------------

test("decode: Swap and VaultCreated logs", () => {
  const swap = decodeCollectorLog(swapLog({ price: 2000, block: 5, at: T0 }));
  assert.equal(swap?.kind, "swap");
  if (swap?.kind === "swap") {
    assert.equal(swap.poolId, POOL_ID);
    assert.ok(Math.abs(sqrtPriceX96ToPrice(swap.sqrtPriceX96, 18, 6) / 2000 - 1) < 1e-8);
  }
  const created = decodeCollectorLog(vaultCreatedLog(VAULT_A, POOL_ID, 6));
  assert.equal(created?.kind, "vault-created");
  if (created?.kind === "vault-created") assert.equal(created.vault.toLowerCase(), VAULT_A);
  assert.equal(
    decodeCollectorLog({ ...swapLog({ price: 1, block: 1, at: 1 }), topics: [`0x${"00".repeat(32)}`] }),
    null,
  );
});

type GetLogsArgs = { address: Address; topics: (Hex | Hex[] | null)[]; fromBlock: bigint; toBlock: bigint };

function rpcClient(head: { n: bigint }, calls: GetLogsArgs[], fail?: (args: GetLogsArgs) => boolean) {
  return {
    getBlockNumber: async () => head.n,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: 1_800_000_000n + blockNumber }),
    getLogs: async (args: GetLogsArgs) => {
      calls.push(args);
      if (fail?.(args)) throw new Error("429 too many requests");
      if (args.address === PM && args.fromBlock <= 950n && args.toBlock >= 950n) {
        return [
          {
            address: PM,
            topics: swapTopics(POOL_ID, SENDER),
            data: "0x",
            blockNumber: 950n,
            logIndex: 3,
            transactionHash: `0x${"11".repeat(32)}`,
          },
        ] as never;
      }
      if (args.address === FACTORY && args.fromBlock <= 950n && args.toBlock >= 950n) {
        return [
          {
            address: FACTORY,
            topics: vaultCreatedLog(VAULT_B, POOL_ID, 950).topics,
            data: "0x",
            blockNumber: 950n,
            logIndex: 1,
            transactionHash: `0x${"12".repeat(32)}`,
          },
        ] as never;
      }
      return [];
    },
  };
}

test("RpcLogSource: per range one topic-filtered eth_getLogs per filter, merged oldest first, block times", async () => {
  const calls: GetLogsArgs[] = [];
  const head = { n: 1000n };
  const source = new RpcLogSource({
    label: "rpc",
    filters: [poolSwapFilter(PM, [POOL_ID]), vaultCreatedFilter(FACTORY)],
    lookbackBlocks: 250,
    maxRange: 100,
    client: rpcClient(head, calls),
  });
  const first = await source.next();
  assert.deepEqual(
    calls.filter((c) => c.address === PM).map((c) => [Number(c.fromBlock), Number(c.toBlock)]),
    [
      [751, 850],
      [851, 950],
      [951, 1000],
    ],
  );
  assert.deepEqual(calls[0]?.topics, [SWAP_TOPIC, [POOL_ID]], "only our pool's swaps");
  assert.deepEqual(calls[1]?.topics, [VAULT_CREATED_TOPIC]);
  assert.deepEqual(
    first.map((l) => [l.address, l.logIndex]),
    [
      [FACTORY, 1],
      [PM, 3],
    ],
    "merged in block and log order",
  );
  assert.equal(first[1]?.timestampMs, (1_800_000_000 + 950) * 1000);
  assert.equal(source.caughtUp, true);
  head.n = 1003n;
  calls.length = 0;
  await source.next();
  assert.deepEqual(
    calls.filter((c) => c.address === PM).map((c) => [Number(c.fromBlock), Number(c.toBlock)]),
    [[1001, 1003]],
  );
});

test("RpcLogSource: a failed range keeps what was read before it and is retried; long backfills come in parts", async () => {
  const calls: GetLogsArgs[] = [];
  const head = { n: 1000n };
  let failing = true;
  const source = new RpcLogSource({
    label: "rpc",
    filters: [poolSwapFilter(PM, [POOL_ID])],
    lookbackBlocks: 250,
    maxRange: 100,
    client: rpcClient(head, calls, (args) => failing && args.fromBlock === 951n),
  });
  const first = await source.next();
  assert.equal(first.length, 1, "the swap at 950 is handed out although the next range failed");
  assert.equal(source.caughtUp, false);
  failing = false;
  calls.length = 0;
  await source.next();
  assert.deepEqual(
    calls.map((c) => [Number(c.fromBlock), Number(c.toBlock)]),
    [[951, 1000]],
    "resumes at the failed range",
  );
  assert.equal(source.caughtUp, true);

  // The first range failing is an error for the caller.
  const broken = new RpcLogSource({
    label: "rpc",
    filters: [poolSwapFilter(PM, [POOL_ID])],
    lookbackBlocks: 50,
    maxRange: 100,
    client: rpcClient({ n: 1000n }, [], () => true),
  });
  await assert.rejects(broken.next(), /429/);

  const parts = new RpcLogSource({
    label: "rpc",
    filters: [poolSwapFilter(PM, [POOL_ID])],
    lookbackBlocks: 250,
    maxRange: 100,
    maxRangesPerCall: 2,
    client: rpcClient({ n: 1000n }, []),
  });
  await parts.next();
  assert.equal(parts.caughtUp, false);
  await parts.next();
  assert.equal(parts.caughtUp, true);
});

test("MirrorLogSource: one query per filter (topic0, topic1), follows next links, keeps the emitter, resumes after the last log", async () => {
  const urls: string[] = [];
  const now = 1_800_000_000_000;
  const log = (address: string, ts: string, index: number) => ({
    address,
    data: "0x",
    index,
    topics: [SWAP_TOPIC],
    block_number: 7,
    transaction_hash: `0x${"22".repeat(32)}`,
    timestamp: ts,
  });
  const pages: Record<string, unknown> = {
    first: {
      logs: [log(PM, "1799999990.000000001", 0), log("0x0000000000000000000000000000000000000999", "1799999991.5", 0)],
      links: { next: "/api/v1/contracts/results/logs?page=2" },
    },
    "page=2": { logs: [log(PM.toUpperCase().replace("0X", "0x"), "1799999992.25", 1)], links: { next: null } },
    factory: { logs: [log(FACTORY, "1799999991.0", 0)], links: { next: null } },
    again: { logs: [], links: { next: null } },
  };
  const source = new MirrorLogSource({
    baseUrl: "https://mirror.test/",
    filters: [poolSwapFilter(PM, [POOL_ID]), vaultCreatedFilter(FACTORY)],
    lookbackMs: 60_000,
    now: () => now,
    label: "mirror",
    fetch: (async (url: string) => {
      urls.push(url);
      const key = url.includes("page=2")
        ? "page=2"
        : urls.length === 1
          ? "first"
          : url.includes(VAULT_CREATED_TOPIC) && urls.length === 3
            ? "factory"
            : "again";
      return new Response(JSON.stringify(pages[key]), { status: 200 });
    }) as typeof fetch,
  });
  const logs = await source.next();
  assert.deepEqual(
    logs.map((l) => [l.address.toLowerCase(), l.timestampMs]),
    [
      [PM, 1_799_999_990_000],
      [FACTORY, 1_799_999_991_000],
      [PM, 1_799_999_992_250],
    ],
    "other emitters dropped, filters merged in time order",
  );
  const first = new URL(urls[0] ?? "");
  assert.deepEqual(first.searchParams.getAll("topic0"), [SWAP_TOPIC]);
  assert.deepEqual(first.searchParams.getAll("topic1"), [POOL_ID]);
  assert.deepEqual(new URL(urls[2] ?? "").searchParams.getAll("topic0"), [VAULT_CREATED_TOPIC]);
  assert.deepEqual(first.searchParams.getAll("timestamp"), ["gt:1799999940.000000000", "lte:1800000000.000000000"]);
  assert.equal(first.searchParams.get("order"), "asc");
  assert.equal(source.caughtUp, true);
  await source.next();
  assert.equal(new URL(urls[3] ?? "").searchParams.getAll("timestamp")[0], "gt:1799999992.250000000");
});

test("MirrorLogSource: at the page cap the last timestamp is left for the next call", async () => {
  let call = 0;
  const source = new MirrorLogSource({
    baseUrl: "https://mirror.test",
    filters: [poolSwapFilter(PM, [POOL_ID])],
    lookbackMs: 60_000,
    maxPages: 1,
    now: () => 1_800_000_000_000,
    label: "mirror",
    fetch: (async () => {
      call++;
      const logs = [
        {
          address: PM,
          data: "0x",
          index: 0,
          topics: [SWAP_TOPIC],
          block_number: 1,
          transaction_hash: "0x01",
          timestamp: "1799999990.1",
        },
        {
          address: PM,
          data: "0x",
          index: 0,
          topics: [SWAP_TOPIC],
          block_number: 2,
          transaction_hash: "0x02",
          timestamp: "1799999991.1",
        },
      ];
      return new Response(JSON.stringify({ logs, links: { next: "/more" } }));
    }) as typeof fetch,
  });
  const logs = await source.next();
  assert.equal(call, 1);
  assert.deepEqual(
    logs.map((l) => l.blockNumber),
    [1],
  );
  assert.equal(source.caughtUp, false);
});

// --- collector ---------------------------------------------------------------------------------------------------

function makeCollector(source: FakeSource, now: { t: number }, state = { price: 2000, block: 100 }) {
  const client = poolClient(state);
  const logs: string[] = [];
  const collector = new ChainCollector({
    chain: "unichain-sepolia",
    poolManager: PM,
    factory: FACTORY,
    vaults: [VAULT_A],
    source,
    client,
    reference: REFERENCE,
    timeScale: 30,
    lookbackMs: 48 * MINUTE_MS,
    now: () => now.t,
    log: (m) => logs.push(m),
  });
  return { collector, logs, client, state };
}

test("collector: a swap updates the pool snapshot on the next poll, with a new hash", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  const { collector } = makeCollector(source, now);
  source.queue.push([swapLog({ price: 1990, block: 90, at: T0 - 10 * MINUTE_MS })]); // backfill
  await collector.start([WATCH]);
  const backfilled = collector.snapshot(POOL_ID);
  assert.ok(backfilled, "backfill builds a snapshot");
  assert.equal(backfilled.blockNumber, 100, "the state read is newer than the backfilled swap");

  now.t = T0 + 5_000;
  source.queue.push([swapLog({ price: 2010, block: 104, at: T0 + 2_000 })]);
  await collector.poll();
  const snap = collector.snapshot(POOL_ID) as PoolSnapshot;
  assert.equal(snap.blockNumber, 104);
  assert.ok(Math.abs(snap.price / 2010 - 1) < 1e-8);
  assert.notEqual(snap.hash, backfilled.hash);
  assert.equal(snap.reference.source, "mainnet-replay");
  assert.equal(collector.status().pools[0]?.lastSwapLagSec, 3);
  assert.equal(collector.lastSwapBlock(POOL_ID), 104);
});

test("collector: the council's hourly bars end at the snapshot of that block and never use a later swap", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  const { collector, state } = makeCollector(source, now);
  // Replay at 30x: one pool hour is two wall minutes.
  source.queue.push([
    swapLog({ price: 1980, block: 80, at: T0 - 30 * MINUTE_MS }),
    swapLog({ price: 1990, block: 90, at: T0 - MINUTE_MS }),
  ]);
  await collector.start([WATCH]);
  const first = collector.snapshot(POOL_ID) as PoolSnapshot;
  const bars = collector.hourly(POOL_ID, 48, first.blockNumber);
  // 48 wall minutes of look-back = 24 pool hours, all covered, plus the close at the start of coverage (so the 24h
  // change has its day-ago price); the last bar ends when the snapshot was taken.
  assert.equal(bars.length, 25);
  assert.equal(bars[0]?.volumeUsd, 0);
  assert.equal(bars.at(-1)?.t, first.observedAt);
  assert.equal(Date.parse(bars.at(-1)?.t ?? "") - Date.parse(bars.at(-2)?.t ?? ""), 2 * MINUTE_MS);
  assert.ok(Math.abs((bars.at(-1)?.price ?? 0) / 1990 - 1) < 1e-8);
  assert.ok(Math.abs((bars.at(-2)?.price ?? 0) / 1980 - 1) < 1e-8, "the block 90 swap is in the last pool hour only");
  assert.equal(bars.at(-1)?.block, 90);

  now.t = T0 + 30_000;
  source.queue.push([swapLog({ price: 2050, block: 104, at: T0 + 20_000 })]);
  await collector.poll();
  // The pool moved on; a meeting on the first snapshot still sees nothing after its block.
  const late = collector.hourly(POOL_ID, 48, first.blockNumber);
  assert.ok(late.every((b) => b.block <= first.blockNumber && Math.abs(b.price / 2050 - 1) > 1e-3));
  assert.equal(late.at(-1)?.t, first.observedAt, "a newer snapshot does not move the end of an older one's bars");
  const fresh = collector.hourly(POOL_ID, 48, 104);
  assert.ok(Math.abs((fresh.at(-1)?.price ?? 0) / 2050 - 1) < 1e-8);
  assert.equal(fresh.at(-1)?.t, new Date(now.t).toISOString());
  assert.equal(collector.hourly(POOL_ID, 48, 95).at(-1)?.t, new Date(now.t).toISOString(), "no snapshot at 95: now");
  assert.throws(() => collector.hourly(OTHER_POOL, 24, 104), /not watched/);

  // 511 snapshots later the last 512 blocks are remembered: 104 still is, the first one's (100) is not.
  for (let i = 1; i <= 511; i++) {
    now.t += 2_000;
    state.block = 104 + i;
    await collector.refresh(POOL_ID);
  }
  assert.equal(collector.snapshot(POOL_ID)?.blockNumber, 615);
  assert.equal(collector.hourly(POOL_ID, 48, 104).at(-1)?.t, new Date(T0 + 30_000).toISOString(), "still remembered");
  assert.equal(collector.hourly(POOL_ID, 48, first.blockNumber).at(-1)?.t, new Date(now.t).toISOString());
});

test("collector: swaps on other pools or contracts, and vaults from other factories, are ignored", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  const { collector } = makeCollector(source, now);
  source.queue.push([]);
  await collector.start([WATCH]);
  source.queue.push([
    swapLog({ poolId: OTHER_POOL, price: 5, block: 101, at: T0 }),
    swapLog({ price: 5, block: 101, at: T0, address: "0x00000000000000000000000000000000000000cc" }),
    vaultCreatedLog(VAULT_B, POOL_ID, 101),
    vaultCreatedLog(VAULT_C, OTHER_POOL, 101),
    vaultCreatedLog("0x000000000000000000000000000000000000d004", POOL_ID, 101, SENDER),
  ]);
  await collector.poll();
  assert.equal(collector.lastSwapBlock(POOL_ID), 0);
  assert.deepEqual(collector.vaults().sort(), [VAULT_A, VAULT_B].sort());
});

test("collector: new vaults past the cap are not watched; configured ones always are", async () => {
  const source = new FakeSource();
  const { client } = makeCollector(new FakeSource(), { t: T0 });
  const logs: string[] = [];
  const collector = new ChainCollector({
    chain: "unichain-sepolia",
    poolManager: PM,
    factory: FACTORY,
    vaults: [VAULT_A],
    maxVaults: 1,
    source,
    client,
    reference: REFERENCE,
    timeScale: 30,
    lookbackMs: HOUR_MS,
    now: () => T0,
    log: (m) => logs.push(m),
  });
  source.queue.push([vaultCreatedLog(VAULT_B, POOL_ID, 1), vaultCreatedLog(VAULT_C, POOL_ID, 2)]);
  await collector.start([WATCH]);
  assert.deepEqual(collector.vaults().sort(), [VAULT_A, VAULT_B].sort());
  assert.ok(logs.some((l) => l.includes("not watched")));
});

test("collector: no reference price, no snapshot, and the status says why", async () => {
  const source = new FakeSource();
  const collector = new ChainCollector({
    chain: "hedera-testnet",
    poolManager: PM,
    source,
    client: makeCollector(new FakeSource(), { t: T0 }).client,
    reference: { read: () => null },
    timeScale: 1,
    lookbackMs: HOUR_MS,
    now: () => T0,
    log: () => {},
  });
  source.queue.push([]);
  await collector.start([WATCH]);
  assert.equal(await collector.refresh(POOL_ID), null);
  assert.match(collector.status().pools[0]?.waiting ?? "", /no reference price/);
});

test("collector: a long backfill is read to the end before the first snapshot", async () => {
  const source = new FakeSource();
  const { collector } = makeCollector(source, { t: T0 });
  source.behind = 2;
  source.queue.push(
    [swapLog({ price: 1990, block: 80, at: T0 - 30 * MINUTE_MS })],
    [swapLog({ price: 1995, block: 85, at: T0 - 20 * MINUTE_MS })],
  );
  await collector.start([WATCH]);
  assert.equal(collector.status().pools[0]?.swapsInHistory, 2);
  assert.equal(collector.lastSwapBlock(POOL_ID), 85);
});

test("collector: a backfill that fails part way is not started, and the retry keeps the parts already read", async () => {
  class FlakySource extends FakeSource {
    calls = 0;
    override async next(): Promise<ChainLog[]> {
      if (++this.calls === 2) throw new Error("range 2 failed");
      return super.next();
    }
  }
  const source = new FlakySource();
  const { collector } = makeCollector(source, { t: T0 });
  source.behind = 2;
  source.queue.push(
    [swapLog({ price: 1990, block: 80, at: T0 - 30 * MINUTE_MS })],
    [swapLog({ price: 1995, block: 85, at: T0 - 20 * MINUTE_MS })],
  );
  await assert.rejects(collector.start([WATCH]), /range 2 failed/);
  assert.equal(collector.started, false, "no wake checks on a half-read backfill");
  assert.equal(collector.snapshot(POOL_ID), null);
  await collector.start([WATCH]);
  assert.equal(collector.started, true);
  assert.equal(collector.status().pools[0]?.swapsInHistory, 2, "the first part survived the failure");
  assert.equal(collector.lastSwapBlock(POOL_ID), 85);
});

test("collector: a successful poll after a failure clears the error", async () => {
  const source = new FakeSource();
  const { collector } = makeCollector(source, { t: T0 });
  source.queue.push([]);
  await collector.start([WATCH]);
  collector.fail("poll failed: mirror node 503");
  assert.equal(collector.status().state, "error");
  await collector.poll();
  assert.equal(collector.status().state, "running");
  assert.equal(collector.status().reason, undefined);
});

test("collector: older vaults come back from the factory scan after a restart, a part per poll", async () => {
  const source = new FakeSource();
  const discovery = new FakeSource();
  const logs: string[] = [];
  const collector = new ChainCollector({
    chain: "unichain-sepolia",
    poolManager: PM,
    factory: FACTORY,
    source,
    discovery,
    client: poolClient({ price: 2000, block: 100 }),
    reference: REFERENCE,
    timeScale: 30,
    lookbackMs: HOUR_MS,
    now: () => T0,
    log: (m) => logs.push(m),
  });
  source.queue.push([]);
  await collector.start([WATCH]);
  discovery.behind = 2;
  discovery.queue.push([vaultCreatedLog(VAULT_B, POOL_ID, 3)], [vaultCreatedLog(VAULT_C, OTHER_POOL, 4)]);
  discovery.failNext = true;
  await collector.poll(); // scan error: logged, live feed fine
  assert.equal(collector.status().state, "running");
  await collector.poll();
  assert.deepEqual(collector.vaults(), [VAULT_B]);
  await collector.poll();
  assert.ok(logs.some((l) => l.startsWith("older vaults scanned")));
  discovery.queue.push([vaultCreatedLog(VAULT_C, POOL_ID, 5)]);
  await collector.poll();
  assert.deepEqual(collector.vaults(), [VAULT_B], "the scan stops once caught up");
});

// --- wake check --------------------------------------------------------------------------------------------------

function snapshotAt(price: number, extra: Partial<PoolSnapshot> = {}): PoolSnapshot {
  return {
    ...buildSnapshot({
      chain: "unichain-sepolia",
      poolId: POOL_ID,
      blockNumber: 1,
      observedAtMs: T0,
      sqrtPriceX96: priceToSqrtPriceX96(price, 18, 6),
      tick: priceToTick(price, 18, 6),
      liquidity: 1n,
      price,
      reference: REFERENCE.read(),
      stats: { volume1hRatio: 1, volatility1hRatio: 1, volatility24h: 0.02 },
    }),
    ...extra,
  };
}

/** A vault with its range at 1900..2100 (in pool price), tier 2, preset 2 (Normal: 1%, 30 min). */
function vaultView(extra: Partial<VaultView> = {}): VaultView {
  return {
    vault: VAULT_A,
    poolId: POOL_ID,
    hasRange: true,
    tickLower: priceToTick(1900, 18, 6),
    tickUpper: priceToTick(2100, 18, 6),
    tier: 2,
    tierCeiling: 2,
    lastMoveAt: 0,
    cooldownSec: 900,
    agent: "0x00000000000000000000000000000000000a9e17",
    ...extra,
  };
}

const NORMAL = presetById(2);

test("toEdge: fraction of price to the nearest edge", () => {
  const lower = priceToTick(1900, 18, 6);
  const upper = priceToTick(2100, 18, 6);
  const mid = priceToTick(2079, 18, 6);
  assert.ok(Math.abs(toEdge(mid, lower, upper) - (2100 - 2079) / 2079) < 2e-4);
});

test("wake: out of range, near the edge per preset, market shift, and quiet", () => {
  const check = (price: number, preset = NORMAL, extra: Partial<PoolSnapshot> = {}) =>
    checkWake({
      now: T0,
      vault: vaultView(),
      snapshot: snapshotAt(price, extra),
      preset,
      memory: newVaultMemory(T0),
    }).reasons;
  assert.deepEqual(check(2150), ["out-of-range"]);
  assert.deepEqual(check(2085), ["near-edge"], "0.7% to the edge, Normal wakes at 1%");
  assert.deepEqual(check(2085, presetById(3)), [], "Active wakes at 0.5%");
  assert.deepEqual(check(2070, presetById(0)), ["near-edge"], "Watch wakes at 2%");
  assert.deepEqual(check(2000), []);
  assert.deepEqual(check(2000, NORMAL, { volume1hRatio: 2.1 }), ["market-shift"]);
  assert.deepEqual(check(2000, NORMAL, { volatility1hRatio: 2 }), ["market-shift"]);
  assert.deepEqual(check(2150, NORMAL, { volume1hRatio: 3 }), ["out-of-range", "market-shift"]);
  // Before the first deposit there is no range to watch.
  assert.deepEqual(
    checkWake({
      now: T0,
      vault: vaultView({ hasRange: false }),
      snapshot: snapshotAt(2150),
      preset: NORMAL,
      memory: newVaultMemory(T0),
    }).reasons,
    [],
  );
});

test("wake: a signal wakes once; it wakes again only after clearing and coming back", () => {
  const memory = newVaultMemory(T0);
  const at = (minutes: number, price: number) =>
    checkWake({
      now: T0 + minutes * MINUTE_MS,
      vault: vaultView(),
      snapshot: snapshotAt(price),
      preset: NORMAL,
      memory,
      gapMs: 0, // the meeting gap has its own test
    }).reasons;
  assert.deepEqual(at(1, 2085), ["near-edge"]);
  memory.lastMeeting = { at: T0 + 1.5 * MINUTE_MS };
  assert.deepEqual(at(2, 2085), [], "the meeting handled it");
  assert.deepEqual(at(3, 2000), []);
  assert.deepEqual(at(4, 2085), ["near-edge"], "came back");
});

test("wake: during the contract cooldown signals are ignored and logged once, then wake when it ends", () => {
  const memory = newVaultMemory(T0);
  // Moved 5 minutes ago; tier 2's cooldown read from the vault is 900 s.
  const vault = vaultView({ lastMoveAt: (T0 - 5 * MINUTE_MS) / 1000, cooldownSec: 900 });
  const at = (minutes: number, price: number) =>
    checkWake({
      now: T0 + minutes * MINUTE_MS,
      vault,
      snapshot: snapshotAt(price),
      preset: NORMAL,
      memory,
    });
  const first = at(0, 2150);
  assert.deepEqual(first.reasons, []);
  assert.equal(first.entries.length, 1);
  const entry = first.entries[0];
  assert.equal(entry?.kind, "ignored");
  if (entry?.kind === "ignored") {
    assert.equal(entry.signal, "out-of-range");
    assert.equal(entry.cooldownSec, 900);
    assert.equal(entry.readyAt, new Date(T0 + 10 * MINUTE_MS).toISOString());
  }
  assert.equal(at(1, 2150).entries.length, 0, "logged once");
  const after = at(10, 2150);
  assert.deepEqual(after.reasons, ["out-of-range"], "still out of range when the cooldown ends");
  // Tier 0 has no cooldown in the contract: nothing is ignored.
  const tier0 = checkWake({
    now: T0,
    vault: vaultView({ tier: 0, cooldownSec: 0, lastMoveAt: T0 / 1000 - 60 }),
    snapshot: snapshotAt(2150),
    preset: NORMAL,
    memory: newVaultMemory(T0),
  });
  assert.deepEqual(tier0.reasons, ["out-of-range"]);
});

test("wake: after a range move, leaving the new range is a new signal: ignored during the cooldown, then wakes", () => {
  const memory = newVaultMemory(T0);
  const check = (minutes: number, vault: VaultView, price: number) =>
    checkWake({
      now: T0 + minutes * MINUTE_MS,
      vault,
      snapshot: snapshotAt(price),
      preset: NORMAL,
      memory,
      gapMs: 0, // the meeting gap has its own test
    });
  const old = vaultView();
  assert.deepEqual(check(0, old, 2150).reasons, ["out-of-range"]);
  memory.lastMeeting = { at: T0 + 1000 };
  // The meeting moved the range to 2050..2250; by the next check the price already left it.
  const moved = vaultView({
    tickLower: priceToTick(2050, 18, 6),
    tickUpper: priceToTick(2250, 18, 6),
    lastMoveAt: (T0 + 30_000) / 1000,
    cooldownSec: 900,
  });
  const during = check(1, moved, 2260);
  assert.deepEqual(during.reasons, []);
  assert.equal(during.entries[0]?.kind === "ignored" && during.entries[0].signal, "out-of-range");
  assert.deepEqual(check(16, moved, 2260).reasons, ["out-of-range"], "wakes when the cooldown ends");
});

test("wake: nothing wakes on a timer; a quiet vault holds by rule, noted once per preset interval", () => {
  const memory = newVaultMemory(T0);
  const run = (minutes: number, price = 2000) =>
    checkWake({
      now: T0 + minutes * MINUTE_MS,
      vault: vaultView(),
      snapshot: snapshotAt(price),
      preset: NORMAL,
      memory,
    });
  // In range, no signal, no meeting yet: no meeting at any time, a rule hold in the log every 30 minutes (Normal).
  assert.deepEqual(run(29), { reasons: [], entries: [] });
  const note = run(30);
  assert.deepEqual(note.reasons, []);
  assert.deepEqual(note.entries, [{ kind: "rule-hold", detail: "in range, no signal: hold by rule, no meeting" }]);
  assert.deepEqual(run(31), { reasons: [], entries: [] });
  for (let minutes = 32; minutes <= 24 * 60; minutes++) assert.deepEqual(run(minutes).reasons, [], `minute ${minutes}`);
  // A signal the last meeting already handled stays handled: the note says so, and still no meeting.
  const parked = newVaultMemory(T0);
  const at = (minutes: number) =>
    checkWake({
      now: T0 + minutes * MINUTE_MS,
      vault: vaultView(),
      snapshot: snapshotAt(2150),
      preset: NORMAL,
      memory: parked,
    });
  assert.deepEqual(at(0).reasons, ["out-of-range"]);
  parked.lastMeeting = { at: T0 + MINUTE_MS };
  parked.quietFrom = T0 + MINUTE_MS;
  for (let minutes = 2; minutes < 31; minutes++) assert.deepEqual(at(minutes), { reasons: [], entries: [] });
  const held = at(31);
  assert.deepEqual(held.reasons, []);
  assert.equal(held.entries[0]?.kind, "rule-hold");
  assert.match(held.entries[0]?.detail ?? "", /^tick -?\d+ outside .*, already met on: hold by rule, no meeting$/);
  for (const preset of PRESETS) assert.ok(preset.ruleCheckMin >= 15);
});

test("wake: an automatic wake waits 30 minutes from the last meeting (the owner's included), logged once", () => {
  const memory = newVaultMemory(T0);
  const at = (minutes: number, price: number, extra: Partial<PoolSnapshot> = {}) =>
    checkWake({
      now: T0 + minutes * MINUTE_MS,
      vault: vaultView(),
      snapshot: snapshotAt(price, extra),
      preset: NORMAL,
      memory,
    });
  // The owner's chat opened a meeting at minute 0 (WakeLoop.meetingStarted).
  memory.lastMeeting = { at: T0 };
  const early = at(5, 2085);
  assert.deepEqual(early.reasons, []);
  assert.equal(early.entries.length, 1);
  const entry = early.entries[0];
  assert.equal(entry?.kind, "deferred");
  if (entry?.kind === "deferred") {
    assert.equal(entry.signal, "near-edge");
    assert.equal(entry.gapMin, 30);
    assert.equal(entry.readyAt, new Date(T0 + 30 * MINUTE_MS).toISOString());
    assert.match(entry.detail, /meet from .* if it is still on \(30 min between meetings\)$/);
  }
  assert.deepEqual(at(6, 2085), { reasons: [], entries: [] }, "logged once");
  // A second signal during the gap is logged once too.
  const shift = at(7, 2085, { volume1hRatio: 3 });
  assert.deepEqual(
    shift.entries.map((e) => e.kind === "deferred" && e.signal),
    ["market-shift"],
  );
  assert.deepEqual(at(29, 2085, { volume1hRatio: 3 }).reasons, []);
  assert.deepEqual(at(30, 2085, { volume1hRatio: 3 }).reasons, ["near-edge", "market-shift"], "still on: wakes");
  // A signal that cleared during the gap does not wake when it ends.
  const cleared = newVaultMemory(T0);
  cleared.lastMeeting = { at: T0 };
  const run = (minutes: number, price: number) =>
    checkWake({
      now: T0 + minutes * MINUTE_MS,
      vault: vaultView(),
      snapshot: snapshotAt(price),
      preset: NORMAL,
      memory: cleared,
    }).reasons;
  assert.deepEqual(run(5, 2150), []);
  assert.deepEqual(run(10, 2000), []);
  assert.deepEqual(run(30, 2000), []);
  // No meeting yet: nothing to wait for.
  assert.deepEqual(
    checkWake({
      now: T0,
      vault: vaultView(),
      snapshot: snapshotAt(2150),
      preset: NORMAL,
      memory: newVaultMemory(T0),
    }).reasons,
    ["out-of-range"],
  );
});

test("wake: a cooldown that ends inside the meeting gap hands the signal on to the gap, logged once each", () => {
  const memory = newVaultMemory(T0);
  // A meeting at minute 0 moved the range half a minute later; tier 2 cools down for 15 minutes.
  memory.lastMeeting = { at: T0 };
  const moved = vaultView({ lastMoveAt: (T0 + 30_000) / 1000, cooldownSec: 900 });
  const at = (minutes: number) =>
    checkWake({ now: T0 + minutes * MINUTE_MS, vault: moved, snapshot: snapshotAt(2150), preset: NORMAL, memory });
  const cooling = at(1);
  assert.deepEqual(
    cooling.entries.map((e) => e.kind),
    ["ignored"],
  );
  assert.deepEqual(at(10).entries, [], "logged once");
  // The cooldown is over at 15.5 minutes; the gap from the meeting runs to 30.
  const waiting = at(16);
  assert.deepEqual(waiting.reasons, []);
  assert.equal(waiting.entries.length, 1);
  const entry = waiting.entries[0];
  assert.ok(entry?.kind === "deferred" && entry.signal === "out-of-range");
  assert.equal(entry.readyAt, new Date(T0 + 30 * MINUTE_MS).toISOString());
  assert.deepEqual(at(20).entries, [], "logged once");
  assert.deepEqual(at(30).reasons, ["out-of-range"], "still out when the gap ends: wakes");
});

test("wake: after a restart the memory starts from the last meeting on the topic: what it woke for stays handled", () => {
  const check = (memory: VaultMemory, minutes: number, view = vaultView(), extra: Partial<PoolSnapshot> = {}) =>
    checkWake({
      now: T0 + minutes * MINUTE_MS,
      vault: view,
      snapshot: snapshotAt(2150, extra),
      preset: NORMAL,
      memory,
    });
  const last: LastMeeting = { at: T0 - 10 * MINUTE_MS, wake: "out-of-range" };
  // The restart came 10 minutes after a meeting woken by out-of-range that held; the price is still out.
  const parked = restoredMemory(T0, last);
  assert.deepEqual(check(parked, 0), { reasons: [], entries: [] }, "handled: no meeting, nothing deferred");
  assert.deepEqual(check(parked, 5).reasons, []);
  assert.equal(check(parked, 30).entries[0]?.kind, "rule-hold", "only the rule-hold note, as before the restart");
  // A signal that meeting did not wake for is new, and the gap still counts from the meeting on the topic.
  const shift = restoredMemory(T0, last);
  const deferred = check(shift, 0, vaultView(), { volume1hRatio: 3 });
  assert.deepEqual(deferred.reasons, []);
  assert.deepEqual(
    deferred.entries.map((e) => e.kind === "deferred" && [e.signal, e.readyAt]),
    [["market-shift", new Date(T0 + 20 * MINUTE_MS).toISOString()]],
  );
  assert.deepEqual(check(shift, 20, vaultView(), { volume1hRatio: 3 }).reasons, ["market-shift"]);
  // The range moved after that meeting: out of the new range is new, and waits for the gap.
  const afterMove = restoredMemory(T0, last);
  const newRange = vaultView({ lastMoveAt: (T0 - 9 * MINUTE_MS) / 1000, cooldownSec: 0 });
  assert.equal(check(afterMove, 0, newRange).entries[0]?.kind, "deferred");
  assert.deepEqual(check(afterMove, 20, newRange).reasons, ["out-of-range"]);
  // A market shift the meeting woke for stays handled too.
  const shifted = restoredMemory(T0, { at: T0 - 10 * MINUTE_MS, wake: "market-shift" });
  assert.deepEqual(check(shifted, 0, vaultView({ tickUpper: priceToTick(2300, 18, 6) }), { volume1hRatio: 3 }), {
    reasons: [],
    entries: [],
  });
  // The owner's meeting long ago: the signal on now is new and, past the gap, wakes at once.
  const asked = restoredMemory(T0, { at: T0 - 40 * MINUTE_MS, wake: "user-request" });
  assert.deepEqual(check(asked, 0).reasons, ["out-of-range"]);
});

// --- queue -------------------------------------------------------------------------------------------------------

test("queue: out of range first, one meeting per vault, wakes during a meeting run next", async () => {
  const started: string[] = [];
  const release = new Map<string, () => void>();
  let t = T0;
  const queue = new MeetingQueue({
    concurrency: 1,
    now: () => t++,
    log: () => {},
    run: (job) =>
      new Promise<void>((resolve) => {
        started.push(`${job.vault}:${job.reasons.join("+")}`);
        release.set(job.vault, resolve);
      }),
  });
  const job = (vault: Address, reason: "routine" | "near-edge" | "out-of-range" | "market-shift") => ({
    chain: "unichain-sepolia" as const,
    vault,
    poolId: POOL_ID,
    reasons: [reason],
  });
  assert.equal(queue.enqueue(job(VAULT_A, "routine")), "queued"); // starts at once (free slot)
  assert.equal(queue.enqueue(job(VAULT_B, "near-edge")), "queued");
  assert.equal(queue.enqueue(job(VAULT_C, "out-of-range")), "queued");
  assert.equal(queue.enqueue(job(VAULT_B, "market-shift")), "merged");
  assert.equal(queue.enqueue(job(VAULT_A, "out-of-range")), "next", "A is in a meeting");
  assert.deepEqual(
    queue.order().map((j) => j.vault),
    [VAULT_C, VAULT_B],
  );
  assert.deepEqual(queue.order()[1]?.reasons, ["near-edge", "market-shift"]);
  release.get(VAULT_A)?.();
  await new Promise((r) => setImmediate(r));
  // A's next meeting (out-of-range) arrived later than C's but outranks B; C was first in.
  assert.deepEqual(
    queue.order().map((j) => j.vault),
    [VAULT_A, VAULT_B],
  );
  assert.equal(started.at(-1), `${VAULT_C}:out-of-range`);
  release.get(VAULT_C)?.();
  await new Promise((r) => setImmediate(r));
  release.get(VAULT_A)?.();
  await new Promise((r) => setImmediate(r));
  release.get(VAULT_B)?.();
  await queue.idle();
  assert.deepEqual(started, [
    `${VAULT_A}:routine`,
    `${VAULT_C}:out-of-range`,
    `${VAULT_A}:out-of-range`,
    `${VAULT_B}:near-edge+market-shift`,
  ]);
});

test("queue: concurrency cap and a failing meeting frees the vault", async () => {
  let running = 0;
  let peak = 0;
  const queue = new MeetingQueue({
    concurrency: 2,
    log: () => {},
    run: async (job) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      if (job.vault === VAULT_B) throw new Error("boom");
    },
  });
  for (const vault of [VAULT_A, VAULT_B, VAULT_C]) {
    queue.enqueue({ chain: "hedera-testnet", vault, poolId: POOL_ID, reasons: ["routine"] });
  }
  await queue.idle();
  assert.equal(peak, 2);
  assert.equal(
    queue.enqueue({ chain: "hedera-testnet", vault: VAULT_B, poolId: POOL_ID, reasons: ["routine"] }),
    "queued",
  );
  await queue.idle();
});

// --- wake loop ---------------------------------------------------------------------------------------------------

test("wake loop: reads vaults, logs wakes and ignored signals, queues out-of-range first", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  const { collector, client, state } = makeCollector(source, now, { price: 2150, block: 100 });
  source.queue.push([vaultCreatedLog(VAULT_B, POOL_ID, 99), vaultCreatedLog(VAULT_C, POOL_ID, 99)]);
  await collector.start([WATCH]);
  const views: Record<string, VaultView> = {
    // In range near the upper edge? No: the price is 2150, so A (1900..2100) is out of range.
    [VAULT_A]: vaultView({ vault: VAULT_A }),
    // B: 2000..2160, 0.5% to the edge: near-edge.
    [VAULT_B]: vaultView({ vault: VAULT_B, tickLower: priceToTick(2000, 18, 6), tickUpper: priceToTick(2160, 18, 6) }),
    // C: out of range but moved 2 minutes ago (tier 3: 300 s cooldown from the contract).
    [VAULT_C]: vaultView({ vault: VAULT_C, tier: 3, cooldownSec: 300, lastMoveAt: (T0 - 2 * MINUTE_MS) / 1000 }),
  };
  const started: string[] = [];
  let release: () => void = () => {};
  const queue = new MeetingQueue({
    concurrency: 1,
    log: () => {},
    now: () => now.t,
    run: (job) =>
      new Promise((resolve) => {
        started.push(job.vault);
        release = resolve;
      }),
  });
  const loop = new WakeLoop({
    chains: [{ collector, client }],
    queue,
    now: () => now.t,
    log: () => {},
    readVault: async (_client, vault) => views[vault.toLowerCase()] as VaultView,
  });
  // Checked in the order A, B, C; A's out-of-range goes ahead of B's near-edge in the queue.
  await loop.tick();
  const records = loop.records();
  assert.deepEqual(
    records.map((r) => [r.vault, r.kind]),
    [
      [VAULT_A, "wake"],
      [VAULT_B, "wake"],
      [VAULT_C, "ignored"],
    ],
  );
  assert.equal(records[2]?.kind === "ignored" && records[2].readyAt, new Date(T0 + 3 * MINUTE_MS).toISOString());
  assert.ok(records.every((r) => r.snapshotHash === collector.snapshot(POOL_ID)?.hash));
  assert.deepEqual(started, [VAULT_A]);
  assert.deepEqual(
    queue.order().map((j) => j.vault),
    [VAULT_B],
  );
  // The price stays; after the cooldown C wakes and, being out of range, goes ahead of B.
  now.t = T0 + 4 * MINUTE_MS;
  state.block = 101;
  await loop.tick();
  assert.deepEqual(
    queue.order().map((j) => [j.vault, j.reasons[0]]),
    [
      [VAULT_C, "out-of-range"],
      [VAULT_B, "near-edge"],
    ],
  );
  assert.equal(
    loop.records().filter((r) => r.vault === VAULT_B).length,
    1,
    "B is already lined up for near-edge: not woken and logged again every pass",
  );
  release();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, [VAULT_A, VAULT_C]);
});

test("wake loop: the owner's chat meeting (outside the queue) starts the 30-minute gap for automatic wakes", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  // In range (1900..2100) at 2000: nothing to wake for.
  const { collector, client, state } = makeCollector(source, now, { price: 2000, block: 100 });
  source.queue.push([]);
  await collector.start([WATCH]);
  const jobs: MeetingJob[] = [];
  let loop: WakeLoop | null = null;
  const queue = new MeetingQueue({
    concurrency: 1,
    log: () => {},
    now: () => now.t,
    run: async (job) => {
      loop?.meetingStarted(job);
      jobs.push(job);
    },
  });
  loop = new WakeLoop({
    chains: [{ collector, client }],
    queue,
    now: () => now.t,
    log: () => {},
    readVault: async () => vaultView(),
  });
  const settle = () => new Promise((r) => setImmediate(r));
  await loop.tick();
  assert.deepEqual(loop.records(), [], "in range, no signal: no meeting and nothing to note yet");
  // The owner's chat meets in the vault's turn, not through the queue, and tells the loop as it starts
  // (ChatTurns' meetingStarted, through CollectorService.meetingStarted).
  loop.meetingStarted({ chain: "unichain-sepolia", vault: VAULT_A });
  // Five minutes later the price leaves the range: the automatic wake waits for the gap, logged once.
  now.t = T0 + 5 * MINUTE_MS;
  state.price = 2150;
  await collector.poll();
  await loop.tick();
  now.t = T0 + 6 * MINUTE_MS;
  await loop.tick();
  await settle();
  assert.equal(jobs.length, 0);
  assert.deepEqual(
    loop.records().map((r) => r.kind),
    ["deferred"],
  );
  // 30 minutes after the chat's meeting the price is still out: the check wakes the agents.
  now.t = T0 + 30 * MINUTE_MS;
  await loop.tick();
  await settle();
  assert.deepEqual(
    jobs.map((j) => j.reasons),
    [["out-of-range"]],
  );
  // The owner chats inside the new gap: nothing holds the owner back, and the gap starts again from it.
  now.t = T0 + 35 * MINUTE_MS;
  loop.meetingStarted({ chain: "unichain-sepolia", vault: VAULT_A });
  // Still out of range, but met on: no automatic meeting, only the rule-hold note (Normal: every 30 minutes).
  now.t = T0 + 70 * MINUTE_MS;
  await loop.tick();
  await settle();
  assert.equal(jobs.length, 1);
  assert.equal(loop.records().at(-1)?.kind, "rule-hold");
});

test("wake loop: a failed meeting is not the last meeting: its signal and a new vault's first meeting try again 5 minutes on", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  // Out of range (1900..2100) at 2150 from the start.
  const { collector, client, state } = makeCollector(source, now, { price: 2150, block: 100 });
  source.queue.push([]);
  await collector.start([WATCH]);
  const jobs: MeetingJob[] = [];
  const failing: boolean[] = [];
  const settle = () => new Promise((r) => setImmediate(r));
  const loopWith = (lastMeeting?: () => LastMeeting | null | undefined) => {
    let loop: WakeLoop | null = null;
    const queue = new MeetingQueue({
      concurrency: 1,
      log: () => {},
      now: () => now.t,
      // As CollectorService runs a job: a meeting that rejects tells the loop it failed.
      run: async (job) => {
        const failed = loop?.meetingStarted(job);
        jobs.push(job);
        if (failing.shift()) {
          failed?.();
          throw new Error("Requested resource not found. Details: block not found");
        }
      },
    });
    loop = new WakeLoop({
      chains: [{ collector, client }],
      queue,
      now: () => now.t,
      log: () => {},
      readVault: async () => vaultView({ cooldownSec: 0 }),
      ...(lastMeeting ? { lastMeeting } : {}),
    });
    return loop;
  };
  const at = async (loop: WakeLoop, minute: number) => {
    now.t = T0 + minute * MINUTE_MS;
    await loop.tick();
    await settle();
  };

  const loop = loopWith();
  failing.push(true);
  await at(loop, 0);
  assert.deepEqual(
    jobs.map((j) => j.reasons),
    [["out-of-range"]],
  );
  // The meeting failed: no 30-minute gap from it, but no new try before 5 minutes, logged once.
  await at(loop, 1);
  await at(loop, 4);
  assert.equal(jobs.length, 1);
  const deferred = loop.records().filter((r) => r.kind === "deferred");
  assert.equal(deferred.length, 1);
  assert.match(
    deferred[0]?.detail ?? "",
    /a meeting failed at 2026-12-04T10:00:00\.000Z, so the agents try again from 2026-12-04T10:05:00\.000Z/,
  );
  await at(loop, 5);
  assert.equal(jobs.length, 2, "tried again 5 minutes after the failure");
  // That one went through: it is the last meeting, so the next wake waits the full gap from it.
  await at(loop, 10);
  assert.equal(jobs.length, 2);

  // A meeting that started after the failed one keeps its place: the gap runs from it.
  const failFirst = loop.meetingStarted({ chain: "unichain-sepolia", vault: VAULT_A });
  now.t = T0 + 11 * MINUTE_MS;
  loop.meetingStarted({ chain: "unichain-sepolia", vault: VAULT_A });
  failFirst();
  state.price = 2000;
  await collector.poll();
  await at(loop, 12);
  state.price = 2150;
  await collector.poll();
  await at(loop, 13);
  assert.equal(jobs.length, 2);
  assert.match(loop.records().at(-1)?.detail ?? "", /the last meeting started at 2026-12-04T10:11:00\.000Z/);

  // A new vault whose first meeting fails: asked again 5 minutes on, not every minute and not never.
  state.price = 2000;
  await collector.poll();
  jobs.length = 0;
  const fresh = loopWith(() => null);
  failing.push(true);
  for (const minute of [20, 21, 22, 24]) await at(fresh, minute);
  assert.deepEqual(
    jobs.map((j) => j.reasons),
    [["new-vault"]],
  );
  await at(fresh, 25);
  await at(fresh, 26);
  assert.deepEqual(
    jobs.map((j) => j.reasons),
    [["new-vault"], ["new-vault"]],
    "once more after the failure, then not again: that meeting went through",
  );
});

test("wake loop: after a restart a vault's first check waits for the decision log, then starts from its last meeting", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  // Out of range (1900..2100) at 2150.
  const { collector, client } = makeCollector(source, now, { price: 2150, block: 100 });
  source.queue.push([]);
  await collector.start([WATCH]);
  const jobs: MeetingJob[] = [];
  const settle = () => new Promise((r) => setImmediate(r));
  const loopWith = (lastMeeting: () => LastMeeting | null | undefined, lines: string[] = []) => {
    let loop: WakeLoop | null = null;
    const queue = new MeetingQueue({
      concurrency: 1,
      log: () => {},
      now: () => now.t,
      run: async (job) => {
        loop?.meetingStarted(job);
        jobs.push(job);
      },
    });
    loop = new WakeLoop({
      chains: [{ collector, client }],
      queue,
      now: () => now.t,
      log: (line) => lines.push(line),
      readVault: async () => vaultView({ cooldownSec: 0 }),
      lastMeeting: () => lastMeeting(),
    });
    return loop;
  };
  // The log is not read yet: no check, logged once.
  let read: LastMeeting | null | undefined;
  const lines: string[] = [];
  const restarted = loopWith(() => read, lines);
  await restarted.tick();
  now.t = T0 + MINUTE_MS;
  await restarted.tick();
  await settle();
  assert.equal(jobs.length, 0);
  assert.deepEqual(restarted.records(), []);
  assert.equal(lines.filter((l) => l.includes("waiting for the decision log")).length, 1);
  // Read: the last meeting woke for out-of-range 10 minutes ago and the price is still out, so it stays handled.
  read = { at: T0 - 9 * MINUTE_MS, wake: "out-of-range" };
  now.t = T0 + 2 * MINUTE_MS;
  await restarted.tick();
  await settle();
  assert.equal(jobs.length, 0, "no new meeting on a restart");
  assert.deepEqual(restarted.records(), []);

  // A log that is never read: after 5 minutes the check goes ahead as with no last meeting.
  now.t = T0;
  const unread: string[] = [];
  const blind = loopWith(() => undefined, unread);
  await blind.tick();
  now.t = T0 + 5 * MINUTE_MS;
  await blind.tick();
  await settle();
  assert.ok(unread.some((l) => /decision log not read after 5 min/.test(l)));
  assert.deepEqual(
    jobs.map((j) => j.reasons),
    [["out-of-range"]],
  );

  // A meeting that starts before the vault's first check (the owner's chat right after the restart) read the pool:
  // what is on at that check is handled.
  jobs.length = 0;
  now.t = T0;
  const chatted = loopWith(() => null);
  chatted.meetingStarted({ chain: "unichain-sepolia", vault: VAULT_A });
  now.t = T0 + MINUTE_MS;
  await chatted.tick();
  await settle();
  assert.equal(jobs.length, 0);
  assert.deepEqual(chatted.records(), []);
});

test("wake loop: a vault with no meeting on the decision log meets once, in range with no signal (DES-889)", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  // In range (1900..2100) at 2000, away from the edges, no swaps: no market signal.
  const { collector, client } = makeCollector(source, now, { price: 2000, block: 100 });
  source.queue.push([]);
  await collector.start([WATCH]);
  const jobs: MeetingJob[] = [];
  const settle = () => new Promise((r) => setImmediate(r));
  const loopWith = (lastMeeting?: () => LastMeeting | null | undefined) => {
    let loop: WakeLoop | null = null;
    const queue = new MeetingQueue({
      concurrency: 1,
      log: () => {},
      now: () => now.t,
      run: async (job) => {
        loop?.meetingStarted(job);
        jobs.push(job);
      },
    });
    loop = new WakeLoop({
      chains: [{ collector, client }],
      queue,
      now: () => now.t,
      log: () => {},
      readVault: async () => vaultView({ cooldownSec: 0 }),
      ...(lastMeeting ? { lastMeeting } : {}),
    });
    return loop;
  };
  const fresh = loopWith(() => null);
  for (let i = 0; i < 3; i++) {
    await fresh.tick();
    await settle();
    now.t += MINUTE_MS;
  }
  assert.deepEqual(
    jobs.map((j) => j.reasons),
    [["new-vault"]],
    "once: the meeting it starts is its last meeting",
  );
  assert.deepEqual(
    fresh.records().map((r) => [r.kind, r.kind === "wake" ? r.reasons : null]),
    [["wake", ["new-vault"]]],
  );

  // A vault with a meeting on the log, a log not read (even after the wait), or no log at all: no first meeting.
  for (const lastMeeting of [
    () => ({ at: T0 - 60 * MINUTE_MS, wake: "near-edge" as const }),
    () => undefined,
    undefined,
  ]) {
    jobs.length = 0;
    now.t = T0;
    const loop = loopWith(lastMeeting);
    await loop.tick();
    now.t = T0 + 6 * MINUTE_MS;
    await loop.tick();
    await settle();
    assert.deepEqual(jobs, []);
  }
});

test("wake loop: a paused council (agent 0) gets no wake, and a signal on when it resumes wakes it", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  // Out of range (1900..2100) at 2150.
  const { collector, client } = makeCollector(source, now, { price: 2150, block: 100 });
  source.queue.push([]);
  await collector.start([WATCH]);
  const jobs: MeetingJob[] = [];
  const lines: string[] = [];
  let agent: Address = "0x0000000000000000000000000000000000000000";
  const queue = new MeetingQueue({
    concurrency: 1,
    log: () => {},
    now: () => now.t,
    run: async (job) => {
      jobs.push(job);
    },
  });
  const loop = new WakeLoop({
    chains: [{ collector, client }],
    queue,
    now: () => now.t,
    log: (line) => lines.push(line),
    readVault: async () => vaultView({ cooldownSec: 0, agent }),
  });
  for (let i = 0; i < 3; i++) {
    await loop.tick();
    now.t += MINUTE_MS;
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(jobs.length, 0);
  assert.deepEqual(loop.records(), []);
  assert.equal(lines.filter((l) => l.includes("council paused")).length, 1, "logged once");
  // Resumed (a new agent): the signal still on wakes it.
  agent = "0x00000000000000000000000000000000000a9e17";
  await loop.tick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(
    jobs.map((j) => j.reasons),
    [["out-of-range"]],
  );
  assert.equal(lines.filter((l) => l.includes("council resumed")).length, 1);
});

// --- settings ----------------------------------------------------------------------------------------------------

test("settings: pools from the deploy record lines, factory and demo vault included; missing pools are off", () => {
  const record = {
    chainId: 1301,
    poolManager: PM,
    modifyLiquidityRouter: "0x0000000000000000000000000000000000000003",
    swapRouter: "0x0000000000000000000000000000000000000004",
    baseToken: "0x0000000000000000000000000000000000000001",
    quoteToken: "0x0000000000000000000000000000000000000002",
    hook: "0x0000000000000000000000000000000000000000",
    factory: FACTORY,
    fee: 3000,
    tickSpacing: 60,
    demoVault: VAULT_A,
    poolId: POOL_ID,
  };
  const s = loadCollectorSettings({ UNICHAIN_REPLAY_POOL: JSON.stringify(record), UNICHAIN_VAULTS: VAULT_B });
  assert.equal(s.chains.length, 1);
  assert.equal(s.chains[0]?.factory, FACTORY);
  assert.deepEqual(s.chains[0]?.vaults, [VAULT_B, VAULT_A]);
  assert.equal(s.chains[0]?.timeScale, 30);
  assert.match(s.off["hedera-testnet"] ?? "", /HEDERA_REPLAY_POOL is not set/);
  assert.match(loadCollectorSettings({ HEDERA_REPLAY_POOL: "{" }).off["hedera-testnet"] ?? "", /invalid settings/);
  assert.equal(
    loadCollectorSettings({ COLLECTOR_ENABLED: "false", UNICHAIN_REPLAY_POOL: JSON.stringify(record) }).chains.length,
    0,
  );
  // A bad tuning value or URL turns the collector (or that chain) off with the reason instead of throwing.
  const bad = loadCollectorSettings({ REPLAY_SPEED: "fast", UNICHAIN_REPLAY_POOL: JSON.stringify(record) });
  assert.equal(bad.chains.length, 0);
  assert.match(bad.off["unichain-sepolia"] ?? "", /REPLAY_SPEED must be a positive number/);
  const badUrl = loadCollectorSettings({
    UNICHAIN_REPLAY_POOL: JSON.stringify(record),
    UNICHAIN_SEPOLIA_RPC_URL: "not a url",
  });
  assert.match(badUrl.off["unichain-sepolia"] ?? "", /UNICHAIN_SEPOLIA_RPC_URL is not a URL/);
  assert.equal(s.vaultLookbackHours, 72);
});

test("wake loop: vaults woken in one pass start in priority order, not check order", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  const { collector, client } = makeCollector(source, now, { price: 2150, block: 100 });
  source.queue.push([vaultCreatedLog(VAULT_B, POOL_ID, 99)]);
  await collector.start([WATCH]);
  const views: Record<string, VaultView> = {
    // A is checked first and is only near the edge; B, checked second, is out of range.
    [VAULT_A]: vaultView({ vault: VAULT_A, tickLower: priceToTick(2000, 18, 6), tickUpper: priceToTick(2160, 18, 6) }),
    [VAULT_B]: vaultView({ vault: VAULT_B }),
  };
  const started: string[] = [];
  const queue = new MeetingQueue({
    concurrency: 1,
    log: () => {},
    run: async (job) => {
      started.push(`${job.vault}:${job.reasons[0]}`);
    },
  });
  const loop = new WakeLoop({
    chains: [{ collector, client }],
    queue,
    now: () => now.t,
    log: () => {},
    readVault: async (_client, vault) => views[vault.toLowerCase()] as VaultView,
  });
  await loop.tick();
  await queue.idle();
  assert.deepEqual(started, [`${VAULT_B}:out-of-range`, `${VAULT_A}:near-edge`]);
});

test("settings: the scorer's restore reads each chain's own log feed, and none for a chain the collector does not read", () => {
  const record = {
    chainId: 1301,
    poolManager: PM,
    modifyLiquidityRouter: "0x0000000000000000000000000000000000000003",
    swapRouter: "0x0000000000000000000000000000000000000004",
    baseToken: "0x0000000000000000000000000000000000000001",
    quoteToken: "0x0000000000000000000000000000000000000002",
    hook: "0x0000000000000000000000000000000000000000",
    fee: 3000,
    tickSpacing: 60,
    poolId: POOL_ID,
  };
  const s = loadCollectorSettings({ UNICHAIN_REPLAY_POOL: JSON.stringify(record) });
  const unichain = s.chains[0];
  assert.ok(unichain);
  const service = new CollectorService({
    settings: {
      ...s,
      chains: [
        unichain,
        {
          ...unichain,
          chain: "hedera-testnet",
          rpcUrl: "https://testnet.hashio.io/api",
          mirrorUrl: "https://mirror.test",
        },
      ],
    },
    reference: { read: () => null },
    runMeeting: async () => {},
    log: () => {},
  });
  const filters = [vaultCreatedFilter(FACTORY)];
  const hedera = service.logSource("hedera-testnet", filters, 3_600_000);
  assert.ok(hedera instanceof MirrorLogSource);
  assert.equal(hedera.label, "mirror mirror.test");
  const rpc = service.logSource("unichain-sepolia", filters, 3_600_000);
  assert.ok(rpc instanceof RpcLogSource);
  assert.match(rpc.label, /^eth_getLogs /);
  assert.equal(
    new CollectorService({ settings: s, reference: { read: () => null }, runMeeting: async () => {} }).logSource(
      "hedera-testnet",
      filters,
      1,
    ),
    null,
  );
});

// --- extra wake signals (DES-933) --------------------------------------------------------------------------------

function extraSignal(id: string, on: boolean, o: Partial<ExtraSignal> = {}): ExtraSignal {
  return { id, reason: "outside", on, wakeOn: `${id} on`, detail: `${id} detail`, ...o };
}

/** The wake check at a minute after T0, with these extra signals reported. */
function checkAt(memory: VaultMemory, view: VaultView, minute: number, extra: ExtraSignal[]) {
  return checkWake({
    now: T0 + minute * MINUTE_MS,
    vault: view,
    snapshot: snapshotAt(2000),
    preset: NORMAL,
    memory,
    extra,
  });
}

const notedKinds = (r: ReturnType<typeof checkWake>) =>
  r.entries
    .filter((e) => e.kind !== "rule-hold")
    .map((e) => [e.kind, "signal" in e ? e.signal : e.kind === "wake" ? e.reasons.join("+") : ""]);

test("wake: an extra signal wakes once per id when it turns on, and again only after it turns off and back on", () => {
  const memory = newVaultMemory(T0);
  const view = vaultView({ cooldownSec: 0 });
  const funding = (on: boolean) => extraSignal("outside:funding", on);
  const gap = (on: boolean) => extraSignal("outside:spot-gap", on);
  // In range at 2000, funding on: the outside signal alone wakes the agents, with its chip text and the ids on.
  let r = checkAt(memory, view, 0, [funding(true), gap(false)]);
  assert.deepEqual(r.reasons, ["outside"]);
  assert.equal(r.wakeOn, "outside:funding on");
  assert.deepEqual(r.signals, ["outside:funding"]);
  memory.lastMeeting = { at: T0 }; // the meeting starts (WakeLoop.meetingStarted)
  // Still on after the gap: already met on, no meeting.
  assert.deepEqual(checkAt(memory, view, 31, [funding(true), gap(false)]).reasons, []);
  // Another id turns on: its own wake, with its own text; both ids are on.
  r = checkAt(memory, view, 40, [funding(true), gap(true)]);
  assert.deepEqual(r.reasons, ["outside"]);
  assert.equal(r.wakeOn, "outside:spot-gap on");
  assert.deepEqual(r.signals, ["outside:funding", "outside:spot-gap"]);
  memory.lastMeeting = { at: T0 + 40 * MINUTE_MS };
  // Funding turns off and back on inside the 30-minute gap: it waits (logged once) and wakes when the gap ends.
  assert.deepEqual(checkAt(memory, view, 50, [funding(false), gap(true)]).reasons, []);
  r = checkAt(memory, view, 55, [funding(true), gap(true)]);
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(notedKinds(r), [["deferred", "outside:funding"]]);
  assert.deepEqual(notedKinds(checkAt(memory, view, 60, [funding(true), gap(true)])), []);
  r = checkAt(memory, view, 70, [funding(true), gap(true)]);
  assert.deepEqual(r.reasons, ["outside"]);
  assert.equal(r.wakeOn, "outside:funding on");
});

test("wake: an id its source did not report keeps its memory, so a source that comes back does not wake again", () => {
  const memory = newVaultMemory(T0);
  const view = vaultView({ cooldownSec: 0 });
  assert.deepEqual(checkAt(memory, view, 0, [extraSignal("outside:funding", true)]).reasons, ["outside"]);
  memory.lastMeeting = { at: T0 };
  // The source fails for a check (nothing reported), then reports the same signal still on: met on already.
  assert.deepEqual(checkAt(memory, view, 40, []).reasons, []);
  assert.deepEqual(checkAt(memory, view, 41, [extraSignal("outside:funding", true)]).reasons, []);
});

test("wake: in the cooldown an extra signal is ignored unless it ignores the cooldown; the 30-minute gap holds for both", () => {
  // The last move (and its meeting) at T0; the tier's cooldown runs an hour, longer than the meeting gap.
  const view = vaultView({ lastMoveAt: T0 / 1000, cooldownSec: 3600 });
  const outside = extraSignal("outside:funding", true);
  const goal = extraSignal("goal:80", true, { reason: "goal", wakeOn: "loss at 80% of limit", ignoresCooldown: true });

  // Both on 10 minutes after the move: the outside signal is ignored until the cooldown ends, the goal signal waits
  // for the gap only. Each is logged once.
  const memory = newVaultMemory(T0);
  memory.lastMeeting = { at: T0 };
  let r = checkAt(memory, view, 10, [outside, goal]);
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(notedKinds(r), [
    ["ignored", "outside:funding"],
    ["deferred", "goal:80"],
  ]);
  assert.deepEqual(notedKinds(checkAt(memory, view, 20, [outside, goal])), []);
  // The gap ends inside the cooldown: the goal signal wakes; the outside one is still ignored.
  r = checkAt(memory, view, 30, [outside, goal]);
  assert.deepEqual(r.reasons, ["goal"]);
  assert.equal(r.wakeOn, "loss at 80% of limit");
  assert.deepEqual(r.signals, ["outside:funding", "goal:80"]);
  memory.lastMeeting = { at: T0 + 30 * MINUTE_MS };
  // That meeting saw the outside signal too: no wake for it when the cooldown ends.
  assert.deepEqual(checkAt(memory, view, 61, [outside, goal]).reasons, []);

  // Without the goal signal, the outside signal still on when the cooldown ends wakes then.
  const alone = newVaultMemory(T0);
  alone.lastMeeting = { at: T0 };
  assert.deepEqual(checkAt(alone, view, 10, [outside]).reasons, []);
  assert.deepEqual(checkAt(alone, view, 59, [outside]).reasons, []);
  assert.deepEqual(checkAt(alone, view, 60, [outside]).reasons, ["outside"]);

  // A goal signal that turns on 5 minutes after the move waits for the gap, whatever the cooldown.
  const early = newVaultMemory(T0);
  early.lastMeeting = { at: T0 };
  assert.deepEqual(checkAt(early, view, 5, [goal]).reasons, []);
  assert.deepEqual(checkAt(early, view, 29, [goal]).reasons, []);
  assert.deepEqual(checkAt(early, view, 30, [goal]).reasons, ["goal"]);
});

test("wake: after a restart the extra signals the last meeting recorded as on count as handled; others wait for the gap", () => {
  const view = vaultView({ cooldownSec: 0 });
  const memory = restoredMemory(T0 + 10 * MINUTE_MS, { at: T0, wake: "outside", signals: ["outside:funding"] });
  const signals = [extraSignal("outside:funding", true), extraSignal("goal:80", true, { reason: "goal" })];
  const r = checkAt(memory, view, 10, signals);
  assert.deepEqual(r.reasons, []);
  assert.deepEqual(notedKinds(r), [["deferred", "goal:80"]], "funding was on at that meeting; the goal signal is new");
  assert.deepEqual(checkAt(memory, view, 30, signals).reasons, ["goal"]);
  memory.lastMeeting = { at: T0 + 30 * MINUTE_MS };
  assert.deepEqual(checkAt(memory, view, 61, signals).reasons, [], "funding stays handled");
  // A meeting from before DES-933 (no signals recorded): every extra signal on is new.
  const before = restoredMemory(T0 + 10 * MINUTE_MS, { at: T0, wake: "near-edge" });
  assert.deepEqual(notedKinds(checkAt(before, view, 10, signals)), [
    ["deferred", "outside:funding"],
    ["deferred", "goal:80"],
  ]);
  // The outside source cannot be read at the first check: funding stays handled until the source reports it.
  const late = restoredMemory(T0 + 10 * MINUTE_MS, { at: T0, wake: "outside", signals: ["outside:funding"] });
  assert.deepEqual(checkAt(late, view, 10, []).reasons, []);
  assert.deepEqual(
    checkAt(late, view, 40, [extraSignal("outside:funding", true)]).reasons,
    [],
    "still on from the meeting before the restart",
  );
  // Once reported, it is an ordinary signal again: off and back on wakes.
  assert.deepEqual(checkAt(late, view, 41, [extraSignal("outside:funding", false)]).reasons, []);
  assert.deepEqual(checkAt(late, view, 42, [extraSignal("outside:funding", true)]).reasons, ["outside"]);
});

test("wake: priority puts goal above near-edge and outside below it; the chip text follows the first reason", () => {
  // 2095 is inside 1900..2100 and within Normal's 1% of the upper edge.
  const r = checkWake({
    now: T0,
    vault: vaultView({ cooldownSec: 0 }),
    snapshot: snapshotAt(2095),
    preset: NORMAL,
    memory: newVaultMemory(T0),
    extra: [
      extraSignal("outside:funding", true),
      extraSignal("goal:80", true, { reason: "goal", wakeOn: "goal text" }),
    ],
  });
  assert.deepEqual(r.reasons, ["goal", "near-edge", "outside"]);
  assert.equal(r.wakeOn, "goal text");
  const nearOnly = checkWake({
    now: T0,
    vault: vaultView({ cooldownSec: 0 }),
    snapshot: snapshotAt(2095),
    preset: NORMAL,
    memory: newVaultMemory(T0),
    extra: [extraSignal("outside:funding", true)],
  });
  assert.deepEqual(nearOnly.reasons, ["near-edge", "outside"]);
  assert.match(nearOnly.wakeOn ?? "", /^0\.2\d% from range edge$/);
  assert.equal(Array.from(clampWakeOn("x".repeat(80))).length, 60);
  assert.ok(clampWakeOn("x".repeat(80)).endsWith("…"));
});

test("queue: a merged job keeps the chip text of its first reason and every extra signal id", () => {
  const queue = new MeetingQueue({ run: async () => {}, log: () => {}, now: () => T0 });
  queue.hold();
  const job = { chain: "hedera-testnet" as const, vault: VAULT_A, poolId: POOL_ID };
  queue.enqueue({ ...job, reasons: ["outside"], wakeOn: "HBAR funding +0.040%/8h", signals: ["outside:funding"] });
  queue.enqueue({ ...job, reasons: ["near-edge"], wakeOn: "0.80% from range edge", signals: ["goal:80"] });
  queue.enqueue({ ...job, reasons: ["market-shift"], wakeOn: "volume 2.1× usual" });
  const merged = queue.pending("hedera-testnet", VAULT_A);
  assert.deepEqual(merged?.reasons, ["near-edge", "outside", "market-shift"]);
  assert.equal(merged?.wakeOn, "0.80% from range edge");
  assert.deepEqual(merged?.signals, ["outside:funding", "goal:80"]);
});

test("wake loop: a signal id that turns on while its vault waits in the queue joins the queued job", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  const { collector, client } = makeCollector(source, now, { price: 2000, block: 100 });
  source.queue.push([]);
  await collector.start([WATCH]);
  const queue = new MeetingQueue({ concurrency: 1, log: () => {}, now: () => now.t, run: async () => {} });
  queue.hold();
  const on = new Set(["outside:funding"]);
  const wake = new WakeLoop({
    chains: [{ collector, client }],
    queue,
    now: () => now.t,
    log: () => {},
    readVault: async () => vaultView({ cooldownSec: 0 }),
    signals: [() => ["outside:funding", "outside:spot-gap"].map((id) => extraSignal(id, on.has(id)))],
  });
  await wake.tick();
  assert.deepEqual(queue.pending("unichain-sepolia", VAULT_A)?.signals, ["outside:funding"]);
  now.t = T0 + MINUTE_MS;
  await wake.tick();
  assert.deepEqual(
    queue.pending("unichain-sepolia", VAULT_A)?.signals,
    ["outside:funding"],
    "nothing new: no re-queue",
  );
  on.add("outside:spot-gap");
  now.t = T0 + 2 * MINUTE_MS;
  await wake.tick();
  const job = queue.pending("unichain-sepolia", VAULT_A);
  assert.deepEqual(job?.reasons, ["outside"]);
  assert.deepEqual(job?.signals, ["outside:funding", "outside:spot-gap"]);
});

test("wake loop: a signal source that fails drops only its own signals, logged once until it reports again", async () => {
  const source = new FakeSource();
  const now = { t: T0 };
  const { collector, client } = makeCollector(source, now, { price: 2000, block: 100 });
  source.queue.push([]);
  await collector.start([WATCH]);
  const jobs: MeetingJob[] = [];
  const logs: string[] = [];
  let loop: WakeLoop | null = null;
  const queue = new MeetingQueue({
    concurrency: 1,
    log: () => {},
    now: () => now.t,
    run: async (job) => {
      loop?.meetingStarted(job);
      jobs.push(job);
    },
  });
  let failing = true;
  const broken: SignalSource = async () => {
    if (failing) throw new Error("source down");
    return [extraSignal("goal:80", false, { reason: "goal" })];
  };
  const working: SignalSource = (chain, vault, snapshot) => {
    assert.equal(chain, "unichain-sepolia");
    assert.equal(vault.vault, VAULT_A);
    assert.ok(Math.abs(snapshot.price - 2000) < 1);
    return [extraSignal("outside:spot-gap", true, { wakeOn: "pool 1.6% below Coinbase" })];
  };
  const wake = new WakeLoop({
    chains: [{ collector, client }],
    queue,
    now: () => now.t,
    log: (m) => logs.push(m),
    readVault: async () => vaultView({ cooldownSec: 0 }),
    signals: [broken, working],
  });
  loop = wake;
  await wake.tick();
  await new Promise((r) => setImmediate(r));
  now.t = T0 + MINUTE_MS;
  await wake.tick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(
    jobs.map((j) => [j.reasons, j.wakeOn, j.signals]),
    [[["outside"], "pool 1.6% below Coinbase", ["outside:spot-gap"]]],
  );
  assert.equal(logs.filter((l) => l.includes("signal source 1 failed")).length, 1);
  failing = false;
  now.t = T0 + 2 * MINUTE_MS;
  await wake.tick();
  failing = true;
  now.t = T0 + 3 * MINUTE_MS;
  await wake.tick();
  assert.equal(logs.filter((l) => l.includes("signal source 1 failed")).length, 2, "a new failure after it reported");
});

test("wake loop: the meeting gap is asked per vault at each check (the owner's calm goal: an hour)", async () => {
  const source = new FakeSource();
  const now = { t: T0 + 10 * MINUTE_MS };
  const { collector, client } = makeCollector(source, now, { price: 2000, block: 100 });
  source.queue.push([]);
  await collector.start([WATCH]);
  const jobs: MeetingJob[] = [];
  const queue = new MeetingQueue({
    concurrency: 1,
    log: () => {},
    now: () => now.t,
    run: async (job) => {
      jobs.push(job);
    },
  });
  const asked: string[] = [];
  const wake = new WakeLoop({
    chains: [{ collector, client }],
    queue,
    now: () => now.t,
    log: () => {},
    readVault: async () => vaultView({ cooldownSec: 0 }),
    // The last meeting at T0, before this process started.
    lastMeeting: () => ({ at: T0, wake: "near-edge" }),
    meetingGapMs: (chain, vault) => {
      asked.push(`${chain} ${vault}`);
      return 60 * MINUTE_MS;
    },
    signals: [() => [extraSignal("goal:80", true, { reason: "goal", ignoresCooldown: true })]],
  });
  for (const minute of [10, 30, 59]) {
    now.t = T0 + minute * MINUTE_MS;
    await wake.tick();
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(jobs.length, 0, "30 minutes is not enough for this vault");
  now.t = T0 + 60 * MINUTE_MS;
  await wake.tick();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(
    jobs.map((j) => j.reasons),
    [["goal"]],
  );
  assert.ok(asked.length >= 4 && asked.every((a) => a === `unichain-sepolia ${VAULT_A}`));
});
