/**
 * Client side of the familiar_vault Anchor program, for sol/agent and the tests:
 * the IDL and its TypeScript type, addresses and seeds, the tier tables, a decoder for the Vault account,
 * the reference price in the program's unit, and the program's error names.
 *
 * `idl/` is copied from `target/` by `pnpm -C sol/program idl` (anchor build); do not edit it by hand.
 */
import {
  type Address,
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type ProgramDerivedAddress,
} from "@solana/kit";
import idlJson from "./idl/familiar_vault.json" with { type: "json" };
import type { FamiliarVault } from "./idl/familiar_vault.ts";
import { FamiliarVaultErrorCode, type FamiliarVaultErrorName } from "./idl/familiar_vault_errors.ts";

/**
 * `idl` is the IDL as the chain names things (`OverTierLimit`, `Vault`, `open_position`). `FamiliarVault` is Anchor's
 * TypeScript type for `new Program<FamiliarVault>(idl)`, which uses camelCase names (`openPosition`).
 */
export type { FamiliarVault };
export const idl = idlJson;

export const PROGRAM_ID: Address = address(idl.address);
export const WHIRLPOOL_PROGRAM_ID: Address = address("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
export const STAKE_POOL_PROGRAM_ID: Address = address("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");
export const MEMO_PROGRAM_ID: Address = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const NATIVE_MINT: Address = address("So11111111111111111111111111111111111111112");

export const SEEDS = { vault: "vault", sol: "sol", stage: "stage" } as const;

// ------------------------------------------------------------------------------------------------------ jobs

/** The program's jobs in its own order. In instruction arguments a job is `{ lp: {} }`, `{ rebalance: {} }`, ... */
export const JOBS = ["lp", "rebalance", "hedge", "lst"] as const;
export type Job = (typeof JOBS)[number];
export type Tier = 0 | 1 | 2 | 3;

/** Anchor's encoding of a job argument: `{ lp: {} }`. */
export function jobArg(job: Job): Partial<Record<Job, Record<string, never>>> {
  return { [job]: {} };
}

/** Share of the vault's value a job may use alone, by tier 0..3, in basis points (constants.rs). */
export const SHARE_BPS: Record<Job, readonly [number, number, number, number]> = {
  lp: [0, 1_000, 2_500, 5_000],
  rebalance: [0, 1_000, 2_500, 5_000],
  /** Paper only: recorded, not enforced (the program sends no hedge order). */
  hedge: [0, 2_500, 5_000, 7_500],
  lst: [0, 500, 1_000, 2_000],
};

/** How far the agent may shift the LP range per move, in widths, by LP tier 0..3. */
export const LP_SHIFT_MULTIPLE = [0, 1, 2, 4] as const;

/** Cooldowns the app proposes at tiers 1, 2 and 3 (30 / 15 / 5 minutes), in seconds. */
export const DEFAULT_COOLDOWNS: readonly [number, number, number] = [1_800, 900, 300];
export const DEFAULT_MAX_REFERENCE_AGE_SECS = 120;
export const DEFAULT_MAX_REFERENCE_DEVIATION_BPS = 200;

// ------------------------------------------------------------------------------------------------------ addresses

const addressEncoder = getAddressEncoder();
const addressDecoder = getAddressDecoder();
const text = new TextEncoder();

export async function findVaultPda(owner: Address, whirlpool: Address): Promise<ProgramDerivedAddress> {
  return getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: [text.encode(SEEDS.vault), addressEncoder.encode(owner), addressEncoder.encode(whirlpool)],
  });
}

/** The vault's SOL account: native lamports pass through it on the way into and out of the stake pool. */
export async function findSolVaultPda(vault: Address): Promise<ProgramDerivedAddress> {
  return getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: [text.encode(SEEDS.sol), addressEncoder.encode(vault)],
  });
}

/** The temporary wSOL account `stake` creates and closes. */
export async function findStagePda(vault: Address): Promise<ProgramDerivedAddress> {
  return getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: [text.encode(SEEDS.stage), addressEncoder.encode(vault)],
  });
}

