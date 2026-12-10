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
  if (emptyVault(view)) {
    // Nothing to split: the range is 0–0 before the first deposit, and dividing by it gave NaN (DES-1023).
    return [
      { sym: pool.token0, amount: fmt(0, pool.amountDecimals), usd: 0 },
      { sym: pool.token1, amount: fmt(0, 2), usd: 0 },
    ];
  }
  const sym = pool.token0;
  const dp = pool.amountDecimals;
  if (h.lpSol + h.idleSol + h.jitoSol + h.usdc > 0 && outOfPool(view)) {
    // Out of the pool every token is idle: no "in LP" row. The agent moves lpSol into idleSol on a close (lpSol 0),
    // so the sum is idleSol there; it only keeps the total whole for a reader that has not moved it yet.
    const base = h.lpSol + h.idleSol;
    const rows: TokenRow[] = [{ sym, amount: fmt(base, dp), usd: base * view.price, note: "idle" }];
    if (sym === "SOL" && h.jitoSol > 0)
      rows.push({ sym: "JitoSOL", amount: fmt(h.jitoSol, 4), usd: h.jitoSolInSol * view.price, note: "idle, staked" });
    rows.push({ sym: "USDC", amount: fmt(h.usdc, 2), usd: h.usdc, note: "idle" });
    return rows;
  }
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

/**
 * A vault made but not funded yet (DES-1023): it holds nothing and the agent values it at 0, so there is no LP split or
 * range to show. A demo view with a value but no holdings still splits by its range.
 */
export function emptyVault(view: Pick<VaultView, "holdings" | "valueUsd">): boolean {
  const h = view.holdings;
  return h.lpSol + h.idleSol + h.jitoSol + h.usdc <= 0 && !(view.valueUsd > 0);
}

/**
 * The vault has a range to show: an empty vault, and one funded but not placed in the pool yet, send 0–0 (DES-1023).
 * A vault that left the pool or was emptied keeps its last range.
 */
export function hasRange(view: { range: { lower: number; upper: number } }): boolean {
  return view.range.lower > 0 && view.range.upper > view.range.lower;
}

/**
 * The vault closed its LP position (DES-991): every token sits idle and `range` is the last one. Demo views and agents
 * from before the exit send no `positionOpen`, which reads as in the pool. (`range` is in the parameter only so a VaultView
 * type without `positionOpen` still passes TypeScript's all-optional "weak type" check.)
 */
export function outOfPool(view: { range: { lower: number; upper: number }; positionOpen?: boolean }): boolean {
  return view.positionOpen === false;
}

/** A range-history segment spent out of the pool (its bounds are the last range's). `h` is there for the weak-type check. */
export function segmentOut(segment: { h: number; out?: true }): boolean {
  return segment.out === true;
}

/**
 * A meeting line's choice in words, named like the rest ("move range"): the exit (`close_range`) reads "leave the pool".
 * Not past tense: the line can still wait for a signature, or end blocked or failed with the vault still in the pool.
 */
export function choiceWords(kind: string): string {
  return kind === "close_range" ? "leave the pool" : kind.replace(/_/g, " ");
}
