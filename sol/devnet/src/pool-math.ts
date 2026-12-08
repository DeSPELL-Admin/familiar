/**
 * Price math for a Whirlpool: sqrt prices in Q64.64, prices in token B per token A (USDC per SOL for our pool).
 * Pure functions, no chain access, so the price-follow logic can be tested without a validator.
 */

const Q64 = 2 ** 64;

/** Whirlpool fee rates are in hundredths of a basis point: 3000 = 0.30%. */
export const FEE_RATE_DENOMINATOR = 1_000_000;

/** Human price (B per A) from the pool's Q64.64 sqrt price. */
export function sqrtPriceX64ToPrice(sqrtPriceX64: bigint, decimalsA: number, decimalsB: number): number {
  const sqrt = Number(sqrtPriceX64) / Q64;
  return sqrt * sqrt * 10 ** (decimalsA - decimalsB);
}

/** The pool's Q64.64 sqrt price for a human price (B per A). */
export function priceToSqrtPriceX64(price: number, decimalsA: number, decimalsB: number): bigint {
  const raw = price * 10 ** (decimalsB - decimalsA);
  return BigInt(Math.round(Math.sqrt(raw) * Q64));
}

/** Signed gap of the pool price from the reference, in percent: +1 = the pool is 1% above the reference. */
export function driftPct(poolPrice: number, referencePrice: number): number {
  return (poolPrice / referencePrice - 1) * 100;
}

export interface FollowPoolState {
  sqrtPriceX64: bigint;
  /** The pool's active liquidity. */
  liquidity: bigint;
  /** Fee rate in hundredths of a basis point (3000 = 0.30%). */
  feeRate: number;
  decimalsA: number;
  decimalsB: number;
}

export interface FollowSwap {
  /** "a" = sell token A (SOL) to push the price down; "b" = sell token B (USDC) to push it up. */
  input: "a" | "b";
  /** Raw input amount, fee included. */
  amount: bigint;
  /** The price the swap aims for (B per A). */
  targetPrice: number;
  /** True when the amount hit the per-swap cap, so the swap moves only part of the way. */
  capped: boolean;
}

export interface FollowOptions {
  /** No swap while |drift| is at or under this many percent. */
  deadbandPct: number;
  /** Largest raw input for one swap, per side. */
  maxInputA: bigint;
  maxInputB: bigint;
}

/**
 * The exact-in swap that moves the pool from its price to `targetPrice`, or null when the gap is within the
 * deadband. Assumes the pool's active liquidity stays constant on the way (true inside one range, which our
 * wide background position gives); the bot reads the pool again after each swap, so a small miss is corrected
 * on the next tick.
 *
 * Inside one range with liquidity L and sqrt price s:
 *   raising the price s0 -> s1 takes  L * (s1 - s0)        of token B in (after fees)
 *   lowering the price s0 -> s1 takes L * (1/s1 - 1/s0)    of token A in (after fees)
 * Whirlpool takes the fee out of the input, so the input is grossed up by 1 / (1 - fee).
 */
export function planFollowSwap(pool: FollowPoolState, targetPrice: number, options: FollowOptions): FollowSwap | null {
  if (!(targetPrice > 0)) throw new Error(`Target price must be positive, got ${targetPrice}`);
  if (pool.liquidity <= 0n) return null;
  const current = sqrtPriceX64ToPrice(pool.sqrtPriceX64, pool.decimalsA, pool.decimalsB);
  if (Math.abs(driftPct(current, targetPrice)) <= options.deadbandPct) return null;

  const s0 = Number(pool.sqrtPriceX64) / Q64;
  const s1 = Number(priceToSqrtPriceX64(targetPrice, pool.decimalsA, pool.decimalsB)) / Q64;
  const liquidity = Number(pool.liquidity);
  const keep = 1 - pool.feeRate / FEE_RATE_DENOMINATOR;

  const input: "a" | "b" = s1 > s0 ? "b" : "a";
  const net = input === "b" ? liquidity * (s1 - s0) : liquidity * (1 / s1 - 1 / s0);
  const wanted = BigInt(Math.ceil(net / keep));
  const cap = input === "a" ? options.maxInputA : options.maxInputB;
  const capped = wanted > cap;
  const amount = capped ? cap : wanted;
  if (amount <= 0n) return null;
  return { input, amount, targetPrice, capped };
}
