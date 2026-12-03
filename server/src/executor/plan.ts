/**
 * Move plans as the signature card (DES-829) shows them: the owner's view of a move in the pool's USD-like quote token,
 * and "Shrink to fit", the largest move in the same direction the agent may still make alone.
 *
 * Every number comes from the executor's exact port of the vault's limit check (`judgeMove`) on one read of the vault;
 * the float conversions here only print it. A fit is still checked again by the vault (`previewRebalance`) at the block
 * it is sent.
 */
import type { DecodedRevert, Hex, TickRange } from "@familiar/shared";
import { rebalanceSwap, tickToPrice } from "../agents/math.ts";
import { decodeRevert } from "../agents/revert.ts";
import { buildMoveRequest, judgeMove, type LimitJudgement, type MoveRequest, type WindowRule } from "./encode.ts";
import type { VaultSnapshot } from "./vault.ts";

export interface PoolToken {
  address: Hex;
  symbol: string;
  decimals: number;
}

/** The pool's two tokens and which one is the USD-like quote (prices read "quote per base"). */
export interface PoolTokens {
  token0: PoolToken;
  token1: PoolToken;
  quote: "token0" | "token1";
}

/** The quote token: the one whose symbol names a dollar (USDC, the test tUSD), else token1. */
export function quoteOf(symbol0: string, symbol1: string): "token0" | "token1" {
  return /USD/i.test(symbol0) && !/USD/i.test(symbol1) ? "token0" : "token1";
}

/** One move as the card prints it. Prices are quote per base; money is in quote units (USD). */
export interface MoveView {
  base: string;
  quote: string;
  /** Pool price now. */
  price: number;
  from: { min: number; max: number };
  to: { min: number; max: number };
  /** The rebalancing swap and the vault, valued in quote units at the pool price, and the tier's cap on the swap. */
  swap: number;
  vault: number;
  swapMax: number;
  shareBps: number;
  limitBps: number;
  /** How far the farther edge moves, in range widths, and the tier's cap (0 at Tier 0). */
  shift: number;
  shiftMax: number;
  /** The tier's wait between moves and what is left of it, seconds (0 when passed or never moved). */
  cooldown: number;
  cooldownLeft: number;
  /** What the vault answers the agent's move alone with, or null when the agent may send it. */
  violation: Pick<DecodedRevert, "error" | "reason"> | null;
}

/** Pool price (token1 per token0, after decimals) from the sqrt price. */
export function poolPrice(sqrtPriceX96: bigint, tokens: PoolTokens): number {
  const s = Number(sqrtPriceX96) / 2 ** 96;
  return s * s * 10 ** (tokens.token0.decimals - tokens.token1.decimals);
}

const decimalsOf = (t: PoolTokens) => ({ decimals0: t.token0.decimals, decimals1: t.token1.decimals });

/** A tick range in quote per base: flipped when the base is token1. */
function priceRange(range: TickRange, tokens: PoolTokens): { min: number; max: number } {
  const lo = tickToPrice(range.tickLower, decimalsOf(tokens));
  const hi = tickToPrice(range.tickUpper, decimalsOf(tokens));
  return tokens.quote === "token1" ? { min: lo, max: hi } : { min: 1 / hi, max: 1 / lo };
}

/** The card's view of `m` against the vault as read (the same read `judged` came from). */
export function moveView(vault: VaultSnapshot, tokens: PoolTokens, m: MoveRequest, judged: LimitJudgement): MoveView {
  const p = poolPrice(vault.pool.sqrtPriceX96, tokens);
  const token1 = (raw: bigint) => Number(raw) / 10 ** tokens.token1.decimals;
  // Raw token1 to quote units: token1 is the quote, or token1 / price gives token0 (the quote).
  const quote = (raw: bigint) => (tokens.quote === "token1" ? token1(raw) : token1(raw) / p);
  const width = vault.range.tickUpper - vault.range.tickLower;
  const edge = Math.max(Math.abs(m.tickLower - vault.range.tickLower), Math.abs(m.tickUpper - vault.range.tickUpper));
  const ends = vault.lastMoveAt === 0n ? 0n : vault.lastMoveAt + BigInt(vault.limit.cooldown);
  const vaultValue = quote(judged.vaultValue);
  return {
    base: tokens.quote === "token1" ? tokens.token0.symbol : tokens.token1.symbol,
    quote: tokens.quote === "token1" ? tokens.token1.symbol : tokens.token0.symbol,
    price: tokens.quote === "token1" ? p : 1 / p,
    from: priceRange(vault.range, tokens),
    to: priceRange({ tickLower: m.tickLower, tickUpper: m.tickUpper }, tokens),
    swap: quote(judged.swapValue),
    vault: vaultValue,
    swapMax: (vaultValue * vault.limit.shareBps) / 10_000,
    shareBps: Number(judged.shareBps),
    limitBps: vault.limit.shareBps,
    shift: width > 0 ? edge / width : 0,
    shiftMax: vault.limit.moveMultiple,
    cooldown: vault.limit.cooldown,
    cooldownLeft: ends > vault.timestamp ? Number(ends - vault.timestamp) : 0,
    violation:
      judged.violation === "0x" ? null : (({ error, reason }) => ({ error, reason }))(decodeRevert(judged.violation)),
  };
}

