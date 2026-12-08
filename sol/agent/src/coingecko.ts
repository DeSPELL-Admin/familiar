/**
 * The MarketData port over @familiar/sol-data (DES-963): CoinGecko reads for the token check, the reference price,
 * the derivatives signals and the JitoSOL yield. The scoring tools (move, rebalance, hedge economics and scored
 * results) come from DES-964 and are taken from `rest` (the in-memory demo) until it lands.
 *
 * Shape differences this adapter absorbs (DES-965 adapts to sol/data, not the other way round):
 *   - token info is per mainnet mint; the vault's devnet mints are mapped to the mainnet token they stand for.
 *   - CoinGecko keeps no open-interest history, so the 1 h change and the 7-day funding average are null until the
 *     data layer collects samples (DES-970). A null signal never wakes the council.
 *   - funding is already a ratio per hour in sol/data (percent per the venue's period / 100 / period hours).
 *   - the JitoSOL yield is sol/data's APY (log-fit over 30 days); the market ratio is its last point. The pool's own
 *     ratio is a chain read (the StakePool port), not CoinGecko.
 */
import {
  type CoinGeckoClient,
  type Sourced as DataSourced,
  getDerivatives,
  getLstRatio,
  getSimplePrice,
  getTokenInfo,
  JITOSOL_MINT,
  USDC_MINT,
  WSOL_MINT,
} from "@familiar/sol-data";
import type {
  Derivatives,
  HedgePaper,
  LstEconomics,
  MarketData,
  RangeCandidate,
  RebalanceEconomics,
  ReferenceQuote,
  Sourced,
  TokenInfo,
  VaultState,
} from "./ports.ts";
import type { ScoredResult } from "./types.ts";

/** Instant unstake through the pool costs about 0.1% (lst_economics in the SPEC). */
export const UNSTAKE_COST = 0.001;

interface KnownToken {
  symbol: string;
  expected?: TokenInfo["expected"];
}

/**
 * Mainnet tokens whose issuer keeps an authority on purpose. Their check passes while the flags stay as listed here;
 * anything else (a new freeze authority on JitoSOL, say) blocks the vault.
 */
export const KNOWN_TOKENS: Readonly<Record<string, KnownToken>> = {
  [WSOL_MINT]: { symbol: "SOL" },
  [USDC_MINT]: {
    symbol: "USDC",
    expected: {
      mintAuthority: "yes",
      freezeAuthority: "yes",
      why: "Circle issues USDC and can freeze accounts; the vault accepts that issuer",
    },
  },
  [JITOSOL_MINT]: {
    symbol: "JitoSOL",
    expected: {
      mintAuthority: "yes",
      freezeAuthority: "no",
      why: "the stake pool program mints JitoSOL against deposits",
    },
  },
};

/** The vault's devnet mints mapped to the mainnet tokens they stand for. */
export function mainnetMints(vault: Pick<VaultState, "mints">): Record<string, string> {
  return {
    [vault.mints.sol]: WSOL_MINT,
    [vault.mints.usdc]: USDC_MINT,
    [vault.mints.jitoSol]: JITOSOL_MINT,
  };
}

export interface CoinGeckoDataOptions {
  client: CoinGeckoClient;
  /** Devnet mint -> mainnet mint. A mint not in it is looked up as is. */
  mainnetOf: Record<string, string>;
  /** Scoring tools not wired in yet (DES-964). */
  rest: MarketData;
}

export class CoinGeckoData implements MarketData {
  readonly #o: CoinGeckoDataOptions;

  constructor(options: CoinGeckoDataOptions) {
    this.#o = options;
  }

  async tokenInfo(mint: string): Promise<Sourced<TokenInfo>> {
    const mainnet = this.#o.mainnetOf[mint] ?? mint;
    const answer = await getTokenInfo(this.#o.client, mainnet);
    const known = KNOWN_TOKENS[mainnet];
    return envelope(answer, {
      mint,
      // The token's own name and symbol are third-party text: only our table's symbol is used.
      symbol: known?.symbol ?? `${mainnet.slice(0, 4)}…`,
      mintAuthority: answer.data.mintAuthority,
      freezeAuthority: answer.data.freezeAuthority,
      ...(known?.expected ? { expected: known.expected } : {}),
    });
  }

  async reference(): Promise<Sourced<ReferenceQuote>> {
    const answer = await getSimplePrice(this.#o.client);
    return envelope(answer, { price: answer.data.price, at: answer.data.priceAt });
  }

  async derivatives(): Promise<Sourced<Derivatives>> {
    const answer = await getDerivatives(this.#o.client);
    return envelope(answer, {
      openInterestChange1h: null,
      fundingHourly: answer.data.fundingHourly,
      funding7dAvgHourly: null,
    });
  }

  async lstEconomics(vault: VaultState): Promise<Sourced<LstEconomics>> {
    const [answer, rest] = await Promise.all([getLstRatio(this.#o.client), this.#o.rest.lstEconomics(vault)]);
    return envelope(answer, {
      idleSol: vault.holdings.idleSol,
      jitoSolHeld: vault.holdings.jitoSol,
      needSol: rest.data.needSol,
      expectedIdleDays: rest.data.expectedIdleDays,
      unstakeCost: UNSTAKE_COST,
      apy: answer.data.apy,
      marketRatio: answer.data.last.ratio,
    });
  }

  moveEconomics(vault: VaultState): Promise<Sourced<RangeCandidate[]>> {
    return this.#o.rest.moveEconomics(vault);
  }
  rebalanceEconomics(vault: VaultState): Promise<Sourced<RebalanceEconomics>> {
    return this.#o.rest.rebalanceEconomics(vault);
  }
  hedgePaper(vault: VaultState): Promise<Sourced<HedgePaper>> {
    return this.#o.rest.hedgePaper(vault);
  }
  scored(vault: string, since: string | null): Promise<ScoredResult[]> {
    return this.#o.rest.scored(vault, since);
  }
}

function envelope<T>(from: DataSourced<unknown>, data: T): Sourced<T> {
  return {
    source: from.source,
    provider: from.provider,
    tool: from.tool,
    fetchedAt: from.fetchedAt,
    cached: from.cached,
    data,
  };
}
