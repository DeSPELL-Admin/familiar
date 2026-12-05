/** A vault's tokens at a pool snapshot, for the goal's measure (DES-932). */
import type { PoolSnapshot } from "@familiar/shared";
import { humanLiquidity, positionAmounts, tickToPrice } from "../agents/math.ts";
import type { PoolInfo, VaultState } from "../agents/ports.ts";
import type { GoalReading } from "./book.ts";

/** The position's tokens at the snapshot's price plus what the vault holds outside it, in token units. */
export function goalReading(
  vault: Pick<VaultState, "liquidity" | "range" | "idle">,
  info: PoolInfo,
  snapshot: Pick<PoolSnapshot, "price" | "hash">,
): GoalReading {
  const d = { decimals0: info.decimals0, decimals1: info.decimals1 };
  const p = snapshot.price;
  const position = positionAmounts(
    humanLiquidity(vault.liquidity, d),
    p,
    tickToPrice(vault.range.tickLower, d),
    tickToPrice(vault.range.tickUpper, d),
  );
  return {
    amount0: position.amount0 + Number(BigInt(vault.idle.amount0)) / 10 ** info.decimals0,
    amount1: position.amount1 + Number(BigInt(vault.idle.amount1)) / 10 ** info.decimals1,
    decimals0: info.decimals0,
    decimals1: info.decimals1,
    symbol0: info.symbol0,
    symbol1: info.symbol1,
    price: p,
    snapshotHash: snapshot.hash,
  };
}