// ------------------------------------------------------------------------------------------------------ vault account

export interface JobState {
  tier: number;
  cap: number;
  /** Cooldown seconds at tiers 1, 2 and 3. */
  cooldowns: [number, number, number];
  /** Unix seconds of the job's last action, 0 for none. */
  lastActionAt: bigint;
}

export interface VaultAccount {
  owner: Address;
  agent: Address;
  whirlpool: Address;
  mintA: Address;
  mintB: Address;
  decimalsA: number;
  decimalsB: number;
  tokenA: Address;
  tokenB: Address;
  allowedPrograms: [Address, Address];
  /** The default address (all ones in base58: 1111...) when unset. */
  stakePool: Address;
  lstMint: Address;
  lstAccount: Address;
  jobs: Record<Job, JobState>;
  maxReferenceAgeSecs: number;
  maxReferenceDeviationBps: number;
  paused: boolean;
  position: Address;
  positionMint: Address;
  positionFunder: Address;
  hasRange: boolean;
  tickLower: number;
  tickUpper: number;
  lpSwapUsed: boolean;
  bump: number;
  solBump: number;
  /** Value (token B raw units) the agent's last close took out; its next open may put that back plus its LP share. */
  moveBudget: bigint;
}

export const DEFAULT_ADDRESS: Address = address("11111111111111111111111111111111");

const VAULT_DISCRIMINATOR = Uint8Array.from(idl.accounts.find((a) => a.name === "Vault")?.discriminator ?? []);

