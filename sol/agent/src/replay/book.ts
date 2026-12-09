/**
 * The replayed vault's books (DES-985): a concentrated-liquidity position of liquidity L in [lower, upper], idle SOL and
 * USDC, and JitoSOL, valued at the replayed price. Each 15-minute bar earns fees on the pool's volume inside the range
 * at our share of the liquidity, as the scorer prices them (sol/data ranges.ts: volume in range x fee rate x
 * L / (active L + L)); fees are paid out as USDC and sit idle.
 *
 * The actions follow the vault program's instructions as the port describes them (ports.ts VaultProgram):
 *   move_range  close the position, swap its tokens to the new range's mix in our pool, reopen it (the LP's tokens
 *               only, like the scorer's rows; idle tokens stay idle)
 *   swap        idle tokens only; what it buys, with the other idle tokens, is added to the current range
 *               (increase_liquidity), which is the gain rebalance_economics prices
 *   stake       idle SOL into JitoSOL at the market ratio
 *   unstake     JitoSOL back to SOL at the market ratio, less the instant unstake cost
 * A swap pays the fee rate and the price impact against the pool's active liquidity (sol/data slippageUsd); every
 * transaction pays the network fee the scorer counts.
 */
import {
  type FlowBar,
  liquidityForAmounts,
  MOVE_NETWORK_FEE_SOL,
  overlap,
  positionAmounts,
  positionValue,
  type RebalanceSwap,
  rebalanceSwap,
  slippageUsd,
  valuePerLiquidity,
} from "@familiar/sol-data";
import { UNSTAKE_COST } from "../coingecko.ts";
import type { ProgramAction } from "../ports.ts";

export interface BookTotals {
  feesUsd: number;
  /** Loss-versus-rebalancing of the position, summed bar by bar: x (P' - P) - (V(P') - V(P)). */
  lvrUsd: number;
  swapFeeUsd: number;
  slippageUsd: number;
  networkUsd: number;
  unstakeCostUsd: number;
  /** JitoSOL's ratio gains, valued at the price when they accrued. */
  stakingYieldUsd: number;
}

export interface BookCounts {
  moves: number;
  swaps: number;
  stakes: number;
  unstakes: number;
}

export class Book {
  price: number;
  ratio: number;
  L = 0;
  lower = 0;
  upper = 0;
  idleSol = 0;
  idleUsdc = 0;
  jitoSol = 0;
  readonly totals: BookTotals = {
    feesUsd: 0,
    lvrUsd: 0,
    swapFeeUsd: 0,
    slippageUsd: 0,
    networkUsd: 0,
    unstakeCostUsd: 0,
    stakingYieldUsd: 0,
  };
  readonly counts: BookCounts = { moves: 0, swaps: 0, stakes: 0, unstakes: 0 };
  /** Fee rate the position earns and its swaps pay. */
  readonly feeRate: number;
  /** The mainnet pool's active liquidity beside ours (fixed: there is no history of it). */
  readonly activeLiquidity: number;

  constructor(
    feeRate: number,
    activeLiquidity: number,
    start: { price: number; ratio: number; sol: number; usdc: number },
  ) {
    this.feeRate = feeRate;
    this.activeLiquidity = activeLiquidity;
    this.price = start.price;
    this.ratio = start.ratio;
    this.idleSol = start.sol;
    this.idleUsdc = start.usdc;
  }

  /** Opens the first position from the idle tokens, as much as their mix allows (no swap). */
  open(lower: number, upper: number): void {
    this.lower = lower;
    this.upper = upper;
    this.#addIdle();
  }

  lp(): { sol: number; usdc: number } {
    if (this.L <= 0) return { sol: 0, usdc: 0 };
    const a = positionAmounts(this.L, this.price, this.lower, this.upper);
    return { sol: a.amountA, usdc: a.amountB };
  }

  value(): number {
    const lp = this.L > 0 ? positionValue(this.L, this.price, this.lower, this.upper) : 0;
    return lp + (this.idleSol + this.jitoSol * this.ratio) * this.price + this.idleUsdc;
  }

  get costsUsd(): number {
    const t = this.totals;
    return t.swapFeeUsd + t.slippageUsd + t.networkUsd + t.unstakeCostUsd;
  }

