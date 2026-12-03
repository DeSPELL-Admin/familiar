import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hex } from "@familiar/shared";
import { decodeErrorResult, encodeAbiParameters, keccak256, toHex } from "viem";
import { FAMILIAR_ERRORS } from "../agents/revert.ts";
import { moveCallMismatch } from "../agents/simulate.ts";
import { MAX_SQRT_PRICE, MIN_SQRT_PRICE } from "../replayer/pool-math.ts";
import {
  AGENT_WINDOW,
  buildMoveRequest,
  decodeRebalance,
  encodeRebalance,
  halfWindowTicks,
  judgeMove,
  minAmountOut,
  protectionMismatch,
  SIGNATURE_WINDOW,
  shiftSqrtPrice,
} from "./encode.ts";
import { limitOf } from "./limits.ts";
import { rebalanceDigest, typedDataJson } from "./signature.ts";
import type { VaultSnapshot } from "./vault.ts";

const ONE = 2n ** 96n; // sqrt price of 1 token1 per token0
const VAULT: Hex = "0x00000000000000000000000000000000000000aa";

function snapshot(over: Partial<VaultSnapshot> = {}): VaultSnapshot {
  return {
    chain: "unichain-sepolia",
    vault: VAULT,
    blockNumber: 10n,
    timestamp: 10_000n,
    owner: "0x00000000000000000000000000000000000000b0",
    agent: "0x00000000000000000000000000000000000000c0",
    tier: 1,
    cooldowns: [1800, 900, 300],
    limit: limitOf(1, [1800, 900, 300]),
    lastMoveAt: 1_000n,
    nonce: 3n,
    hasRange: true,
    range: { tickLower: -100, tickUpper: 100 },
    liquidity: 10n ** 20n,
    holdings: { amount0: 50n * 10n ** 18n, amount1: 50n * 10n ** 18n },
    idle: { amount0: 0n, amount1: 0n },
    pool: {
      manager: "0x00000000000000000000000000000000000000d0",
      id: `0x${"11".repeat(32)}`,
      token0: "0x00000000000000000000000000000000000000e0",
      token1: "0x00000000000000000000000000000000000000f0",
      fee: 3000,
      tickSpacing: 10,
      hooks: "0x0000000000000000000000000000000000000000",
      sqrtPriceX96: ONE,
      tick: 0,
    },
    ...over,
  };
}

test("the price window is half the range width, between one tick spacing and 100 ticks (owner: 200)", () => {
  assert.equal(halfWindowTicks(200, 10, AGENT_WINDOW), 100);
  assert.equal(halfWindowTicks(60, 10, AGENT_WINDOW), 30);
  assert.equal(halfWindowTicks(10, 10, AGENT_WINDOW), 10);
  assert.equal(halfWindowTicks(2000, 10, AGENT_WINDOW), 100);
  assert.equal(halfWindowTicks(200, 10, SIGNATURE_WINDOW), 200);
  assert.equal(halfWindowTicks(60, 10, SIGNATURE_WINDOW), 60);
});

test("window edges move the sqrt price by 1.0001^(ticks/2) and stay inside the pool's bounds", () => {
  const up = shiftSqrtPrice(ONE, 100);
  const ratio = Number(up) / Number(ONE);
  assert.ok(Math.abs(ratio - 1.0001 ** 50) < 1e-12);
  assert.ok(shiftSqrtPrice(ONE, -100) < ONE);
  assert.equal(shiftSqrtPrice(MAX_SQRT_PRICE - 1n, 100), MAX_SQRT_PRICE);
  assert.equal(shiftSqrtPrice(MIN_SQRT_PRICE + 1n, -100), MIN_SQRT_PRICE);
});

