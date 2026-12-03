import { type Address, encodeAbiParameters, type Hex, keccak256, parseAbi, parseAbiItem, toHex } from "viem";

/** Uniswap v4 PoolKey. Currencies are sorted (currency0 < currency1). */
export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export const POOL_KEY_COMPONENTS = [
  { name: "currency0", type: "address" },
  { name: "currency1", type: "address" },
  { name: "fee", type: "uint24" },
  { name: "tickSpacing", type: "int24" },
  { name: "hooks", type: "address" },
] as const;

/** PoolId = keccak256(abi.encode(PoolKey)), as in v4-core PoolIdLibrary. */
export function poolIdOf(key: PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "tuple", components: POOL_KEY_COMPONENTS }],
      [{ ...key, fee: key.fee, tickSpacing: key.tickSpacing }],
    ),
  );
}

/** PoolManager storage slot of `pools` (v4-core StateLibrary.POOLS_SLOT). */
const POOLS_SLOT = 6n;

/** Storage slot of Pool.State for a pool: keccak256(abi.encode(poolId, POOLS_SLOT)). Slot0 is at offset 0. */
export function poolStateSlot(poolId: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, POOLS_SLOT]));
}

/** Liquidity sits three slots after Slot0 (slot0, feeGrowthGlobal0, feeGrowthGlobal1, liquidity). */
export function poolLiquiditySlot(poolId: Hex): Hex {
  const base = BigInt(poolStateSlot(poolId));
  return `0x${(base + 3n).toString(16).padStart(64, "0")}`;
}

export interface Slot0 {
  sqrtPriceX96: bigint;
  tick: number;
}

/** Unpacks Slot0: sqrtPriceX96 in the low 160 bits, then a signed 24-bit tick. */
export function decodeSlot0(word: Hex): Slot0 {
  const value = BigInt(word);
  const sqrtPriceX96 = value & ((1n << 160n) - 1n);
  let tick = Number((value >> 160n) & 0xffffffn);
  if (tick >= 0x800000) tick -= 0x1000000;
  return { sqrtPriceX96, tick };
}

export const poolManagerAbi = parseAbi([
  "function extsload(bytes32 slot) view returns (bytes32)",
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
]);

export const swapEvent = parseAbiItem(
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
);

/** v4-core test routers (PoolSwapTest, PoolModifyLiquidityTest): official on Unichain Sepolia, deployed by DES-818 on Hedera. */
export const poolSwapTestAbi = [
  {
    type: "function",
    name: "swap",
    stateMutability: "payable",
    inputs: [
      { name: "key", type: "tuple", components: POOL_KEY_COMPONENTS },
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "zeroForOne", type: "bool" },
          { name: "amountSpecified", type: "int256" },
          { name: "sqrtPriceLimitX96", type: "uint160" },
        ],
      },
      {
        name: "testSettings",
        type: "tuple",
        components: [
          { name: "takeClaims", type: "bool" },
          { name: "settleUsingBurn", type: "bool" },
        ],
      },
      { name: "hookData", type: "bytes" },
    ],
    outputs: [{ name: "delta", type: "int256" }],
  },
] as const;

export const poolModifyLiquidityTestAbi = [
  {
    type: "function",
    name: "modifyLiquidity",
    stateMutability: "payable",
    inputs: [
      { name: "key", type: "tuple", components: POOL_KEY_COMPONENTS },
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tickLower", type: "int24" },
          { name: "tickUpper", type: "int24" },
          { name: "liquidityDelta", type: "int256" },
          { name: "salt", type: "bytes32" },
        ],
      },
      { name: "hookData", type: "bytes" },
    ],
    outputs: [{ name: "delta", type: "int256" }],
  },
] as const;

export const erc20Abi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);

/** Salt of the replayer's background positions in the liquidity router (seed script and automatic refill). */
export const BACKGROUND_SALT: Hex = keccak256(toHex("familiar.replayer.background"));
/** Background range around the current price: price / 4 to price * 4. */
export const BACKGROUND_WIDTH = 4;

/** Exact positive v4 liquidity amount from "500000000000000000" or "5e17" (no float rounding). */
export function parseLiquidityAmount(text: string, name: string): bigint {
  const match = /^([0-9]+)(?:e([0-9]+))?$/i.exec(text.trim());
  if (!match) throw new Error(`${name} must be a positive integer like 500000000000000000 or 5e17, got "${text}"`);
  const value = BigInt(match[1] ?? "0") * 10n ** BigInt(match[2] ?? "0");
  if (value <= 0n || value >= 2n ** 127n) throw new Error(`${name} must be between 1 and 2^127, got "${text}"`);
  return value;
}
