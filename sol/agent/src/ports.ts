/**
 * What the council needs from the other Solana parts. Each port is implemented by the folder that owns it:
 *
 *   MarketData   sol/data   (DES-963/964): CoinGecko reads and the scoring tools (move/rebalance/hedge/LST economics)
 *   VaultProgram sol/program (DES-961): the Anchor vault program's client (read the vault, build, simulate, send)
 *   MemoLog      here (memo.ts): the public decision log as Memo transactions
 *
 * Until those land, `fake.ts` implements them in memory with the SPEC's demo numbers.
 */
import type { Holdings, Job, ProgramErrorName, ScoredResult, Tier } from "./types.ts";

// ------------------------------------------------------------------------------------------------------ data

export interface TokenInfo {
  mint: string;
  symbol: string;
  /** Live authorities block the vault: a mint authority can inflate, a freeze authority can lock the vault's tokens. */
  mintAuthority: string | null;
  freezeAuthority: string | null;
}

export interface ReferenceQuote {
  /** CoinGecko SOL/USD. */
  price: number;
  /** ISO time CoinGecko last updated it. */
  at: string;
}

export interface Derivatives {
  /** Open interest change over the last hour, ratio. */
  openInterestChange1h: number;
  /** Funding per hour now and its 7-day average, as ratios (0.00004 = 0.004%/h; positive = longs pay shorts). */
  fundingHourly: number;
  funding7dAvgHourly: number;
}

/** move_economics: one range candidate over the next 24 h, priced from 30 days of mainnet Orca trades. */
export interface RangeCandidate {
  id: "hold" | "twap" | "price" | "reference";
  label: string;
  lower: number;
  upper: number;
  /** Fee income, LVR and the move's cost (swap + fees + network), USD per 24 h. */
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
  /** Staking yield per year, from CoinGecko's 30-day JitoSOL/SOL ratio. */
  apr: number;
  /** Instant unstake cost, ratio (0.001). */
  unstakeCost: number;
  /** Days of idle SOL the council expects (from the range position). */
  expectedIdleDays: number;
  /** JitoSOL/SOL on the market and in the pool. */
  marketRatio: number;
  poolRatio: number;
}

export interface MarketData {
  tokenInfo(mint: string): Promise<TokenInfo>;
  reference(): Promise<ReferenceQuote>;
  derivatives(): Promise<Derivatives>;
  moveEconomics(vault: VaultState): Promise<RangeCandidate[]>;
  rebalanceEconomics(vault: VaultState): Promise<RebalanceEconomics>;
  hedgePaper(vault: VaultState): Promise<HedgePaper>;
  lstEconomics(vault: VaultState): Promise<LstEconomics>;
  /** Results scored since `since` (ISO), oldest first: the data layer marks actions out once their window has passed. */
  scored(vault: string, since: string | null): Promise<ScoredResult[]>;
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
  /** Builds the instruction for the vault. The agent's transaction is signed by the agent key when sent. */
  prepare(vault: string, action: ProgramAction, signer: "agent" | "owner"): Promise<PreparedTx>;
  simulate(tx: PreparedTx): Promise<SimulationResult>;
  /** Signs with the agent key (fee payer only; the program lets it act inside the tier, never withdraw) and sends. */
  send(tx: PreparedTx): Promise<{ signature: string }>;
  /** What became of a sent transaction, for a send whose answer was lost. */
  status(signature: string): Promise<"confirmed" | "failed" | "not-found">;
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
