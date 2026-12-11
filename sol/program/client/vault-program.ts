/**
 * The vault program over RPC for sol/agent: `SolanaVaultProgram` implements the agent's `VaultProgram` port
 * (sol/agent/src/ports.ts). It lists the vaults an agent key runs, reads a vault into the port's `VaultState` (prices,
 * holdings, tiers, cooldown clocks), builds the program's instructions for the council's actions, simulates them,
 * signs and sends the agent's own transactions, and checks an owner's transaction against a signature request.
 *
 * The port's types are repeated here in the shape agreed with DES-965, so this package does not depend on sol/agent.
 * That shape is a step ahead of sol/agent's ports.ts at this commit: `readyAt`, `mints.jitoSol: string | null`,
 * `PreparedTx.expiresAt` and every program error name. The agent's PR that plugs this adapter in widens its port to
 * match and checks the two agree by assigning a `SolanaVaultProgram` to its `VaultProgram`.
 *
 * It serves the vaults its agent key runs: `prepare` refuses any other vault, for the owner's transactions too.
 *
 * A vault's pair is a base token and a USD token: SOL/USDC, or a pair without SOL such as JUP/USDC (DES-991). The
 * port keeps its SOL names (`lpSol`, `sell_sol`, `mints.sol`, prices in USDC per SOL) and they mean the base token:
 * SOL when the pool has it, otherwise the token that is not in `usdMints`. Decimals come from the vault (its mints).
 * Staking needs SOL as the base.
 *
 * Actions map onto the program like this:
 *   move_range  close_position -> swap (job lp) -> open_position, one transaction (a lookup table keeps it in size);
 *               with `swap: false`, close_position -> open_position only, what does not fit staying idle. With no
 *               position (after close_range) it opens from idle tokens: the agent within what its close took out
 *               plus the LP share, the owner with all of them
 *   close_range close_position only: the position's tokens and fees go to idle (DES-991, out of the pool)
 *   swap        swap (job rebalance), USD -> raw at the meeting's reference price (the pool price for the owner)
 *   stake       stake (lamports of idle wSOL)            unstake   unstake (pool tokens for that much SOL)
 *   set_tier    set_tier
 */
import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  assertIsFullySignedTransaction,
  type Base58EncodedBytes,
  type Base64EncodedWireTransaction,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase58Decoder,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionSize,
  type Instruction,
  isSolanaError,
  type KeyPairSigner,
  partiallySignTransaction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  type Rpc,
  type Signature,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  type SolanaRpcApi,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Transaction,
  type TransactionSigner,
} from "@solana/kit";
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  amountsForLiquidity,
  COMPUTE_BUDGET_PROGRAM_ID,
  decodeLookupTable,
  decodePosition,
  decodeStakePool,
  decodeTickArrayFees,
  decodeWhirlpool,
  findAssociatedTokenAccount,
  findLookupTable,
  findOracle,
  findPosition,
  findStakePoolWithdrawAuthority,
  findTickArray,
  liquidityForAmounts,
  MAX_TICK,
  MIN_TICK,
  type PositionAccount,
  positionFees,
  type StakePoolAccount,
  SYSTEM_PROGRAM_ID,
  sqrtAtTick,
  sqrtFromX64,
  stakePoolRatio,
  swapTickArrays,
  TOKEN_PROGRAM_ID,
  tickArrayStart,
  tokenAmount,
  UNINITIALIZED_TICK,
  type WhirlpoolAccount,
} from "./accounts.ts";
import {
  DEFAULT_ADDRESS,
  decodeVault,
  errorFromLogs,
  findSolVaultPda,
  findStagePda,
  idl,
  JOBS,
  type Job,
  NATIVE_MINT,
  PROGRAM_ID,
  type ProgramErrorName,
  priceFromSqrtPriceX64,
  reference as programReference,
  type Reference,
  SHARE_BPS,
  type Tier,
  type VaultAccount,
  WHIRLPOOL_PROGRAM_ID,
} from "./index.ts";
import {
  Args,
  accountIndex,
  createLookupTable,
  extendLookupTable,
  initializeTickArray,
  instructionNameOf,
  setComputeUnitLimit,
  setComputeUnitPrice,
  type VaultInstructionName,
  vaultInstruction,
} from "./instructions.ts";

// ------------------------------------------------------------------------------------------------------ port shapes

/** The same shapes as sol/agent/src/ports.ts and types.ts (DES-965), agreed with the agent's worker. */
export interface Holdings {
  /** SOL (the base token) in the LP position. */
  lpSol: number;
  /** USDC in the LP position plus idle USDC. */
  usdc: number;
  /** The LP position's own USDC (uncollected fees not counted), the position's share of `usdc`. */
  lpUsdc?: number;
  /** JitoSOL held for idle SOL, and its value in SOL. */
  jitoSol: number;
  jitoSolInSol: number;
  /** SOL (the base token) outside the position and not staked. */
  idleSol: number;
}

export interface ReferenceQuote {
  /** CoinGecko USD per base token (SOL/USD, or JUP/USD for a JUP/USDC vault). */
  price: number;
  /** ISO time CoinGecko last updated it. */
  at: string;
}

export interface VaultState {
  address: string;
  name: string;
  owner: string;
  agent: string;
  program: string;
  pool: string;
  /**
   * sol = the base token (the native mint, or JUP for a JUP/USDC vault), usdc = the pool's USD token, jitoSol = the
   * stake pool's token (null: none chosen, and always for a base token other than SOL).
   */
  mints: { sol: string; usdc: string; jitoSol: string | null };
  /** The base and USD (quote) tokens' decimals, from the vault's mints (SOL 9, JUP 6, USDC 6). */
  decimals?: { base: number; quote: number };
  feeBps: number;
  /** The pool price, USDC per SOL (per base token). */
  price: number;
  /** Idle tokens, the position's tokens and the staked SOL at the pool price (the program's base, without fees). */
  valueUsd: number;
  depositUsd: number;
  /** The open position's uncollected fees (closing collects them into the vault's idle tokens). */
  feesUsd: number;
  /**
   * The range in USDC per SOL (per base token); 0 and 0 before the owner places the first one. After a close_range
   * it stays the last range: the agent's next range is measured from it (same width, 1/2/4 widths away by tier).
   */
  range: { lower: number; upper: number };
  /** Whether a position is open in the pool (false after a close_range, until a move_range opens one). */
  positionOpen?: boolean;
  /**
   * What the agent's last close took out, in USD at today's price (0 when none, or once the owner stepped in). With no
   * position the agent may put back this much plus the LP tier share of the idle tokens' value.
   */
  moveBudgetUsd?: number;
  holdings: Holdings;
  targetSolShare: number;
  goal: { maxBehindHold: number; vsHold: number };
  tiers: Record<Job, { tier: Tier; cap: Tier }>;
  paused: boolean;
  /** The program's cooldown clock per job: the last agent action (a raise restarts it), null for none yet. */
  lastActionAt: Record<Job, string | null>;
  /** When the agent may act alone again: lastActionAt + the cooldown the vault stores for the current tier. */
  readyAt: Record<Job, string | null>;
  provider: "solana";
  readAt: string;
}

export type ProgramAction =
  /**
   * A new LP range in USDC per SOL (per base token). `swap: false` moves it without a swap: the new position takes what fits of the
   * tokens on hand at today's price and the rest stays idle (the agent picks a range its tokens fit).
   */
  | { kind: "move_range"; lower: number; upper: number; swap?: false }
  /**
   * Out of the pool: closes the position and leaves its tokens and fees idle in the vault. The agent's needs LP tier 1
   * or more and the LP cooldown passed (readyAt.lp); it does not restart that clock.
   */
  | { kind: "close_range" }
  | { kind: "swap"; side: "sell_sol" | "buy_sol"; amountUsd: number }
  | { kind: "stake"; sol: number }
  | { kind: "unstake"; sol: number }
  | { kind: "set_tier"; job: Job; tier: Tier };

/** A transaction built for one signer. `base64` is the wire transaction without the signer's signature. */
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

export type OwnerTxStatus = "confirmed" | "mismatch" | "failed" | "not-found";

/** What the chain does not hold: the agent's store fills these in. */
export interface VaultExtras {
  name: string;
  depositUsd: number;
  targetSolShare: number;
  goal: { maxBehindHold: number; vsHold: number };
}

export type OnChainVaultState = Omit<VaultState, keyof VaultExtras>;

export interface SolanaVaultProgramOptions {
  /** RPC URL (devnet or a local validator) or a kit RPC client. */
  rpc: string | Rpc<SolanaRpcApi>;
  /** The agent key: a kit signer, or its secret as base58 of 64 bytes. It pays fees and signs only its own actions. */
  agent: KeyPairSigner | string;
  /**
   * Fills in what the chain does not hold. Defaults: "SOL/USDC" (for a pair without SOL, the base mint shortened and
   * "/USDC"), depositUsd = valueUsd, 0.5, { -0.03, 0 }.
   */
  extras?: (state: OnChainVaultState) => Partial<VaultExtras> | Promise<Partial<VaultExtras>>;
  /** Accepted slippage on swap outputs, stake pool tokens and unstaked SOL (0.01 = 1%). */
  slippage?: number;
  /** Priority fee, micro-lamports per compute unit (0: none). */
  priorityMicroLamports?: bigint;
  /** How long `send` waits for confirmation. */
  confirmTimeoutMs?: number;
  /**
   * The USD tokens, for a pair without SOL: its other token is the base. Default DEFAULT_USD_MINTS (mainnet USDC and
   * our devnet test USDC). A pool with SOL needs none: SOL is the base and the other token the USD one.
   */
  usdMints?: readonly string[];
  now?: () => Date;
}

