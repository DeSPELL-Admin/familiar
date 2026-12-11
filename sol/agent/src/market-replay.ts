/**
 * Mainnet market replay for named demo vaults (DES-1042).
 *
 * On today's mainnet the council's formulas mostly hold: SOL/USDC earns less in fees than it loses to LVR, so no range
 * move, rebalance swap or stake clears its bar. A devnet vault can't show the council acting on its own without a
 * market that calls for it, and devnet's price can't be pushed (the bot follows mainnet, and a 2% gap from CoinGecko
 * holds every price-dependent job).
 *
 * For the vaults named in SOL_AGENT_REPLAY_VAULTS, the scoring tools (move, rebalance and LST economics) read a
 * recorded mainnet window instead of today's market, one replayed hour per meeting of that vault: meeting n reads the
 * market as it stood at the window's start plus n − 1 hours (the replay's own scoring context, data from before that
 * time only). The window's price path is scaled to the vault's devnet pool price, so the candidate ranges sit around
 * today's price and the network fee is today's; the flow (USD volume, volatility, the path in percent) is mainnet's.
 *
 * Everything else stays live: the vault and its tokens (devnet), the reference price and the token checks, JitoSOL's
 * market ratio and yield, the outside signals, the paper hedge, the tiers and their limits, and every transaction (the agent key on devnet). Each meeting
 * of such a vault records the replayed hour (`MeetingRecord.marketReplay`), and the prompts and the screens say so.
 *
 * The window's candles are hourly (the keyless OHLCV serves 15-minute candles only 61 days back), so its volatility
 * reads a few percent lower in σ² than the live 15-minute candles would (3–8% in two 30-day spans of the earlier
 * window, mid-October to late November 2026, where both exist), and its LVR a little lower with it.
 */
import { MOVE_NETWORK_FEE_SOL, type ScoringContext } from "@familiar/sol-data";
import { pairOf } from "./pairs.ts";
import type {
  HedgeInput,
  HedgePaper,
  LstEconomics,
  MarketData,
  MoveEconomicsOptions,
  OutsideSignals,
  RangeCandidate,
  RebalanceEconomics,
  ReferenceQuote,
  Sourced,
  VaultPair,
  VaultState,
  VaultTokenSafety,
} from "./ports.ts";
import { iso, type ReplayWorld } from "./replay/world.ts";
import * as scoring from "./scoring.ts";
import { ScoringContexts } from "./scoring.ts";
import type { MarketReplayStamp, MeetingRecord } from "./types.ts";

/**
 * The prompt line for a meeting on the replay (the council's, and the chat's about the last meeting): which inputs are
 * replayed, so no agent calls them today's market. It names no date or hour: a statement writes no digits of its own
 * (facts.ts), so the hour is the screen's to show (the meeting card), not the agents'.
 */
export function replayPromptLine(r: MarketReplayStamp, meeting: "this meeting" | "the last meeting"): string {
  const ended = r.ended ? " (the replay window had ended, so its last hour again)" : "";
  return [
    `Market replay: in ${meeting}, the fees, LVR, volatility and idle-day figures of the move, rebalance and LST`,
    `economics are a replay of a past hour of ${r.pool}${ended}, scaled to the devnet pool's price. The vault, its tokens,`,
    "the pool price, the reference price, JitoSOL's ratio and yield, and every transaction are live devnet. When you",
    "describe the market behind those figures, say it is the replayed mainnet hour, not today's market.",
    // Only the meeting weighs actions: a chat answer explains the last meeting and decides nothing.
    ...(meeting === "this meeting"
      ? [
          "The replay is how this demo vault reads its market by design: weigh its figures as this meeting's market,",
          "and do not count their being replayed as a risk of an action.",
        ]
      : []),
  ].join(" ");
}

/** One replayed hour per meeting. */
export const REPLAY_STEP_SEC = 3_600;

