/**
 * What the council needs from the other Solana parts. Each port is implemented by the folder that owns it:
 *
 *   MarketData   sol/data   (DES-963/964): CoinGecko reads and the scoring tools (move/rebalance/hedge/LST economics)
 *   StakePool    sol/devnet (DES-962/968): the JitoSOL stake pool account's SOL per JitoSOL, read from the chain
 *   VaultProgram sol/program (DES-961): the Anchor vault program's client (read the vault, build, simulate, send)
 *   MemoLog      here (memo.ts): the public decision log as Memo transactions
 *
 * Until those land, `fake.ts` implements them in memory with the SPEC's demo numbers. The adapters that wrap the real
 * packages live in this folder and convert to these shapes (DES-965: the agent side adapts).
 *
 * Data comes in a `Sourced<T>` envelope, the shape sol/data returns: every number in a meeting record keeps where it
 * came from and when, so the web can tag it ("Mainnet data", "CoinGecko ref · 12s ago").
 */
import type { Holdings, Job, ProgramErrorName, Provider, ScoredResult, Source, Tier } from "./types.ts";

export interface Sourced<T> {
  source: Source;
  provider: Provider;
  /** The provider's tool tag ("coingecko.derivatives"). */
  tool: string;
  fetchedAt: string;
  cached: boolean;
  data: T;
}

/** sol/data's token flags. The agent treats "unknown" like "yes": a token it cannot check does not pass. */
export type Flag = "yes" | "no" | "unknown";

// ------------------------------------------------------------------------------------------------------ data

export interface TokenInfo {
  mint: string;
  symbol: string;
  /** Live authorities block the vault: a mint authority can inflate, a freeze authority can lock the vault's tokens. */
  mintAuthority: Flag;
  freezeAuthority: Flag;
  /**
   * For a known token whose issuer keeps an authority on purpose (Circle on USDC, the stake pool on JitoSOL): the flags
   * it is expected to have, and why that is accepted. A "yes" that matches passes; any other change still blocks.
   */
  expected?: { mintAuthority: Flag; freezeAuthority: Flag; why: string };
}

export interface ReferenceQuote {
  /** CoinGecko SOL/USD. */
  price: number;
  /** ISO time CoinGecko last updated it. */
  at: string;
}

export interface Derivatives {
  /**
   * Open interest change over the last hour, ratio. CoinGecko keeps no history, so this is null until the data layer
   * has collected an hour of samples (DES-970); a null signal never wakes the council or counts as a risk.
   */
  openInterestChange1h: number | null;
  /**
   * Funding per hour now and its 7-day average, as ratios (0.00004 = 0.004%/h; positive = longs pay shorts). CoinGecko
   * gives percent per funding period: sol/data divides by 100 and by the period's hours. Now is null when no venue with
   * a known period answered; the average is null until seven days of samples exist.
   */
  fundingHourly: number | null;
  funding7dAvgHourly: number | null;
}

/** move_economics: one range candidate over the next 24 h, priced from 30 days of mainnet Orca trades. */
export interface RangeCandidate {
  id: "hold" | "twap" | "price" | "reference";
  label: string;
  lower: number;
  upper: number;
  /**
   * Fee income, LVR and the move's cost (swap + fees + network), USD per 24 h. `feeUsd` is the data layer's score at
   * the mainnet pool's own fee rate (0.04%, sol/data's `feeUsd`); its 0.20% figure is a reference field and is not used.
   */
  feeUsd: number;
  lvrUsd: number;
  costUsd: number;
  /** The swap the move needs to re-center the position, USD: what the LP tier limit measures. 0 for hold. */
  swapUsd: number;
  /** true when the candidate is narrower than the vault's current width. */
  narrower: boolean;
}

/** rebalance_economics: the swap that brings the vault back to its target ratio. */
export interface RebalanceEconomics {
  side: "sell_sol" | "buy_sol";
  swapUsd: number;
  /** Expected gain over not swapping, and the swap's cost, USD per 24 h. */
  gainUsd: number;
  costUsd: number;
}

/** hedge_paper: what the LP's paper short should be. */
export interface HedgePaper {
  /** SOL in the LP (its delta) and the paper short now. */
  deltaSol: number;
  shortSol: number;
  /** The owner's target, a share of delta (0.25). */
  targetRatio: number;
  /** Funding against the short per day, ratio (positive = the short pays). */
  fundingAgainstDaily: number;
  /** Swing the hedge removed over the last 24 h, ratio (−0.23). */
  swingChange24h: number;
  /** The LP was just moved (trigger ①). */
  justMoved: boolean;
  /** Price is outside the range: below = hedge to the cap, above = close. */
  outOfRange: "below" | "above" | null;
}

/** lst_economics: idle SOL into the stake pool, against holding plain SOL. */
export interface LstEconomics {
  /** SOL sitting in the vault outside the LP, not staked. */
  idleSol: number;
  /** SOL the LP needs back from JitoSOL now (0 if none). */
  needSol: number;
  jitoSolHeld: number;
  /**
   * Staking yield per year as an APY (compounded), from CoinGecko's 30-day JitoSOL/SOL ratio: what the screen shows
   * as "7.2% a year". The council turns it into a daily rate with ln(1 + apy) / 365.
   */
  apy: number;
  /** Instant unstake cost, ratio (0.001). */
  unstakeCost: number;
  /** Days of idle SOL the council expects (from the range position). */
  expectedIdleDays: number;
  /** JitoSOL/SOL on the market: sol/data getLstRatio's last ratio. The pool's own ratio comes from `StakePool`. */
  marketRatio: number;
}

