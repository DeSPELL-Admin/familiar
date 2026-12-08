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
  type RangeTable,
  type RebalanceVault,
  rebalanceEconomicsOf,
  type ScoringContext,
} from "@familiar/sol-data";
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

/** Loads the scoring context at most once per `ttlMs`; calls that arrive while it loads share the same load. */
export class ScoringContexts {
  readonly #load: () => Promise<ScoringContext>;
  readonly #now: () => number;
  readonly #ttlMs: number;
  #ctx: { value: ScoringContext; at: number } | null = null;
  #pending: Promise<ScoringContext> | null = null;

  constructor(load: () => Promise<ScoringContext>, options: { now?: () => number; ttlMs?: number } = {}) {
    this.#load = load;
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? 60_000;
  }

  get(): Promise<ScoringContext> {
    if (this.#ctx && this.#now() - this.#ctx.at < this.#ttlMs) return Promise.resolve(this.#ctx.value);
    this.#pending ??= this.#load().then(
      (value) => {
        this.#ctx = { value, at: this.#now() };
        this.#pending = null;
        return value;
      },
      (error: unknown) => {
        this.#pending = null;
        throw error;
      },
    );
    return this.#pending;
  }
}

export async function moveEconomics(contexts: ScoringContexts, vault: VaultState): Promise<Sourced<RangeCandidate[]>> {
  const table = moveEconomicsOf(await contexts.get(), positionOf(vault));
  return envelope(table, candidatesFrom(table.data));
}

export async function rebalanceEconomics(
  contexts: ScoringContexts,
  vault: VaultState,
): Promise<Sourced<RebalanceEconomics>> {
  const rb = rebalanceEconomicsOf(await contexts.get(), positionOf(vault));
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
    await contexts.get(),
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
