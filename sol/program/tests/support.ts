/**
 * Local-validator setup for the vault tests: an Orca Whirlpool pool on Orca's cloned devnet config, tick arrays and
 * background liquidity, and an SPL stake pool. Orca and Stake Pool instructions are built by hand from their account
 * order (Orca: Anchor discriminators; Stake Pool: Borsh enum tags), like the program's own CPI code.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  Authorized,
  ComputeBudgetProgram,
  type Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  Lockup,
  PublicKey,
  SendTransactionError,
  StakeProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  sendAndConfirmTransaction,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { errorFromLogs, PROGRAM_ID, type ProgramErrorName } from "../client/index.ts";

export const WHIRLPOOL_PROGRAM = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
export const STAKE_POOL_PROGRAM = new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");
export const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/** Orca's devnet WhirlpoolsConfig and its tick-spacing-64 fee tier, cloned by Anchor.toml. */
export const ORCA_CONFIG = new PublicKey("FcrweFY1G9HJAHG5inkGB6pKg1HZ6x9UC2WioAfWrGkR");
export const ORCA_FEE_TIER_64 = new PublicKey("nhg1SS1hNFnJKZrJ9FBf3L6SxTjwEnkehN7dmAbg25t");
export const TICK_SPACING = 64;
export const TICK_ARRAY_TICKS = TICK_SPACING * 88;

// ------------------------------------------------------------------------------------------------------ encoding

const discriminator = (name: string) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);

const u8 = (v: number) => Buffer.from([v]);
function u16(v: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v);
  return b;
}
function u32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
}
function i32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32LE(v);
  return b;
}
function u64(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}
function u128(v: bigint): Buffer {
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(v & ((1n << 64n) - 1n));
  b.writeBigUInt64LE(v >> 64n, 8);
  return b;
}
const readU128 = (data: Buffer, at: number) => data.readBigUInt64LE(at) + (data.readBigUInt64LE(at + 8) << 64n);

const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });

// ------------------------------------------------------------------------------------------------------ sending

let sends = 0;

/** The most compute units each vault instruction used in this run (logged at the end, for the executor's limits). */
export const computeUnits = new Map<string, number>();

async function recordComputeUnits(connection: Connection, signature: string): Promise<void> {
  const tx = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  let name: string | null = null;
  for (const line of tx?.meta?.logMessages ?? []) {
    if (line === `Program ${PROGRAM_ID} invoke [1]`) name = null;
    const instruction = /^Program log: Instruction: (\w+)$/.exec(line);
    if (instruction && name === null) name = instruction[1] ?? null;
    const consumed = new RegExp(`^Program ${PROGRAM_ID} consumed (\\d+) of`).exec(line);
    if (consumed && name) computeUnits.set(name, Math.max(computeUnits.get(name) ?? 0, Number(consumed[1])));
  }
}

/**
 * Sends one transaction paid by `feePayer`, with room for CPI-heavy instructions. The compute limit differs per send so
 * that repeating an instruction is a new transaction (web3.js would otherwise wait for a new blockhash).
 */
export async function send(
  connection: Connection,
  feePayer: Keypair,
  instructions: TransactionInstruction[],
  signers: Keypair[] = [],
): Promise<string> {
  const units = 1_400_000 - (sends++ % 10_000);
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units }), ...instructions);
  tx.feePayer = feePayer.publicKey;
  const all = [feePayer, ...signers.filter((s) => !s.publicKey.equals(feePayer.publicKey))];
  const signature = await sendAndConfirmTransaction(connection, tx, all, { commitment: "confirmed" });
  if (instructions.some((ix) => ix.programId.toBase58() === PROGRAM_ID)) {
    await recordComputeUnits(connection, signature);
  }
  return signature;
}

async function logsOf(error: unknown, connection: Connection): Promise<string[]> {
  if (error instanceof SendTransactionError) {
    return (await error.getLogs(connection)) ?? [];
  }
  if (error !== null && typeof error === "object" && "logs" in error && Array.isArray(error.logs)) {
    return error.logs.map(String);
  }
  return [];
}

/** Expects the transaction to fail with the vault program's error `name` (read from the logs, as the executor does). */
export async function expectProgramError(
  connection: Connection,
  name: ProgramErrorName,
  attempt: Promise<unknown>,
): Promise<string[]> {
  let failed = false;
  let logs: string[] = [];
  try {
    await attempt;
  } catch (error) {
    failed = true;
    logs = await logsOf(error, connection);
    assert.equal(errorFromLogs(logs), name, `expected ${name}; logs:\n${logs.join("\n")}\n${String(error)}`);
  }
  assert.ok(failed, `expected ${name}, but the transaction went through`);
  return logs;
}

