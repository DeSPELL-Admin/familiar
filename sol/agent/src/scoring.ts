/**
 * The scoring tools over @familiar/sol-data (DES-964/967): move, rebalance, LST economics and the paper hedge, from one
 * scoring context (30 days of mainnet Orca candles, CoinGecko's SOL price and JitoSOL ratio, the mainnet pool's active
 * liquidity). The context is loaded once and shared by the tools of a meeting (and by the result scorer).
 *
 * The vault's USDC is one number (`holdings.usdc`: in the LP and idle); the scorer needs it split. The LP's USDC is
 * what its SOL implies at the current price and range, and the rest is idle.
 */
import {
  type Amounts,
  type Sourced as DataSourced,
  hedgePaperOf,
  liquidityForAmounts,
  lstEconomicsOf,
  moveEconomicsOf,
  type PerpSummary,
  positionAmounts,
  priceToTick,
  type RangeTable,
  type RebalanceVault,
  rebalanceEconomicsOf,
  type ScoringContext,
  tickToPrice,
} from "@familiar/sol-data";
import { recentRatios } from "./depeg.ts";
import { LP_SHIFT_WIDTHS, POLICIES } from "./jobs.ts";
import { pairOf, tickDecimals } from "./pairs.ts";
import {
  type HedgeInput,
  type HedgePaper,
  hasRange,
  type LstEconomics,
  type MoveEconomicsOptions,
  positionClosed,
  type RangeCandidate,
  type RebalanceEconomics,
  type Sourced,
  type VaultState,
} from "./ports.ts";

/** The vault as sol/data's scorer reads it. */
export function positionOf(
  vault: Pick<VaultState, "price" | "range" | "holdings" | "targetSolShare" | "positionOpen">,
): RebalanceVault {
  const P = vault.price;
  const { lower: Pa, upper: Pb } = vault.range;
  const h = vault.holdings;
  const per = positionAmounts(1, P, Pa, Pb);
  if (positionClosed(vault)) {
    // Out of the pool (DES-991): the last range is kept, every token is idle.
    return {
      price: P,
      range: { lower: Pa, upper: Pb },
      lp: { amountA: 0, amountB: 0 },
      idle: { amountA: h.idleSol + h.lpSol, amountB: h.usdc },
      stakedSol: h.jitoSolInSol,
      targetSolShare: vault.targetSolShare,
    };
  }
  let lpUsdc: number;
  if (!hasRange(vault.range)) {
    // No position yet: every token is idle.
    lpUsdc = 0;
  } else if (h.lpUsdc !== undefined) {
    // The reader knows the position's own USDC.
    lpUsdc = Math.min(h.usdc, Math.max(0, h.lpUsdc));
  } else if (per.amountA > 0 && h.lpSol > 0) {
    // The LP's SOL fixes its liquidity, and the liquidity its USDC (none below the range).
    lpUsdc = Math.min(h.usdc, (h.lpSol / per.amountA) * per.amountB);
  } else {
    // Above the range the position is all USDC; with no SOL in the LP the split is unknown, so it is all the LP's.
    lpUsdc = P >= Pb ? h.usdc : 0;
  }
  return {
    price: P,
    range: { lower: Pa, upper: Pb },
    lp: { amountA: h.lpSol, amountB: lpUsdc },
    idle: { amountA: h.idleSol, amountB: Math.max(0, h.usdc - lpUsdc) },
    stakedSol: h.jitoSolInSol,
    targetSolShare: vault.targetSolShare,
  };
}

/** The range table's rows in the council's shape. */
export function candidatesFrom(table: RangeTable): RangeCandidate[] {
  return table.rows.map((r) => ({
    id: r.id,
    label: r.label,
    lower: r.lower,
    upper: r.upper,
    feeUsd: r.feeUsd,
    lvrUsd: r.lvrUsd,
    costUsd: r.costUsd,
    swapUsd: r.swapUsd,
    narrower: r.narrower,
  }));
}

/**
 * The live agent's scoring context age (DES-1072): an hour. A load is 3 pages of 15-minute candles over 30 days plus
 * prices and the JitoSOL ratio (about 5 CoinGecko calls), asked by every meeting, the track record and the vault page,
 * and a Demo key's 10,000 calls a month must last. 30 days of candles barely move in an hour. The meeting's own
 * reference check and pool drift read a fresh price (sol/data's 15 s cache), not this one; a track record result whose
 * window ended since the last load waits for the next one, up to an hour.
 */
export const SCORING_CONTEXT_TTL_MS = 3_600_000;