// ------------------------------------------------------------------------------------------------------ constants

const COMMITMENT = "confirmed" as const;
const RENT_SYSVAR = address("SysvarRent111111111111111111111111111111111");
const TRANSACTION_SIZE_LIMIT = 1232;
/** Measured on a local validator: a move is about 303k units (tests/adapter.test.ts), so 350k leaves room. */
const UNITS: Record<ProgramAction["kind"], number | null> = {
  move_range: 350_000,
  close_range: 150_000,
  swap: 200_000,
  stake: 200_000,
  unstake: 200_000,
  set_tier: null,
};
const BLOCKHASH_LIFETIME_MS = 60_000;
/** Mainnet USDC and our devnet test USDC (sol/devnet/deployments/devnet.json `usdcMint`). */
export const DEFAULT_USD_MINTS: readonly string[] = [
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "8Wtmk6E75sjruyBwaWZmFr5JLotR2FqF88jeAoSrCQiT",
];
const VAULT_DISCRIMINATOR = Uint8Array.from(idl.accounts.find((a) => a.name === "Vault")?.discriminator ?? []);
/** Vault layout: discriminator 8, owner 32, agent 32 at 40. */
const AGENT_OFFSET = 40n;
/** Lookup table layout: type u32, deactivation slot u64, last extended slot u64, start index u8, authority option. */
const LOOKUP_TABLE_AUTHORITY_OFFSET = 22n;
/** Orca tick arrays an agent transaction may create (a move needs at most its two range ends). */
const MAX_TICK_ARRAY_INITS = 2;
/** The highest compute unit limit the agent signs: the largest any action asks for. */
const MAX_UNITS = Math.max(...Object.values(UNITS).map((u) => u ?? 0));
/** The vault instructions the agent's own actions use; it signs no other (no deposit, withdraw, settings). */
const AGENT_INSTRUCTIONS: readonly VaultInstructionName[] = [
  "open_position",
  "close_position",
  "swap",
  "stake",
  "unstake",
  "set_tier",
];
/** How far before a signature request an owner's transaction may land (the chain's block time is an estimate). */
const CLOCK_SLACK_MS = 60_000;
/** Liquidity kept back from the estimate, so the post-swap price and rounding never ask for more than is there. */
const LIQUIDITY_HAIRCUT = 0.97;
/**
 * The same for the agent's move without a swap. When it closes a position in its own transaction a price move before
 * it lands changes what the close gives back the same way it changes what the new range takes. Opening from idle
 * tokens (after a close_range) has no such offset: a price move against the scarcer token fails the transaction, and
 * the agent tries again at its next meeting. That one is sized by REOPEN_MOVE instead. The owner's opening from idle
 * keeps LIQUIDITY_HAIRCUT (a person signs later).
 */
const REOPEN_HAIRCUT = 0.995;
/**
 * The agent's opening from idle without a swap rides out a price move of this much before it lands, whatever the
 * range's width: it opens what the tokens fill at the worse end of the band (a fixed share kept back would ride out
 * 0.06% for a range 13% either side of the price and 0.01% for 2%). What it keeps back grows as the range narrows:
 * about 0.9% of the scarcer token for 13% either side, 5% for 2%. Once one for a vault has not landed for want of
 * tokens, that vault's next rides out OPEN_PRICE_BAND (about 4% and 20% kept back), until one lands or MISS_MEMORY_MS
 * passes: paid only after a miss, as keeping more back every time would cost that share's fees for the position's
 * whole life.
 */
export const REOPEN_MOVE = 0.001;
/** Room for rounding in what Orca takes for the liquidity (it rounds the token amounts up). */
const ROUNDING_HAIRCUT = 0.999;
/** Below this share of what the tokens fill at today's price, the band gives way (see reopenLiquidity). */
const REOPEN_FLOOR = 0.5;
/** How long a missed reopening widens the vault's next one. */
const MISS_MEMORY_MS = 60 * 60_000;
/**
 * How far the price may move before a new range opens: Orca's token maxima cover what the range takes anywhere in
 * this band, so a range placed right beside the price still opens if the price steps into it (the other token then
 * comes from idle). The program bounds the value the agent puts in.
 */
export const OPEN_PRICE_BAND = 0.005;

/**
 * The liquidity the agent opens from idle tokens without a swap: what `a` and `b` fill at the worse end of a price band
 * of `move` around sqrt price `sp` (range `sl`..`su`; any units, the price's own), so a price move that size before it
 * lands does not make the range take more than the vault holds. When the band would cut it below half of what they
 * fill at today's price (a range beside the price with next to none of the other token, or a very narrow one), it is
 * what they fill at today's price less 0.5%: a step into the range then fails the opening rather than letting it open
 * next to nothing (an opening clears the agent's budget). The executor's scoring can use the same.
 */
export function reopenLiquidity(a: number, b: number, sp: number, sl: number, su: number, move = REOPEN_MOVE): number {
  const fits = (sqrt: number) => liquidityForAmounts(Math.max(0, a), Math.max(0, b), sqrt, sl, su);
  const atPrice = fits(sp);
  // A wider band (after a miss) too wide for a very narrow range falls back to the first one before giving way.
  for (const m of move > REOPEN_MOVE ? [move, REOPEN_MOVE] : [move]) {
    const banded = Math.min(fits(sp * Math.sqrt(1 - m)), fits(sp * Math.sqrt(1 + m))) * ROUNDING_HAIRCUT;
    if (banded >= atPrice * REOPEN_FLOOR) return banded;
  }
  return atPrice * REOPEN_HAIRCUT;
}

/** A transaction that landed and failed, with its logs (which program refused it). */
class TransactionFailed extends Error {
  readonly logs: readonly string[] | null;
  constructor(message: string, logs: readonly string[] | null) {
    super(message);
    this.logs = logs;
  }
}

/**
 * Whether a failed transaction's logs say the tokens fell short (a price move): the innermost program that failed is
 * not the vault (the token program or Orca under it). The vault failing it, with its own checks or otherwise, and a
 * failure before any program ran (the fee payer short of SOL, an expired blockhash: no failed program) say nothing
 * about the price.
 */
export function fellShort(logs: readonly string[]): boolean {
  for (const line of logs) {
    const failed = /^Program (\w+) failed: /.exec(line);
    // The innermost failing program logs first.
    if (failed) return failed[1] !== PROGRAM_ID;
  }
  return false;
}

/**
 * The same for a failed send: its preflight's logs, or the landed transaction's. A transaction that did not settle in
 * time says nothing about the price; one that landed and failed with logs the node does not give counts as short.
 */
function shortOfTokens(error: unknown): boolean {
  if (isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)) {
    return fellShort(error.context.logs ?? []);
  }
  if (error instanceof TransactionFailed) return error.logs === null || fellShort(error.logs);
  return false;
}

/** Kit's names: the base58 encoder turns text into bytes, the decoder bytes into text. */
const base58 = getBase58Encoder();
const base58Text = getBase58Decoder();
/** RPC memcmp filters take base58 text. */
const memcmp = (offset: bigint, bytes: Uint8Array | Address) => ({
  memcmp: {
    offset,
    bytes: (typeof bytes === "string" ? bytes : base58Text.decode(bytes)) as Base58EncodedBytes,
    encoding: "base58" as const,
  },
});

/** Everything a read gathers, in raw units. */
interface Snapshot {
  address: Address;
  vault: VaultAccount;
  pool: WhirlpoolAccount;
  idleA: bigint;
  idleB: bigint;
  position: PositionAccount | null;
  fees: { a: bigint; b: bigint };
  stakePool: StakePoolAccount | null;
  lst: bigint;
  /** The base token (SOL, or the pair's non-USD token) is token A. */
  baseIsA: boolean;
  /** The base token is SOL (staking needs it). */
  baseIsSol: boolean;
}

export class SolanaVaultProgram {
  readonly #rpc: Rpc<SolanaRpcApi>;
  readonly #agentInput: KeyPairSigner | string;
  #agent: KeyPairSigner | null = null;
  readonly #extras: SolanaVaultProgramOptions["extras"];
  readonly #slippage: number;
  readonly #priority: bigint;
  readonly #confirmTimeoutMs: number;
  readonly #usdMints: readonly string[];
  readonly #now: () => Date;
  /** Last good state per vault, for the screens' reads when the RPC is down. */
  readonly #lastRead = new Map<string, VaultState>();
  /** The lookup table found or made per vault. */
  readonly #tables = new Map<string, { table: Address; addresses: Address[] }>();
  /** Each vault's latest agent opening from idle without a swap (its wire transaction), until it lands or fails. */
  readonly #reopening = new Map<string, string>();
  /** Vaults whose last such opening fell short of tokens, and when: the next rides out OPEN_PRICE_BAND. In memory. */
  readonly #missedReopen = new Map<string, number>();
  readonly #tableWork = new Map<string, Promise<{ table: Address; addresses: Address[] }>>();