/** The cluster's clock (the program's `now`), in Unix seconds. */
export async function chainTime(connection: Connection): Promise<number> {
  const info = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed");
  assert.ok(info, "clock sysvar");
  return Number(info.data.readBigInt64LE(32));
}

export async function fund(connection: Connection, payer: Keypair, to: PublicKey, lamports: number): Promise<void> {
  await send(connection, payer, [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: to, lamports })]);
}

/** Wraps `lamports` into `owner`'s wSOL associated token account. */
export function wrapSolInstructions(owner: PublicKey, lamports: bigint): TransactionInstruction[] {
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, owner, true);
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, ata, owner, NATIVE_MINT),
    SystemProgram.transfer({ fromPubkey: owner, toPubkey: ata, lamports }),
    createSyncNativeInstruction(ata),
  ];
}

// ------------------------------------------------------------------------------------------------------ Orca

export function whirlpoolAddress(mintA: PublicKey, mintB: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("whirlpool"), ORCA_CONFIG.toBuffer(), mintA.toBuffer(), mintB.toBuffer(), u16(TICK_SPACING)],
    WHIRLPOOL_PROGRAM,
  );
}

export const tickArrayStart = (tick: number) => Math.floor(tick / TICK_ARRAY_TICKS) * TICK_ARRAY_TICKS;

export function tickArrayAddress(whirlpool: PublicKey, start: number): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("tick_array"), whirlpool.toBuffer(), Buffer.from(String(start))],
    WHIRLPOOL_PROGRAM,
  )[0];
}

export function positionAddress(mint: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from("position"), mint.toBuffer()], WHIRLPOOL_PROGRAM);
}

export function oracleAddress(whirlpool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("oracle"), whirlpool.toBuffer()], WHIRLPOOL_PROGRAM)[0];
}

export interface PoolState {
  sqrtPrice: bigint;
  tickCurrent: number;
  vaultA: PublicKey;
  vaultB: PublicKey;
  liquidity: bigint;
}

export async function readPool(connection: Connection, whirlpool: PublicKey): Promise<PoolState> {
  const info = await connection.getAccountInfo(whirlpool, "confirmed");
  assert.ok(info, "whirlpool account");
  const d = info.data;
  return {
    liquidity: readU128(d, 49),
    sqrtPrice: readU128(d, 65),
    tickCurrent: d.readInt32LE(81),
    vaultA: new PublicKey(d.subarray(133, 165)),
    vaultB: new PublicKey(d.subarray(213, 245)),
  };
}

export interface PositionState {
  liquidity: bigint;
  tickLower: number;
  tickUpper: number;
}

export async function readPosition(connection: Connection, position: PublicKey): Promise<PositionState> {
  const info = await connection.getAccountInfo(position, "confirmed");
  assert.ok(info, "position account");
  return {
    liquidity: readU128(info.data, 72),
    tickLower: info.data.readInt32LE(88),
    tickUpper: info.data.readInt32LE(92),
  };
}

export function initializePoolInstruction(
  funder: PublicKey,
  mintA: PublicKey,
  mintB: PublicKey,
  tokenVaultA: PublicKey,
  tokenVaultB: PublicKey,
  sqrtPrice: bigint,
): TransactionInstruction {
  const [whirlpool, bump] = whirlpoolAddress(mintA, mintB);
  return new TransactionInstruction({
    programId: WHIRLPOOL_PROGRAM,
    keys: [
      meta(ORCA_CONFIG),
      meta(mintA),
      meta(mintB),
      meta(funder, true, true),
      meta(whirlpool, true),
      meta(tokenVaultA, true, true),
      meta(tokenVaultB, true, true),
      meta(ORCA_FEE_TIER_64),
      meta(TOKEN_PROGRAM_ID),
      meta(SystemProgram.programId),
      meta(SYSVAR_RENT_PUBKEY),
    ],
    data: Buffer.concat([discriminator("initialize_pool"), u8(bump), u16(TICK_SPACING), u128(sqrtPrice)]),
  });
}

