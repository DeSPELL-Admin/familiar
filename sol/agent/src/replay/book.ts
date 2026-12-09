/**
 * The replayed vault's books (DES-985): a concentrated-liquidity position of liquidity L in [lower, upper], idle SOL and
 * USDC, and JitoSOL, valued at the replayed price. Each bar earns fees on the pool's volume inside the range at our share
 * of the liquidity, as the scorer prices them (sol/data ranges.ts: volume in range x fee rate x L / (active L + L)).
 * Fees stay uncollected in the position (counted as USDC) until a move closes it, as on chain.
 *
 * The actions follow the vault program's instructions (program/client/vault-program.ts #instructions):
 *   move_range  close the position (its tokens and its fees), swap them to the new range's mix in our pool, reopen it;
 *               idle tokens stay idle. The council's moves (`swap: false`, DES-965) swap nothing: 99.5% of the
 *               liquidity the tokens make in the new range reopens, as the adapter does, and the rest stays idle
 *   close_range close the position, its tokens and fees idle (DES-991); `out` until a move reopens from idle: the
 *               part of idle the program puts back (the agent's: its move budget plus the tier's share; the owner's:
 *               97% of idle) at the liquidity it makes in the new range, with no swap
 *   swap        idle tokens only, and what it buys stays idle (the program has no instruction that adds idle tokens to
 *               an open position)
 *   stake       idle SOL into JitoSOL at the market ratio
 *   unstake     JitoSOL back to SOL at the market ratio, less the instant unstake cost
 * A swap pays the fee rate and the price impact against the pool's active liquidity (sol/data slippageUsd); every
 * transaction pays the network fee the scorer counts, out of the vault's idle tokens. An action with nothing to act on
 * (no idle tokens for a swap or a stake) fails, as the program's transfer would.
 *
 * A real hedge (the ④ variants, `setHedge`): a SOL perp short of `hedgeSol`, marked to the replayed price every bar,
 * paying HEDGE_TAKER_FEE on every change of size. No funding (CoinGecko keeps no funding history) and no collateral
 * modelled: its gains and losses are cash in the vault's value.
 *
 * With `moves: "shift"` (the ③c test variant, not what the program does) a range move swaps nothing: the position's
 * tokens go back into the asked range as they are, and what does not fit stays idle. The replay's move tool asks for the
 * range `slidRange` finds, which the tokens fill exactly (all SOL: the range sits just above the price; all USDC: just
 * below; a mix: where the price splits the range in that mix).
 */
