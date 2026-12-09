/**
 * The council's ports over a replayed vault (DES-985).
 *
 * ReplayProgram is the in-memory vault program (fake.ts FakeProgram: the same prepare, tier-limit simulation and owner
 * transaction check) whose state is a `Book` valued at the replayed price. ReplayData answers the council's tools
 * from the replayed market with sol/agent's own scoring adapters (scoring.ts over sol/data), from a scoring context
 * that holds only data from before the meeting.
 *
 * What the replay cannot replay, and says so:
 *   - outside signals: CoinGecko keeps no open-interest or funding history, so no signal is ever on;
 *   - funding for the hedge: 0 (paper for ③; the ④ variants count a real short in the value, without funding);
 *   - the reference price: the pool's own price at the meeting, so it is fresh and never off the pool;
 *   - token safety: passes (the tokens are mainnet SOL or JUP, USDC and JitoSOL, checked live by DES-969);
 *   - the stake pool's ratio: the market ratio, so there is no depeg;
 *   - scored results: none, so the tiers stay where they start (the demo vault's, or every job at the top tier for ④).
 */
import {
  type Sourced as DataSourced,
  moveEconomicsOf,
  ORCA_SOL_USDC,
  type PerpSummary,
  type PoolRef,
  SCORING_POOLS,
} from "@familiar/sol-data";
import { DEMO_VAULT, demoVault, FakeProgram } from "../fake.ts";
import { defaultReadyAt } from "../jobs.ts";
import { pairFromPool } from "../pairs.ts";
import type {
  Clock,
  HedgeInput,
  HedgePaper,
  LstEconomics,
  MarketData,
  OutsideSignals,
  PreparedTx,
  ProgramAction,
  RangeCandidate,
  RebalanceEconomics,
  ReferenceQuote,
  Sourced,
  StakePool,
  VaultState,
  VaultTokenSafety,
} from "../ports.ts";
import * as scoring from "../scoring.ts";
import { ScoringContexts } from "../scoring.ts";
import { JOBS, type Job, type ScoredResult, type Tier } from "../types.ts";
import type { Book } from "./book.ts";
import { type FeeTier, iso, type ReplayWorld } from "./world.ts";

export const REPLAY_VAULT = DEMO_VAULT;

/** The replay's clock in Unix seconds, read by every port. */
export class ReplayClock implements Clock {
  sec: number;
  constructor(sec: number) {
    this.sec = sec;
  }
  now(): string {
    return iso(this.sec);
  }
}

/** One landed transaction of the replay. */
export interface ReplayAction {
  at: string;
  by: "agent" | "owner";
  action: Exclude<ProgramAction, { kind: "set_tier" }>;
  /** SOL price when it landed. */
  price: number;
  /** SOL the vault's idle tokens gained (a swap buying SOL is positive), less what a stake took. */
  idleSolChange: number;
}

export class ReplayProgram extends FakeProgram {
  readonly book: Book;
  /** Every action that landed, in order. */
  readonly log: ReplayAction[] = [];
  readonly #clock: ReplayClock;
  readonly #depositUsd: number;
  #ownerSeq = 0;

  /**
   * `tier`: every job starts at this tier, its cap too (④: the top tier); default the demo vault's tiers. `pool`: the
   * mainnet pool replayed; a pool whose base is not SOL (JUP/USDC, DES-991) gives the vault its pair, decimals and
   * mints, and no JitoSOL, so the council skips the LST job as it does live (`canStake`).
   */
  constructor(clock: ReplayClock, book: Book, tier: Tier | null = null, pool: PoolRef = ORCA_SOL_USDC) {
    const vault = demoVault();
    vault.feeBps = Math.round(book.feeRate * 10_000);
    vault.provider = "demo";
    if (pool.base.coinId !== ORCA_SOL_USDC.base.coinId) {
      const id = Object.entries(SCORING_POOLS).find(([, p]) => p.address === pool.address)?.[0] ?? pool.name;
      vault.pair = pairFromPool(id, pool);
      vault.decimals = { base: pool.base.decimals, quote: pool.quote.decimals };
      vault.mints = { sol: pool.base.mint, usdc: pool.quote.mint, jitoSol: null };
    }
    if (tier !== null) {
      for (const job of JOBS) vault.tiers[job] = { tier, cap: tier };
    }
    super(clock, [vault]);
    this.book = book;
    this.#clock = clock;
    this.#depositUsd = book.value();
  }