export function initializeTickArrayInstruction(funder: PublicKey, whirlpool: PublicKey, start: number) {
  return new TransactionInstruction({
    programId: WHIRLPOOL_PROGRAM,
    keys: [
      meta(whirlpool),
      meta(funder, true, true),
      meta(tickArrayAddress(whirlpool, start), true),
      meta(SystemProgram.programId),
    ],
    data: Buffer.concat([discriminator("initialize_tick_array"), i32(start)]),
  });
}

/** Opens a position owned by `owner` directly in Orca (the background liquidity the vault trades against). */
export function openPositionInstruction(
  owner: PublicKey,
  whirlpool: PublicKey,
  mint: PublicKey,
  tickLower: number,
  tickUpper: number,
): TransactionInstruction {
  const [position, bump] = positionAddress(mint);
  return new TransactionInstruction({
    programId: WHIRLPOOL_PROGRAM,
    keys: [
      meta(owner, true, true),
      meta(owner),
      meta(position, true),
      meta(mint, true, true),
      meta(getAssociatedTokenAddressSync(mint, owner, true), true),
      meta(whirlpool),
      meta(TOKEN_PROGRAM_ID),
      meta(SystemProgram.programId),
      meta(SYSVAR_RENT_PUBKEY),
      meta(ASSOCIATED_TOKEN_PROGRAM_ID),
    ],
    data: Buffer.concat([discriminator("open_position"), u8(bump), i32(tickLower), i32(tickUpper)]),
  });
}

export function increaseLiquidityInstruction(args: {
  owner: PublicKey;
  whirlpool: PublicKey;
  mint: PublicKey;
  tokenA: PublicKey;
  tokenB: PublicKey;
  pool: PoolState;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  maxA: bigint;
  maxB: bigint;
}): TransactionInstruction {
  const [position] = positionAddress(args.mint);
  return new TransactionInstruction({
    programId: WHIRLPOOL_PROGRAM,
    keys: [
      meta(args.whirlpool, true),
      meta(TOKEN_PROGRAM_ID),
      meta(args.owner, false, true),
      meta(position, true),
      meta(getAssociatedTokenAddressSync(args.mint, args.owner, true)),
      meta(args.tokenA, true),
      meta(args.tokenB, true),
      meta(args.pool.vaultA, true),
      meta(args.pool.vaultB, true),
      meta(tickArrayAddress(args.whirlpool, tickArrayStart(args.tickLower)), true),
      meta(tickArrayAddress(args.whirlpool, tickArrayStart(args.tickUpper)), true),
    ],
    data: Buffer.concat([discriminator("increase_liquidity"), u128(args.liquidity), u64(args.maxA), u64(args.maxB)]),
  });
}

/** Tick arrays a swap walks through, starting at the one holding the current tick. */
export function swapTickArrays(
  whirlpool: PublicKey,
  tickCurrent: number,
  aToB: boolean,
): [PublicKey, PublicKey, PublicKey] {
  const start = tickArrayStart(tickCurrent);
  const step = aToB ? -TICK_ARRAY_TICKS : TICK_ARRAY_TICKS;
  return [
    tickArrayAddress(whirlpool, start),
    tickArrayAddress(whirlpool, start + step),
    tickArrayAddress(whirlpool, start + 2 * step),
  ];
}

const sqrtAtTick = (tick: number) => Math.sqrt(1.0001 ** tick);

/** Liquidity that fits in `amountA` and `amountB` over the range at the pool price (98% of it, for rounding). */
export function liquidityFor(
  amountA: bigint,
  amountB: bigint,
  sqrtPriceX64: bigint,
  tickLower: number,
  tickUpper: number,
): bigint {
  const sp = Number(sqrtPriceX64) / 2 ** 64;
  const sl = sqrtAtTick(tickLower);
  const su = sqrtAtTick(tickUpper);
  const fromA = Number(amountA) / (1 / Math.max(sp, sl) - 1 / su);
  const fromB = Number(amountB) / (Math.min(sp, su) - sl);
  const liquidity = sp <= sl ? fromA : sp >= su ? fromB : Math.min(fromA, fromB);
  return BigInt(Math.floor(liquidity * 0.98));
}

// ------------------------------------------------------------------------------------------------------ stake pool

export interface StakePoolAccounts {
  stakePool: PublicKey;
  withdrawAuthority: PublicKey;
  validatorList: PublicKey;
  reserveStake: PublicKey;
  poolMint: PublicKey;
  managerFeeAccount: PublicKey;
}