import {
  type Amounts,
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
import type { ProgramAction, VaultState } from "../ports.ts";
import { NO_SWAP_REOPEN, reopenFromIdle } from "../scoring.ts";

/** The taker fee a real SOL perp short pays on each change of size, as a share of the notional (an assumption). */
export const HEDGE_TAKER_FEE = 0.0005;

export interface BookTotals {
  feesUsd: number;
  /** Loss-versus-rebalancing of the position, summed bar by bar: x (P' - P) - (V(P') - V(P)). */
  lvrUsd: number;
  /**
   * LVR from each candle's high and low instead of its close: L √P σ² / 4 with the candle's Parkinson variance
   * ln(high / low)² / (4 ln 2), times the share of the candle inside the range. Not in the value.
   */
  lvrHighLowUsd: number;
  /**
   * The conservative LVR: each candle's larger of the close-to-close and the high-low LVR. Not in the value (the replay
   * values on closes); the report subtracts the difference from vs hold to bound what intra-candle swings could cost.
   */
  lvrConservativeUsd: number;
  swapFeeUsd: number;
  slippageUsd: number;
  networkUsd: number;
  unstakeCostUsd: number;
  /** JitoSOL's ratio gains, valued at the price when they accrued. */
  stakingYieldUsd: number;
  /** A real hedge's mark-to-market, before its fees (0 when the hedge is paper). */
  hedgePnlUsd: number;
  /** A real hedge's taker fees. */
  hedgeFeeUsd: number;
  /** A real hedge's notional held over time, USD × hours: times a funding rate per hour, the funding it would get. */
  hedgeNotionalHours: number;
}

export interface BookCounts {
  moves: number;
  /** Positions closed by leaving the pool (DES-991); coming back counts as a move. */
  exits: number;
  swaps: number;
  stakes: number;
  unstakes: number;
  /** Changes of a real hedge's size. */
  hedges: number;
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
  /** The position's uncollected fees, USD (paid as USDC in this model). */
  unclaimedUsdc = 0;
  /** Out of the pool (DES-991): the position closed, its tokens idle; `lower`/`upper` the last range. */
  out = false;
  /** The LP value the last close took out, USD (the program's move budget for coming back); 0 once back in. */
  moveBudgetUsd = 0;
  readonly totals: BookTotals = {
    feesUsd: 0,
    lvrUsd: 0,
    lvrHighLowUsd: 0,
    lvrConservativeUsd: 0,
    swapFeeUsd: 0,
    slippageUsd: 0,
    networkUsd: 0,
    unstakeCostUsd: 0,
    stakingYieldUsd: 0,
    hedgePnlUsd: 0,
    hedgeFeeUsd: 0,
    hedgeNotionalHours: 0,
  };
  /** A real hedge's short, SOL (0 when the hedge is paper). */
  hedgeSol = 0;
  readonly counts: BookCounts = { moves: 0, exits: 0, swaps: 0, stakes: 0, unstakes: 0, hedges: 0 };
  /** Fee rate the position earns and its swaps pay. */
  readonly feeRate: number;
  /** The mainnet pool's active liquidity beside ours (fixed: there is no history of it). */
  readonly activeLiquidity: number;
  /** How a range move gets the new range's token mix: a swap (the program) or by sliding the range (③c). */
  readonly moves: "swap" | "shift";
  /** SOL in USD for the network fees when the base token is not SOL (DES-991); null: the base is SOL, its price. */
  readonly solPriceUsd: number | null;

  constructor(
    feeRate: number,
    activeLiquidity: number,
    start: { price: number; ratio: number; sol: number; usdc: number; solPriceUsd?: number },
    moves: "swap" | "shift" = "swap",
  ) {
    this.feeRate = feeRate;
    this.activeLiquidity = activeLiquidity;
    this.moves = moves;
    this.solPriceUsd = start.solPriceUsd ?? null;
    this.price = start.price;
    this.ratio = start.ratio;
    this.idleSol = start.sol;
    this.idleUsdc = start.usdc;
  }

  /** Opens the first position from the idle tokens, as much as their mix allows (no swap). */
  open(lower: number, upper: number): void {
    this.lower = lower;
    this.upper = upper;
    const P = this.price;
    const L = liquidityForAmounts({ amountA: this.idleSol, amountB: this.idleUsdc }, P, lower, upper);
    const used = positionAmounts(L, P, lower, upper);
    this.idleSol = Math.max(0, this.idleSol - used.amountA);
    this.idleUsdc = Math.max(0, this.idleUsdc - used.amountB);
    this.L = L;
  }

  lp(): { sol: number; usdc: number } {
    if (this.L <= 0) return { sol: 0, usdc: 0 };
    const a = positionAmounts(this.L, this.price, this.lower, this.upper);
    return { sol: a.amountA, usdc: a.amountB };
  }

  value(): number {
    const lp = this.L > 0 ? positionValue(this.L, this.price, this.lower, this.upper) : 0;
    const hedge = this.totals.hedgePnlUsd - this.totals.hedgeFeeUsd;
    return lp + (this.idleSol + this.jitoSol * this.ratio) * this.price + this.idleUsdc + this.unclaimedUsdc + hedge;
  }

  /** A real hedge's net: its mark-to-market less its fees. */
  get hedgeUsd(): number {
    return this.totals.hedgePnlUsd - this.totals.hedgeFeeUsd;
  }

  /** Resizes a real hedge to a short of `sol` at the current price, paying the taker fee on the change. */
  setHedge(sol: number): void {
    const next = Math.max(0, sol);
    const change = Math.abs(next - this.hedgeSol);
    if (!(change > 1e-9)) return;
    this.totals.hedgeFeeUsd += change * this.price * HEDGE_TAKER_FEE;
    this.hedgeSol = next;
    this.counts.hedges += 1;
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
      this.unclaimedUsdc += fee;
      this.totals.feesUsd += fee;
      const x = positionAmounts(this.L, P, this.lower, this.upper).amountA;
      const dV = positionValue(this.L, next, this.lower, this.upper) - positionValue(this.L, P, this.lower, this.upper);
      const closeLvr = x * (next - P) - dV;
      const rangeLvr = highLowLvr(this.L, this.lower, this.upper, bar);
      this.totals.lvrUsd += closeLvr;
      this.totals.lvrHighLowUsd += rangeLvr;
      this.totals.lvrConservativeUsd += Math.max(closeLvr, rangeLvr);
    }
    this.totals.stakingYieldUsd += this.jitoSol * (ratio - this.ratio) * next;
    this.totals.hedgePnlUsd -= this.hedgeSol * (next - P);
    this.totals.hedgeNotionalHours += (this.hedgeSol * (P + next) * bar.seconds) / 2 / 3_600;
    this.price = next;
    this.ratio = ratio;
  }

  /**
   * `by`: who signs (DES-991): only the agent's close leaves a move budget, and coming back from idle puts in what the
   * program lets that signer put in (`reopenFromIdle`, with `tiers` for the agent's share).
   */
  apply(action: ProgramAction, by: "agent" | "owner" = "agent", tiers: VaultState["tiers"] | null = null): void {
    switch (action.kind) {
      case "close_range":
        this.#leave(by);
        return;
      case "move_range":
        if (this.out) {
          this.#reenter(action.lower, action.upper, by, tiers);
          return;
        }
        // The council's moves carry `swap: false` (DES-965): the adapter reopens 99.5% of what the tokens make.
        if (action.swap === false) this.#shift(action.lower, action.upper, NO_SWAP_REOPEN);
        else if (this.moves === "shift") this.#shift(action.lower, action.upper);
        else this.#move(action.lower, action.upper);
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
    const lp = this.#close();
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

  /**
   * ③c: where a range of width ratio `w` would sit if the position were closed now and its tokens and fees put back
   * without a swap. The replay's move tool offers this range, so the council prices what the book opens.
   */
  slidRange(w: number): { lower: number; upper: number } {
    const lp = positionAmounts(this.L, this.price, this.lower, this.upper);
    return shiftedRange({ amountA: lp.amountA, amountB: lp.amountB + this.unclaimedUsdc }, this.price, w);
  }

  /** ③c: close the position and reopen it in [lower, upper] with its own tokens, no swap; what does not fit stays idle. */
  #shift(lower: number, upper: number, reopen = 1): void {
    const P = this.price;
    const lp = this.#close();
    const network = this.#network();
    this.L = liquidityForAmounts(lp, P, lower, upper) * reopen;
    const used = positionAmounts(this.L, P, lower, upper);
    this.idleSol += Math.max(0, lp.amountA - used.amountA);
    this.idleUsdc += Math.max(0, lp.amountB - used.amountB);
    this.lower = lower;
    this.upper = upper;
    this.totals.networkUsd += network;
    this.counts.moves += 1;
  }

  /**
   * DES-991: close the position, its tokens and fees idle. The agent's close leaves its value as the move budget (what
   * its reopening may put back alone); the owner's leaves none.
   */
  #leave(by: "agent" | "owner"): void {
    if (this.out || !(this.L > 0)) throw new BookError("no open position to close");
    const P = this.price;
    const lp = this.#close();
    this.idleSol += lp.amountA;
    this.idleUsdc += lp.amountB;
    this.moveBudgetUsd = by === "agent" ? lp.amountA * P + lp.amountB : 0;
    this.totals.networkUsd += this.#network();
    this.out = true;
    this.counts.exits += 1;
  }

  /** DES-991: back in from idle, no swap, as the program reopens for that signer (`reopenFromIdle`); the rest idle. */
  #reenter(lower: number, upper: number, by: "agent" | "owner", tiers: VaultState["tiers"] | null): void {
    const P = this.price;
    const idle = { amountA: this.idleSol, amountB: Math.max(0, this.idleUsdc) };
    if (by === "agent" && !tiers) throw new BookError("the agent's reopening needs the vault's tiers");
    const vault = { moveBudgetUsd: this.moveBudgetUsd, tiers: tiers as VaultState["tiers"] };
    const used = reopenFromIdle(vault, idle, P, { lower, upper }, by);
    const L = liquidityForAmounts(used, P, lower, upper);
    if (!(L > 0)) throw new BookError("nothing to put into the new range");
    this.idleSol = Math.max(0, this.idleSol - used.amountA);
    this.idleUsdc -= used.amountB;
    this.L = L;
    this.lower = lower;
    this.upper = upper;
    this.totals.networkUsd += this.#network();
    this.out = false;
    this.moveBudgetUsd = 0;
    this.counts.moves += 1;
  }

  /** The position's tokens and uncollected fees, out of the pool (the close of a move). */
  #close(): Amounts {
    const lp = positionAmounts(this.L, this.price, this.lower, this.upper);
    const out = { amountA: lp.amountA, amountB: lp.amountB + this.unclaimedUsdc };
    this.unclaimedUsdc = 0;
    this.L = 0;
    return out;
  }

  #swap(side: "sell_sol" | "buy_sol", amountUsd: number): void {
    const P = this.price;
    const sellA = side === "sell_sol";
    const amountIn = sellA ? Math.min(amountUsd / P, this.idleSol) : Math.min(amountUsd, this.idleUsdc);
    if (!(amountIn > 1e-9)) throw new BookError(`no idle ${sellA ? "SOL" : "USDC"} to swap`);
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
  }

  #stake(sol: number): void {
    const amount = Math.min(sol, this.idleSol);
    if (!(amount > 1e-9)) throw new BookError("no idle SOL to stake");
    this.idleSol -= amount;
    this.jitoSol += amount / this.ratio;
    this.totals.networkUsd += this.#network();
    this.counts.stakes += 1;
  }

  #unstake(sol: number): void {
    const burn = Math.min(this.jitoSol, sol / this.ratio);
    if (!(burn > 1e-12)) throw new BookError("no JitoSOL to unstake");
    const gross = burn * this.ratio;
    this.jitoSol -= burn;
    this.idleSol += gross * (1 - UNSTAKE_COST);
    this.totals.unstakeCostUsd += gross * UNSTAKE_COST * this.price;
    this.totals.networkUsd += this.#network();
    this.counts.unstakes += 1;
  }

  /**
   * One transaction's network fee, out of idle USDC, then idle SOL. What those cannot cover is a small debt in idle
   * USDC, so the value always drops by exactly what Costs counts.
   */
  #network(): number {
    const usd = MOVE_NETWORK_FEE_SOL * (this.solPriceUsd ?? this.price);
    let rest = usd;
    const fromUsdc = Math.min(rest, Math.max(0, this.idleUsdc));
    this.idleUsdc -= fromUsdc;
    rest -= fromUsdc;
    const fromSol = Math.min(rest, this.idleSol * this.price);
    this.idleSol -= fromSol / this.price;
    rest -= fromSol;
    this.idleUsdc -= rest;
    return usd;
  }
}