export interface MarketData {
  tokenInfo(mint: string): Promise<Sourced<TokenInfo>>;
  reference(): Promise<Sourced<ReferenceQuote>>;
  derivatives(): Promise<Sourced<Derivatives>>;
  moveEconomics(vault: VaultState): Promise<Sourced<RangeCandidate[]>>;
  rebalanceEconomics(vault: VaultState): Promise<Sourced<RebalanceEconomics>>;
  hedgePaper(vault: VaultState): Promise<Sourced<HedgePaper>>;
  lstEconomics(vault: VaultState): Promise<Sourced<LstEconomics>>;
  /**
   * Results scored at or after `since` (ISO), oldest first: the data layer marks actions out once their window has
   * passed. Results at exactly `since` come again; the agent drops the ones it already took in by id.
   */
  scored(vault: string, since: string | null): Promise<ScoredResult[]>;
}

export interface StakePool {
  /**
   * SOL per JitoSOL in the stake pool account (the pool's exchange rate), read from the chain. null when there is no
   * pool to read yet: the depeg check cannot pass, so nothing is staked.
   */
  poolRatio(): Promise<Sourced<number | null>>;
}

// ------------------------------------------------------------------------------------------------------ program

/** The vault as the program holds it, plus prices for valuing it. */
export interface VaultState {
  address: string;
  name: string;
  owner: string;
  agent: string;
  program: string;
  pool: string;
  mints: { sol: string; usdc: string; jitoSol: string };
  feeBps: number;
  price: number;
  valueUsd: number;
  depositUsd: number;
  feesUsd: number;
  range: { lower: number; upper: number };
  holdings: Holdings;
  targetSolShare: number;
  /** The owner's goal (−0.03 = at most 3% behind holding) and where the vault is against holding now. */
  goal: { maxBehindHold: number; vsHold: number };
  tiers: Record<Job, { tier: Tier; cap: Tier }>;
  paused: boolean;
  /** Last agent action per job (the program's cooldown clock). */
  lastActionAt: Record<Job, string | null>;
  /** Who read this state and when (the vault's numbers are "devnet" in the record). */
  provider: Provider;
  readAt: string;
}

export type ProgramAction =
  | { kind: "move_range"; lower: number; upper: number }
  | { kind: "swap"; side: "sell_sol" | "buy_sol"; amountUsd: number }
  | { kind: "stake"; sol: number }
  | { kind: "unstake"; sol: number }
  /** The agent may lower any tier, and raise one by results up to the owner's cap. */
  | { kind: "set_tier"; job: Job; tier: Tier };

/** A transaction built for one signer. `base64` is the unsigned wire transaction (the owner's wallet signs it). */
export interface PreparedTx {
  vault: string;
  action: ProgramAction;
  signer: "agent" | "owner";
  base64: string;
}

export type SimulationResult =
  | { ok: true; units: number | null }
  | { ok: false; programError: ProgramErrorName | null; message: string; logs: string[] };

export interface VaultProgram {
  read(vault: string): Promise<VaultState>;
  /**
   * Builds the transaction for the vault. The agent's transaction is signed by the agent key when sent.
   *
   * `reference` is the CoinGecko quote the meeting checked. The program (DES-961) takes it on every agent instruction
   * except set_tier as `{ sqrtPriceX64, observedAt }` (its `reference()` helper) and refuses it when old
   * (StaleReference) or more than the vault's deviation off the pool (ReferenceMismatch). The owner passes null.
   *
   * The adapter over the IDL maps these actions: move_range is close_position -> swap (job lp) -> open_position with
   * the same width, in one transaction when it fits (several transactions otherwise, still one meeting Memo); swap is
   * a raw token amount with a_to_b and job rebalance; stake/unstake are lamports and pool tokens; set_tier raises one
   * step at a time up to the cap.
   */
  prepare(
    vault: string,
    action: ProgramAction,
    signer: "agent" | "owner",
    reference: ReferenceQuote | null,
  ): Promise<PreparedTx>;
  simulate(tx: PreparedTx): Promise<SimulationResult>;
  /** Signs with the agent key (fee payer only; the program lets it act inside the tier, never withdraw) and sends. */
  send(tx: PreparedTx): Promise<{ signature: string }>;
  /**
   * Checks the owner's transaction for a signature request: it must be confirmed, call this program on this vault with
   * the requested instruction (`expected`), and be signed by the vault's owner. Anything else is "mismatch", so a
   * caller cannot mark a request signed with an unrelated transaction.
   */
  confirmOwnerTx(
    signature: string,
    expected: { vault: string; owner: string; action: ProgramAction },
  ): Promise<"confirmed" | "mismatch" | "failed" | "not-found">;
}

// ------------------------------------------------------------------------------------------------------ memo

export interface MemoWriter {
  /** Sends one Memo transaction with `text`. Returns null when the log is off-chain (no RPC configured). */
  write(text: string): Promise<{ signature: string } | null>;
}

export interface Clock {
  now(): string;
}

export const systemClock: Clock = { now: () => new Date().toISOString() };