/** Decodes a Vault account's data (Borsh, after Anchor's 8-byte discriminator). */
export function decodeVault(data: Uint8Array): VaultAccount {
  if (data.length < 8 || !VAULT_DISCRIMINATOR.every((b, i) => data[i] === b)) {
    throw new Error("not a familiar_vault Vault account");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 8;
  const key = (): Address => {
    const value = addressDecoder.decode(data.subarray(at, at + 32));
    at += 32;
    return value;
  };
  const u8 = () => view.getUint8(at++);
  const bool = () => u8() !== 0;
  const u16 = () => {
    const value = view.getUint16(at, true);
    at += 2;
    return value;
  };
  const u32 = () => {
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const i32 = () => {
    const value = view.getInt32(at, true);
    at += 4;
    return value;
  };
  const u128 = () => {
    const value = view.getBigUint64(at, true) + (view.getBigUint64(at + 8, true) << 64n);
    at += 16;
    return value;
  };
  const i64 = () => {
    const value = view.getBigInt64(at, true);
    at += 8;
    return value;
  };

  const owner = key();
  const agent = key();
  const whirlpool = key();
  const mintA = key();
  const mintB = key();
  const decimalsA = u8();
  const decimalsB = u8();
  const tokenA = key();
  const tokenB = key();
  const allowedPrograms: [Address, Address] = [key(), key()];
  const stakePool = key();
  const lstMint = key();
  const lstAccount = key();
  const jobList: JobState[] = [];
  for (let i = 0; i < JOBS.length; i++) {
    const tier = u8();
    const cap = u8();
    const cooldowns: [number, number, number] = [u32(), u32(), u32()];
    jobList.push({ tier, cap, cooldowns, lastActionAt: i64() });
  }
  const [lp, rebalance, hedge, lst] = jobList as [JobState, JobState, JobState, JobState];
  return {
    owner,
    agent,
    whirlpool,
    mintA,
    mintB,
    decimalsA,
    decimalsB,
    tokenA,
    tokenB,
    allowedPrograms,
    stakePool,
    lstMint,
    lstAccount,
    jobs: { lp, rebalance, hedge, lst },
    maxReferenceAgeSecs: u32(),
    maxReferenceDeviationBps: u16(),
    paused: bool(),
    position: key(),
    positionMint: key(),
    positionFunder: key(),
    hasRange: bool(),
    tickLower: i32(),
    tickUpper: i32(),
    lpSwapUsed: bool(),
    bump: u8(),
    solBump: u8(),
    moveBudget: u128(),
  };
}

// ------------------------------------------------------------------------------------------------------ reference price

const Q64 = 1n << 64n;

function isqrt(value: bigint): bigint {
  if (value < 0n) throw new RangeError("square root of a negative number");
  if (value < 2n) return value;
  let x = BigInt(Math.floor(Math.sqrt(Number(value))));
  // Newton steps from the float estimate, then settle on the floor.
  for (;;) {
    const next = (x + value / x) >> 1n;
    if (next === x || next === x + 1n || next + 1n === x) {
      x = next;
      break;
    }
    x = next;
  }
  while (x * x > value) x -= 1n;
  while ((x + 1n) * (x + 1n) <= value) x += 1n;
  return x;
}

/**
 * The program's reference unit: the square root of token B per token A in raw units, Q64.64, like Orca's
 * `Whirlpool.sqrt_price`. `price` is token A in token B in whole tokens (USDC per SOL when A is SOL and B is USDC;
 * when the pool orders them the other way, pass 1 / price).
 */
export function referenceSqrtPriceX64(price: number, decimalsA: number, decimalsB: number): bigint {
  if (!(price > 0) || !Number.isFinite(price)) throw new RangeError("reference price must be positive");
  const scale = 10n ** 12n;
  const scaled = BigInt(Math.round(price * 1e12));
  // raw price = price * 10^decimalsB / 10^decimalsA; in Q128 so the square root lands in Q64.
  const numerator = scaled * 10n ** BigInt(decimalsB) * (Q64 * Q64);
  const denominator = scale * 10n ** BigInt(decimalsA);
  return isqrt(numerator / denominator);
}

/** The inverse, for showing a pool's sqrt price as a price (token A in token B, whole tokens). */
export function priceFromSqrtPriceX64(sqrtPriceX64: bigint, decimalsA: number, decimalsB: number): number {
  const sqrt = Number(sqrtPriceX64) / 2 ** 64;
  return sqrt * sqrt * 10 ** (decimalsA - decimalsB);
}

/** The `reference` argument of every agent instruction: CoinGecko's price and the time CoinGecko last updated it. */
export interface Reference {
  sqrtPriceX64: bigint;
  /** Unix seconds. */
  observedAt: bigint;
}

export function reference(price: number, observedAt: Date | string, decimalsA: number, decimalsB: number): Reference {
  const at = typeof observedAt === "string" ? new Date(observedAt) : observedAt;
  return {
    sqrtPriceX64: referenceSqrtPriceX64(price, decimalsA, decimalsB),
    observedAt: BigInt(Math.floor(at.getTime() / 1000)),
  };
}

// ------------------------------------------------------------------------------------------------------ errors

export type ProgramErrorName = FamiliarVaultErrorName;

/** The five names the app shows as they are ("familiar_vault · OverTierLimit"). */
export const NAMED_ERRORS = [
  "OverTierLimit",
  "CooldownActive",
  "ProgramNotAllowed",
  "StaleReference",
  "WidthNeedsOwner",
] as const satisfies readonly ProgramErrorName[];

export const ERROR_CODES: Readonly<Record<ProgramErrorName, number>> = FamiliarVaultErrorCode;

const NAMES_BY_CODE = new Map<number, ProgramErrorName>(
  (Object.entries(FamiliarVaultErrorCode) as [ProgramErrorName, number][]).map(([name, code]) => [code, name]),
);

export function errorName(code: number): ProgramErrorName | null {
  return NAMES_BY_CODE.get(code) ?? null;
}

/**
 * The vault program's error in a failed transaction's logs, or null when the failure came from elsewhere
 * (an inner Orca or Stake Pool error carries the same kind of custom code, so only our program's own failure counts).
 */
export function errorFromLogs(logs: readonly string[]): ProgramErrorName | null {
  for (const line of logs) {
    const failed = /^Program (\w+) failed: custom program error: 0x([0-9a-fA-F]+)$/.exec(line);
    if (!failed) continue;
    // The innermost failing program logs first.
    if (failed[1] !== PROGRAM_ID) return null;
    return errorName(Number.parseInt(failed[2] ?? "", 16));
  }
  return null;
}
