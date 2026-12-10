import type { VaultView } from "./api-types.ts";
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

/**
 * A starting deposit the wallet can cover: scaled down, keeping the range's ratio, so neither token takes more than
 * `share` of its balance. Unchanged when it already fits.
 */
export function fitToBalance(amounts: Amounts, balances: Amounts, share = 0.9): Amounts {
  const k = Math.min(
    1,
    amounts[0] > 0 ? (balances[0] * share) / amounts[0] : 1,
    amounts[1] > 0 ? (balances[1] * share) / amounts[1] : 1,
  );
  return [amounts[0] * k, amounts[1] * k];
}

/**
 * The deposit card's first amounts: `start` fitted to the balances, unless a token the range needs has none. Then the
 * unscaled start stays, so the card says "Not enough balance" (and where test tokens come from) instead of 0 and 0.
 */
export function startAmounts(start: Amounts, balances: Amounts): Amounts {
  const fit = fitToBalance(start, balances);
  return fit[0] > 0 || fit[1] > 0 ? fit : start;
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

/**
 * What the position card's gain line measures against, from the agent's `depositSource`: the deposits on chain
 * ("since deposit", Devnet), the first meeting's value when the record isn't read yet ("since first meeting"), or
 * nothing when there's no meeting either (null: the line is hidden, a 0 gain would say nothing). Demo views, which
 * have no `depositSource`, keep "since deposit".
 */
export function gainBasis(
  view: Pick<VaultView, "depositSource" | "gainValueUsd">,
): { label: string; devnet: boolean; title: string } | null {
  // DES-1031: the agent had no read to pair the deposit record with (the page just opened, an add seconds ago).
  if (view.gainValueUsd === null) return null;
  switch (view.depositSource) {
    case "chain":
      return {
        label: "since deposit",
        devnet: true,
        title: "Against what you deposited, net of withdrawals, read from chain",
      };
    case "first-meeting":
      return {
        label: "since first meeting",
        devnet: false,
        title: "The deposit record isn't read yet, so this is against the vault's value at its first meeting",
      };
    case "current-value":
      return null;
    default:
      return { label: "since deposit", devnet: false, title: "Against the sample deposit" };
  }
}

/**
 * The position card's gain (DES-1031): the agent's value at the read its deposit record covers against the deposit up
 * to that read, so an Add or Remove it has not read yet is not a gain or a loss. null when the line is hidden.
 */
export function gainOf(
  view: Pick<VaultView, "depositSource" | "gainValueUsd" | "valueUsd" | "depositUsd">,
): { usd: number; pct: number } | null {
  if (!gainBasis(view)) return null;
  const usd = (view.gainValueUsd ?? view.valueUsd) - view.depositUsd;
  return { usd, pct: view.depositUsd ? usd / view.depositUsd : 0 };
}