test("minAmountOut is the input at the seller's worst window price, less the fee and 1% impact", () => {
  const flat = { minSqrtPriceX96: ONE, maxSqrtPriceX96: ONE };
  const amountIn = 10n ** 18n;
  // Price 1, no window: 1e18 x 0.997 x 0.99.
  assert.equal(minAmountOut({ zeroForOne: true, amountIn }, flat, 3000, 100), 987_030_000_000_000_000n);
  assert.equal(minAmountOut({ zeroForOne: false, amountIn }, flat, 3000, 100), 987_030_000_000_000_000n);
  assert.equal(minAmountOut({ zeroForOne: true, amountIn: 0n }, flat, 3000, 100), 0n);
  // Selling token0 uses the low edge; selling token1 the high edge (fewer token0 per token1).
  const window = { minSqrtPriceX96: shiftSqrtPrice(ONE, -100), maxSqrtPriceX96: shiftSqrtPrice(ONE, 100) };
  const sell0 = minAmountOut({ zeroForOne: true, amountIn }, window, 3000, 100);
  const sell1 = minAmountOut({ zeroForOne: false, amountIn }, window, 3000, 100);
  const expected = 0.997 * 0.99 * 1.0001 ** -100;
  assert.ok(Math.abs(Number(sell0) / 1e18 - expected) < 1e-9);
  assert.ok(Math.abs(Number(sell1) / 1e18 - expected) < 1e-9);
});

test("the move request round-trips through the vault's rebalance calldata and matches the intent", () => {
  const vault = snapshot();
  const to = { tickLower: 0, tickUpper: 200 };
  const swap = { zeroForOne: true, amountIn: "4000000000000000000", amountUsd: 4 };
  const m = buildMoveRequest(vault, to, swap, AGENT_WINDOW);
  assert.equal(m.minSqrtPriceX96, shiftSqrtPrice(ONE, -100));
  assert.equal(m.maxSqrtPriceX96, shiftSqrtPrice(ONE, 100));
  const data = encodeRebalance(m);
  assert.deepEqual(decodeRebalance(data), m);
  assert.equal(decodeRebalance("0x12345678"), null);
  const intent = { chain: "unichain-sepolia" as const, vault: VAULT, from: vault.agent, to, swap };
  assert.equal(moveCallMismatch({ intent, to: VAULT, data, value: "0" }, intent), null);
  assert.throws(() => buildMoveRequest(vault, to, { ...swap, amountIn: "-1" }, AGENT_WINDOW));
});

test("protectionMismatch passes a move built by the rule and refuses looser protection", () => {
  const vault = snapshot();
  const to = { tickLower: 0, tickUpper: 200 };
  const m = buildMoveRequest(vault, to, { zeroForOne: true, amountIn: 4n * 10n ** 18n }, AGENT_WINDOW);
  assert.equal(protectionMismatch(vault, m, AGENT_WINDOW), null);
  // Built when the price was 80 ticks lower: still a 200-tick window with its own minAmountOut.
  const earlier = snapshot({ pool: { ...vault.pool, sqrtPriceX96: shiftSqrtPrice(ONE, -80) } });
  const old = buildMoveRequest(earlier, to, { zeroForOne: false, amountIn: 4n * 10n ** 18n }, AGENT_WINDOW);
  assert.equal(protectionMismatch(vault, old, AGENT_WINDOW), null);
  // No floor on the swap's output.
  assert.match(
    protectionMismatch(vault, { ...m, swap: { ...m.swap, minAmountOut: 0n } }, AGENT_WINDOW) ?? "",
    /^accepts 0 out of the swap, less than the \d+ its price window allows$/,
  );
  // A window open to the pool's bounds, or wider than twice the half window.
  const open = {
    ...m,
    minSqrtPriceX96: MIN_SQRT_PRICE,
    maxSqrtPriceX96: MAX_SQRT_PRICE,
    swap: { ...m.swap, minAmountOut: 0n },
  };
  assert.equal(protectionMismatch(vault, open, AGENT_WINDOW), "has a price window wider than 200 ticks");
  const wide = { ...m, minSqrtPriceX96: shiftSqrtPrice(ONE, -150), maxSqrtPriceX96: shiftSqrtPrice(ONE, 150) };
  assert.equal(protectionMismatch(vault, wide, AGENT_WINDOW), "has a price window wider than 200 ticks");
  // The signature window is wider, so the same bytes pass under it.
  assert.equal(
    protectionMismatch(vault, { ...wide, swap: { ...wide.swap, minAmountOut: m.swap.amountIn } }, SIGNATURE_WINDOW),
    null,
  );
});