  constructor(options: SolanaVaultProgramOptions) {
    this.#rpc = typeof options.rpc === "string" ? createSolanaRpc(options.rpc) : options.rpc;
    this.#agentInput = options.agent;
    this.#extras = options.extras;
    this.#slippage = options.slippage ?? 0.01;
    if (!(this.#slippage >= 0 && this.#slippage < 0.5)) throw new RangeError("slippage must be in [0, 0.5)");
    this.#priority = options.priorityMicroLamports ?? 0n;
    this.#confirmTimeoutMs = options.confirmTimeoutMs ?? 90_000;
    this.#usdMints = options.usdMints ?? DEFAULT_USD_MINTS;
    this.#now = options.now ?? (() => new Date());
  }

  /** The agent's signer (decoded once from a base58 secret). */
  async agent(): Promise<KeyPairSigner> {
    if (this.#agent) return this.#agent;
    if (typeof this.#agentInput !== "string") {
      this.#agent = this.#agentInput;
    } else {
      const bytes = base58.encode(this.#agentInput.trim());
      if (bytes.length !== 64) throw new Error(`the agent key must be 64 bytes in base58, got ${bytes.length}`);
      this.#agent = await createKeyPairSignerFromBytes(bytes);
    }
    return this.#agent;
  }

  // ---------------------------------------------------------------------------------------------------- reads

  /** The vaults whose agent is this agent key, sorted by address. */
  async list(): Promise<string[]> {
    const agent = await this.agent();
    const accounts = await this.#rpc
      .getProgramAccounts(PROGRAM_ID, {
        commitment: COMMITMENT,
        encoding: "base64",
        dataSlice: { offset: 0, length: 0 },
        filters: [memcmp(0n, VAULT_DISCRIMINATOR), memcmp(AGENT_OFFSET, agent.address)],
      })
      .send();
    return accounts.map((a) => a.pubkey as string).sort();
  }

  /**
   * The vault now. A failed read throws. With `view` (the screens) the last good state comes back instead, its
   * `readAt` saying how old it is.
   */
  async read(vault: string, options: { view?: boolean } = {}): Promise<VaultState> {
    try {
      const state = await this.#toState(await this.#snapshot(address(vault)));
      this.#lastRead.set(vault, state);
      return structuredClone(state);
    } catch (error) {
      const last = options.view ? this.#lastRead.get(vault) : undefined;
      if (last) return structuredClone(last);
      throw error;
    }
  }

  async #accounts(addresses: Address[]): Promise<(Uint8Array | null)[]> {
    if (addresses.length === 0) return [];
    const { value } = await this.#rpc
      .getMultipleAccounts(addresses, { commitment: COMMITMENT, encoding: "base64" })
      .send();
    return value.map((account) => (account ? new Uint8Array(getBase64Encoder().encode(account.data[0])) : null));
  }

  async #snapshot(vaultAddress: Address): Promise<Snapshot> {
    const [vaultData] = await this.#accounts([vaultAddress]);
    if (!vaultData) throw new Error(`no vault account at ${vaultAddress}`);
    const vault = decodeVault(vaultData);
    const { baseIsA, baseIsSol } = pairSides(vault.mintA, vault.mintB, this.#usdMints);
    const hasPosition = vault.position !== DEFAULT_ADDRESS;
    const hasStakePool = vault.stakePool !== DEFAULT_ADDRESS;
    const wanted: Address[] = [vault.whirlpool, vault.tokenA, vault.tokenB];
    if (hasPosition) wanted.push(vault.position);
    if (hasStakePool) wanted.push(vault.stakePool, vault.lstAccount);
    const data = await this.#accounts(wanted);
    const need = (i: number, what: string) => {
      const d = data[i];
      if (!d) throw new Error(`vault ${vaultAddress}: missing ${what}`);
      return d;
    };
    const pool = decodeWhirlpool(need(0, "whirlpool"));
    const idleA = tokenAmount(need(1, "token A account"));
    const idleB = tokenAmount(need(2, "token B account"));
    let at = 3;
    const position = hasPosition ? decodePosition(need(at++, "position")) : null;
    const stakePool = hasStakePool ? decodeStakePool(need(at++, "stake pool")) : null;
    const lst = hasStakePool ? tokenAmount(need(at++, "LST account")) : 0n;

    let fees = { a: 0n, b: 0n };
    if (position && position.liquidity > 0n) {
      const lowerStart = tickArrayStart(position.tickLower, pool.tickSpacing);
      const upperStart = tickArrayStart(position.tickUpper, pool.tickSpacing);
      const [lowerData, upperData] = await this.#accounts([
        await findTickArray(vault.whirlpool, lowerStart),
        await findTickArray(vault.whirlpool, upperStart),
      ]);
      if (lowerData && upperData) {
        const lower = decodeTickArrayFees(lowerData).ticks[(position.tickLower - lowerStart) / pool.tickSpacing];
        const upper = decodeTickArrayFees(upperData).ticks[(position.tickUpper - upperStart) / pool.tickSpacing];
        fees = positionFees(pool, position, lower ?? UNINITIALIZED_TICK, upper ?? UNINITIALIZED_TICK);
      }
    }
    return { address: vaultAddress, vault, pool, idleA, idleB, position, fees, stakePool, lst, baseIsA, baseIsSol };
  }

  async #toState(s: Snapshot): Promise<VaultState> {
    const { vault, pool } = s;
    // "sol" here and in the port is the base token, "usdc" the USD token (see the header).
    const { base: decSol, usd: decUsdc } = decimalsOf(s);
    const price = usdPerSol(s);
    const sol = (raw: bigint | number) => Number(raw) / 10 ** decSol;
    const usdc = (raw: bigint | number) => Number(raw) / 10 ** decUsdc;
    const side = (a: bigint | number, b: bigint | number) =>
      s.baseIsA ? { sol: Number(a), usdc: Number(b) } : { sol: Number(b), usdc: Number(a) };

    let lp = { sol: 0, usdc: 0 };
    if (s.position) {
      const amounts = amountsForLiquidity(
        Number(s.position.liquidity),
        sqrtFromX64(pool.sqrtPrice),
        sqrtAtTick(s.position.tickLower),
        sqrtAtTick(s.position.tickUpper),
      );
      lp = side(amounts.a, amounts.b);
    }
    const idle = side(s.idleA, s.idleB);
    const fee = side(s.fees.a, s.fees.b);
    const ratio = s.stakePool ? stakePoolRatio(s.stakePool) : 1;
    const holdings: Holdings = {
      lpSol: sol(lp.sol),
      usdc: usdc(lp.usdc + idle.usdc),
      lpUsdc: usdc(lp.usdc),
      jitoSol: Number(s.lst) / 1e9,
      jitoSolInSol: (Number(s.lst) * ratio) / 1e9,
      idleSol: sol(idle.sol),
    };
    const valueUsd = (holdings.lpSol + holdings.idleSol + holdings.jitoSolInSol) * price + holdings.usdc;

    const tickPrice = (tick: number) => 1.0001 ** tick * 10 ** (vault.decimalsA - vault.decimalsB);
    const range = !vault.hasRange
      ? { lower: 0, upper: 0 }
      : s.baseIsA
        ? { lower: tickPrice(vault.tickLower), upper: tickPrice(vault.tickUpper) }
        : { lower: 1 / tickPrice(vault.tickUpper), upper: 1 / tickPrice(vault.tickLower) };

    // The close's value is kept in token B's raw units.
    const moveBudgetUsd = s.baseIsA ? usdc(vault.moveBudget) : sol(vault.moveBudget) * price;

    const iso = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();
    const tiers = {} as VaultState["tiers"];
    const lastActionAt = {} as VaultState["lastActionAt"];
    const readyAt = {} as VaultState["readyAt"];
    for (const job of JOBS) {
      const j = vault.jobs[job];
      tiers[job] = { tier: asTier(j.tier), cap: asTier(j.cap) };
      lastActionAt[job] = j.lastActionAt === 0n ? null : iso(j.lastActionAt);
      const cooldown = j.tier === 0 ? 0 : (j.cooldowns[Math.min(j.tier, 3) - 1] ?? 0);
      readyAt[job] = j.lastActionAt === 0n ? null : iso(j.lastActionAt + BigInt(cooldown));
    }

    const onChain: OnChainVaultState = {
      address: s.address,
      owner: vault.owner,
      agent: vault.agent,
      program: PROGRAM_ID,
      pool: vault.whirlpool,
      mints: {
        sol: s.baseIsA ? vault.mintA : vault.mintB,
        usdc: s.baseIsA ? vault.mintB : vault.mintA,
        jitoSol: s.stakePool ? vault.lstMint : null,
      },
      decimals: { base: decSol, quote: decUsdc },
      feeBps: pool.feeRate / 100,
      price,
      valueUsd,
      feesUsd: sol(fee.sol) * price + usdc(fee.usdc),
      range,
      positionOpen: s.position !== null,
      moveBudgetUsd,
      holdings,
      tiers,
      paused: vault.paused,
      lastActionAt,
      readyAt,
      provider: "solana",
      readAt: this.#now().toISOString(),
    };
    const extras = { ...(await this.#extras?.(onChain)) };
    return {
      ...onChain,
      name: extras.name ?? (s.baseIsSol ? "SOL/USDC" : `${shortMint(onChain.mints.sol)}/USDC`),
      depositUsd: extras.depositUsd ?? valueUsd,
      targetSolShare: extras.targetSolShare ?? 0.5,
      goal: extras.goal ?? { maxBehindHold: -0.03, vsHold: 0 },
    };
  }

  // ---------------------------------------------------------------------------------------------------- build

  /**
   * Builds the transaction for one action. The agent's is signed when sent; the owner's is for the owner's wallet
   * (fee payer = owner) and runs out with its blockhash, so the sign screen asks for a new one when it is old. A new
   * range's position mint signs here: its signature is already in `base64`.
   */
  async prepare(
    vault: string,
    action: ProgramAction,
    signer: "agent" | "owner",
    reference: ReferenceQuote | null,
  ): Promise<PreparedTx> {
    const s = await this.#snapshot(address(vault));
    const agent = await this.agent();
    // Owner transactions too: a move's lookup table is made and paid for by the agent key, for its own vaults only.
    if (s.vault.agent !== agent.address) {
      throw new Error(`vault ${vault} runs another agent key (${s.vault.agent})`);
    }
    const authority = signer === "agent" ? agent.address : s.vault.owner;
    const ref = reference ? this.#programReference(s, reference) : null;

    const built = await this.#instructions(s, action, authority, signer, ref, reference);
    const units = UNITS[action.kind];
    const budget: Instruction[] = [];
    if (units) budget.push(setComputeUnitLimit(units));
    if (units && this.#priority > 0n) budget.push(setComputeUnitPrice(this.#priority));

    const { value: blockhash } = await this.#rpc.getLatestBlockhash({ commitment: COMMITMENT }).send();
    const message = (tables?: Record<Address, Address[]>) => {
      const m = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(authority, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) => appendTransactionMessageInstructions([...budget, ...built], m),
      );
      return tables ? compressTransactionMessageUsingAddressLookupTables(m, tables) : m;
    };

    let msg = message();
    if (action.kind === "move_range") {
      // A move's close, swap and open often do not fit 1232 bytes; a lookup table of the vault's own accounts does.
      const found = await this.#findTable(s);
      if (found) msg = message({ [found.table]: found.addresses });
      if (getTransactionSize(compileTransaction(msg)) > TRANSACTION_SIZE_LIMIT) {
        const table = await this.#ensureTable(s);
        msg = message({ [table.table]: table.addresses });
      }
    }
    const transaction = await partiallySignTransactionMessageWithSigners(msg);
    const size = getTransactionSize(transaction);
    if (size > TRANSACTION_SIZE_LIMIT) {
      throw new Error(`the ${action.kind} transaction is ${size} bytes, over the ${TRANSACTION_SIZE_LIMIT} limit`);
    }
    const base64 = getBase64EncodedWireTransaction(transaction);
    if (action.kind === "move_range" && action.swap === false && signer === "agent" && !s.position) {
      this.#reopening.set(vault, base64);
    }
    return {
      vault,
      action,
      signer,
      base64,
      expiresAt: new Date(this.#now().getTime() + BLOCKHASH_LIFETIME_MS).toISOString(),
    };
  }

  /** How an agent opening from idle ended: a miss widens the vault's next one, a landing ends that; a refusal neither. */
  #reopened(tx: PreparedTx, outcome: "landed" | "missed" | "refused"): void {
    if (this.#reopening.get(tx.vault) !== tx.base64) return;
    this.#reopening.delete(tx.vault);
    if (outcome === "landed") this.#missedReopen.delete(tx.vault);
    if (outcome === "missed") this.#missedReopen.set(tx.vault, this.#now().getTime());
  }

  /** The CoinGecko quote (USD per base token) as the program's reference: sqrt of token B per token A, raw units. */
  #programReference(s: Snapshot, quote: ReferenceQuote): Reference {
    const priceAB = s.baseIsA ? quote.price : 1 / quote.price;
    return programReference(priceAB, quote.at, s.vault.decimalsA, s.vault.decimalsB);
  }

  async #instructions(
    s: Snapshot,
    action: ProgramAction,
    authority: Address,
    signer: "agent" | "owner",
    ref: Reference | null,
    quote: ReferenceQuote | null,
  ): Promise<Instruction[]> {
    switch (action.kind) {
      case "set_tier":
        return [
          vaultInstruction("set_tier", { authority, vault: s.address }, new Args().job(action.job).u8(action.tier)),
        ];
      case "swap":
        return [await this.#rebalanceSwap(s, action, authority, ref, quote)];
      case "stake":
        return [await this.#stake(s, action.sol, authority, ref)];
      case "unstake":
        return [await this.#unstake(s, action.sol, authority, ref)];
      case "move_range":
        return this.#move(s, action, authority, signer, ref);
      case "close_range":
        return [await this.#close(s, authority, ref)];
    }
  }

  /**
   * A swap's accounts. The vault's value, the base of the job's share, counts the position and the staked SOL only
   * when they are passed: a move's swap runs after its close, so it passes the staked SOL alone.
   */
  async #swapAccounts(s: Snapshot, authority: Address, aToB: boolean, value: { position: boolean }) {
    const { vault, pool } = s;
    const [tickArray0, tickArray1, tickArray2] = await swapTickArrays(
      vault.whirlpool,
      pool.tickCurrent,
      pool.tickSpacing,
      aToB,
    );
    const hasPosition = vault.position !== DEFAULT_ADDRESS;
    const hasStakePool = vault.stakePool !== DEFAULT_ADDRESS;
    return {
      authority,
      vault: s.address,
      whirlpool: vault.whirlpool,
      vault_token_a: vault.tokenA,
      vault_token_b: vault.tokenB,
      token_vault_a: pool.vaultA,
      token_vault_b: pool.vaultB,
      tick_array_0: tickArray0,
      tick_array_1: tickArray1,
      tick_array_2: tickArray2,
      oracle: await findOracle(vault.whirlpool),
      whirlpool_program: vault.allowedPrograms[0],
      position: value.position && hasPosition ? vault.position : null,
      vault_lst: hasStakePool ? vault.lstAccount : null,
      stake_pool: hasStakePool ? vault.stakePool : null,
    };
  }

  async #rebalanceSwap(
    s: Snapshot,
    action: Extract<ProgramAction, { kind: "swap" }>,
    authority: Address,
    ref: Reference | null,
    quote: ReferenceQuote | null,
  ): Promise<Instruction> {
    if (!(action.amountUsd > 0) || !Number.isFinite(action.amountUsd))
      throw new RangeError("swap amountUsd must be > 0");
    const { pool } = s;
    const { base: decSol, usd: decUsdc } = decimalsOf(s);
    const poolPrice = usdPerSol(s);
    // The meeting sized the swap at its CoinGecko reference; the owner's has none, so the pool price.
    const sizingPrice = quote?.price ?? poolPrice;
    const sellSol = action.side === "sell_sol";
    const amount = sellSol
      ? BigInt(Math.floor((action.amountUsd / sizingPrice) * 10 ** decSol))
      : BigInt(Math.floor(action.amountUsd * 10 ** decUsdc));
    const expectedOut = sellSol
      ? (Number(amount) / 10 ** decSol) * poolPrice * 10 ** decUsdc
      : (Number(amount) / 10 ** decUsdc / poolPrice) * 10 ** decSol;
    const threshold = this.#minOut(expectedOut, pool.feeRate);
    const aToB = sellSol === s.baseIsA;
    return vaultInstruction(
      "swap",
      await this.#swapAccounts(s, authority, aToB, { position: true }),
      new Args().u64(amount).u64(threshold).u128(0n).bool(aToB).job("rebalance").reference(ref),
    );
  }

  /** An output's floor: the expected amount less the pool fee and the slippage allowed. */
  #minOut(expected: number, feeRate: number): bigint {
    const floor = expected * (1 - feeRate / 1e6) * (1 - this.#slippage);
    return floor > 0 ? BigInt(Math.floor(floor)) : 0n;
  }

  async #stakeAccounts(s: Snapshot) {
    const { vault } = s;
    if (!s.stakePool) throw new Error(`vault ${s.address} has no stake pool`);
    const stakePoolProgram = vault.allowedPrograms[1];
    return {
      vault: s.address,
      whirlpool: vault.whirlpool,
      vault_token_a: vault.tokenA,
      vault_token_b: vault.tokenB,
      sol_vault: (await findSolVaultPda(s.address))[0],
      stake_pool: vault.stakePool,
      stake_pool_withdraw_authority: await findStakePoolWithdrawAuthority(vault.stakePool, stakePoolProgram),
      reserve_stake: s.stakePool.reserveStake,
      manager_fee_account: s.stakePool.managerFeeAccount,
      pool_mint: vault.lstMint,
      vault_lst: vault.lstAccount,
      stake_pool_program: stakePoolProgram,
      position: vault.position !== DEFAULT_ADDRESS ? vault.position : null,
    };
  }

  async #stake(s: Snapshot, sol: number, authority: Address, ref: Reference | null): Promise<Instruction> {
    if (!s.baseIsSol) throw new Error(`vault ${s.address} holds no SOL to stake`);
    if (!(sol > 0) || !Number.isFinite(sol)) throw new RangeError("stake sol must be > 0");
    const accounts = await this.#stakeAccounts(s);
    const lamports = BigInt(Math.floor(sol * 1e9));
    const ratio = s.stakePool ? stakePoolRatio(s.stakePool) : 1;
    const minPoolTokens = BigInt(Math.floor((Number(lamports) / ratio) * (1 - this.#slippage)));
    return vaultInstruction(
      "stake",
      { ...accounts, authority, stage: (await findStagePda(s.address))[0] },
      new Args().u64(lamports).u64(minPoolTokens).reference(ref),
    );
  }

  async #unstake(s: Snapshot, sol: number, authority: Address, ref: Reference | null): Promise<Instruction> {
    if (!s.baseIsSol) throw new Error(`vault ${s.address} holds no SOL to unstake`);
    if (!(sol > 0) || !Number.isFinite(sol)) throw new RangeError("unstake sol must be > 0");
    const accounts = await this.#stakeAccounts(s);
    const ratio = s.stakePool ? stakePoolRatio(s.stakePool) : 1;
    let poolTokens = BigInt(Math.ceil((sol * 1e9) / ratio));
    if (poolTokens > s.lst) poolTokens = s.lst;
    const minLamports = BigInt(Math.floor(Number(poolTokens) * ratio * (1 - this.#slippage)));
    return vaultInstruction(
      "unstake",
      { ...accounts, authority },
      new Args().u64(poolTokens).u64(minLamports).reference(ref),
    );
  }

  async #move(
    s: Snapshot,
    action: Extract<ProgramAction, { kind: "move_range" }>,
    authority: Address,
    signer: "agent" | "owner",
    ref: Reference | null,
  ): Promise<Instruction[]> {
    const { vault, pool } = s;
    const { tickLower, tickUpper } = rangeTicks({ ...s, solIsA: s.baseIsA }, action.lower, action.upper, signer);
    const instructions: Instruction[] = [];
    const sp = sqrtFromX64(pool.sqrtPrice);
    const priceRaw = sp * sp;

    // What goes back into the pool: the position's tokens and fees (its close takes them out), or with no position
    // the idle tokens (all of them for the owner, the LP share for the agent).
    let sourceA: number;
    let sourceB: number;
    let poolLiquidity = Number(pool.liquidity);
    if (s.position) {
      const out = amountsForLiquidity(
        Number(s.position.liquidity),
        sp,
        sqrtAtTick(s.position.tickLower),
        sqrtAtTick(s.position.tickUpper),
      );
      sourceA = out.a + Number(s.fees.a);
      sourceB = out.b + Number(s.fees.b);
      if (pool.tickCurrent >= s.position.tickLower && pool.tickCurrent < s.position.tickUpper) {
        poolLiquidity = Math.max(0, poolLiquidity - Number(s.position.liquidity));
      }
      instructions.push(await this.#close(s, authority, ref));
    } else {
      const share = signer === "owner" ? 1 : (SHARE_BPS.lp[Math.min(vault.jobs.lp.tier, 3)] ?? 0) / 10_000;
      const budget = signer === "owner" ? 0 : Number(vault.moveBudget);
      const idleValue = Number(s.idleA) * priceRaw + Number(s.idleB);
      const value = signer === "owner" ? idleValue : Math.min(idleValue, budget + share * idleValue * 0.95);
      const f = idleValue > 0 ? value / idleValue : 0;
      sourceA = Number(s.idleA) * f;
      sourceB = Number(s.idleB) * f;
    }

    // Swap the source to the new range's mix at today's price, estimating the price move on the pool's liquidity.
    const sl = sqrtAtTick(tickLower);
    const su = sqrtAtTick(tickUpper);
    const unit = amountsForLiquidity(1, sp, sl, su);
    const value = sourceA * priceRaw + sourceB;
    const targetA = (value / (unit.a * priceRaw + unit.b)) * unit.a;
    const fee = pool.feeRate / 1e6;
    let afterA = sourceA;
    let afterB = sourceB;
    let afterSqrt = sp;
    const sellA = sourceA - targetA;
    const swapValue = Math.abs(sellA) * priceRaw;
    const swaps = action.swap !== false;
    if (swaps && poolLiquidity > 0 && swapValue > value * 0.005 && swapValue >= 1) {
      const aToB = sellA > 0;
      // Never more than the move has of the token sold (a range wholly above or below the price takes all of it),
      // less a hair for the close's rounding.
      const held = (amount: number) => Math.floor(amount * 0.9999);
      let amountIn: number;
      let out: number;
      if (aToB) {
        amountIn = Math.min(Math.floor(sellA), held(sourceA));
        const x = amountIn * (1 - fee);
        afterSqrt = (poolLiquidity * sp) / (poolLiquidity + x * sp);
        out = poolLiquidity * (sp - afterSqrt);
        afterA -= amountIn;
        afterB += out;
      } else {
        amountIn = Math.min(Math.floor(-sellA * priceRaw * (1 + fee)), held(sourceB));
        const x = amountIn * (1 - fee);
        afterSqrt = sp + x / poolLiquidity;
        out = poolLiquidity * (1 / sp - 1 / afterSqrt);
        afterB -= amountIn;
        afterA += out;
      }
      if (amountIn > 0) {
        instructions.push(
          vaultInstruction(
            "swap",
            await this.#swapAccounts(s, authority, aToB, { position: false }),
            new Args()
              .u64(BigInt(amountIn))
              .u64(BigInt(Math.floor(out * (1 - this.#slippage))))
              .u128(0n)
              .bool(aToB)
              .job("lp")
              .reference(ref),
          ),
        );
      }
    }

    const fits = () => liquidityForAmounts(Math.max(0, afterA), Math.max(0, afterB), afterSqrt, sl, su);
    let fitted: number;
    if (swaps || (!s.position && signer === "owner")) fitted = fits() * LIQUIDITY_HAIRCUT;
    else if (s.position) fitted = fits() * REOPEN_HAIRCUT;
    else {
      const missed = this.#missedReopen.get(s.address);
      const widened = missed !== undefined && this.#now().getTime() - missed < MISS_MEMORY_MS;
      fitted = reopenLiquidity(afterA, afterB, afterSqrt, sl, su, widened ? OPEN_PRICE_BAND : REOPEN_MOVE);
    }
    const liquidity = Math.floor(fitted);
    // An empty position would close the old one for nothing (Orca opens it with zero liquidity).
    if (!(liquidity > 0)) {
      throw new Error(
        `nothing to put into ticks ${tickLower}..${tickUpper}: the tokens on hand do not fill that range` +
          (swaps ? "" : " without a swap"),
      );
    }
    // Orca's token maxima: what the range takes anywhere in the price band, with room for the post-swap price
    // landing off the estimate (the program bounds the value).
    const band = [Math.sqrt(1 - OPEN_PRICE_BAND), 1, Math.sqrt(1 + OPEN_PRICE_BAND)].map((f) =>
      amountsForLiquidity(liquidity, afterSqrt * f, sl, su),
    );
    const need = { a: Math.max(...band.map((n) => n.a)), b: Math.max(...band.map((n) => n.b)) };
    const max = (v: number) => BigInt(Math.ceil(v * 1.1)) + 1n;
    instructions.push(
      ...(await this.#tickArraysFor(s, [tickLower, tickUpper], authority)),
      await this.#open(s, authority, tickLower, tickUpper, BigInt(liquidity), max(need.a), max(need.b), ref),
    );
    return instructions;
  }

  async #close(s: Snapshot, authority: Address, ref: Reference | null): Promise<Instruction> {
    const { vault, pool } = s;
    if (!s.position) throw new Error("no position to close");
    return vaultInstruction(
      "close_position",
      {
        authority,
        vault: s.address,
        whirlpool: vault.whirlpool,
        position: vault.position,
        position_mint: vault.positionMint,
        position_token_account: await findAssociatedTokenAccount(s.address, vault.positionMint),
        vault_token_a: vault.tokenA,
        vault_token_b: vault.tokenB,
        token_vault_a: pool.vaultA,
        token_vault_b: pool.vaultB,
        tick_array_lower: await findTickArray(vault.whirlpool, tickArrayStart(s.position.tickLower, pool.tickSpacing)),
        tick_array_upper: await findTickArray(vault.whirlpool, tickArrayStart(s.position.tickUpper, pool.tickSpacing)),
        position_funder: vault.positionFunder,
        whirlpool_program: vault.allowedPrograms[0],
      },
      // Mins of 0: the reference band and the tier limits guard the agent; closing never trades.
      new Args().u64(0n).u64(0n).reference(ref),
    );
  }

  async #open(
    s: Snapshot,
    authority: Address,
    tickLower: number,
    tickUpper: number,
    liquidity: bigint,
    maxA: bigint,
    maxB: bigint,
    ref: Reference | null,
  ): Promise<Instruction> {
    const { vault, pool } = s;
    const mint = await generateKeyPairSigner();
    return vaultInstruction(
      "open_position",
      {
        authority,
        vault: s.address,
        whirlpool: vault.whirlpool,
        position: await findPosition(mint.address),
        position_mint: mint,
        position_token_account: await findAssociatedTokenAccount(s.address, mint.address),
        vault_token_a: vault.tokenA,
        vault_token_b: vault.tokenB,
        token_vault_a: pool.vaultA,
        token_vault_b: pool.vaultB,
        tick_array_lower: await findTickArray(vault.whirlpool, tickArrayStart(tickLower, pool.tickSpacing)),
        tick_array_upper: await findTickArray(vault.whirlpool, tickArrayStart(tickUpper, pool.tickSpacing)),
        whirlpool_program: vault.allowedPrograms[0],
      },
      new Args().i32(tickLower).i32(tickUpper).u128(liquidity).u64(maxA).u64(maxB).reference(ref),
    );
  }

  /** Orca's initializer for any tick array the new range needs that does not exist yet, paid by the signer. */
  async #tickArraysFor(s: Snapshot, ticks: number[], funder: Address): Promise<Instruction[]> {
    const starts = [...new Set(ticks.map((t) => tickArrayStart(t, s.pool.tickSpacing)))];
    const addresses = await Promise.all(starts.map((start) => findTickArray(s.vault.whirlpool, start)));
    const existing = await this.#accounts(addresses);
    const missing = starts.filter((_, i) => !existing[i]);
    return Promise.all(missing.map((start) => initializeTickArray(s.vault.whirlpool, funder, start)));
  }

  // ---------------------------------------------------------------------------------------------------- lookup table

  /** The accounts every move of this vault uses, other than signers and the programs it calls. */
  async #tableAddresses(s: Snapshot): Promise<Address[]> {
    const staked = s.vault.stakePool !== DEFAULT_ADDRESS ? [s.vault.lstAccount, s.vault.stakePool] : [];
    return [
      ...staked,
      s.address,
      s.vault.whirlpool,
      s.vault.tokenA,
      s.vault.tokenB,
      s.pool.vaultA,
      s.pool.vaultB,
      await findOracle(s.vault.whirlpool),
      s.vault.allowedPrograms[0],
      TOKEN_PROGRAM_ID,
      SYSTEM_PROGRAM_ID,
      RENT_SYSVAR,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    ];
  }

  /**
   * The lookup table the agent made for this vault: the one this process made or found, else the agent's table on
   * chain that lists the vault. It may lack accounts the vault gained since (a stake pool set later). A failed search
   * throws: "no table" is never guessed, so an RPC error does not make a second one.
   */
  async #findTable(s: Snapshot): Promise<{ table: Address; addresses: Address[] } | null> {
    const cached = this.#tables.get(s.address);
    if (cached) return cached;
    const agent = await this.agent();
    const tables = (await this.#rpc
      .getProgramAccounts(ADDRESS_LOOKUP_TABLE_PROGRAM_ID, {
        commitment: COMMITMENT,
        encoding: "base64",
        filters: [memcmp(LOOKUP_TABLE_AUTHORITY_OFFSET, agent.address)],
      })
      .send()) as unknown as readonly { pubkey: Address; account: { data: readonly [string, string] } }[];
    for (const t of tables) {
      const decoded = decodeLookupTable(new Uint8Array(getBase64Encoder().encode(t.account.data[0])));
      if (decoded.addresses.includes(s.address)) {
        const found = { table: t.pubkey as Address, addresses: decoded.addresses };
        this.#tables.set(s.address, found);
        return found;
      }
    }
    return null;
  }

  /**
   * The vault's lookup table holding every account its moves use: the agent's table extended with what it lacks, or a
   * new one (the agent pays 0.0016 SOL of rent on devnet, returned when closed). One at a time per vault, so two
   * moves prepared together do not make two tables.
   */
  async #ensureTable(s: Snapshot): Promise<{ table: Address; addresses: Address[] }> {
    const running = this.#tableWork.get(s.address);
    if (running) {
      await running.catch(() => undefined);
      return this.#ensureTable(s);
    }
    const work = (async () => {
      const wanted = await this.#tableAddresses(s);
      const found = await this.#findTable(s);
      const missing = wanted.filter((a) => !found?.addresses.includes(a));
      if (found && missing.length === 0) return found;
      const agent = await this.agent();
      let table: Address;
      if (found) {
        table = found.table;
        await this.#signAndSend(agent, [extendLookupTable(table, agent, missing)]);
      } else {
        const slot = await this.#rpc.getSlot({ commitment: "finalized" }).send();
        const [made, bump] = await findLookupTable(agent.address, slot);
        table = made;
        await this.#signAndSend(agent, [
          createLookupTable(table, agent, slot, bump),
          extendLookupTable(table, agent, missing),
        ]);
      }
      // A table is usable from the slot after its last extension.
      const extendedAt = await this.#rpc.getSlot({ commitment: COMMITMENT }).send();
      const deadline = Date.now() + 20_000;
      while ((await this.#rpc.getSlot({ commitment: COMMITMENT }).send()) <= extendedAt) {
        if (Date.now() > deadline) throw new Error("the lookup table did not become usable");
        await sleep(400);
      }
      const ready = { table, addresses: [...(found?.addresses ?? []), ...missing] };
      this.#tables.set(s.address, ready);
      return ready;
    })();
    this.#tableWork.set(s.address, work);
    try {
      return await work;
    } finally {
      this.#tableWork.delete(s.address);
    }
  }

  async #signAndSend(payer: KeyPairSigner, instructions: Instruction[]): Promise<Signature> {
    const { value: blockhash } = await this.#rpc.getLatestBlockhash({ commitment: COMMITMENT }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(payer.address, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const transaction = await signTransactionMessageWithSigners(message);
    assertIsFullySignedTransaction(transaction);
    return this.#submit(transaction);
  }

  // ---------------------------------------------------------------------------------------------------- simulate, send

  async simulate(tx: PreparedTx): Promise<SimulationResult> {
    const { value } = await this.#rpc
      .simulateTransaction(tx.base64 as Base64EncodedWireTransaction, {
        encoding: "base64",
        commitment: COMMITMENT,
        replaceRecentBlockhash: true,
        sigVerify: false,
      })
      .send();
    const logs = [...(value.logs ?? [])];
    if (!value.err) return { ok: true, units: value.unitsConsumed === undefined ? null : Number(value.unitsConsumed) };
    const programError = errorFromLogs(logs);
    this.#reopened(tx, fellShort(logs) ? "missed" : "refused");
    return {
      ok: false,
      programError,
      message: programError ? `familiar_vault · ${programError}` : stringify(value.err),
      logs,
    };
  }

  /**
   * Signs the agent's own transaction with the agent key and sends it, waiting for `confirmed`. Refuses anything
   * else (`checkAgentTransaction`), and a vault this agent key does not run.
   */
  async send(tx: PreparedTx): Promise<{ signature: string }> {
    if (tx.signer !== "agent") throw new Error("the agent only sends its own transactions");
    const agent = await this.agent();
    const vault = address(tx.vault);
    const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(tx.base64));
    const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    const tables = "addressTableLookups" in message ? (message.addressTableLookups ?? []) : [];
    const tableData = await this.#accounts(tables.map((t) => t.lookupTableAddress));
    const lookups: Record<string, readonly Address[]> = {};
    tables.forEach((t, i) => {
      const data = tableData[i];
      if (data) lookups[t.lookupTableAddress] = decodeLookupTable(data).addresses;
    });
    checkAgentTransaction(transaction, { agent: agent.address, vault, maxMicroLamports: this.#priority, lookups });
    const [vaultData] = await this.#accounts([vault]);
    if (!vaultData || decodeVault(vaultData).agent !== agent.address) {
      throw new Error(`the agent signs only for the vaults it runs, not ${vault}`);
    }
    const signed = await partiallySignTransaction([agent.keyPair], transaction);
    assertIsFullySignedTransaction(signed);
    try {
      const signature = await this.#submit(signed);
      this.#reopened(tx, "landed");
      return { signature };
    } catch (error) {
      this.#reopened(tx, shortOfTokens(error) ? "missed" : "refused");
      throw error;
    }
  }

  /** A landed transaction's logs, or null when the node does not give them. */
  async #logs(signature: Signature): Promise<readonly string[] | null> {
    try {
      const landed = await this.#rpc
        .getTransaction(signature, { commitment: COMMITMENT, maxSupportedTransactionVersion: 0, encoding: "json" })
        .send();
      return landed?.meta?.logMessages ?? null;
    } catch {
      return null;
    }
  }

  async #submit(transaction: Transaction): Promise<Signature> {
    const signature = getSignatureFromTransaction(transaction as Parameters<typeof getSignatureFromTransaction>[0]);
    await this.#rpc
      .sendTransaction(getBase64EncodedWireTransaction(transaction), {
        encoding: "base64",
        preflightCommitment: COMMITMENT,
      })
      .send();
    const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    const blockhash = message.lifetimeToken;
    const deadline = Date.now() + this.#confirmTimeoutMs;
    for (;;) {
      const { value } = await this.#rpc.getSignatureStatuses([signature]).send();
      const status = value[0];
      if (status?.err) {
        throw new TransactionFailed(
          `transaction ${signature} failed: ${stringify(status.err)}`,
          await this.#logs(signature),
        );
      }
      if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) {
        return signature;
      }
      if (Date.now() > deadline) throw new Error(`transaction ${signature} not confirmed in time`);
      const { value: valid } = await this.#rpc
        .isBlockhashValid(blockhash as Parameters<Rpc<SolanaRpcApi>["isBlockhashValid"]>[0], {
          commitment: COMMITMENT,
        })
        .send();
      if (!valid) {
        const { value: last } = await this.#rpc.getSignatureStatuses([signature]).send();
        const final = last[0];
        if (
          final &&
          !final.err &&
          (final.confirmationStatus === "confirmed" || final.confirmationStatus === "finalized")
        ) {
          return signature;
        }
        throw new Error(`transaction ${signature} expired before it landed`);
      }
      await sleep(500);
    }
  }

  // ---------------------------------------------------------------------------------------------------- owner tx

  /** A confirmed transaction's block time (ISO), or null when it is not found or its block has no time. */
  async blockTime(signature: string): Promise<string | null> {
    const tx = await this.#rpc
      .getTransaction(signature as Signature, {
        commitment: COMMITMENT,
        encoding: "json",
        maxSupportedTransactionVersion: 0,
      })
      .send();
    if (!tx || tx.blockTime === null) return null;
    return new Date(Number(tx.blockTime) * 1000).toISOString();
  }

  /**
   * Checks an owner's transaction for a signature request. It must be confirmed and carry a vault instruction of the
   * asked kind on this vault, signed by `owner` as its authority, and match what was asked:
   *   set_tier    the same job and tier
   *   swap        a rebalance swap (not a move's LP swap) on the same side; USDC in exactly as asked, or SOL in
   *               within half to double the asked USD at today's pool price (a rebuilt transaction prices it again)
   *   stake       exactly the asked lamports
   *   unstake     pool tokens worth half to double the asked SOL at the stake pool's ratio
   *   move_range  a new position at the asked ticks with liquidity, not closed again in the same transaction, and
   *               with `swap: false` no vault swap in that transaction (with no position it opens from idle tokens)
   *   close_range the vault's position closed, with no new position opened after it in that transaction
   * With `after` (the request's time) a transaction from more than a minute before it is a mismatch, so an old
   * transaction cannot answer a new request.
   */
  async confirmOwnerTx(
    signature: string,
    expected: { vault: string; owner: string; action: ProgramAction; after?: string },
  ): Promise<OwnerTxStatus> {
    const after = expected.after === undefined ? null : Date.parse(expected.after);
    if (after !== null && !Number.isFinite(after)) throw new RangeError(`after is not a time: ${expected.after}`);
    const tx = await this.#rpc
      .getTransaction(signature as Signature, {
        commitment: COMMITMENT,
        encoding: "json",
        maxSupportedTransactionVersion: 0,
      })
      .send();
    if (!tx) return "not-found";
    if (!tx.meta || tx.meta.err) return "failed";
    if (after !== null && (tx.blockTime === null || Number(tx.blockTime) * 1000 < after - CLOCK_SLACK_MS)) {
      return "mismatch";
    }
    const message = tx.transaction.message;
    const keys: string[] = [
      ...message.accountKeys,
      ...(tx.meta.loadedAddresses?.writable ?? []),
      ...(tx.meta.loadedAddresses?.readonly ?? []),
    ];
    const signers = message.header.numRequiredSignatures;
    const action = expected.action;
    const wantedName = OWNER_INSTRUCTION[action.kind];
    const s =
      action.kind === "set_tier" || action.kind === "stake" || action.kind === "close_range"
        ? null
        : await this.#snapshot(address(expected.vault));
    const ticks =
      s && action.kind === "move_range"
        ? rangeTicks({ ...s, solIsA: s.baseIsA }, action.lower, action.upper, "owner")
        : null;
    const within = (actual: bigint, asked: number) =>
      asked > 0 && Number(actual) >= asked / 2 && Number(actual) <= asked * 2;

    const { instructions, inner } = landedInstructions(keys, message.instructions, tx.meta.innerInstructions);
    // A vault instruction on this vault, at the top level or called from another program.
    const onVault = (ix: LandedInstruction, name: VaultInstructionName) =>
      ix.program === PROGRAM_ID &&
      instructionNameOf(ix.data) === name &&
      keys[ix.accounts[accountIndex(name, "vault")] ?? -1] === expected.vault;
    for (const [at, ix] of instructions.entries()) {
      if (ix.program !== PROGRAM_ID) continue;
      const data = ix.data;
      if (instructionNameOf(data) !== wantedName) continue;
      const authorityIndex = ix.accounts[accountIndex(wantedName, "authority")];
      if (authorityIndex === undefined || authorityIndex >= signers) continue;
      if (keys[authorityIndex] !== expected.owner) continue;
      if (keys[ix.accounts[accountIndex(wantedName, "vault")] ?? -1] !== expected.vault) continue;
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (action.kind === "set_tier") {
        if (data[8] !== JOBS.indexOf(action.job) || data[9] !== action.tier) continue;
      } else if (action.kind === "stake") {
        if (view.getBigUint64(8, true) !== BigInt(Math.floor(action.sol * 1e9))) continue;
      } else if (s && action.kind === "unstake") {
        const ratio = s.stakePool ? stakePoolRatio(s.stakePool) : 1;
        if (!within(view.getBigUint64(8, true), (action.sol * 1e9) / ratio)) continue;
      } else if (s && action.kind === "swap") {
        const sellSol = action.side === "sell_sol";
        if (data[40] !== (sellSol === s.baseIsA ? 1 : 0) || data[41] !== JOBS.indexOf("rebalance")) continue;
        const amount = view.getBigUint64(8, true);
        const { base: decSol, usd: decUsdc } = decimalsOf(s);
        if (
          sellSol
            ? !within(amount, (action.amountUsd / usdPerSol(s)) * 10 ** decSol)
            : amount !== BigInt(Math.floor(action.amountUsd * 10 ** decUsdc))
        ) {
          continue;
        }
      } else if (action.kind === "close_range") {
        // Out of the pool, not a move: no new position on this vault after the close.
        const later = [...instructions.slice(at + 1), ...inner.filter((ix) => ix.parent > at)];
        if (later.some((ix) => onVault(ix, "open_position"))) continue;
      } else if (ticks && action.kind === "move_range") {
        if (view.getInt32(8, true) !== ticks.tickLower || view.getInt32(12, true) !== ticks.tickUpper) continue;
        const liquidity = view.getBigUint64(16, true) | (view.getBigUint64(24, true) << 64n);
        if (liquidity === 0n) continue;
        const later = [...instructions.slice(at + 1), ...inner.filter((ix) => ix.parent > at)];
        if (later.some((ix) => onVault(ix, "close_position"))) continue;
        const swapped = [...instructions, ...inner].some((ix) => onVault(ix, "swap"));
        if (action.swap === false && swapped) continue;
      } else {
        continue;
      }
      return "confirmed";
    }
    return "mismatch";
  }
}

export interface LandedInstruction {
  program: string | undefined;
  accounts: readonly number[];
  data: Uint8Array;
  /** For an instruction another program called: the top-level instruction it ran under. */
  parent: number;
}

/**
 * A landed transaction's instructions (RPC "json" encoding) with their program ids resolved against `keys`: the
 * top-level ones in order, and the ones called from them (the RPC's inner instructions), each under its parent.
 */
export function landedInstructions(
  keys: readonly string[],
  top: readonly { programIdIndex: number; accounts: readonly number[]; data: string }[],
  innerGroups:
    | readonly {
        index: number;
        instructions: readonly { programIdIndex: number; accounts: readonly number[]; data: string }[];
      }[]
    | null
    | undefined,
): { instructions: LandedInstruction[]; inner: LandedInstruction[] } {
  const read = (ix: { programIdIndex: number; accounts: readonly number[]; data: string }, parent: number) => ({
    program: keys[ix.programIdIndex],
    accounts: ix.accounts,
    data: new Uint8Array(base58.encode(ix.data)),
    parent,
  });
  return {
    instructions: top.map((ix, at) => read(ix, at)),
    inner: (innerGroups ?? []).flatMap((group) => group.instructions.map((ix) => read(ix, group.index))),
  };
}

const OWNER_INSTRUCTION: Record<ProgramAction["kind"], VaultInstructionName> = {
  move_range: "open_position",
  close_range: "close_position",
  swap: "swap",
  stake: "stake",
  unstake: "unstake",
  set_tier: "set_tier",
};

/** sha256("global:initialize_tick_array")[0..8]: the one Orca instruction an agent transaction may carry. */
const INITIALIZE_TICK_ARRAY = [11, 188, 193, 214, 141, 91, 149, 184];

export interface AgentTransactionScope {
  agent: Address;
  /** The vault the transaction was prepared for. */
  vault: Address;
  /** The highest priority fee the agent pays, micro-lamports per compute unit. */
  maxMicroLamports: bigint;
  /** The lookup tables the transaction names, as read from the chain: table address -> its addresses. */
  lookups?: Record<string, readonly Address[]>;
}

/**
 * Throws unless the transaction is one of the agent's own actions on `vault`: paid by the agent; vault instructions
 * only of the agent's kinds (a move's close, swap and open; a swap; stake; unstake; set_tier), each with the agent as
 * its authority and on that vault; a compute unit limit no higher than any action asks for and a priority fee up to
 * the allowed one; and at most two Orca tick array creations, paid by the agent, for the pool the transaction opens
 * a position in. Accounts behind lookup tables are resolved through `lookups`. So a tampered transaction cannot spend
 * the agent's SOL, or its authority, on anything else.
 */
export function checkAgentTransaction(transaction: Transaction, scope: AgentTransactionScope): void {
  const { agent, vault, maxMicroLamports, lookups = {} } = scope;
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if (!("instructions" in message)) throw new Error("the agent signs only legacy and v0 transactions");
  if (message.staticAccounts[0] !== agent) throw new Error("the agent signs only transactions it pays for");
  // A v0 message's accounts: the static ones, then every table's writable picks, then every table's read-only picks.
  const keys: Address[] = [...message.staticAccounts];
  const tables = "addressTableLookups" in message ? (message.addressTableLookups ?? []) : [];
  for (const kind of ["writableIndexes", "readonlyIndexes"] as const) {
    for (const t of tables) {
      const listed = lookups[t.lookupTableAddress];
      if (!listed) throw new Error(`lookup table ${t.lookupTableAddress} was not read`);
      for (const index of t[kind]) {
        const picked = listed[index];
        if (picked === undefined) throw new Error(`lookup table ${t.lookupTableAddress} has no entry ${index}`);
        keys.push(picked);
      }
    }
  }
  const account = (ix: (typeof message.instructions)[number], position: number) => {
    const index = ix.accountIndices?.[position];
    return index === undefined ? undefined : keys[index];
  };

  let vaultInstructions = 0;
  let openedIn: Address | undefined;
  const tickArrayPools: (Address | undefined)[] = [];
  for (const ix of message.instructions) {
    const program = keys[ix.programAddressIndex];
    const data = new Uint8Array(ix.data ?? []);
    if (program === PROGRAM_ID) {
      const name = instructionNameOf(data) as VaultInstructionName | null;
      if (!name || !AGENT_INSTRUCTIONS.includes(name)) {
        throw new Error(`the agent does not sign the vault's ${name ?? "unknown"} instruction`);
      }
      if (account(ix, accountIndex(name, "authority")) !== agent) {
        throw new Error(`the agent signs ${name} only as its authority`);
      }
      if (account(ix, accountIndex(name, "vault")) !== vault) throw new Error(`${name} is not for vault ${vault}`);
      if (name === "open_position") openedIn = account(ix, accountIndex(name, "whirlpool"));
      vaultInstructions++;
      continue;
    }
    if (program === COMPUTE_BUDGET_PROGRAM_ID) {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (data[0] === 2 && data.length === 5) {
        const units = view.getUint32(1, true);
        if (units <= MAX_UNITS) continue;
        throw new Error(`compute unit limit ${units} is over the ${MAX_UNITS} the agent's actions ask for`);
      }
      if (data[0] === 3 && data.length === 9) {
        const price = view.getBigUint64(1, true);
        if (price <= maxMicroLamports) continue;
        throw new Error(`priority fee ${price} µlamports/CU is over the ${maxMicroLamports} allowed`);
      }
      throw new Error("the agent signs only a compute unit limit and price from the compute budget program");
    }
    if (
      program === WHIRLPOOL_PROGRAM_ID &&
      data.length === 12 &&
      INITIALIZE_TICK_ARRAY.every((b, i) => data[i] === b)
    ) {
      if (account(ix, 1) !== agent) throw new Error("the agent creates tick arrays only as their funder");
      tickArrayPools.push(account(ix, 0));
      if (tickArrayPools.length > MAX_TICK_ARRAY_INITS) throw new Error("too many tick arrays to create");
      continue;
    }
    throw new Error(`the agent does not sign an instruction for ${program}`);
  }
  if (vaultInstructions === 0) throw new Error("the agent signs only transactions that act on its vault");
  if (tickArrayPools.some((pool) => pool === undefined || pool !== openedIn)) {
    throw new Error("the agent creates tick arrays only for the pool its new range opens in");
  }
}

/**
 * A range in USDC per SOL as ticks (per base token: `solIsA` says the base token, SOL or the pair's non-USD token, is
 * token A). The owner's is the price range widened out to tick spacings. The agent keeps the
 * vault's width around the asked range's centre; a width more than one spacing off is passed as asked, so the
 * program answers WidthNeedsOwner (as it does for an agent's first range). A bound within a millionth of a tick of a
 * whole tick counts as that tick, so the price of an aligned tick comes back as that tick, not one spacing wider.
 */
export function rangeTicks(
  s: {
    vault: Pick<VaultAccount, "decimalsA" | "decimalsB" | "hasRange" | "tickLower" | "tickUpper">;
    pool: Pick<WhirlpoolAccount, "tickSpacing">;
    solIsA: boolean;
  },
  lower: number,
  upper: number,
  signer: "agent" | "owner",
): { tickLower: number; tickUpper: number } {
  if (!(lower > 0 && upper > lower) || !Number.isFinite(upper)) throw new RangeError("range must be 0 < lower < upper");
  const { vault, pool } = s;
  const spacing = pool.tickSpacing;
  const scale = 10 ** (vault.decimalsB - vault.decimalsA);
  // Raw token B per token A, the pool's orientation. With SOL as token B, the USDC-per-SOL bounds swap places.
  const [rawLow, rawHigh] = s.solIsA ? [lower * scale, upper * scale] : [scale / upper, scale / lower];
  const low = fractionalTick(rawLow);
  const high = fractionalTick(rawHigh);
  const minTick = Math.ceil(MIN_TICK / spacing) * spacing;
  const maxTick = Math.floor(MAX_TICK / spacing) * spacing;
  const clamp = (t: number) => Math.min(maxTick, Math.max(minTick, t));
  if (signer === "agent" && vault.hasRange) {
    const width = vault.tickUpper - vault.tickLower;
    const asked = Math.round(high / spacing) * spacing - Math.round(low / spacing) * spacing;
    if (Math.abs(asked - width) <= spacing) {
      const tickLower = clamp(Math.round(((low + high) / 2 - width / 2) / spacing) * spacing);
      return {
        tickLower: Math.min(tickLower, maxTick - width),
        tickUpper: Math.min(tickLower, maxTick - width) + width,
      };
    }
  }
  let tickLower = clamp(Math.floor(low / spacing) * spacing);
  let tickUpper = clamp(Math.ceil(high / spacing) * spacing);
  if (tickUpper <= tickLower) {
    if (tickLower + spacing <= maxTick) tickUpper = tickLower + spacing;
    else [tickLower, tickUpper] = [maxTick - spacing, maxTick];
  }
  return { tickLower, tickUpper };
}

/** The tick of a raw price as a fraction, snapped to the whole tick within TICK_SNAP (float round trips). */
function fractionalTick(rawPrice: number): number {
  const tick = Math.log(rawPrice) / Math.log(1.0001);
  const whole = Math.round(tick);
  return Math.abs(tick - whole) < TICK_SNAP ? whole : tick;
}

const TICK_SNAP = 1e-6;

function asTier(value: number): Tier {
  if (value === 0 || value === 1 || value === 2 || value === 3) return value;
  throw new Error(`tier out of range: ${value}`);
}

/**
 * Which token of a pool is the base: SOL when the pool has it (the other token is then the USD one), otherwise the
 * token that is not one of `usdMints`. A pair with neither SOL nor exactly one USD token has no base.
 */
export function pairSides(
  mintA: string,
  mintB: string,
  usdMints: readonly string[],
): { baseIsA: boolean; baseIsSol: boolean } {
  if (mintA === NATIVE_MINT) return { baseIsA: true, baseIsSol: true };
  if (mintB === NATIVE_MINT) return { baseIsA: false, baseIsSol: true };
  const usdA = usdMints.includes(mintA);
  const usdB = usdMints.includes(mintB);
  if (usdB && !usdA) return { baseIsA: true, baseIsSol: false };
  if (usdA && !usdB) return { baseIsA: false, baseIsSol: false };
  throw new Error(`the pool ${mintA}/${mintB} has neither SOL nor one USD token`);
}

/** The base and USD tokens' decimals, from the vault (its mints). */
function decimalsOf(s: Snapshot): { base: number; usd: number } {
  const { decimalsA, decimalsB } = s.vault;
  return s.baseIsA ? { base: decimalsA, usd: decimalsB } : { base: decimalsB, usd: decimalsA };
}

/** A mint shortened for a default vault name: "JUPy…DvCN". */
const shortMint = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;

/** The pool price in USD per base token (USDC per SOL for a SOL vault). */
function usdPerSol(s: Snapshot): number {
  const priceAB = priceFromSqrtPriceX64(s.pool.sqrtPrice, s.vault.decimalsA, s.vault.decimalsB);
  return s.baseIsA ? priceAB : 1 / priceAB;
}

function stringify(value: unknown): string {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type { TransactionSigner };
