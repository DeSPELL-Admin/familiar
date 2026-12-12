/**
 * What the council needs from the other Solana parts. Each port is implemented by the folder that owns it:
 *
 *   MarketData   sol/data   (DES-963/964/967/969): token safety, CoinGecko reads and the scoring tools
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
import type { RatioPoint } from "./depeg.ts";
import type { Holdings, Job, Pair, ProgramErrorName, Provider, ScoredResult, Source, Tier } from "./types.ts";

export interface Sourced<T> {
  source: Source;
  provider: Provider;
  /** The provider's tool tag ("coingecko.derivatives"). */
  tool: string;
  fetchedAt: string;
  cached: boolean;
  data: T;
}

// ------------------------------------------------------------------------------------------------------ data

/**
 * sol/data's token safety verdict (DES-969) for one token: its mint account read from the chain (who can still mint or
 * freeze it, risky Token-2022 extensions) and CoinGecko's second opinion. A devnet test token is checked on devnet and
 * so is the mainnet token it stands for; each is its own entry. `blocks` are plain sentences for the screen.
 */
export interface TokenCheck {
  mint: string;
  /** Our table's symbol for a known token; null for any other (a token's own symbol is third-party text). */
  symbol: string | null;
  /** "devnet test token" for our own devnet stand-ins. */
  tag: string | null;
  cluster: "mainnet" | "devnet";
  ok: boolean;
  blocks: string[];
  /** Sentences that do not block: an issuer's expected authority, the GT score. */
  notes: string[];
}

export interface VaultTokenSafety {
  /** Nothing blocks. A check that could not read a mint blocks. */
  ok: boolean;
  tokens: TokenCheck[];
  /** Every block, prefixed with the token it is about. */
  blocks: string[];
}

export interface ReferenceQuote {
  /** CoinGecko USD per the vault's base token (SOL, JUP). */
  price: number;
  /** ISO time CoinGecko last updated it. */
  at: string;
}

export type SignalKind = "open-interest" | "funding" | "volatility";

/** One outside signal as sol/data judges it (DES-970). */
export interface OutsideSignal {
  kind: SignalKind;
  on: boolean;
  /** OI change (ratio), funding multiple or volatility multiple; null without enough history, which never counts. */
  value: number | null;
  threshold: number;
  /** The chip's words when there is a value: "open interest +24% in 1h". */
  text: string | null;
  /** Why there is no value yet, in plain words; null when there is one. */
  waiting: string | null;
}

/**
 * outside_signals: SOL perp open interest and funding (CoinGecko, sampled into history by sol/data's collector) and the
 * pool's volatility, judged by sol/data's SignalWatcher. The thresholds live there, in one place: open interest ±20%
 * in an hour, funding 3× its average (with floors so near-zero funding is not a multiple), volatility 2× the day's.
 * A signal only wakes the council and makes it more careful; it never raises a limit.
 */
export interface OutsideSignals {
  /** Open interest change over the last hour, ratio; null until an hour of samples matches. */
  openInterestChange1h: number | null;
  /** Funding per hour now, ratio (0.00004 = 0.004%/h; positive = longs pay shorts); null when no venue answered. */
  fundingHourly: number | null;
  /** Funding per hour averaged over the samples: 7 days once there are, the hours collected before that (24 at least). */
  fundingAverage: { hourly: number; windowHours: number } | null;
  /** |funding now| / |average|; null without an average. */
  fundingVsAverage: number | null;
  /** The pool's last-hour volatility over the day's; null when the candles could not be read or are stale. */
  volatilityVsDay: number | null;
  signals: OutsideSignal[];
  /** A signal is on: the council is more careful (Nyx, the hedge goes to its tier cap). */
  risk: boolean;
  /**
   * Whether this reading wakes the council. A signal that stays on wakes again only after an hour; one that went off
   * and came back wakes at once (sol/data's re-wake rule). `detail` is the first waking signal's words, `details` all.
   */
  wake: { on: boolean; detail: string | null; details: string[] };
}

/** move_economics: one range candidate over the next 24 h, priced from 30 days of mainnet Orca trades. */
/**
 * move_economics' options. `ownerSigns`: every LP move this meeting waits for the owner (the goal's limit), so coming
 * back from idle is priced as the owner's reopening.
 */
export interface MoveEconomicsOptions {
  ownerSigns?: boolean;
}