/** The swap that rebalances the vault's holdings into `to` at the pool price, as a raw amount of the sold token. */
export function swapInto(
  vault: VaultSnapshot,
  tokens: PoolTokens,
  to: TickRange,
): { zeroForOne: boolean; amountIn: bigint } {
  const d = decimalsOf(tokens);
  const holdings = {
    amount0: Number(vault.holdings.amount0) / 10 ** d.decimals0,
    amount1: Number(vault.holdings.amount1) / 10 ** d.decimals1,
  };
  const s = rebalanceSwap(
    holdings,
    poolPrice(vault.pool.sqrtPriceX96, tokens),
    tickToPrice(to.tickLower, d),
    tickToPrice(to.tickUpper, d),
  );
  const decimals = s.zeroForOne ? d.decimals0 : d.decimals1;
  const want = s.amountIn > 0 ? BigInt(Math.floor(s.amountIn * 10 ** decimals)) : 0n;
  // A range on one side of the price takes all of one token, and the float maths can land hundreds of thousands of wei
  // over the balance: the vault then reverts (InsufficientBalance). Never sell more than the vault holds, less a
  // billionth and a wei for the pool's rounding when the position comes out.
  const held = s.zeroForOne ? vault.holdings.amount0 : vault.holdings.amount1;
  const most = held - held / 1_000_000_000n - 1n;
  return { zeroForOne: s.zeroForOne, amountIn: want > most ? (most > 0n ? most : 0n) : want };
}

export interface FitMove {
  to: TickRange;
  request: MoveRequest;
  judged: LimitJudgement;
}

/**
 * "Shrink to fit": the largest move toward `target` the agent may make alone at the vault's tier, read at one block.
 * It keeps the range's width (an agent move never changes it) and shifts the range in the target's direction by whole
 * tick spacings, the swap rebalancing into the shifted range. Null with the reason when no such move exists: Tier 0,
 * a running cooldown, a target that does not move the range's centre, or no shift small enough to fit.
 */
export function fitMove(
  vault: VaultSnapshot,
  tokens: PoolTokens,
  target: TickRange,
  rule: WindowRule,
): { fit: FitMove } | { fit: null; reason: string } {
  if (vault.limit.moveMultiple === 0) return { fit: null, reason: "at Tier 0 every move needs your signature" };
  const ends = vault.lastMoveAt === 0n ? 0n : vault.lastMoveAt + BigInt(vault.limit.cooldown);
  if (ends > vault.timestamp) {
    return { fit: null, reason: `the wait between moves has ${ends - vault.timestamp} s left` };
  }
  const from = vault.range;
  const width = from.tickUpper - from.tickLower;
  const spacing = vault.pool.tickSpacing;
  const centreShift = (target.tickLower + target.tickUpper - (from.tickLower + from.tickUpper)) / 2;
  const sign = Math.sign(centreShift);
  // The tier caps the edge shift at moveMultiple widths, so no larger shift needs a look.
  const steps = Math.min(
    Math.trunc(Math.abs(centreShift) / spacing),
    Math.floor((vault.limit.moveMultiple * width) / spacing),
  );
  for (let k = steps; k >= 1; k--) {
    const shift = sign * k * spacing;
    const to = { tickLower: from.tickLower + shift, tickUpper: from.tickUpper + shift };
    const request = buildMoveRequest(vault, to, swapInto(vault, tokens, to), rule);
    const judged = judgeMove(vault, request);
    if (judged.violation === "0x" && judged.inWindow) return { fit: { to, request, judged } };
  }
  return {
    fit: null,
    reason:
      steps === 0
        ? "the plan does not move the range far enough to shrink"
        : "no smaller move in that direction fits the tier",
  };
}