/**
 * Loads a pool's scoring context at most once per `ttlMs`; calls that arrive while it loads share the same load. Keyed
 * by our devnet pool's address (each vault's pool has its own mainnet pool to score with, DES-991); the key "" is the
 * one context of a caller with a single pool (the replay).
 */
export class ScoringContexts {
  readonly #load: (pool: string) => Promise<ScoringContext>;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #ctx = new Map<string, { value: ScoringContext; at: number }>();
  readonly #pending = new Map<string, Promise<ScoringContext>>();

  constructor(load: (pool: string) => Promise<ScoringContext>, options: { now?: () => number; ttlMs?: number } = {}) {
    this.#load = load;
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? 60_000;
  }

  get(pool = ""): Promise<ScoringContext> {
    const ctx = this.#ctx.get(pool);
    if (ctx && this.#now() - ctx.at < this.#ttlMs) return Promise.resolve(ctx.value);
    let pending = this.#pending.get(pool);
    if (!pending) {
      pending = this.#load(pool).then(
        (value) => {
          this.#ctx.set(pool, { value, at: this.#now() });
          this.#pending.delete(pool);
          return value;
        },
        (error: unknown) => {
          this.#pending.delete(pool);
          throw error;
        },
      );
      this.#pending.set(pool, pending);
    }
    return pending;
  }
}

/**
 * Share of the liquidity the LP's own tokens make that a move without a swap reopens (DES-961's adapter, the same
 * factor): the close and the open share one transaction, so a price move between building it and its landing shifts
 * what the close returns the way the new range wants, and 0.5% covers what is left. The rest stays idle.
 */
export const NO_SWAP_REOPEN = 0.995;

/** The no-swap move's label in the facts table ("…: cost"), and the result scorer's key to its cost. */
export const RECENTER_LABEL = "Re-centered on price, with a swap (rehearsal only)";
export const NO_SWAP_LABEL = "Next to the price, with the LP's own tokens (no swap)";

/**
 * move_economics: keep the range, or move it without a swap (DES-965). A move closes the position and reopens it with
 * the tokens it returns as they are; it never swaps (a re-centering swap is about half the vault, over every LP tier,
 * so every such move waited for the owner). While the price is inside the range those tokens fill exactly the range
 * the vault has, so there is no move. Once it leaves, the position is all SOL (below) or all USDC (above), and the one
 * range of the same width those tokens fill whole sits next to the price: just above it, or just below.
 *
 * The candidate is priced as the range that will open: the tick-aligned bounds the adapter keeps as they are, and the
 * liquidity the tokens make there times NO_SWAP_REOPEN. Its cost is the network fee only; its swap is 0, so the LP tier
 * share never blocks it (the program's limit for it is how far it shifts: `shiftWidths`).
 */
export async function moveEconomics(
  contexts: ScoringContexts,
  vault: VaultState,
  options: MoveEconomicsOptions = {},
): Promise<Sourced<RangeCandidate[]>> {
  const ctx = await contexts.get(vault.pool);
  const position = positionOf(vault);
  const table = moveEconomicsOf(ctx, position);
  const rows = candidatesFrom(table.data);
  const hold = rows.find((c) => c.id === "hold");
  if (!hold) return envelope(table, []);
  if (positionClosed(vault))
    return envelope(table, reentry(ctx, vault, position, rows, hold, options.ownerSigns === true));
  const exit = exitOf(vault, position, ctx.params.networkCostUsd);
  // A rehearsal's forced move (SOL_AGENT_FORCE_ACTION) is the old one: re-centered on the price with a swap, sized by
  // the swap against the LP tier, so the rehearsal still reaches the owner's signature. Never the council's own choice.
  const centered = rows.find((c) => c.id === "price");
  const rehearsal: RangeCandidate[] = centered
    ? [{ ...centered, id: "recenter", label: RECENTER_LABEL, rehearsal: true }]
    : [];
  const next = nextToPrice(vault, ctx.params.tickSpacing);
  if (!next) return envelope(table, [hold, ...exit, ...rehearsal]);
  const lp = { amountA: position.lp.amountA * NO_SWAP_REOPEN, amountB: position.lp.amountB * NO_SWAP_REOPEN };
  // sol/data prices the range it is given as `hold`, with the liquidity those tokens make there: the range that opens.
  const row = moveEconomicsOf(ctx, { ...position, lp, range: next }).data.rows.find((r) => r.id === "hold");
  if (!row) return envelope(table, [hold, ...exit, ...rehearsal]);
  const candidate: RangeCandidate = {
    id: "price",
    label: NO_SWAP_LABEL,
    lower: next.lower,
    upper: next.upper,
    feeUsd: row.feeUsd,
    lvrUsd: row.lvrUsd,
    costUsd: ctx.params.networkCostUsd,
    swapUsd: 0,
    narrower: false,
    swap: false,
    movedUsd: position.lp.amountA * vault.price + position.lp.amountB,
    shiftWidths: shiftWidths(vault.range, next),
  };
  return envelope(table, [hold, candidate, ...exit, ...rehearsal]);
}