/** An action the vault has nothing for: the program's transaction would fail. */
export class BookError extends Error {
  override name = "BookError";
}

/**
 * The range of width ratio `w` (upper / lower) that holds `amounts` at price P without a swap: the SOL share of a
 * position rises as its range slides up, so the lower bound is found by bisection between P / w (all USDC) and P (all
 * SOL).
 */
export function shiftedRange(amounts: Amounts, P: number, w: number): { lower: number; upper: number } {
  const solValue = amounts.amountA * P;
  const total = solValue + amounts.amountB;
  if (!(total > 0) || !(w > 1)) return { lower: P / Math.sqrt(w), upper: P * Math.sqrt(w) };
  const want = solValue / total;
  const share = (Pa: number) => {
    const a = positionAmounts(1, P, Pa, Pa * w);
    return (a.amountA * P) / (a.amountA * P + a.amountB);
  };
  let lo = Math.log(P / w);
  let hi = Math.log(P);
  if (want <= 0) return { lower: P / w, upper: P };
  if (want >= 1) return { lower: P, upper: P * w };
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (share(Math.exp(mid)) < want) lo = mid;
    else hi = mid;
  }
  const Pa = Math.exp((lo + hi) / 2);
  return { lower: Pa, upper: Pa * w };
}

/**
 * LVR over one candle from its high and low: a concentrated position loses L √P σ² / 4 to arbitrage per unit of variance
 * while in range (½ |V''| P² σ²), with σ² the candle's Parkinson variance ln(high / low)² / (4 ln 2), an unbiased
 * estimate of a random walk's variance that sees the swings a close does not. Weighted by the candle's share inside the
 * range, at its geometric middle held to the range.
 */
export function highLowLvr(L: number, lower: number, upper: number, bar: FlowBar): number {
  if (!(L > 0) || !(bar.high > 0) || !(bar.low > 0)) return 0;
  const inside = overlap(bar, lower, upper);
  if (!(inside > 0)) return 0;
  const variance = Math.log(bar.high / bar.low) ** 2 / (4 * Math.LN2);
  const P = Math.min(upper, Math.max(lower, Math.sqrt(bar.high * bar.low)));
  return (inside * L * Math.sqrt(P) * variance) / 4;
}