  override async read(address: string): Promise<VaultState> {
    const vault = this.vaults.get(address);
    if (!vault) throw new Error(`no vault ${address}`);
    const b = this.book;
    const lp = b.lp();
    vault.price = b.price;
    vault.range = { lower: b.lower, upper: b.upper };
    // DES-991: out of the pool, as the chain adapter reads it.
    vault.positionOpen = !b.out;
    vault.moveBudgetUsd = b.moveBudgetUsd;
    vault.holdings = {
      lpSol: lp.sol,
      // As the program reads it: the position's USDC and the idle USDC, not the uncollected fees.
      usdc: lp.usdc + Math.max(0, b.idleUsdc),
      jitoSol: b.jitoSol,
      jitoSolInSol: b.jitoSol * b.ratio,
      idleSol: b.idleSol,
    };
    // The vault's own tokens: a real hedge (④) sits on a perp venue, outside the vault and its tier base.
    vault.valueUsd = b.value() - b.hedgeUsd;
    vault.depositUsd = this.#depositUsd;
    vault.feesUsd = b.totals.feesUsd;
    for (const job of JOBS) {
      vault.readyAt[job] = defaultReadyAt(job, vault.tiers[job].tier, vault.lastActionAt[job]);
    }
    return { ...structuredClone(vault), readAt: this.#clock.now() };
  }

  override async send(tx: PreparedTx): Promise<{ signature: string }> {
    if (tx.signer !== "agent") throw new Error("the agent only sends its own transactions");
    const vault = this.vaults.get(tx.vault);
    if (!vault) throw new Error(`no vault ${tx.vault}`);
    const a = tx.action;
    // A BookError (nothing to swap or stake) is the transaction failing: nothing lands and no wait starts.
    if (a.kind !== "set_tier") this.#apply("agent", a);
    const signature = `replay-agent-${this.sent.length + 1}`;
    this.sent.push({ signature, tx });
    if (a.kind === "set_tier") {
      if (a.tier > vault.tiers[a.job].tier) vault.lastActionAt[a.job] = this.#clock.now();
      vault.tiers[a.job].tier = a.tier;
    } else if (a.kind !== "close_range") {
      // Closing does not start the LP wait (DES-991).
      vault.lastActionAt[jobOf(a)] = this.#clock.now();
    }
    return { signature };
  }

  /**
   * The owner signs a request in their wallet (③b): the instruction lands now, at the meeting's price, and is recorded
   * so the executor's resolve finds it. It starts the job's wait, as the program does for any signer (position.rs,
   * swap.rs, stake.rs set last_action_at). Throws a BookError when there is nothing to act on.
   */
  ownerSigns(vault: string, action: ProgramAction): string {
    const v = this.vaults.get(vault);
    if (!v) throw new Error(`no vault ${vault}`);
    if (action.kind !== "set_tier") {
      this.#apply("owner", action);
      if (action.kind !== "close_range") v.lastActionAt[jobOf(action)] = this.#clock.now();
    }
    const signature = `replay-owner-${++this.#ownerSeq}`;
    this.ownerTxs.set(signature, { vault, owner: v.owner, action, at: this.#clock.now() });
    return signature;
  }

  /** The share of idle the agent's move puts back while out of the pool: its budget plus the tier's share, at 99.5%. */
  #agentReopen(): number {
    const vault = this.vaults.get(REPLAY_VAULT);
    const b = this.book;
    if (!vault || !b.out) return 1;
    const idleUsd = b.idleSol * b.price + Math.max(0, b.idleUsdc);
    return (
      scoring.reentryShare({ tiers: vault.tiers, moveBudgetUsd: b.moveBudgetUsd }, idleUsd) * scoring.NO_SWAP_REOPEN
    );
  }

  #apply(by: "agent" | "owner", action: Exclude<ProgramAction, { kind: "set_tier" }>): void {
    const before = this.book.idleSol;
    this.book.apply(action, by === "owner" ? scoring.OWNER_REOPEN : this.#agentReopen());
    this.log.push({
      at: this.#clock.now(),
      by,
      action,
      price: this.book.price,
      idleSolChange: this.book.idleSol - before,
    });
  }
}

function jobOf(a: Exclude<ProgramAction, { kind: "set_tier" }>): Job {
  return a.kind === "move_range" || a.kind === "close_range" ? "lp" : a.kind === "swap" ? "rebalance" : "lst";
}

export class ReplayData implements MarketData, StakePool {
  readonly #world: ReplayWorld;
  readonly #clock: ReplayClock;
  readonly #contexts: ScoringContexts;
  readonly #tier: FeeTier;
  /** ③c's book: its move tool offers the range the book would slide to, instead of re-centered ranges. */
  readonly #shift: Book | null;

  /**
   * With `shift` (the ③c test variant) a range move swaps nothing. The move tool then offers one candidate: the current
   * width slid onto the position's own tokens (Book.slidRange), with its fees and LVR priced by the same scorer
   * (sol/data scoreRanges prices the range it is given as `hold`, with the liquidity those tokens make there), no swap
   * (so the LP tier limit, which measures the swap, never blocks it) and the network fee as its cost. Its gain is
   * against the current range, as for any move.
   */
  constructor(world: ReplayWorld, clock: ReplayClock, tier: FeeTier, shift: Book | null = null) {
    this.#world = world;
    this.#clock = clock;
    this.#tier = tier;
    this.#shift = shift;
    // A new context at each meeting time: the clock in ms drives the adapter's own cache.
    this.#contexts = new ScoringContexts(async () => world.contextAt(clock.sec, tier), {
      now: () => clock.sec * 1000,
      ttlMs: 1,
    });
  }