test("judgeMove is the vault's check on state read from the contract", () => {
  const vault = snapshot();
  const to = { tickLower: 0, tickUpper: 200 };
  const name = (hex: Hex) => decodeErrorResult({ abi: FAMILIAR_ERRORS, data: hex }).errorName;
  // 4 of 100 token1: 400 bps at tier 1.
  const small = judgeMove(
    vault,
    buildMoveRequest(vault, to, { zeroForOne: true, amountIn: 4n * 10n ** 18n }, AGENT_WINDOW),
  );
  assert.equal(small.violation, "0x");
  assert.equal(small.shareBps, 400n);
  assert.equal(small.swapValue, 4n * 10n ** 18n);
  assert.equal(small.vaultValue, 100n * 10n ** 18n);
  assert.ok(small.inWindow);
  const big = judgeMove(
    vault,
    buildMoveRequest(vault, to, { zeroForOne: false, amountIn: 11n * 10n ** 18n }, AGENT_WINDOW),
  );
  assert.equal(name(big.violation), "TierShareExceeded");
  assert.equal(big.shareBps, 1100n);
  // The cooldown is judged at the block's time; the tier comes from the vault, not the council.
  const soon = judgeMove(
    snapshot({ lastMoveAt: 9_000n }),
    buildMoveRequest(vault, to, { zeroForOne: true, amountIn: 1n }, AGENT_WINDOW),
  );
  assert.equal(name(soon.violation), "CooldownActive");
  const tier0 = snapshot({ tier: 0, limit: limitOf(0, [1800, 900, 300]) });
  assert.equal(
    name(judgeMove(tier0, buildMoveRequest(tier0, to, { zeroForOne: true, amountIn: 1n }, AGENT_WINDOW)).violation),
    "SignatureRequired",
  );
  // A price outside the window the request was built with.
  const moved = snapshot({ pool: { ...vault.pool, sqrtPriceX96: shiftSqrtPrice(ONE, 150) } });
  assert.equal(
    judgeMove(moved, buildMoveRequest(vault, to, { zeroForOne: true, amountIn: 1n }, AGENT_WINDOW)).inWindow,
    false,
  );
});

test("the owner's typed data hashes as the vault's rebalanceDigest does", () => {
  const vault = snapshot();
  const request = buildMoveRequest(
    vault,
    { tickLower: 300, tickUpper: 500 },
    { zeroForOne: true, amountIn: 30n * 10n ** 18n },
    SIGNATURE_WINDOW,
  );
  const approval = { chainId: 1301, vault: VAULT, from: vault.range, request, nonce: 3n, deadline: 1_900_000_000n };
  // FamiliarVault.REBALANCE_TYPEHASH and OpenZeppelin EIP712's domain, written out by hand.
  const typehash = keccak256(
    toHex(
      "Rebalance(int24 fromLower,int24 fromUpper,int24 tickLower,int24 tickUpper,bool zeroForOne,uint256 amountIn,uint256 minAmountOut,uint160 minSqrtPriceX96,uint160 maxSqrtPriceX96,uint256 nonce,uint256 deadline)",
    ),
  );
  const struct = keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "int24" },
        { type: "int24" },
        { type: "int24" },
        { type: "int24" },
        { type: "bool" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint160" },
        { type: "uint160" },
        { type: "uint256" },
        { type: "uint256" },
      ],
      [
        typehash,
        -100,
        100,
        300,
        500,
        true,
        request.swap.amountIn,
        request.swap.minAmountOut,
        request.minSqrtPriceX96,
        request.maxSqrtPriceX96,
        3n,
        1_900_000_000n,
      ],
    ),
  );
  const domain = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
      [
        keccak256(toHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")),
        keccak256(toHex("FamiliarVault")),
        keccak256(toHex("1")),
        1301n,
        VAULT,
      ],
    ),
  );
  const digest = keccak256(`0x1901${domain.slice(2)}${struct.slice(2)}`);
  assert.equal(rebalanceDigest(approval), digest);
  // The JSON for MetaMask carries integers as strings and the EIP712Domain type.
  const json = typedDataJson(approval);
  assert.equal(json.message.nonce, "3");
  assert.equal(json.types.EIP712Domain.length, 4);
  assert.equal(JSON.parse(JSON.stringify(json)).message.amountIn, request.swap.amountIn.toString());
});