/** StakePool's Borsh size with every option set (program/src/state.rs). */
const STAKE_POOL_SIZE = 611;
/** ValidatorList for one validator: header 5 + vec length 4 + 73 per validator. */
const VALIDATOR_LIST_SIZE = 5 + 4 + 73;

/** Creates an SPL stake pool with no validators (SOL sits in the reserve), no fees, at 2 SOL per pool token. */
export async function createStakePool(
  connection: Connection,
  payer: Keypair,
  poolMint: Keypair,
): Promise<StakePoolAccounts> {
  const stakePool = Keypair.generate();
  const validatorList = Keypair.generate();
  const reserve = Keypair.generate();
  const [withdrawAuthority] = PublicKey.findProgramAddressSync(
    [stakePool.publicKey.toBuffer(), Buffer.from("withdraw")],
    STAKE_POOL_PROGRAM,
  );
  const managerFeeAccount = getAssociatedTokenAddressSync(poolMint.publicKey, payer.publicKey);

  const mintRent = await connection.getMinimumBalanceForRentExemption(82);
  const { createInitializeMint2Instruction } = await import("@solana/spl-token");
  await send(
    connection,
    payer,
    [
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: poolMint.publicKey,
        lamports: mintRent,
        space: 82,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(poolMint.publicKey, 9, withdrawAuthority, null),
      createAssociatedTokenAccountIdempotentInstruction(
        payer.publicKey,
        managerFeeAccount,
        payer.publicKey,
        poolMint.publicKey,
      ),
    ],
    [poolMint],
  );

  const stakeRent = await connection.getMinimumBalanceForRentExemption(StakeProgram.space);
  const reserveTx = StakeProgram.createAccount({
    fromPubkey: payer.publicKey,
    stakePubkey: reserve.publicKey,
    authorized: new Authorized(withdrawAuthority, withdrawAuthority),
    lockup: new Lockup(0, 0, PublicKey.default),
    lamports: stakeRent + LAMPORTS_PER_SOL,
  });
  const fee = Buffer.concat([u64(100n), u64(0n)]); // denominator, numerator: no fee
  const initialize = new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM,
    keys: [
      meta(stakePool.publicKey, true),
      meta(payer.publicKey, false, true),
      meta(payer.publicKey),
      meta(withdrawAuthority),
      meta(validatorList.publicKey, true),
      meta(reserve.publicKey),
      meta(poolMint.publicKey, true),
      meta(managerFeeAccount, true),
      meta(TOKEN_PROGRAM_ID),
    ],
    data: Buffer.concat([u8(0), fee, fee, fee, u8(0), u32(1)]),
  });
  await send(
    connection,
    payer,
    [
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: stakePool.publicKey,
        lamports: await connection.getMinimumBalanceForRentExemption(STAKE_POOL_SIZE),
        space: STAKE_POOL_SIZE,
        programId: STAKE_POOL_PROGRAM,
      }),
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: validatorList.publicKey,
        lamports: await connection.getMinimumBalanceForRentExemption(VALIDATOR_LIST_SIZE),
        space: VALIDATOR_LIST_SIZE,
        programId: STAKE_POOL_PROGRAM,
      }),
      ...reserveTx.instructions,
      initialize,
    ],
    [stakePool, validatorList, reserve],
  );

  // The pool counts the reserve's extra SOL without minting for it, so this first deposit takes it: 2 SOL per pool
  // token from here on. The vault then holds LST worth more than its token count, as a real LST would.
  await send(connection, payer, [
    new TransactionInstruction({
      programId: STAKE_POOL_PROGRAM,
      keys: [
        meta(stakePool.publicKey, true),
        meta(withdrawAuthority),
        meta(reserve.publicKey, true),
        meta(payer.publicKey, true, true),
        meta(managerFeeAccount, true),
        meta(managerFeeAccount, true),
        meta(managerFeeAccount, true),
        meta(poolMint.publicKey, true),
        meta(SystemProgram.programId),
        meta(TOKEN_PROGRAM_ID),
      ],
      data: Buffer.concat([u8(14), u64(BigInt(LAMPORTS_PER_SOL))]),
    }),
  ]);

  return {
    stakePool: stakePool.publicKey,
    withdrawAuthority,
    validatorList: validatorList.publicKey,
    reserveStake: reserve.publicKey,
    poolMint: poolMint.publicKey,
    managerFeeAccount,
  };
}