  /** One bar: fees on the volume inside the range at our share, then the price and ratio move to the bar's close. */
  step(bar: FlowBar, ratio: number): void {
    const P = this.price;
    const next = bar.close;
    if (this.L > 0) {
      const share = this.L / (this.activeLiquidity + this.L);
      const fee = overlap(bar, this.lower, this.upper) * bar.volumeUsd * this.feeRate * share;
      this.idleUsdc += fee;
      this.totals.feesUsd += fee;
      const x = positionAmounts(this.L, P, this.lower, this.upper).amountA;
      const dV = positionValue(this.L, next, this.lower, this.upper) - positionValue(this.L, P, this.lower, this.upper);
      this.totals.lvrUsd += x * (next - P) - dV;
    }
    this.totals.stakingYieldUsd += this.jitoSol * (ratio - this.ratio) * next;
    this.price = next;
    this.ratio = ratio;
  }

  apply(action: ProgramAction): void {
    switch (action.kind) {
      case "move_range":
        this.#move(action.lower, action.upper);
        return;
      case "swap":
        this.#swap(action.side, action.amountUsd);
        return;
      case "stake":
        this.#stake(action.sol);
        return;
      case "unstake":
        this.#unstake(action.sol);
        return;
      case "set_tier":
        return;
    }
  }

  #move(lower: number, upper: number): void {
    const P = this.price;
    const lp = positionAmounts(this.L, P, this.lower, this.upper);
    const swap = rebalanceSwap(lp, P, lower, upper);
    const fee = swap.amountUsd * this.feeRate;
    const slip = slippageUsd(swap, P, this.activeLiquidity);
    // The network fee comes out of idle tokens, not the position.
    const network = this.#network();
    const value = lp.amountA * P + lp.amountB - fee - slip;
    const perL = valuePerLiquidity(P, lower, upper);
    this.L = perL > 0 ? Math.max(0, value) / perL : 0;
    this.lower = lower;
    this.upper = upper;
    this.totals.swapFeeUsd += fee;
    this.totals.slippageUsd += slip;
    this.totals.networkUsd += network;
    this.counts.moves += 1;
  }

  #swap(side: "sell_sol" | "buy_sol", amountUsd: number): void {
    const P = this.price;
    const sellA = side === "sell_sol";
    const amountIn = sellA ? Math.min(amountUsd / P, this.idleSol) : Math.min(amountUsd, this.idleUsdc);
    if (!(amountIn > 0)) return;
    const swap: RebalanceSwap = { amountUsd: sellA ? amountIn * P : amountIn, amountIn, sellA };
    const fee = swap.amountUsd * this.feeRate;
    const slip = slippageUsd(swap, P, this.activeLiquidity);
    const out = swap.amountUsd - fee - slip;
    if (sellA) {
      this.idleSol -= amountIn;
      this.idleUsdc += out;
    } else {
      this.idleUsdc -= amountIn;
      this.idleSol += out / P;
    }
    this.totals.swapFeeUsd += fee;
    this.totals.slippageUsd += slip;
    this.totals.networkUsd += this.#network();
    this.counts.swaps += 1;
    this.#addIdle();
  }

  #stake(sol: number): void {
    const amount = Math.min(sol, this.idleSol);
    if (!(amount > 0)) return;
    this.idleSol -= amount;
    this.jitoSol += amount / this.ratio;
    this.totals.networkUsd += this.#network();
    this.counts.stakes += 1;
  }

  #unstake(sol: number): void {
    const burn = Math.min(this.jitoSol, sol / this.ratio);
    if (!(burn > 0)) return;
    const gross = burn * this.ratio;
    this.jitoSol -= burn;
    this.idleSol += gross * (1 - UNSTAKE_COST);
    this.totals.unstakeCostUsd += gross * UNSTAKE_COST * this.price;
    this.totals.networkUsd += this.#network();
    this.counts.unstakes += 1;
  }

  /** Idle tokens into the current range, as much as their mix allows. */
  #addIdle(): void {
    if (!(this.upper > this.lower)) return;
    const P = this.price;
    const dL = liquidityForAmounts({ amountA: this.idleSol, amountB: this.idleUsdc }, P, this.lower, this.upper);
    if (!(dL > 0)) return;
    const used = positionAmounts(dL, P, this.lower, this.upper);
    this.idleSol = Math.max(0, this.idleSol - used.amountA);
    this.idleUsdc = Math.max(0, this.idleUsdc - used.amountB);
    this.L += dL;
  }

  /** One transaction's network fee, paid from idle USDC (or idle SOL when there is too little). */
  #network(): number {
    const usd = MOVE_NETWORK_FEE_SOL * this.price;
    if (this.idleUsdc >= usd) this.idleUsdc -= usd;
    else this.idleSol = Math.max(0, this.idleSol - usd / this.price);
    return usd;
  }
}
