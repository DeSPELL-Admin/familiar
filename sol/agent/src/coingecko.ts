/**
 * The MarketData port over @familiar/sol-data: the token safety check (DES-969), CoinGecko's reference price (DES-963),
 * the outside signals (DES-970, `signals.ts`), and with `scoring` the scoring tools (DES-964: move, rebalance and LST
 * economics, scoring.ts), the paper hedge (DES-967) and the scored results (results.ts). Without `scoring` those come from `rest`
 * (the in-memory demo).
 *
 * Shape differences this adapter absorbs (DES-965 adapts to sol/data, not the other way round):
 *   - token safety reads each mint account from the chain (the authority) and asks CoinGecko for a second opinion; a
 *     devnet test token is checked on devnet and as the mainnet token it stands for (sol/data's DEVNET_TOKENS).
 *   - CoinGecko keeps no open-interest history: sol/data's collector samples it into a file the watcher reads, so the
 *     1 h change and the funding average stay null until enough samples exist. A null signal never wakes the council.
 *   - funding is already a ratio per hour in sol/data (percent per the venue's period / 100 / period hours).
 *   - the JitoSOL yield is sol/data's APY (log-fit over 30 days); the market ratio is its last point. The pool's own
 *     ratio is a chain read (the StakePool port), not CoinGecko.
 */
import {
  type CoinGeckoClient,
  checkVaultTokens,
  getDerivatives,
  getLstRatio,
  getSimplePrice,
  type VaultSafetyOptions,
} from "@familiar/sol-data";
import { recentRatios } from "./depeg.ts";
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
import * as scoring from "./scoring.ts";
import { envelope, type ScoringContexts } from "./scoring.ts";
import type { WatcherSignals } from "./signals.ts";
import type { ScoredResult } from "./types.ts";

/** Instant unstake through the pool costs about 0.1% (lst_economics in the SPEC). */
export const UNSTAKE_COST = 0.001;

export interface CoinGeckoDataOptions {
  client: CoinGeckoClient;
  /** Where the vault's mints live and which RPCs read them. Default: devnet, public RPCs. */
  tokenSafety?: VaultSafetyOptions;
  /** The scoring context (DES-964). Without it the scoring tools come from `rest`. */
  scoring?: ScoringContexts;
  /** The outside signals (DES-970) of a base token's CoinGecko id; none for that coin = from `rest`. */
  signals?: (coinId: string) => Pick<WatcherSignals, "latest"> | null;
  /** Scored results (results.ts). Without it they come from `rest`. */
  results?: Pick<MarketData, "scored">;
  /** The scoring tools and the paper hedge when `scoring` is not given. */
  rest: MarketData;
}

export class CoinGeckoData implements MarketData {
  readonly #o: CoinGeckoDataOptions;

  constructor(options: CoinGeckoDataOptions) {
    this.#o = options;
  }

  async tokenSafety(vault: VaultState): Promise<Sourced<VaultTokenSafety>> {
    // No stake pool chosen yet: no JitoSOL mint to check (the LST job holds without a pool).
    const mints = [vault.mints.sol, vault.mints.usdc, vault.mints.jitoSol].filter((m): m is string => m !== null);
    const answer = await checkVaultTokens(
      this.#o.client,
      mints.map((mint) => ({ mint })),
      this.#o.tokenSafety ?? {},
    );
    return envelope(answer, {
      ok: answer.data.ok,
      blocks: answer.data.blocks,
      tokens: answer.data.tokens.map((t) => ({
        mint: t.mint,
        symbol: t.symbol,
        tag: t.tag,
        cluster: t.cluster,
        ok: t.ok,
        blocks: t.blocks,
        notes: t.notes,
      })),
    });
  }

  async reference(vault: VaultPair): Promise<Sourced<ReferenceQuote>> {
    const answer = await getSimplePrice(this.#o.client, pairOf(vault).coinId);
    return envelope(answer, { price: answer.data.price, at: answer.data.priceAt });
  }

  outsideSignals(vault: VaultPair, options: { view?: boolean } = {}): Promise<Sourced<OutsideSignals>> {
    const signals = this.#o.signals?.(pairOf(vault).coinId);
    return signals ? signals.latest(options) : this.#o.rest.outsideSignals(vault, options);
  }

  async lstEconomics(vault: VaultState): Promise<Sourced<LstEconomics>> {
    if (this.#o.scoring) return scoring.lstEconomics(this.#o.scoring, vault);
    const [answer, rest] = await Promise.all([getLstRatio(this.#o.client), this.#o.rest.lstEconomics(vault)]);
    return envelope(answer, {
      idleSol: vault.holdings.idleSol,
      jitoSolHeld: vault.holdings.jitoSol,
      needSol: rest.data.needSol,
      expectedIdleDays: rest.data.expectedIdleDays,
      unstakeCost: UNSTAKE_COST,
      apy: answer.data.apy,
      marketRatios: recentRatios(answer.data.points),
    });
  }

  moveEconomics(vault: VaultState, options?: MoveEconomicsOptions): Promise<Sourced<RangeCandidate[]>> {
    if (this.#o.scoring) return scoring.moveEconomics(this.#o.scoring, vault, options);
    return this.#o.rest.moveEconomics(vault, options);
  }
  rebalanceEconomics(vault: VaultState): Promise<Sourced<RebalanceEconomics>> {
    if (this.#o.scoring) return scoring.rebalanceEconomics(this.#o.scoring, vault);
    return this.#o.rest.rebalanceEconomics(vault);
  }
  async hedgePaper(vault: VaultState, hedge: HedgeInput): Promise<Sourced<HedgePaper>> {
    if (!this.#o.scoring) return this.#o.rest.hedgePaper(vault, hedge);
    // The base token's perps (SOL, or JUP's on the venues that list it), against the vault's pool's context.
    const [ctx, derivatives] = await Promise.all([
      this.#o.scoring.get(vault.pool),
      getDerivatives(this.#o.client, { coinIds: [pairOf(vault).coinId] }),
    ]);
    return scoring.hedgePaper(ctx, derivatives, vault, hedge);
  }
  scored(vault: string, since: string | null): Promise<ScoredResult[]> {
    return (this.#o.results ?? this.#o.rest).scored(vault, since);
  }
}
