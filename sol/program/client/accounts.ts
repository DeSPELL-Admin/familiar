/**
 * The other programs' accounts the vault adapter reads: Orca Whirlpool (pool, position, tick arrays), the SPL Stake
 * Pool and SPL Token accounts, with their addresses. Layouts follow Orca's generated client
 * (@orca-so/whirlpools-client 7.0.0) and the SPL Stake Pool's `state.rs`; only the fields the adapter uses are read.
 */
import { type Address, address, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { STAKE_POOL_PROGRAM_ID, WHIRLPOOL_PROGRAM_ID } from "./index.ts";

export const TOKEN_PROGRAM_ID: Address = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM_ID: Address = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM_ID: Address = address("11111111111111111111111111111111");
export const COMPUTE_BUDGET_PROGRAM_ID: Address = address("ComputeBudget111111111111111111111111111111");
export const ADDRESS_LOOKUP_TABLE_PROGRAM_ID: Address = address("AddressLookupTab1e1111111111111111111111111");

const addressEncoder = getAddressEncoder();
const addressDecoder = getAddressDecoder();
const text = new TextEncoder();

function reader(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    key: (at: number): Address => addressDecoder.decode(data.subarray(at, at + 32)),
    u8: (at: number) => view.getUint8(at),
    u16: (at: number) => view.getUint16(at, true),
    i32: (at: number) => view.getInt32(at, true),
    u64: (at: number) => view.getBigUint64(at, true),
    u128: (at: number) => view.getBigUint64(at, true) + (view.getBigUint64(at + 8, true) << 64n),
  };
}

// ------------------------------------------------------------------------------------------------------ orca

/** Orca's tick bounds and the ticks in one tick array. */
export const MIN_TICK = -443_636;
export const MAX_TICK = 443_636;
export const TICKS_PER_ARRAY = 88;

export interface WhirlpoolAccount {
  tickSpacing: number;
  /** Hundredths of a basis point: 3000 is 0.30%. */
  feeRate: number;
  liquidity: bigint;
  sqrtPrice: bigint;
  tickCurrent: number;
  mintA: Address;
  vaultA: Address;
  feeGrowthGlobalA: bigint;
  mintB: Address;
  vaultB: Address;
  feeGrowthGlobalB: bigint;
}

/** Whirlpool: discriminator 8, config 32, bump 1, tick_spacing u16 at 41, fee_rate u16 at 45, ... */
export function decodeWhirlpool(data: Uint8Array): WhirlpoolAccount {
  if (data.length < 261) throw new Error("not an Orca Whirlpool account");
  const r = reader(data);
  return {
    tickSpacing: r.u16(41),
    feeRate: r.u16(45),
    liquidity: r.u128(49),
    sqrtPrice: r.u128(65),
    tickCurrent: r.i32(81),
    mintA: r.key(101),
    vaultA: r.key(133),
    feeGrowthGlobalA: r.u128(165),
    mintB: r.key(181),
    vaultB: r.key(213),
    feeGrowthGlobalB: r.u128(245),
  };
}

export interface PositionAccount {
  whirlpool: Address;
  positionMint: Address;
  liquidity: bigint;
  tickLower: number;
  tickUpper: number;
  feeGrowthCheckpointA: bigint;
  feeOwedA: bigint;
  feeGrowthCheckpointB: bigint;
  feeOwedB: bigint;
}

export function decodePosition(data: Uint8Array): PositionAccount {
  if (data.length < 144) throw new Error("not an Orca Position account");
  const r = reader(data);
  return {
    whirlpool: r.key(8),
    positionMint: r.key(40),
    liquidity: r.u128(72),
    tickLower: r.i32(88),
    tickUpper: r.i32(92),
    feeGrowthCheckpointA: r.u128(96),
    feeOwedA: r.u64(112),
    feeGrowthCheckpointB: r.u128(120),
    feeOwedB: r.u64(136),
  };
}

/** The fee growth outside one tick. */
export interface TickFees {
  initialized: boolean;
  feeGrowthOutsideA: bigint;
  feeGrowthOutsideB: bigint;
}

const FIXED_TICK_ARRAY = Uint8Array.from([69, 97, 189, 190, 110, 7, 66, 187]);
const DYNAMIC_TICK_ARRAY = Uint8Array.from([17, 216, 246, 142, 225, 199, 218, 56]);
const startsWith = (data: Uint8Array, prefix: Uint8Array) => prefix.every((b, i) => data[i] === b);
/** Fixed tick: initialized 1, liquidity_net 16, liquidity_gross 16, fee_growth_outside_a 16, _b 16, rewards 48. */
const FIXED_TICK_SIZE = 113;
/** Dynamic tick data after its 1-byte tag: the same fields without `initialized`. */
const DYNAMIC_TICK_DATA_SIZE = 112;

export const UNINITIALIZED_TICK: TickFees = { initialized: false, feeGrowthOutsideA: 0n, feeGrowthOutsideB: 0n };

