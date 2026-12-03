/**
 * A position's fees earned but not collected yet, read from PoolManager storage the way v4-core's StateLibrary does
 * (`getFeeGrowthInside` and `getPositionInfo` over `extsload`).
 *
 * The vault's own valuation (`totalValue`, the `Rebalanced` event) leaves them out, and a move collects them. The
 * scorer adds them to the position a move left, as tokens it holds: had the vault held, it would still own them.
 */
import type { Hex, TickRange } from "@familiar/shared";
import { encodeAbiParameters, encodePacked, keccak256 } from "viem";
import { decodeSlot0, poolManagerAbi, poolStateSlot } from "../replayer/v4.ts";

const MOD = 1n << 256n;
const Q128 = 1n << 128n;
const UINT128 = Q128 - 1n;
const ZERO: Hex = `0x${"00".repeat(32)}`;
/** Offsets in v4's Pool.State: slot0, feeGrowthGlobal0X128, feeGrowthGlobal1X128, liquidity, ticks, tickBitmap, positions. */
const FEE_GROWTH_GLOBAL0 = 1n;
const TICKS = 4n;
const POSITIONS = 6n;

export interface StorageClient {
  // biome-ignore lint/suspicious/noExplicitAny: viem's readContract generics are too deep to restate here.
  readContract(args: any): Promise<any>;
}

function slotPlus(slot: Hex, offset: bigint): Hex {
  return `0x${((BigInt(slot) + offset) % MOD).toString(16).padStart(64, "0")}`;
}

/** v4's position key: keccak256(abi.encodePacked(owner, tickLower, tickUpper, salt)). */
export function positionKey(owner: Hex, range: TickRange, salt: Hex = ZERO): Hex {
  return keccak256(
    encodePacked(["address", "int24", "int24", "bytes32"], [owner, range.tickLower, range.tickUpper, salt]),
  );
}

/** The fees `owner`'s position (salt 0) in `range` would collect at `blockNumber`, in raw token units. */
export async function uncollectedFees(
  client: StorageClient,
  manager: Hex,
  poolId: Hex,
  owner: Hex,
  range: TickRange,
  blockNumber: bigint,
): Promise<{ amount0: bigint; amount1: bigint }> {
  const state = poolStateSlot(poolId);
  const tickSlot = (tick: number) =>
    keccak256(encodeAbiParameters([{ type: "int256" }, { type: "bytes32" }], [BigInt(tick), slotPlus(state, TICKS)]));
  const position = keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }],
      [positionKey(owner, range), slotPlus(state, POSITIONS)],
    ),
  );
  const lower = tickSlot(range.tickLower);
  const upper = tickSlot(range.tickUpper);
  const word = async (slot: Hex) =>
    BigInt(
      (await client.readContract({
        address: manager,
        abi: poolManagerAbi,
        functionName: "extsload",
        args: [slot],
        blockNumber,
      })) as Hex,
    );
  const [slot0, global0, global1, lowerOut0, lowerOut1, upperOut0, upperOut1, liquidityWord, last0, last1] =
    await Promise.all([
      word(state),
      word(slotPlus(state, FEE_GROWTH_GLOBAL0)),
      word(slotPlus(state, FEE_GROWTH_GLOBAL0 + 1n)),
      word(slotPlus(lower, 1n)),
      word(slotPlus(lower, 2n)),
      word(slotPlus(upper, 1n)),
      word(slotPlus(upper, 2n)),
      word(position),
      word(slotPlus(position, 1n)),
      word(slotPlus(position, 2n)),
    ]);
  const liquidity = liquidityWord & UINT128;
  if (liquidity === 0n) return { amount0: 0n, amount1: 0n };
  const { tick } = decodeSlot0(`0x${slot0.toString(16).padStart(64, "0")}`);
  // Unchecked arithmetic, as in the contract: growth values wrap.
  const inside = (global: bigint, lowerOut: bigint, upperOut: bigint) => {
    if (tick < range.tickLower) return (((lowerOut - upperOut) % MOD) + MOD) % MOD;
    if (tick >= range.tickUpper) return (((upperOut - lowerOut) % MOD) + MOD) % MOD;
    return (((global - lowerOut - upperOut) % MOD) + MOD) % MOD;
  };
  const owed = (insideNow: bigint, last: bigint) => (((((insideNow - last) % MOD) + MOD) % MOD) * liquidity) / Q128;
  return {
    amount0: owed(inside(global0, lowerOut0, upperOut0), last0),
    amount1: owed(inside(global1, lowerOut1, upperOut1), last1),
  };
}