// ------------------------------------------------------------------------------------------------------ market

export interface Market {
  usdc: PublicKey;
  whirlpool: PublicKey;
}

/**
 * A SOL/USDC market of its own: test USDC (6 decimals, ordered after the native mint so SOL is token A, as in Orca's
 * SOL/USDC) with 10,000 minted to each holder, an Orca pool at `price` on the cloned devnet config, the tick arrays
 * at `arrays` (offsets from the one holding the price), and 2,000 SOL / 300k USDC of background liquidity over
 * ±80 tick spacings, so the vault always has a market to trade against.
 */
export async function createMarket(
  connection: Connection,
  payer: Keypair,
  holders: PublicKey[],
  { price = 150, arrays = [-3, -2, -1, 0, 1, 2, 3] }: { price?: number; arrays?: number[] } = {},
): Promise<Market> {
  const { createInitializeMint2Instruction, createMintToInstruction } = await import("@solana/spl-token");
  const { referenceSqrtPriceX64 } = await import("../client/index.ts");
  const SOL = BigInt(LAMPORTS_PER_SOL);
  const USDC = 1_000_000n;
  let usdcMint = Keypair.generate();
  while (Buffer.compare(usdcMint.publicKey.toBuffer(), NATIVE_MINT.toBuffer()) <= 0) usdcMint = Keypair.generate();
  const usdc = usdcMint.publicKey;
  const payerUsdc = getAssociatedTokenAddressSync(usdc, payer.publicKey);
  await send(
    connection,
    payer,
    [
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: usdc,
        lamports: await connection.getMinimumBalanceForRentExemption(82),
        space: 82,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(usdc, 6, payer.publicKey, null),
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, payerUsdc, payer.publicKey, usdc),
      createMintToInstruction(usdc, payerUsdc, payer.publicKey, 1_000_000n * USDC),
      ...holders.flatMap((holder) => {
        const account = getAssociatedTokenAddressSync(usdc, holder);
        return [
          createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, account, holder, usdc),
          createMintToInstruction(usdc, account, payer.publicKey, 10_000n * USDC),
        ];
      }),
    ],
    [usdcMint],
  );

  const tokenVaultA = Keypair.generate();
  const tokenVaultB = Keypair.generate();
  const [whirlpool] = whirlpoolAddress(NATIVE_MINT, usdc);
  await send(
    connection,
    payer,
    [
      initializePoolInstruction(
        payer.publicKey,
        NATIVE_MINT,
        usdc,
        tokenVaultA.publicKey,
        tokenVaultB.publicKey,
        referenceSqrtPriceX64(price, 9, 6),
      ),
    ],
    [tokenVaultA, tokenVaultB],
  );
  const pool = await readPool(connection, whirlpool);
  const start = tickArrayStart(pool.tickCurrent);
  const starts = arrays.map((k) => start + k * TICK_ARRAY_TICKS);
  for (let i = 0; i < starts.length; i += 4) {
    await send(
      connection,
      payer,
      starts.slice(i, i + 4).map((s) => initializeTickArrayInstruction(payer.publicKey, whirlpool, s)),
    );
  }

  const center = Math.floor(pool.tickCurrent / TICK_SPACING) * TICK_SPACING;
  const bgLower = center - 80 * TICK_SPACING;
  const bgUpper = center + 80 * TICK_SPACING;
  const bgMint = Keypair.generate();
  const payerWsol = getAssociatedTokenAddressSync(NATIVE_MINT, payer.publicKey);
  await send(connection, payer, wrapSolInstructions(payer.publicKey, 3_000n * SOL));
  await send(
    connection,
    payer,
    [
      openPositionInstruction(payer.publicKey, whirlpool, bgMint.publicKey, bgLower, bgUpper),
      increaseLiquidityInstruction({
        owner: payer.publicKey,
        whirlpool,
        mint: bgMint.publicKey,
        tokenA: payerWsol,
        tokenB: payerUsdc,
        pool,
        tickLower: bgLower,
        tickUpper: bgUpper,
        liquidity: liquidityFor(2_000n * SOL, 300_000n * USDC, pool.sqrtPrice, bgLower, bgUpper),
        maxA: 3_000n * SOL,
        maxB: 1_000_000n * USDC,
      }),
    ],
    [bgMint],
  );
  return { usdc, whirlpool };
}

