import assert from "node:assert/strict";
import { test } from "node:test";
import { orderMints } from "@orca-so/whirlpools";
import { address } from "@solana/kit";
import { followLogPath, type JupPoolDeployment, type PoolDeployment } from "./deployment.ts";
import { mintKeySortedBefore } from "./jup-setup.ts";
import { JUP_COIN_ID, jupPair, parsePairId, solPair } from "./pair.ts";

const USDC = "8Wtmk6E75sjruyBwaWZmFr5JLotR2FqF88jeAoSrCQiT";

test("the two pairs read as token A per test USDC", () => {
  const sol = solPair({
    cluster: "devnet",
    pool: "P1",
    solMint: "So11111111111111111111111111111111111111112",
    usdcMint: USDC,
    usdcDecimals: 6,
    authority: "A",
    feeRate: 2000,
    tickSpacing: 64,
    initialPrice: 60,
  } as PoolDeployment);
  assert.deepEqual([sol.id, sol.symbolA, sol.coinId, sol.decimalsA, sol.mintB], ["sol", "SOL", "solana", 9, USDC]);
  const jup = jupPair({
    cluster: "devnet",
    pool: "P2",
    jupMint: "J",
    jupDecimals: 6,
    usdcMint: USDC,
    usdcDecimals: 6,
    authority: "A",
    feeRate: 2000,
    tickSpacing: 64,
    initialPrice: 0.2,
  } as JupPoolDeployment);
  assert.deepEqual([jup.id, jup.symbolA, jup.coinId, jup.decimalsA, jup.mintA], ["jup", "JUP", JUP_COIN_ID, 6, "J"]);
  assert.deepEqual([sol.feeRate, sol.tickSpacing, jup.feeRate, jup.tickSpacing], [2000, 64, 2000, 64]);
});

test("--pair defaults to sol and refuses anything else", () => {
  assert.equal(parsePairId(undefined), "sol");
  assert.equal(parsePairId("jup"), "jup");
  assert.throws(() => parsePairId("bonk"), /Unknown pair/);
});

test("each pool's bot keeps its own log; the SOL log keeps its old name", () => {
  assert.match(followLogPath("devnet"), /logs\/follow-devnet\.log$/);
  assert.match(followLogPath("devnet", "jup"), /logs\/follow-devnet-jup\.log$/);
  assert.match(followLogPath("localnet", "jup"), /familiar-follow-jup\.log$/);
});

test("the test JUP mint key sorts before the test USDC, so JUP is token A as on mainnet", async () => {
  const key = await mintKeySortedBefore(USDC);
  assert.equal(orderMints(key.address, address(USDC))[0], key.address);
});