/** The exit's label in the facts table, and the label of keeping out while the position is closed. */
export const EXIT_LABEL = "Out of the pool: close the position, its tokens idle";
export const OUT_LABEL = "Stay out of the pool";
export const ENTER_LABEL = "Back in, centered on price, from idle (no swap)";

/**
 * Leaving the pool (DES-991): close the position and keep its tokens idle. No fees, no LVR from then on; its cost is
 * the network fee. In the mainnet replay (DES-963) a first range kept while fees stayed under LVR ended $498 behind
 * holding: the council needs a way out, not only a better range. Whether it is worth it is the council's (its gain
 * over keeping the range must clear the same bar as a move, and only when no range pays its LVR).
 */
function exitOf(vault: VaultState, position: RebalanceVault, networkCostUsd: number): RangeCandidate[] {
  const lpUsd = position.lp.amountA * vault.price + position.lp.amountB;
  // A program that does not say whether its position is open cannot close one (the chain adapter before DES-961's
  // close_range): no way out is offered there, rather than one that fails to build at every meeting.
  if (vault.positionOpen === undefined || !hasRange(vault.range) || !(lpUsd > 0)) return [];
  return [
    {
      id: "exit",
      label: EXIT_LABEL,
      lower: vault.range.lower,
      upper: vault.range.upper,
      feeUsd: 0,
      lvrUsd: 0,
      costUsd: networkCostUsd,
      swapUsd: 0,
      narrower: false,
      swap: false,
      movedUsd: lpUsd,
    },
  ];
}

/**
 * Part of the idle tokens the agent's reopening may put in alone (DES-961's adapter): its move budget (what its last
 * close took out) plus the LP tier's share of idle, the share with 5% slack, at most all of idle. The owner's
 * reopening puts in all of idle.
 */
export const REENTER_SHARE_SLACK = 0.95;
/** Liquidity the owner's reopening from idle keeps (the adapter's margin when a person signs late). */
export const OWNER_REOPEN = 0.97;
/**
 * The agent's reopening from idle (DES-961's adapter, `reopenLiquidity`): the liquidity its tokens make at the price
 * moved REOPEN_BAND either way, the smaller of the two, times REOPEN_KEEP, so a price that moves that much before it
 * lands still fits; what that liquidity does not take stays idle. Where the band would cut it below REOPEN_FLOOR of
 * what the tokens make at the price (a range beside the price, or a very narrow one), it is that times NO_SWAP_REOPEN
 * instead. (A move that closes and reopens in one transaction keeps NO_SWAP_REOPEN: its close returns tokens that
 * follow the price.)
 */
export const REOPEN_BAND = 0.001;
export const REOPEN_KEEP = 0.999;
export const REOPEN_FLOOR = 0.5;

export function reentryShare(vault: Pick<VaultState, "moveBudgetUsd" | "tiers">, idleUsd: number): number {
  if (!(idleUsd > 0)) return 0;
  const share = POLICIES.lp.share[vault.tiers.lp.tier];
  const put = Math.min(idleUsd, (vault.moveBudgetUsd ?? 0) + share * idleUsd * REENTER_SHARE_SLACK);
  return put / idleUsd;
}

/** Liquidity the agent's reopening from idle makes with `put` on [lower, upper] at `price` (REOPEN_BAND). */
export function agentReopenLiquidity(put: Amounts, price: number, lower: number, upper: number): number {
  const atPrice = liquidityForAmounts(put, price, lower, upper);
  const low = liquidityForAmounts(put, price * (1 - REOPEN_BAND), lower, upper);
  const high = liquidityForAmounts(put, price * (1 + REOPEN_BAND), lower, upper);
  const banded = Math.min(low, high) * REOPEN_KEEP;
  return banded >= atPrice * REOPEN_FLOOR ? banded : atPrice * NO_SWAP_REOPEN;
}

/**
 * The position a reopening from idle makes on [lower, upper] (DES-961's adapter): the agent's puts in its share of
 * each idle token (`reentryShare`) at `agentReopenLiquidity`; the owner's puts in all of idle at OWNER_REOPEN of the
 * liquidity it makes. The scarcer token limits the liquidity; the rest stays idle.
 */