export interface MarketReplayOptions {
  world: ReplayWorld;
  /** The vaults whose scoring reads the replay. */
  vaults: ReadonlySet<string>;
  /** The replay's first hour (Unix seconds, on the hour); default: the first hour with a full lookback. */
  fromSec?: number;
  /** The vault's meetings so far (the store's): how many already read the replay is the next meeting's hour. */
  meetingsOf: (vault: string) => readonly MeetingRecord[];
  /** Our devnet pool's fee rate and tick spacing for the vault's pool (its own swaps and aligned moves); null = none. */
  poolParams: (pool: string) => { ourFeeRate: number; tickSpacing: number } | null;
}

export class MarketReplay {
  readonly #o: MarketReplayOptions;
  readonly fromSec: number;
  /** The last hour the window can replay (a full bar closed by then). */
  readonly lastSec: number;

  constructor(options: MarketReplayOptions) {
    this.#o = options;
    const { world } = options;
    const first = Math.ceil(world.firstMeetingSec / REPLAY_STEP_SEC) * REPLAY_STEP_SEC;
    this.fromSec = options.fromSec ?? first;
    this.lastSec = Math.floor(world.endSec / REPLAY_STEP_SEC) * REPLAY_STEP_SEC;
    if (this.fromSec % REPLAY_STEP_SEC !== 0) throw new RangeError("the replay starts on the hour");
    if (this.fromSec < first) throw new RangeError(`the replay cannot start before ${iso(first)} (its lookback)`);
    if (this.fromSec >= this.lastSec)
      throw new RangeError(`the replay starts after its window ends (${iso(this.lastSec)})`);
  }

  /** Whether this vault reads the replay: named, and of the replayed pool's coin (a JUP vault never reads SOL's). */
  covers(vault: VaultPair & { address: string }): boolean {
    return this.#o.vaults.has(vault.address) && pairOf(vault).coinId === this.#o.world.pool.base.coinId;
  }

  /** The hour the vault's next meeting reads: one hour on per meeting that read the replay, held at the window's end. */
  #hour(vault: string): { sec: number; step: number; ended: boolean } {
    const step = this.#o.meetingsOf(vault).filter((m) => m.marketReplay).length;
    const sec = this.fromSec + step * REPLAY_STEP_SEC;
    return sec > this.lastSec ? { sec: this.lastSec, step, ended: true } : { sec, step, ended: false };
  }

  /** What a meeting of this vault records and says about its inputs; null for a vault that reads the live market. */
  stamp(vault: VaultState): MarketReplayStamp | null {
    if (!this.covers(vault)) return null;
    const { world } = this.#o;
    const { sec, step, ended } = this.#hour(vault.address);
    return {
      pool: `${world.pool.name} (mainnet)`,
      poolAddress: world.pool.address,
      at: iso(sec),
      from: iso(this.fromSec),
      to: iso(this.lastSec),
      hour: step + 1,
      replayPrice: world.priceAt(sec),
      scaledTo: vault.price,
      ended,
    };
  }

  /** The scoring context the vault's meeting reads: the replay's at its hour, scaled to the vault's pool price. */
  context(vault: VaultState): ScoringContext {
    const params = this.#o.poolParams(vault.pool);
    if (!params) throw new Error(`no pool profile for ${vault.pool || "a vault not read yet"}`);
    if (!(vault.price > 0)) throw new Error("the vault's pool price is not read yet");
    const { world } = this.#o;
    const { sec } = this.#hour(vault.address);
    const ctx = world.contextAt(sec, { id: "mainnet", rate: world.snapshot.pool.feeRate, label: "mainnet" });
    return scaleContext(ctx, vault.price / world.priceAt(sec), params, world.baseIsSol);
  }
}

/**
 * The context with every price times k (the window's path at today's level). USD volume stays; the pool's liquidity
 * goes by 1/√k, so the same USD in the same relative range is the same share of it, and LVR (∝ L·σ²·√P) is unchanged.
 */