/** The fee growth outside each of a tick array's 88 ticks, from Orca's fixed or dynamic tick array. */
export function decodeTickArrayFees(data: Uint8Array): { start: number; ticks: TickFees[] } {
  const r = reader(data);
  const ticks: TickFees[] = [];
  if (startsWith(data, FIXED_TICK_ARRAY)) {
    // discriminator 8, start_tick_index 4, ticks 88 x 113, whirlpool 32
    for (let i = 0; i < TICKS_PER_ARRAY; i++) {
      const at = 12 + i * FIXED_TICK_SIZE;
      const initialized = r.u8(at) !== 0;
      ticks.push(
        initialized
          ? { initialized, feeGrowthOutsideA: r.u128(at + 33), feeGrowthOutsideB: r.u128(at + 49) }
          : UNINITIALIZED_TICK,
      );
    }
    return { start: r.i32(8), ticks };
  }
  if (startsWith(data, DYNAMIC_TICK_ARRAY)) {
    // discriminator 8, start_tick_index 4, whirlpool 32, tick_bitmap 16, then 88 ticks: tag 0 | tag 1 + 112 bytes
    let at = 60;
    for (let i = 0; i < TICKS_PER_ARRAY; i++) {
      const tag = r.u8(at);
      at += 1;
      if (tag === 1) {
        ticks.push({ initialized: true, feeGrowthOutsideA: r.u128(at + 32), feeGrowthOutsideB: r.u128(at + 48) });
        at += DYNAMIC_TICK_DATA_SIZE;
      } else {
        ticks.push(UNINITIALIZED_TICK);
      }
    }
    return { start: r.i32(8), ticks };
  }
  throw new Error("not an Orca tick array account");
}

export const tickArrayStart = (tick: number, tickSpacing: number) =>
  Math.floor(tick / (tickSpacing * TICKS_PER_ARRAY)) * tickSpacing * TICKS_PER_ARRAY;

export async function findTickArray(whirlpool: Address, start: number): Promise<Address> {
  const [found] = await getProgramDerivedAddress({
    programAddress: WHIRLPOOL_PROGRAM_ID,
    seeds: [text.encode("tick_array"), addressEncoder.encode(whirlpool), text.encode(String(start))],
  });
  return found;
}

export async function findPosition(mint: Address): Promise<Address> {
  const [found] = await getProgramDerivedAddress({
    programAddress: WHIRLPOOL_PROGRAM_ID,
    seeds: [text.encode("position"), addressEncoder.encode(mint)],
  });
  return found;
}

export async function findOracle(whirlpool: Address): Promise<Address> {
  const [found] = await getProgramDerivedAddress({
    programAddress: WHIRLPOOL_PROGRAM_ID,
    seeds: [text.encode("oracle"), addressEncoder.encode(whirlpool)],
  });
  return found;
}

/** The three tick arrays a swap walks through, starting with the one that holds the current tick. */
export async function swapTickArrays(
  whirlpool: Address,
  tickCurrent: number,
  tickSpacing: number,
  aToB: boolean,
): Promise<[Address, Address, Address]> {
  const span = tickSpacing * TICKS_PER_ARRAY;
  const start = tickArrayStart(tickCurrent, tickSpacing);
  const step = aToB ? -span : span;
  return [
    await findTickArray(whirlpool, start),
    await findTickArray(whirlpool, start + step),
    await findTickArray(whirlpool, start + 2 * step),
  ];
}

/**
 * Uncollected fees of a position: Orca's fee growth inside the range since its checkpoint, plus what it owes
 * (`next_fee_growths_inside`: an uninitialized lower tick counts all growth as below it, an upper one none above).
 */
export function positionFees(
  pool: WhirlpoolAccount,
  position: PositionAccount,
  lower: TickFees,
  upper: TickFees,
): { a: bigint; b: bigint } {
  const SIZE = 1n << 128n;
  const wrap = (v: bigint) => ((v % SIZE) + SIZE) % SIZE;
  const inside = (global: bigint, lowerOut: bigint, upperOut: bigint) => {
    const below = !lower.initialized
      ? global
      : pool.tickCurrent < position.tickLower
        ? wrap(global - lowerOut)
        : lowerOut;
    const above = !upper.initialized ? 0n : pool.tickCurrent < position.tickUpper ? upperOut : wrap(global - upperOut);
    return wrap(global - below - above);
  };
  const insideA = inside(pool.feeGrowthGlobalA, lower.feeGrowthOutsideA, upper.feeGrowthOutsideA);
  const insideB = inside(pool.feeGrowthGlobalB, lower.feeGrowthOutsideB, upper.feeGrowthOutsideB);
  const earned = (growth: bigint, checkpoint: bigint) => (wrap(growth - checkpoint) * position.liquidity) >> 64n;
  return {
    a: position.feeOwedA + earned(insideA, position.feeGrowthCheckpointA),
    b: position.feeOwedB + earned(insideB, position.feeGrowthCheckpointB),
  };
}