export interface PairMarket {
  usdc: PublicKey;
  /** The base token: a plain SPL token standing in for JUP (no SOL in the pair). */
  base: PublicKey;
  whirlpool: PublicKey;
}

/**
 * A market without SOL (DES-991): test USDC and a base token, both plain SPL tokens with 6 decimals like JUP, the
 * base ordered after USDC so it is token B (the SOL markets have their base as token A). 10,000 of each go to every
 * holder, the Orca pool opens at `price` USDC per base token, with tick arrays at `arrays` and 300k USDC / 600k base
 * of background liquidity over ±80 tick spacings.
 */
export async function createPairMarket(
  connection: Connection,
  payer: Keypair,
  holders: PublicKey[],
  { price = 0.5, arrays = [-1, 0, 1] }: { price?: number; arrays?: number[] } = {},
): Promise<PairMarket> {
  const { createInitializeMint2Instruction, createMintToInstruction } = await import("@solana/spl-token");
  const { referenceSqrtPriceX64 } = await import("../client/index.ts");
  const UNIT = 1_000_000n;
  let [usdcMint, baseMint] = [Keypair.generate(), Keypair.generate()];
  if (Buffer.compare(baseMint.publicKey.toBuffer(), usdcMint.publicKey.toBuffer()) < 0) {
    [usdcMint, baseMint] = [baseMint, usdcMint];
  }
  const rent = await connection.getMinimumBalanceForRentExemption(82);
  for (const mint of [usdcMint, baseMint]) {
    const payerAccount = getAssociatedTokenAddressSync(mint.publicKey, payer.publicKey);
    await send(
      connection,
      payer,
      [
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: mint.publicKey,
          lamports: rent,
          space: 82,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(mint.publicKey, 6, payer.publicKey, null),
        createAssociatedTokenAccountIdempotentInstruction(
          payer.publicKey,
          payerAccount,
          payer.publicKey,
          mint.publicKey,
        ),
        createMintToInstruction(mint.publicKey, payerAccount, payer.publicKey, 2_000_000n * UNIT),
        ...holders.flatMap((holder) => {
          const account = getAssociatedTokenAddressSync(mint.publicKey, holder);
          return [
            createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, account, holder, mint.publicKey),
            createMintToInstruction(mint.publicKey, account, payer.publicKey, 10_000n * UNIT),
          ];
        }),
      ],
      [mint],
    );
  }
  const usdc = usdcMint.publicKey;
  const base = baseMint.publicKey;

  const tokenVaultA = Keypair.generate();
  const tokenVaultB = Keypair.generate();
  const [whirlpool] = whirlpoolAddress(usdc, base);
  // The pool's price is token B per token A: base tokens per USDC.
  await send(
    connection,
    payer,
    [
      initializePoolInstruction(
        payer.publicKey,
        usdc,
        base,
        tokenVaultA.publicKey,
        tokenVaultB.publicKey,
        referenceSqrtPriceX64(1 / price, 6, 6),
      ),
    ],
    [tokenVaultA, tokenVaultB],
  );
  const pool = await readPool(connection, whirlpool);
  const start = tickArrayStart(pool.tickCurrent);
  await send(
    connection,
    payer,
    arrays.map((k) => initializeTickArrayInstruction(payer.publicKey, whirlpool, start + k * TICK_ARRAY_TICKS)),
  );

  const center = Math.floor(pool.tickCurrent / TICK_SPACING) * TICK_SPACING;
  const bgLower = center - 80 * TICK_SPACING;
  const bgUpper = center + 80 * TICK_SPACING;
  const bgMint = Keypair.generate();
  await send(
    connection,
    payer,
    [
      openPositionInstruction(payer.publicKey, whirlpool, bgMint.publicKey, bgLower, bgUpper),
      increaseLiquidityInstruction({
        owner: payer.publicKey,
        whirlpool,
        mint: bgMint.publicKey,
        tokenA: getAssociatedTokenAddressSync(usdc, payer.publicKey),
        tokenB: getAssociatedTokenAddressSync(base, payer.publicKey),
        pool,
        tickLower: bgLower,
        tickUpper: bgUpper,
        liquidity: liquidityFor(300_000n * UNIT, 600_000n * UNIT, pool.sqrtPrice, bgLower, bgUpper),
        maxA: 1_000_000n * UNIT,
        maxB: 2_000_000n * UNIT,
      }),
    ],
    [bgMint],
  );
  return { usdc, base, whirlpool };
}
