import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { toEventSelector } from "viem";
import { DEPLOYMENTS } from "./onchain.ts";
import {
  HEDERA_POOL_MANAGER,
  hasPricePath,
  mirrorTimestamp,
  poolOfRecord,
  readPricePath,
  SWAP_TOPIC,
  swapLogsPath,
  swapPoints,
  thin,
} from "./pool-prices.ts";

const HBAR = DEPLOYMENTS["hbar-usdc"];

/** A real Swap of the Hedera pool (Mirror Node, 12-04 05:10 UTC): tick 30137, about 0.0491 tUSD per tHBAR. */
const SWAP = {
  address: "0x4a48f3554ea195a6d5c6917ff6156168330ecc21",
  topics: [
    "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f",
    "0xbf3145f9993a79f0d5203b4cf96315610f6fe92997311712a58c853f1c0d16dd",
    "0x000000000000000000000000e1fea23bc4f69d8ec14247eea4ef61ca70a01f90",
  ],
  data: "0x0000000000000000000000000000000000000000000000044c5de107271bc690ffffffffffffffffffffffffffffffffffffffffffffffa888a9ba3d9e102ead00000000000000000000000000000000000000048323a7827ad200b5e738d61300000000000000000000000000000000000000000000152d02c7e14af680000000000000000000000000000000000000000000000000000000000000000075b90000000000000000000000000000000000000000000000000000000000000bb8",
  timestamp: "1796370650.079010214",
};

test("the pool manager and the Swap topic match the deployment and the v4 event", () => {
  const d = JSON.parse(readFileSync(new URL("../../contracts/deployments/296.json", import.meta.url), "utf8"));
  assert.equal(HEDERA_POOL_MANAGER.toLowerCase(), d.poolManager.toLowerCase());
  assert.equal(
    SWAP_TOPIC,
    toEventSelector(
      "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
    ),
  );
});

test("only the Hedera pool has a price path; a meeting finds its pool by id", () => {
  assert.equal(hasPricePath("hbar-usdc"), true);
  assert.equal(hasPricePath("eth-usdc"), false);
  assert.equal(poolOfRecord(HBAR.poolId.toUpperCase().replace("0X", "0x")), "hbar-usdc");
  assert.equal(poolOfRecord("0x01"), null);
  assert.equal(poolOfRecord(undefined), null);
});

test("a swap log becomes a screen price, quote per base (tUSD sorts first, so the pool's price is inverted)", () => {
  const [p] = swapPoints(HBAR, [SWAP]);
  assert.ok(p);
  assert.equal(p.t, 1796370650079);
  // 1.0001^-30137 ≈ 0.04911; sqrtPriceX96 is a little above the tick's price.
  assert.ok(Math.abs(p.price - 0.04911) < 0.00005, String(p.price));
});

test("logs from another contract, another pool or garbage are skipped", () => {
  const otherPool = { ...SWAP, topics: [SWAP.topics[0], `0x${"11".repeat(32)}`, SWAP.topics[2]] };
  assert.deepEqual(swapPoints(HBAR, [{ ...SWAP, address: "0x0000000000000000000000000000000000000001" }]), []);
  assert.deepEqual(swapPoints(HBAR, [otherPool]), []);
  assert.deepEqual(swapPoints(HBAR, [{ ...SWAP, data: "0x00" }, { topics: "x" }]), []);
});

test("the Mirror Node query asks for the pool's swaps in the window", () => {
  assert.equal(mirrorTimestamp(1796370650079), "1796370650.079000000");
  const [path, query] = swapLogsPath(HBAR, 1000, 2000, "asc", 100).split("?");
  assert.equal(path, `/api/v1/contracts/${HEDERA_POOL_MANAGER}/results/logs`);
  const q = new URLSearchParams(query);
  assert.equal(q.get("topic0"), SWAP_TOPIC);
  assert.equal(q.get("topic1"), HBAR.poolId);
  assert.deepEqual(q.getAll("timestamp"), ["gte:1.000000000", "lte:2.000000000"]);
});

test("a long path is thinned to the cap, keeping the first point and the last of each slice", () => {
  const pts = Array.from({ length: 1000 }, (_, i) => ({ t: i * 1000, price: i }));
  const out = thin(pts, 50);
  assert.ok(out.length <= 50);
  assert.deepEqual(out[0], pts[0]);
  assert.deepEqual(out.at(-1), pts.at(-1));
  assert.ok(out.every((p, i) => i === 0 || p.t > (out[i - 1]?.t ?? -1)));
  assert.equal(thin(pts.slice(0, 10), 50).length, 10);
});

test("readPricePath follows the pages and reads the latest swap", async () => {
  const asked: string[] = [];
  const get = (async (url: string) => {
    asked.push(url);
    const body = url.includes("order=desc")
      ? { logs: [{ ...SWAP, timestamp: "1796400000.000000000" }] }
      : url.includes("page2")
        ? { logs: [SWAP], links: { next: null } }
        : { logs: [], links: { next: "/api/v1/contracts/results/logs?page2" } };
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
  const path = await readPricePath("hbar-usdc", 1796360000000, 1796380000000, 1796400000000, get, "https://m");
  assert.equal(asked.length, 3);
  assert.equal(path.points.length, 1);
  assert.equal(path.now?.t, 1796400000000);
});

test("a Mirror Node error is thrown, not drawn as an empty path", async () => {
  const get = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
  await assert.rejects(readPricePath("hbar-usdc", 1, 2, 3, get, "https://m"));
});
