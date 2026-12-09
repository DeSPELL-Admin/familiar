/**
 * The scoring tools over @familiar/sol-data (DES-964/967): move, rebalance, LST economics and the paper hedge, from one
 * scoring context (30 days of mainnet Orca candles, CoinGecko's SOL price and JitoSOL ratio, the mainnet pool's active
 * liquidity). The context is loaded once and shared by the tools of a meeting (and by the result scorer).
 *
 * The vault's USDC is one number (`holdings.usdc`: in the LP and idle); the scorer needs it split. The LP's USDC is
 * what its SOL implies at the current price and range, and the rest is idle.
 */
import {
  type Sourced as DataSourced,
  hedgePaperOf,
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
import { pairOf, tickDecimals } from "./pairs.ts";
import {
  type HedgeInput,
  type HedgePaper,
  hasRange,
  type LstEconomics,
  type RangeCandidate,
  type RebalanceEconomics,
  type Sourced,
  type VaultState,
} from "./ports.ts";

/** The vault as sol/data's scorer reads it. */
export function positionOf(vault: Pick<VaultState, "price" | "range" | "holdings" | "targetSolShare">): RebalanceVault {
  const P = vault.price;
  const { lower: Pa, upper: Pb } = vault.range;
  const h = vault.holdings;
  const per = positionAmounts(1, P, Pa, Pb);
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
export async function moveEconomics(contexts: ScoringContexts, vault: VaultState): Promise<Sourced<RangeCandidate[]>> {
  const ctx = await contexts.get(vault.pool);
  const position = positionOf(vault);
  const table = moveEconomicsOf(ctx, position);
  const rows = candidatesFrom(table.data);
  const hold = rows.find((c) => c.id === "hold");
  if (!hold) return envelope(table, []);
  // A rehearsal's forced move (SOL_AGENT_FORCE_ACTION) is the old one: re-centered on the price with a swap, sized by
  // the swap against the LP tier, so the rehearsal still reaches the owner's signature. Never the council's own choice.
  const centered = rows.find((c) => c.id === "price");
  const rehearsal: RangeCandidate[] = centered
    ? [{ ...centered, id: "recenter", label: RECENTER_LABEL, rehearsal: true }]
    : [];
  const next = nextToPrice(vault, ctx.params.tickSpacing);
  if (!next) return envelope(table, [hold, ...rehearsal]);
  const lp = { amountA: position.lp.amountA * NO_SWAP_REOPEN, amountB: position.lp.amountB * NO_SWAP_REOPEN };
  // sol/data prices the range it is given as `hold`, with the liquidity those tokens make there: the range that opens.
  const row = moveEconomicsOf(ctx, { ...position, lp, range: next }).data.rows.find((r) => r.id === "hold");
  if (!row) return envelope(table, [hold, ...rehearsal]);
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
  return envelope(table, [hold, candidate, ...rehearsal]);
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
  const lst = lstEconomicsOf(
    await contexts.get(vault.pool),
    { ...position, jitoSolHeld: vault.holdings.jitoSol, needSol: 0 },
    null,
  );
  const d = lst.data;
  return envelope(lst, {
    idleSol: d.idleSol,
    needSol: d.needSol,
    jitoSolHeld: d.jitoSolHeld,
    apy: d.apy,
    unstakeCost: d.unstakeCost,
    expectedIdleDays: d.expectedIdleDays,
    marketRatio: d.marketRatio,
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