// ------------------------------------------------------------------------------------------------------ price math

const Q64 = 2 ** 64;

/** sqrt(1.0001^tick), as a float. */
export const sqrtAtTick = (tick: number) => Math.sqrt(1.0001 ** tick);
export const sqrtFromX64 = (sqrtPriceX64: bigint) => Number(sqrtPriceX64) / Q64;

/** The tick at or below a raw price (token B raw units per token A raw unit). */
export function tickAtRawPrice(rawPrice: number): number {
  if (!(rawPrice > 0) || !Number.isFinite(rawPrice)) throw new RangeError("price must be positive");
  return Math.floor(Math.log(rawPrice) / Math.log(1.0001));
}

/** Token amounts (raw, as floats) in a range for `liquidity` at sqrt price `sp` (all sqrt prices as floats). */
export function amountsForLiquidity(liquidity: number, sp: number, sl: number, su: number): { a: number; b: number } {
  if (sp <= sl) return { a: liquidity * (1 / sl - 1 / su), b: 0 };
  if (sp >= su) return { a: 0, b: liquidity * (su - sl) };
  return { a: liquidity * (1 / sp - 1 / su), b: liquidity * (sp - sl) };
}

/** The most liquidity `a` and `b` (raw) can fund in a range at sqrt price `sp`. */
export function liquidityForAmounts(a: number, b: number, sp: number, sl: number, su: number): number {
  if (sp <= sl) return a / (1 / sl - 1 / su);
  if (sp >= su) return b / (su - sl);
  return Math.min(a / (1 / sp - 1 / su), b / (sp - sl));
}

// ------------------------------------------------------------------------------------------------------ stake pool

export interface StakePoolAccount {
  reserveStake: Address;
  poolMint: Address;
  managerFeeAccount: Address;
  totalLamports: bigint;
  poolTokenSupply: bigint;
}

/**
 * account_type 1, manager 32, staker 32, stake_deposit_authority 32, stake_withdraw_bump_seed 1, validator_list 32,
 * reserve_stake 32 at 130, pool_mint 32 at 162, manager_fee_account 32 at 194, token_program_id 32,
 * total_lamports u64 at 258, pool_token_supply u64 at 266 (the program reads the same offsets).
 */
export function decodeStakePool(data: Uint8Array): StakePoolAccount {
  if (data.length < 282 || data[0] !== 1) throw new Error("not an SPL stake pool account");
  const r = reader(data);
  return {
    reserveStake: r.key(130),
    poolMint: r.key(162),
    managerFeeAccount: r.key(194),
    totalLamports: r.u64(258),
    poolTokenSupply: r.u64(266),
  };
}

/** SOL per pool token, like the program's `lamports_for` (1 when the pool has no tokens yet). */
export const stakePoolRatio = (pool: StakePoolAccount) =>
  pool.poolTokenSupply === 0n ? 1 : Number(pool.totalLamports) / Number(pool.poolTokenSupply);

export async function findStakePoolWithdrawAuthority(stakePool: Address, program = STAKE_POOL_PROGRAM_ID) {
  const [found] = await getProgramDerivedAddress({
    programAddress: program,
    seeds: [addressEncoder.encode(stakePool), text.encode("withdraw")],
  });
  return found;
}

// ------------------------------------------------------------------------------------------------------ token

/** An SPL Token account's balance: mint 32, owner 32, amount u64 at 64. */
export function tokenAmount(data: Uint8Array): bigint {
  if (data.length < 72) throw new Error("not an SPL token account");
  return reader(data).u64(64);
}

export async function findAssociatedTokenAccount(owner: Address, mint: Address): Promise<Address> {
  const [found] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM_ID,
    seeds: [addressEncoder.encode(owner), addressEncoder.encode(TOKEN_PROGRAM_ID), addressEncoder.encode(mint)],
  });
  return found;
}

// ------------------------------------------------------------------------------------------------------ lookup table

/** An address lookup table's authority (None when frozen) and addresses: header 56 bytes, then 32 each. */
export function decodeLookupTable(data: Uint8Array): { authority: Address | null; addresses: Address[] } {
  if (data.length < 56) throw new Error("not an address lookup table");
  const r = reader(data);
  const authority = r.u8(21) === 1 ? r.key(22) : null;
  const addresses: Address[] = [];
  for (let at = 56; at + 32 <= data.length; at += 32) addresses.push(r.key(at));
  return { authority, addresses };
}

export async function findLookupTable(authority: Address, recentSlot: bigint): Promise<readonly [Address, number]> {
  const slot = new Uint8Array(8);
  new DataView(slot.buffer).setBigUint64(0, recentSlot, true);
  return getProgramDerivedAddress({
    programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM_ID,
    seeds: [addressEncoder.encode(authority), slot],
  });
}