export interface RangeCandidate {
  /** "exit": close the position and stay out; "enter": reopen from idle while the position is closed (DES-991). */
  id: "hold" | "twap" | "price" | "reference" | "recenter" | "exit" | "enter";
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
  /**
   * false: the move reopens the position with its own tokens, no swap (the agent's moves since DES-965's no-swap rule;
   * the adapter then builds close -> open only). Left out: the adapter swaps to the new range's mix.
   */
  swap?: false;
  /** The LP value the move closes and reopens, USD (for the record; the tier share measures the swap). */
  movedUsd?: number;
  /** How far the move shifts the range, in range widths: the program's LP limit (1/2/4 widths at Tier 1/2/3). */
  shiftWidths?: number;
  /** Only a rehearsal's forced move may take it (`SOL_AGENT_FORCE_ACTION`): not in the council's facts or options. */
  rehearsal?: true;
}

/** rebalance_economics: the swap that brings the vault back to its target ratio. */
export interface RebalanceEconomics {
  side: "sell_sol" | "buy_sol";
  /** 0 when the vault is on its target or has no idle token to sell. */
  swapUsd: number;
  /** Expected gain over not swapping, and the swap's cost (fee, slippage, network), USD per 24 h. */
  gainUsd: number;
  costUsd: number;
  /** SOL's share of the vault's value now (JitoSOL counts as SOL) and the owner's target (0.5). */
  solShare: number;
  targetSolShare: number;
  /** The swap stops short of the target because the vault's idle tokens ran out (the LP's are not swapped). */
  limitedByIdle: boolean;
}

/** What the council tells hedge_paper about the paper short (the agent's store and the vault's Hedge Tier). */
export interface HedgeInput {
  shortSol: number;
  targetRatio: number;
  on: boolean;
  tier: Tier;
  /** The LP range moved since the short was last sized (trigger ①). */
  justMoved: boolean;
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
  /**
   * JitoSOL/SOL on the market: sol/data getLstRatio's hourly points of the last day, oldest first (`recentRatios`).
   * The depeg check takes their 6-hour median (DES-1068). The pool's own ratio comes from `StakePool`.
   */
  marketRatios: RatioPoint[];
}

export interface MarketData {
  /** Every token the vault holds, checked before each meeting (sol/data checkVaultTokens). */
  tokenSafety(vault: VaultState): Promise<Sourced<VaultTokenSafety>>;
  /** CoinGecko's USD price of the vault's base token (`pairOf(vault).coinId`). */
  reference(vault: VaultPair): Promise<Sourced<ReferenceQuote>>;
  /**
   * The outside signals for a meeting: the watch loop's latest reading while it is fresh, otherwise a new check.
   * Reading it in a meeting counts as having woken on it (the council is meeting anyway). With `view` (the API) it
   * returns the latest reading without checking, so a page load never uses up a wake.
   */
  outsideSignals(vault: VaultPair, options?: { view?: boolean }): Promise<Sourced<OutsideSignals>>;
  moveEconomics(vault: VaultState, options?: MoveEconomicsOptions): Promise<Sourced<RangeCandidate[]>>;
  rebalanceEconomics(vault: VaultState): Promise<Sourced<RebalanceEconomics>>;
  hedgePaper(vault: VaultState, hedge: HedgeInput): Promise<Sourced<HedgePaper>>;
  lstEconomics(vault: VaultState): Promise<Sourced<LstEconomics>>;
  /**
   * Results scored at or after `since` (ISO), oldest first: the data layer marks actions out once their window has
   * passed. Results at exactly `since` come again; the agent drops the ones it already took in by id.
   */
  scored(vault: string, since: string | null): Promise<ScoredResult[]>;
}