export function scaleContext(
  ctx: ScoringContext,
  k: number,
  params: { ourFeeRate: number; tickSpacing: number },
  baseIsSol: boolean,
): ScoringContext {
  if (!(k > 0)) throw new RangeError("the price scale must be above 0");
  const bars = ctx.market.bars.map((b) => ({ ...b, low: b.low * k, high: b.high * k, close: b.close * k }));
  const stats = { ...ctx.market.stats, twap1h: ctx.market.stats.twap1h * k, lastPrice: ctx.market.stats.lastPrice * k };
  const reference = ctx.market.reference === null ? null : ctx.market.reference * k;
  const solPriceUsd = baseIsSol ? ctx.solPriceUsd * k : ctx.solPriceUsd;
  const liquidity = ctx.params.activeLiquidity / Math.sqrt(k);
  return {
    ...ctx,
    market: { bars, stats, reference },
    reference: { ...ctx.reference, data: { ...ctx.reference.data, price: ctx.reference.data.price * k } },
    whirlpool: { ...ctx.whirlpool, price: ctx.whirlpool.price * k, liquidity },
    solPriceUsd,
    params: {
      ...ctx.params,
      ourFeeRate: params.ourFeeRate,
      tickSpacing: params.tickSpacing,
      activeLiquidity: liquidity,
      networkCostUsd: MOVE_NETWORK_FEE_SOL * solPriceUsd,
    },
  };
}

/** The market port with the replay's scoring tools for the vaults it covers, and `live` for everything else. */
export class ReplayMarketData implements MarketData {
  readonly #live: MarketData;
  readonly #replay: MarketReplay;

  constructor(live: MarketData, replay: MarketReplay) {
    this.#live = live;
    this.#replay = replay;
  }

  /** A context source bound to this vault's replayed hour (loaded fresh: each meeting reads its own hour). */
  #contexts(vault: VaultState): ScoringContexts {
    return new ScoringContexts(async () => this.#replay.context(vault), { ttlMs: 0 });
  }

  tokenSafety(vault: VaultState): Promise<Sourced<VaultTokenSafety>> {
    return this.#live.tokenSafety(vault);
  }
  reference(vault: VaultPair): Promise<Sourced<ReferenceQuote>> {
    return this.#live.reference(vault);
  }
  outsideSignals(vault: VaultPair, options?: { view?: boolean }): Promise<Sourced<OutsideSignals>> {
    return this.#live.outsideSignals(vault, options);
  }
  moveEconomics(vault: VaultState, options?: MoveEconomicsOptions): Promise<Sourced<RangeCandidate[]>> {
    if (!this.#replay.covers(vault)) return this.#live.moveEconomics(vault, options);
    return scoring.moveEconomics(this.#contexts(vault), vault, options);
  }
  rebalanceEconomics(vault: VaultState): Promise<Sourced<RebalanceEconomics>> {
    if (!this.#replay.covers(vault)) return this.#live.rebalanceEconomics(vault);
    return scoring.rebalanceEconomics(this.#contexts(vault), vault);
  }
  /**
   * Today's JitoSOL figures (the live envelope: its market ratio and yield are the token's, not the market's, and a
   * ratio from the replayed window against today's devnet stake pool would read as a depeg), with the replay's expected
   * idle days (how long the replayed market keeps the price in the range; the council tags it move_economics).
   */
  async lstEconomics(vault: VaultState): Promise<Sourced<LstEconomics>> {
    if (!this.#replay.covers(vault)) return this.#live.lstEconomics(vault);
    const [replayed, live] = await Promise.all([
      scoring.lstEconomics(this.#contexts(vault), vault),
      this.#live.lstEconomics(vault),
    ]);
    return { ...live, data: { ...live.data, expectedIdleDays: replayed.data.expectedIdleDays } };
  }
  hedgePaper(vault: VaultState, hedge: HedgeInput): Promise<Sourced<HedgePaper>> {
    // The paper hedge moves no tokens: it stays on today's market and funding.
    return this.#live.hedgePaper(vault, hedge);
  }
  scored(vault: string, since: string | null): ReturnType<MarketData["scored"]> {
    return this.#live.scored(vault, since);
  }
}
