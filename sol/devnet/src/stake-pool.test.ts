import assert from "node:assert/strict";
import { test } from "node:test";
import { address, getAddressEncoder } from "@solana/kit";
import {
  decodeStakePool,
  encodeDepositSol,
  encodeInitialize,
  encodeStakeInitialize,
  encodeWithdrawSol,
  ratioOf,
  STAKE_POOL_SIZE,
  validatorListSize,
} from "./stake-pool.ts";
import { createStakePoolReader, type readStakePool } from "./stake-ratio.ts";
import { topUpLamports } from "./stake-setup.ts";

const MINT = address("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");
const POOL = address("Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb");

/** A stake pool account with the fields we read set, the rest zero. */
function poolAccount(total: bigint, supply: bigint, epoch = 7n): Uint8Array {
  const data = new Uint8Array(STAKE_POOL_SIZE);
  const view = new DataView(data.buffer);
  data[0] = 1;
  data.set(getAddressEncoder().encode(MINT), 162);
  view.setBigUint64(258, total, true);
  view.setBigUint64(266, supply, true);
  view.setBigUint64(274, epoch, true);
  return data;
}

function fakeRpc(data: Uint8Array | null) {
  return {
    getAccountInfo: () => ({
      send: async () => ({ value: data && { data: [Buffer.from(data).toString("base64"), "base64"] } }),
    }),
  } as unknown as Parameters<typeof readStakePool>[0];
}

test("instruction data matches the program's borsh layout", () => {
  // DepositSol(1 SOL): tag 14, u64 LE
  assert.deepEqual([...encodeDepositSol(1_000_000_000n)], [14, 0, 202, 154, 59, 0, 0, 0, 0]);
  assert.deepEqual([...encodeWithdrawSol(1n)], [16, 1, 0, 0, 0, 0, 0, 0, 0]);
  // Initialize: tag, three fees (denominator, numerator), referral u8, max validators u32
  const init = encodeInitialize({ maxValidators: 4 });
  assert.equal(init.length, 1 + 16 * 3 + 1 + 4);
  assert.equal(init[0], 0);
  assert.equal(init[1], 100); // fee denominator 100, numerator 0
  assert.deepEqual([...init.slice(-4)], [4, 0, 0, 0]);
  // Stake Initialize: u32 tag 0, staker and withdrawer, empty lockup
  const stake = encodeStakeInitialize(MINT);
  assert.equal(stake.length, 4 + 64 + 48);
  assert.deepEqual(stake.slice(4, 36), stake.slice(36, 68));
});

test("validator list size: 9-byte header plus 73 bytes per validator", () => {
  assert.equal(validatorListSize(4), 9 + 73 * 4);
});

test("decodes the stake pool head and the ratio", () => {
  const state = decodeStakePool(poolAccount(1_315_573_078n, 1_000_000_000n));
  assert.equal(state.poolMint, MINT);
  assert.equal(state.lastUpdateEpoch, 7n);
  assert.equal(ratioOf(state), 1.315573078);
  assert.equal(ratioOf({ totalLamports: 5n, poolTokenSupply: 0n }), null);
  assert.throws(() => decodeStakePool(new Uint8Array(STAKE_POOL_SIZE)), /Not an initialized stake pool/);
});

test("top-up reaches the target ratio from below and is 0 at or above it", () => {
  const supply = 999_999_999n;
  const add = topUpLamports(supply, supply, 1.315573078254);
  assert.ok(Math.abs(Number(supply + add) / Number(supply) - 1.315573078254) < 1e-9);
  assert.equal(topUpLamports(2n * supply, supply, 1.5), 0n);
});

test("poolRatio has the StakePool port's shape; null without a pool", async () => {
  const now = () => new Date("2026-12-08T00:00:00Z");
  const reading = await createStakePoolReader({
    stakePool: POOL,
    rpc: fakeRpc(poolAccount(1_315_573_078n, 1_000_000_000n)),
    now,
  }).poolRatio();
  assert.deepEqual(reading, {
    source: "devnet",
    provider: "solana",
    tool: "solana.stake_pool",
    fetchedAt: "2026-12-08T00:00:00.000Z",
    cached: false,
    data: 1.315573078,
  });
  const missing = await createStakePoolReader({ stakePool: POOL, rpc: fakeRpc(null), now }).poolRatio();
  assert.equal(missing.data, null);
});