/** The watch loop's side of the outside signals: sample and judge now, updating the re-wake state. */
export interface SignalFeed {
  check(): Promise<Sourced<OutsideSignals>>;
  /** A wake decided outside the loop (by a meeting's own check), for the loop to meet every vault on. */
  takeMissedWake?(): { detail: string; details: string[] } | null;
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
/** Whether the vault has a range: a new vault has none ({0, 0}) until the owner places the first one. */
export function hasRange(range: { lower: number; upper: number }): boolean {
  return range.lower > 0 && range.upper > range.lower;
}

/** The vault had a range and its position was closed (DES-991): every token idle, the last range kept. */
export function positionClosed(vault: Pick<VaultState, "range" | "positionOpen">): boolean {
  return hasRange(vault.range) && vault.positionOpen === false;
}

/** What the market data needs to know of a vault to pick its pair's data. */
export type VaultPair = Pick<VaultState, "pool" | "pair">;

export interface VaultState {
  address: string;
  name: string;
  owner: string;
  agent: string;
  program: string;
  pool: string;
  /**
   * sol = the pool's base token (the native mint, or JUP's in a JUP/USDC vault), usdc = the pool's USD token, jitoSol =
   * the stake pool's token (null: none chosen yet, and always in a vault whose base is not SOL).
   */
  mints: { sol: string; usdc: string; jitoSol: string | null };
  /**
   * The pool's pair (DES-991). The program's reader leaves it out; the agent fills it from the pool's profile
   * (`pairs.ts`) on every read. Absent = SOL/USDC (`pairOf`).
   */
  pair?: Pair;
  /** The base and quote tokens' decimals, from the vault's mints (the chain reader). */
  decimals?: { base: number; quote: number };
  feeBps: number;
  price: number;
  valueUsd: number;
  depositUsd: number;
  feesUsd: number;
  /**
   * The position's range; after the agent closed it (`positionOpen: false`), the last range, which the program measures
   * a reopening's shift from.
   */
  range: { lower: number; upper: number };
  /**
   * false: the vault had a range and its position is closed, every token idle (DES-991's exit). Absent: read as open
   * when the range is set.
   */
  positionOpen?: boolean;
  /**
   * What the agent's last close took out of the position, USD: with the LP tier's share of idle it bounds what the
   * agent may put back alone (the program's move budget). 0 or absent: the share only. An owner's action clears it.
   */
  moveBudgetUsd?: number;
  holdings: Holdings;
  targetSolShare: number;
  /** The owner's goal (−0.03 = at most 3% behind holding) and where the vault is against holding now. */
  goal: { maxBehindHold: number; vsHold: number };
  tiers: Record<Job, { tier: Tier; cap: Tier }>;
  paused: boolean;
  /** Last agent action per job (the program's cooldown clock; a raise restarts it). */
  lastActionAt: Record<Job, string | null>;
  /**
   * When the agent may act alone again per job: lastActionAt plus the wait the vault stores for the current tier (the
   * owner can change it). null: no wait. The executor and the scorer go by this, as the program does.
   */
  readyAt: Record<Job, string | null>;
  /** Who read this state and when (the vault's numbers are "devnet" in the record). */
  provider: Provider;
  readAt: string;
}

export type ProgramAction =
  /** swap: false = close and reopen with the position's own tokens, no swap (what is left over stays idle). */
  | { kind: "move_range"; lower: number; upper: number; swap?: false }
  /** Close the position, every token to idle, the range kept as the last one (DES-991). Nothing reopens. */
  | { kind: "close_range" }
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
  /** About when its blockhash runs out (~60 s after it was built): an owner's transaction is rebuilt after that. */
  expiresAt?: string;
}

export type SimulationResult =
  | { ok: true; units: number | null }
  | { ok: false; programError: ProgramErrorName | null; message: string; logs: string[] };

export interface VaultProgram {
  /**
   * The vault now. A failed read throws: the council and the executor never act on old numbers. With `view` (the
   * screens' reads) the last state read may come back instead, its `readAt` saying how old it is, so an RPC outage does
   * not take the vault page down.
   */
  read(vault: string, options?: { view?: boolean }): Promise<VaultState>;
  /** The vaults this agent key runs (the vault's agent field), sorted by address. */
  list(): Promise<string[]>;
  /**
   * Builds the transaction for the vault. The agent's transaction is signed by the agent key when sent.
   *
   * `reference` is the CoinGecko quote the meeting checked. The program (DES-961) takes it on every agent instruction
   * except set_tier as `{ sqrtPriceX64, observedAt }` (its `reference()` helper) and refuses it when old
   * (StaleReference) or more than the vault's deviation off the pool (ReferenceMismatch). The owner passes null.
   *
   * The adapter over the IDL maps these actions: move_range is close_position -> swap (job lp) -> open_position with
   * the same width (no swap with `swap: false`), in one transaction when it fits (several transactions otherwise, still one meeting Memo); swap is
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
   * caller cannot mark a request signed with an unrelated transaction. `after` (the request's creation time) also
   * refuses a transaction from before the request, so an older one with the same instruction cannot answer it.
   */
  confirmOwnerTx(
    signature: string,
    expected: { vault: string; owner: string; action: ProgramAction; after?: string },
  ): Promise<"confirmed" | "mismatch" | "failed" | "not-found">;
  /**
   * When a confirmed transaction landed: its block's time (whole seconds, the chain's clock), or null when the chain
   * does not say (not found, no block time). The owner's signed tier change is recorded at this time (DES-1038).
   */
  blockTime(signature: string): Promise<string | null>;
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