export function reopenFromIdle(
  vault: Pick<VaultState, "moveBudgetUsd" | "tiers">,
  idle: Amounts,
  price: number,
  range: { lower: number; upper: number },
  signer: "agent" | "owner",
): Amounts {
  const usdc = Math.max(0, idle.amountB);
  const idleUsd = idle.amountA * price + usdc;
  if (!(idleUsd > 0)) return { amountA: 0, amountB: 0 };
  const owner = signer === "owner";
  const part = owner ? 1 : reentryShare(vault, idleUsd);
  const put = { amountA: idle.amountA * part, amountB: usdc * part };
  const L = owner
    ? liquidityForAmounts(put, price, range.lower, range.upper) * OWNER_REOPEN
    : agentReopenLiquidity(put, price, range.lower, range.upper);
  if (!(L > 0)) return { amountA: 0, amountB: 0 };
  return positionAmounts(L, price, range.lower, range.upper);
}

/**
 * Back into the pool from idle (DES-991), while the position is closed: keeping out (no fees, no LVR) against a range
 * of the last range's width centered on the price (the program keeps the width; the idle tokens hold both sides, so
 * the centered range takes the most of them without a swap). Priced as the range that opens (`reopenFromIdle`): the
 * agent's alone, or the owner's past the tier's shift limit or when every move waits for the owner (`ownerSigns`).
 */
function reentry(
  ctx: ScoringContext,
  vault: VaultState,
  position: RebalanceVault,
  rows: RangeCandidate[],
  hold: RangeCandidate,
  ownerSigns: boolean,
): RangeCandidate[] {
  const out: RangeCandidate = { ...hold, label: OUT_LABEL };
  const centered = rows.find((c) => c.id === "price");
  if (!centered) return [out];
  const range = { lower: centered.lower, upper: centered.upper };
  const shift = shiftWidths(vault.range, range);
  const tier = vault.tiers.lp.tier;
  const alone = !ownerSigns && tier > 0 && shift <= LP_SHIFT_WIDTHS[tier] + 1e-6;
  const idle = position.idle;
  const lp = reopenFromIdle(vault, idle, vault.price, range, alone ? "agent" : "owner");
  if (!(lp.amountA * vault.price + lp.amountB > 0)) return [out];
  const rest = { amountA: Math.max(0, idle.amountA - lp.amountA), amountB: idle.amountB - lp.amountB };
  const row = moveEconomicsOf(ctx, { ...position, lp, idle: rest, range }).data.rows.find((r) => r.id === "hold");
  if (!row) return [out];
  return [
    out,
    {
      id: "enter",
      label: ENTER_LABEL,
      lower: range.lower,
      upper: range.upper,
      feeUsd: row.feeUsd,
      lvrUsd: row.lvrUsd,
      costUsd: ctx.params.networkCostUsd,
      swapUsd: 0,
      narrower: false,
      swap: false,
      movedUsd: lp.amountA * vault.price + lp.amountB,
      shiftWidths: shift,
    },
  ];
}

/**
 * The range of the vault's width that the LP's tokens fill whole without a swap, once the price has left the range;
 * null while it is inside (the tokens fill the range the vault has) or with no range yet. Ticks are our pool's (the base
 * token read as token A with the pair's decimals, `tickDecimals`): all base opens above the price's tick, all USDC
 * closes below it, as Orca counts a
 * position wholly in one token. The near edge sits right next to the price, with no gap: the adapter asks for none of
 * the other token, so a price that crosses into the range before the transaction lands fails it (DES-961), with
 * nothing lost and the next meeting trying again. A gap would avoid that, but a range opened away from the price earns
 * less, so the move comes later, after the price may have run past the tier's shift limit: in the mainnet replay
 * (DES-985 windows) a one-spacing gap left 229 moves waiting for the owner in one window and cut the council's total by
 * about $230.
 */
