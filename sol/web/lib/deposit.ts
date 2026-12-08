import { amountsPerLiquidity, type PriceRange } from "./range.ts";

/** Deposit amounts [token0, token1], like any Orca Whirlpool position: both tokens, in the ratio the range needs. */
export type Amounts = [number, number];

/** Type one token's amount; the other is filled in for the range at the current price. */
export function balanceFrom(index: 0 | 1, amount: number, price: number, range: PriceRange): Amounts {
  const { x, y } = amountsPerLiquidity(price, range);
  if (index === 0) return x === 0 ? [0, 0] : [amount, (amount / x) * y];
  return y === 0 ? [0, 0] : [(amount / y) * x, amount];
}

/** Split a total value (in token1, i.e. USD) into the two tokens for the range. */
export function splitValue(value: number, price: number, range: PriceRange): Amounts {
  const { x, y } = amountsPerLiquidity(price, range);
  const liquidity = value / (x * price + y);
  return [liquidity * x, liquidity * y];
}

export function depositValue(amounts: Amounts, price: number): number {
  return amounts[0] * price + amounts[1];
}

/** Share of the value held in token0, 0..1. */
export function token0Share(amounts: Amounts, price: number): number {
  const v = depositValue(amounts, price);
  return v === 0 ? 0.5 : (amounts[0] * price) / v;
}

export function exceedsBalance(amounts: Amounts, balances: Amounts): boolean {
  return amounts[0] > balances[0] + 1e-12 || amounts[1] > balances[1] + 1e-12;
}

/** A plain non-negative decimal as typed in an amount box: "0.25", "500", ".5" or "3.". */
export function isAmount(text: string): boolean {
  const t = text.trim();
  return /^(\d+\.?\d*|\.\d+)$/.test(t) && Number.isFinite(Number(t));
}
