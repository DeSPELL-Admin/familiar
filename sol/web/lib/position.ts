import type { VaultView } from "./api-types.ts";
import { fmt } from "./format.ts";
import type { PoolOption, TokenSymbol } from "./pools.ts";
import { amountsPerLiquidity } from "./range.ts";

export interface TokenRow {
  sym: TokenSymbol;
  amount: string;
  usd: number;
  note?: string;
}

/**
 * The position's tokens: the vault's holdings when it reads them, else the LP split at this price. The holdings' "sol"
 * fields hold the pool's base token (SOL, or JUP in a JUP/USDC vault); only a SOL vault stakes into JitoSOL.
 */
export function tokenRows(view: VaultView, pool: PoolOption): TokenRow[] {
  const h = view.holdings;
  const sym = pool.token0;
  const dp = pool.amountDecimals;
  if (h.lpSol + h.idleSol + h.jitoSol + h.usdc > 0) {
    const rows: TokenRow[] = [{ sym, amount: fmt(h.lpSol, dp), usd: h.lpSol * view.price, note: "in LP" }];
    if (sym === "SOL" && h.jitoSol > 0)
      rows.push({ sym: "JitoSOL", amount: fmt(h.jitoSol, 4), usd: h.jitoSolInSol * view.price, note: "idle, staked" });
    if (h.idleSol > 0) rows.push({ sym, amount: fmt(h.idleSol, dp), usd: h.idleSol * view.price, note: "idle" });
    rows.push({ sym: "USDC", amount: fmt(h.usdc, 2), usd: h.usdc, note: "in LP" });
    return rows;
  }
  const { x, y } = amountsPerLiquidity(view.price, { lo: view.range.lower, hi: view.range.upper });
  const l = view.valueUsd / (x * view.price + y);
  return [
    { sym: pool.token0, amount: fmt(x * l, pool.amountDecimals), usd: x * l * view.price },
    { sym: pool.token1, amount: fmt(y * l, 2), usd: y * l },
  ];
}