  #envelope<T>(tool: string, data: T): Sourced<T> {
    return { source: "mainnet-data", provider: "coingecko", tool, fetchedAt: this.#clock.now(), cached: false, data };
  }

  async tokenSafety(vault: VaultState): Promise<Sourced<VaultTokenSafety>> {
    const mints = [vault.mints.sol, vault.mints.usdc, vault.mints.jitoSol].filter((m): m is string => m !== null);
    return this.#envelope("token_safety", {
      ok: true,
      blocks: [],
      tokens: mints.map((mint) => ({
        mint,
        symbol: null,
        tag: "replay",
        cluster: "mainnet" as const,
        ok: true,
        blocks: [],
        notes: ["Not checked in the replay"],
      })),
    });
  }

  async reference(): Promise<Sourced<ReferenceQuote>> {
    return this.#envelope("coingecko.simple_price", {
      price: this.#world.priceAt(this.#clock.sec),
      at: this.#clock.now(),
    });
  }

  async outsideSignals(): Promise<Sourced<OutsideSignals>> {
    const waiting = "Not replayed: CoinGecko keeps no history of it.";
    return this.#envelope("outside_signals", {
      openInterestChange1h: null,
      fundingHourly: null,
      fundingAverage: null,
      fundingVsAverage: null,
      volatilityVsDay: null,
      signals: (["open-interest", "funding", "volatility"] as const).map((kind) => ({
        kind,
        on: false,
        value: null,
        threshold: kind === "open-interest" ? 0.2 : kind === "funding" ? 3 : 2,
        text: null,
        waiting,
      })),
      risk: false,
      wake: { on: false, detail: null, details: [] },
    });
  }

  async moveEconomics(vault: VaultState): Promise<Sourced<RangeCandidate[]>> {
    const answer = await scoring.moveEconomics(this.#contexts, vault);
    const book = this.#shift;
    const hold = answer.data.find((c) => c.id === "hold");
    if (!book || !hold || !(vault.range.upper > vault.range.lower)) return answer;
    const ctx = await this.#contexts.get();
    const slid = book.slidRange(vault.range.upper / vault.range.lower);
    const position = scoring.positionOf(vault);
    // The position's tokens and fees as the book will put them back, priced in the slid range.
    const lp = { amountA: position.lp.amountA, amountB: position.lp.amountB + book.unclaimedUsdc };
    const row = moveEconomicsOf(ctx, { ...position, lp, range: slid }).data.rows.find((r) => r.id === "hold");
    if (!row) return answer;
    const candidate: RangeCandidate = {
      id: "price",
      label: "Range slid onto the position's tokens (no swap)",
      lower: slid.lower,
      upper: slid.upper,
      feeUsd: row.feeUsd,
      lvrUsd: row.lvrUsd,
      costUsd: ctx.params.networkCostUsd,
      swapUsd: 0,
      narrower: false,
    };
    return { ...answer, data: [hold, candidate] };
  }

  rebalanceEconomics(vault: VaultState): Promise<Sourced<RebalanceEconomics>> {
    return scoring.rebalanceEconomics(this.#contexts, vault);
  }

  async hedgePaper(vault: VaultState, hedge: HedgeInput): Promise<Sourced<HedgePaper>> {
    const ctx = await this.#contexts.get();
    const derivatives: DataSourced<PerpSummary> = {
      source: "mainnet-data",
      provider: "coingecko",
      tool: "coingecko.derivatives",
      plan: "keyless",
      fetchedAt: this.#clock.now(),
      cached: false,
      data: { tickers: [], openInterestUsd: 0, fundingHourly: 0, missing: [] },
    };
    return scoring.hedgePaper(ctx, derivatives, vault, hedge);
  }

  lstEconomics(vault: VaultState): Promise<Sourced<LstEconomics>> {
    return scoring.lstEconomics(this.#contexts, vault);
  }

  async scored(): Promise<ScoredResult[]> {
    return [];
  }

  async poolRatio(): Promise<Sourced<number | null>> {
    return this.#envelope("stake_pool", this.#world.ratioAt(this.#clock.sec));
  }

  get tier(): FeeTier {
    return this.#tier;
  }
}