export function nextToPrice(
  vault: Pick<VaultState, "price" | "range" | "pair">,
  spacing: number,
): { lower: number; upper: number } | null {
  if (!hasRange(vault.range) || !(vault.price > 0)) return null;
  // The pool's own decimals: SOL/USDC is 9/6, JUP/USDC 6/6 (sol/data's default 9/6 would put a JUP price 10³ off).
  const d = tickDecimals(pairOf(vault));
  const tickLower = Math.round(priceToTick(vault.range.lower, d));
  const tickUpper = Math.round(priceToTick(vault.range.upper, d));
  const width = Math.max(spacing, Math.round((tickUpper - tickLower) / spacing) * spacing);
  // The price's tick from a float price: on a tick boundary it can land a hair either side of the pool's own tick.
  // Each side rounds the way that keeps the new range off the price (Orca counts tickLower <= tickCurrent < tickUpper
  // as in range, which would need the token the position no longer has).
  const exact = priceToTick(vault.price, d);
  let lower: number;
  if (exact < tickLower) {
    const current = Math.floor(exact + TICK_EPSILON);
    lower = (Math.floor(current / spacing) + 1) * spacing;
  } else if (exact >= tickUpper) {
    const current = Math.floor(exact - TICK_EPSILON);
    lower = Math.floor(current / spacing) * spacing - width;
  } else {
    return null;
  }
  // A move goes toward the price: down when it is below the range, up when above. Less than a spacing outside the
  // range the next aligned range is the range itself, and on the boundary the rounding above could point the other
  // way: nothing to move to.
  if (exact < tickLower ? lower >= tickLower : lower + width <= tickUpper) return null;
  return { lower: tickToPrice(lower, d), upper: tickToPrice(lower + width, d) };
}

/** Float error allowed on a price's tick (a log of a float price), in ticks. */
const TICK_EPSILON = 1e-6;

/** How far a move shifts the range, in range widths (the program's LP limit: 1/2/4 widths at Tier 1/2/3). */
export function shiftWidths(from: { lower: number; upper: number }, to: { lower: number; upper: number }): number {
  const width = Math.log(from.upper / from.lower);
  return width > 0 ? Math.abs(Math.log(to.lower / from.lower)) / width : Number.POSITIVE_INFINITY;
}

export async function rebalanceEconomics(
  contexts: ScoringContexts,
  vault: VaultState,
): Promise<Sourced<RebalanceEconomics>> {
  const rb = rebalanceEconomicsOf(await contexts.get(vault.pool), positionOf(vault));
  const d = rb.data;
  return envelope(rb, {
    side: d.side,
    swapUsd: d.swapUsd,
    gainUsd: d.gainUsd,
    costUsd: d.costUsd,
    solShare: d.solShare,
    targetSolShare: d.targetSolShare,
    limitedByIdle: d.limitedByIdle,
  });
}

/**
 * The LST tool. The pool ratio is left out here: the council compares it with the market ratio itself (the depeg
 * check). The LP's need for SOL back is 0: the vault program client (DES-961) is what knows when a move lacks SOL.
 */
export async function lstEconomics(contexts: ScoringContexts, vault: VaultState): Promise<Sourced<LstEconomics>> {
  const position = positionOf(vault);
  const ctx = await contexts.get(vault.pool);
  const lst = lstEconomicsOf(ctx, { ...position, jitoSolHeld: vault.holdings.jitoSol, needSol: 0 }, null);
  const d = lst.data;
  return envelope(lst, {
    idleSol: d.idleSol,
    needSol: d.needSol,
    jitoSolHeld: d.jitoSolHeld,
    apy: d.apy,
    unstakeCost: d.unstakeCost,
    expectedIdleDays: d.expectedIdleDays,
    marketRatios: recentRatios(ctx.lst.data.points),
  });
}

/**
 * The paper hedge (DES-967): sol/data sizes the short against the LP's SOL and replays the last 24 h on the mainnet
 * path. The council applies its own triggers to these numbers; risk signals are the council's (from the outside signals), so
 * none is passed here. The envelope says "paper": nothing is traded.
 */
export function hedgePaper(
  ctx: ScoringContext,
  derivatives: DataSourced<PerpSummary>,
  vault: VaultState,
  hedge: HedgeInput,
): Sourced<HedgePaper> {
  const position = positionOf(vault);
  const hp = hedgePaperOf(ctx, derivatives, {
    price: position.price,
    range: position.range,
    lp: position.lp,
    idle: position.idle,
    hedge: { shortSol: hedge.shortSol, targetRatio: hedge.targetRatio, on: hedge.on, tier: hedge.tier },
    justMoved: hedge.justMoved,
    riskSignal: false,
  });
  const d = hp.data;
  return {
    source: hp.source,
    provider: hp.provider,
    tool: hp.tool,
    fetchedAt: hp.fetchedAt,
    cached: hp.cached,
    data: {
      deltaSol: d.deltaSol,
      shortSol: d.shortSol,
      targetRatio: d.targetRatio,
      fundingAgainstDaily: d.fundingAgainstDaily,
      swingChange24h: d.swingChange24h,
      justMoved: d.justMoved,
      outOfRange: d.outOfRange,
    },
  };
}

export function envelope<T>(from: DataSourced<unknown>, data: T): Sourced<T> {
  return {
    source: from.source,
    provider: from.provider,
    tool: from.tool,
    fetchedAt: from.fetchedAt,
    cached: from.cached,
    data,
  };
}
