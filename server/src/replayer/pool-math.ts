/**
 * Price <-> sqrtPriceX96 <-> tick conversions for Uniswap v4 pools.
 *
 * "Pool price" is the human price of currency1 per currency0 (decimals applied), the same unit as
 * PoolSnapshot.price. "Reference price" is quote per base (e.g. USD per ETH); `orientation` maps between them.
 */

const Q96 = 2n ** 96n;
const Q192 = Q96 * Q96;

/** v4 TickMath bounds. */
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
export const MIN_SQRT_PRICE = 4295128739n;
export const MAX_SQRT_PRICE = 1461446703485210103287273052203988090792273055505n;

/** Fractional digits kept when turning a raw ratio back into a float. */
const PRICE_SCALE = 10n ** 18n;

function bigintSqrt(value: bigint): bigint {
  if (value < 0n) throw new RangeError("square root of a negative number");
  if (value < 2n) return value;
  // Newton's method from a power-of-two guess above the root.
  let x = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  while (true) {
    const y = (x + value / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** Human pool price (currency1 per currency0) to sqrtPriceX96, clamped to the v4 price limits. */
export function priceToSqrtPriceX96(price: number, decimals0: number, decimals1: number): bigint {
  if (!Number.isFinite(price) || price <= 0) throw new RangeError(`price must be a positive number, got ${price}`);
  // Raw ratio = price * 10^decimals1 / 10^decimals0. Write the float as mantissa * 10^exponent with a 17-digit
  // integer mantissa, so tiny and huge prices keep the same relative precision.
  const exponent = Math.floor(Math.log10(price)) - 16;
  const mantissa = BigInt(Math.round(price / 10 ** exponent));
  const decimalShift = exponent + decimals1 - decimals0;
  let numerator = mantissa * Q192;
  let denominator = 1n;
  if (decimalShift >= 0) numerator *= 10n ** BigInt(decimalShift);
  else denominator = 10n ** BigInt(-decimalShift);
  const sqrt = bigintSqrt(numerator / denominator);
  if (sqrt < MIN_SQRT_PRICE) return MIN_SQRT_PRICE;
  if (sqrt >= MAX_SQRT_PRICE) return MAX_SQRT_PRICE - 1n;
  return sqrt;
}

/** sqrtPriceX96 to the human pool price (currency1 per currency0). */
export function sqrtPriceX96ToPrice(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  // price = (sqrt / 2^96)^2 * 10^(decimals0 - decimals1). Divide in bigint first, keeping 18 fractional digits.
  const ratioScaled = (sqrtPriceX96 * sqrtPriceX96 * PRICE_SCALE) / Q192;
  return (Number(ratioScaled) / Number(PRICE_SCALE)) * 10 ** (decimals0 - decimals1);
}

/** The tick at or below a human pool price. */
export function priceToTick(price: number, decimals0: number, decimals1: number): number {
  const raw = price * 10 ** (decimals1 - decimals0);
  const tick = Math.floor(Math.log(raw) / Math.log(1.0001));
  return Math.min(MAX_TICK, Math.max(MIN_TICK, tick));
}

/** Rounds a tick down to the pool's tick spacing, staying inside the usable range. */
export function usableTick(tick: number, tickSpacing: number): number {
  const minUsable = Math.ceil(MIN_TICK / tickSpacing) * tickSpacing;
  const maxUsable = Math.floor(MAX_TICK / tickSpacing) * tickSpacing;
  const rounded = Math.floor(tick / tickSpacing) * tickSpacing;
  return Math.min(maxUsable, Math.max(minUsable, rounded));
}

/** Which pool currency is the base asset of the reference price (ETH in ETH/USD, HBAR in HBAR/USD). */
export type BaseCurrency = "currency0" | "currency1";

/** Reference price (quote per base) to pool price (currency1 per currency0). */
export function referenceToPoolPrice(referencePrice: number, base: BaseCurrency): number {
  return base === "currency0" ? referencePrice : 1 / referencePrice;
}

/** Pool price (currency1 per currency0) to reference price (quote per base). */
export function poolToReferencePrice(poolPrice: number, base: BaseCurrency): number {
  return base === "currency0" ? poolPrice : 1 / poolPrice;
}
