/**
 * familiar_vault on a local solana-test-validator with Orca Whirlpool and SPL Stake Pool cloned from devnet
 * (`pnpm test`, which runs `anchor test --validator legacy`). The steps share one vault and run in order.
 *
 * Covered: creating the vault (PDA, per-job caps and cooldowns), owner deposits, the vault holding the position NFT,
 * agent actions within the tier (range move, LP swap, rebalance swap, stake, unstake), the five named errors
 * (OverTierLimit, CooldownActive, ProgramNotAllowed, StaleReference, WidthNeedsOwner), and withdrawals that only go
 * to the owner.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import anchor from "@anchor-lang/core";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  type Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  DEFAULT_COOLDOWNS,
  decodeVault,
  type FamiliarVault,
  idl,
  type Job,
  jobArg,
  MEMO_PROGRAM_ID,
  PROGRAM_ID,
  referenceSqrtPriceX64,
  type VaultAccount,
} from "../client/index.ts";
import {
  chainTime,
  computeUnits,
  createStakePool,
  expectProgramError,
  fund,
  increaseLiquidityInstruction,
  initializePoolInstruction,
  initializeTickArrayInstruction,
  liquidityFor,
  MEMO_PROGRAM,
  openPositionInstruction,
  oracleAddress,
  type PoolState,
  positionAddress,
  readPool,
  readPosition,
  STAKE_POOL_PROGRAM,
  type StakePoolAccounts,
  send,
  swapTickArrays,
  TICK_ARRAY_TICKS,
  TICK_SPACING,
  tickArrayAddress,
  tickArrayStart,
  WHIRLPOOL_PROGRAM,
  whirlpoolAddress,
  wrapSolInstructions,
} from "./support.ts";

const { AnchorProvider, BN, Program } = anchor;

const STAKE_HISTORY = new PublicKey("SysvarStakeHistory1111111111111111111111111");
const STAKE_PROGRAM = new PublicKey("Stake11111111111111111111111111111111111111");
/** SOL at $150: token A (SOL, 9 decimals) in token B (USDC, 6 decimals). */
const SOL_USD = 150;
const USDC = 1_000_000n;
const SOL = BigInt(LAMPORTS_PER_SOL);
/** The vault's range: 20 tick spacings wide. */
const WIDTH = 20 * TICK_SPACING;

const provider = AnchorProvider.env();
anchor.setProvider(provider);
const connection: Connection = provider.connection;
const program = new Program<FamiliarVault>(idl as unknown as FamiliarVault, provider);
const payer = (provider.wallet as unknown as { payer: Keypair }).payer;

const owner = Keypair.generate();
const agent = Keypair.generate();

let usdc: PublicKey;
let whirlpool: PublicKey;
let stakePool: StakePoolAccounts;
let vault: PublicKey;
let solVault: PublicKey;
let stage: PublicKey;
let vaultTokenA: PublicKey;
let vaultTokenB: PublicKey;
let vaultLst: PublicKey;
let ownerWsol: PublicKey;
let ownerUsdc: PublicKey;

const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, new PublicKey(PROGRAM_ID))[0];

async function vaultState(): Promise<VaultAccount> {
  const info = await connection.getAccountInfo(vault, "confirmed");
  assert.ok(info, "vault account");
  return decodeVault(info.data);
}

async function balance(account: PublicKey): Promise<bigint> {
  return (await getAccount(connection, account, "confirmed")).amount;
}

/** The executor's reference: the pool's own price unless `price` says otherwise, observed `ageSecs` ago. */
async function reference(ageSecs = 5, sqrtPrice?: bigint) {
  const pool = await readPool(connection, whirlpool);
  const now = await chainTime(connection);
  return {
    sqrtPriceX64: new BN((sqrtPrice ?? pool.sqrtPrice).toString()),
    observedAt: new BN(now - ageSecs),
  };
}

// ------------------------------------------------------------------------------------------------------ instructions

async function positionAccounts(authority: PublicKey) {
  const state = await vaultState();
  const pool = await readPool(connection, whirlpool);
  const position = new PublicKey(state.position);
  const mint = new PublicKey(state.positionMint);
  return {
    authority,
    vault,
    whirlpool,
    position,
    positionMint: mint,
    positionTokenAccount: getAssociatedTokenAddressSync(mint, vault, true),
    vaultTokenA,
    vaultTokenB,
    tokenVaultA: pool.vaultA,
    tokenVaultB: pool.vaultB,
    tickArrayLower: tickArrayAddress(whirlpool, tickArrayStart(state.tickLower)),
    tickArrayUpper: tickArrayAddress(whirlpool, tickArrayStart(state.tickUpper)),
    positionFunder: new PublicKey(state.positionFunder),
    whirlpoolProgram: WHIRLPOOL_PROGRAM,
    tokenProgram: TOKEN_PROGRAM_ID,
  };
}

async function closePositionIx(authority: Keypair, withReference: boolean): Promise<TransactionInstruction> {
  return program.methods
    .closePosition(new BN(0), new BN(0), withReference ? await reference() : null)
    .accountsPartial(await positionAccounts(authority.publicKey))
    .instruction();
}

/** open_position at [lower, upper] with liquidity from `share` of the vault's idle tokens. */
async function openPositionIx(
  authority: Keypair,
  mint: Keypair,
  tickLower: number,
  tickUpper: number,
  share = 0.9,
): Promise<TransactionInstruction> {
  const pool = await readPool(connection, whirlpool);
  const idleA = await balance(vaultTokenA);
  const idleB = await balance(vaultTokenB);
  const scale = (v: bigint) => (v * BigInt(Math.round(share * 1000))) / 1000n;
  const liquidity = liquidityFor(scale(idleA), scale(idleB), pool.sqrtPrice, tickLower, tickUpper);
  const [position] = positionAddress(mint.publicKey);
  return program.methods
    .openPosition(
      tickLower,
      tickUpper,
      new BN(liquidity.toString()),
      new BN(idleA.toString()),
      new BN(idleB.toString()),
      await reference(),
    )
    .accountsPartial({
      authority: authority.publicKey,
      vault,
      whirlpool,
      position,
      positionMint: mint.publicKey,
      positionTokenAccount: getAssociatedTokenAddressSync(mint.publicKey, vault, true),
      vaultTokenA,
      vaultTokenB,
      tokenVaultA: pool.vaultA,
      tokenVaultB: pool.vaultB,
      tickArrayLower: tickArrayAddress(whirlpool, tickArrayStart(tickLower)),
      tickArrayUpper: tickArrayAddress(whirlpool, tickArrayStart(tickUpper)),
      whirlpoolProgram: WHIRLPOOL_PROGRAM,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    })
    .instruction();
}

/** increase_liquidity on the vault's position with liquidity from `share` of the vault's idle tokens. */
async function increaseLiquidityIx(authority: Keypair, share: number): Promise<TransactionInstruction> {
  const state = await vaultState();
  const pool = await readPool(connection, whirlpool);
  const idleA = await balance(vaultTokenA);
  const idleB = await balance(vaultTokenB);
  const scale = (v: bigint) => (v * BigInt(Math.round(share * 1000))) / 1000n;
  const liquidity = liquidityFor(scale(idleA), scale(idleB), pool.sqrtPrice, state.tickLower, state.tickUpper);
  const mint = new PublicKey(state.positionMint);
  return program.methods
    .increaseLiquidity(
      new BN(liquidity.toString()),
      new BN(idleA.toString()),
      new BN(idleB.toString()),
      await reference(),
    )
    .accountsPartial({
      authority: authority.publicKey,
      vault,
      whirlpool,
      position: new PublicKey(state.position),
      positionTokenAccount: getAssociatedTokenAddressSync(mint, vault, true),
      vaultTokenA,
      vaultTokenB,
      tokenVaultA: pool.vaultA,
      tokenVaultB: pool.vaultB,
      tickArrayLower: tickArrayAddress(whirlpool, tickArrayStart(state.tickLower)),
      tickArrayUpper: tickArrayAddress(whirlpool, tickArrayStart(state.tickUpper)),
      whirlpoolProgram: WHIRLPOOL_PROGRAM,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
}

function withdrawIx(signer: PublicKey, from: PublicKey, to: PublicKey, amount: bigint) {
  return program.methods
    .withdraw(new BN(amount.toString()))
    .accountsPartial({
      owner: signer,
      vault,
      solVault,
      from,
      to,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

interface SwapOptions {
  authority: Keypair;
  amount: bigint;
  aToB: boolean;
  job: Job;
  /** null: no reference; a number: its age in seconds; an object: that reference. */
  reference?: null | number | Awaited<ReturnType<typeof reference>>;
  whirlpoolProgram?: PublicKey;
}

async function swapIx(o: SwapOptions): Promise<TransactionInstruction> {
  const pool: PoolState = await readPool(connection, whirlpool);
  const state = await vaultState();
  const [tickArray0, tickArray1, tickArray2] = swapTickArrays(whirlpool, pool.tickCurrent, o.aToB);
  const ref =
    o.reference === null ? null : typeof o.reference === "object" ? o.reference : await reference(o.reference ?? 5);
  return program.methods
    .swap(new BN(o.amount.toString()), new BN(0), new BN(0), o.aToB, jobArg(o.job) as never, ref)
    .accountsPartial({
      authority: o.authority.publicKey,
      vault,
      whirlpool,
      vaultTokenA,
      vaultTokenB,
      tokenVaultA: pool.vaultA,
      tokenVaultB: pool.vaultB,
      tickArray0,
      tickArray1,
      tickArray2,
      oracle: oracleAddress(whirlpool),
      whirlpoolProgram: o.whirlpoolProgram ?? WHIRLPOOL_PROGRAM,
      tokenProgram: TOKEN_PROGRAM_ID,
      position: hasPosition(state) ? new PublicKey(state.position) : null,
      vaultLst,
      stakePool: stakePool.stakePool,
    })
    .instruction();
}

const DEFAULT_KEY = PublicKey.default.toBase58();
const hasPosition = (state: VaultAccount) => state.position !== DEFAULT_KEY;

async function stakeIx(authority: Keypair, lamports: bigint, stakePoolProgram = STAKE_POOL_PROGRAM) {
  const state = await vaultState();
  return program.methods
    .stake(new BN(lamports.toString()), new BN(0), await reference())
    .accountsPartial({
      authority: authority.publicKey,
      vault,
      whirlpool,
      vaultTokenA,
      vaultTokenB,
      stage,
      solVault,
      nativeMint: NATIVE_MINT,
      stakePool: stakePool.stakePool,
      stakePoolWithdrawAuthority: stakePool.withdrawAuthority,
      reserveStake: stakePool.reserveStake,
      managerFeeAccount: stakePool.managerFeeAccount,
      poolMint: stakePool.poolMint,
      vaultLst,
      stakePoolProgram,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      position: hasPosition(state) ? new PublicKey(state.position) : null,
    })
    .instruction();
}

async function unstakeIx(authority: Keypair, poolTokens: bigint) {
  const state = await vaultState();
  return program.methods
    .unstake(new BN(poolTokens.toString()), new BN(0), await reference())
    .accountsPartial({
      authority: authority.publicKey,
      vault,
      whirlpool,
      vaultTokenA,
      vaultTokenB,
      solVault,
      stakePool: stakePool.stakePool,
      stakePoolWithdrawAuthority: stakePool.withdrawAuthority,
      reserveStake: stakePool.reserveStake,
      managerFeeAccount: stakePool.managerFeeAccount,
      poolMint: stakePool.poolMint,
      vaultLst,
      clock: SYSVAR_CLOCK_PUBKEY,
      stakeHistory: STAKE_HISTORY,
      stakeProgram: STAKE_PROGRAM,
      stakePoolProgram: STAKE_POOL_PROGRAM,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      position: hasPosition(state) ? new PublicKey(state.position) : null,
    })
    .instruction();
}

async function setTierIx(authority: Keypair, job: Job, tier: number) {
  return program.methods
    .setTier(jobArg(job) as never, tier)
    .accountsPartial({ authority: authority.publicKey, vault })
    .instruction();
}

async function setCapIx(authority: Keypair, job: Job, cap: number) {
  return program.methods
    .setCap(jobArg(job) as never, cap)
    .accountsPartial({ authority: authority.publicKey, vault })
    .instruction();
}

async function updateCooldownsIx(cooldowns: [number, number, number]) {
  return program.methods
    .updateLimits([cooldowns, cooldowns, cooldowns, cooldowns], 120, 200)
    .accountsPartial({ owner: owner.publicKey, vault })
    .instruction();
}

/** The executor's decision log line, signed by the agent, in the same transaction as the action. */
function memoIx(text: string): TransactionInstruction {
  return new TransactionInstruction({
    programId: MEMO_PROGRAM,
    keys: [{ pubkey: agent.publicKey, isSigner: true, isWritable: false }],
    data: Buffer.from(text),
  });
}

// ------------------------------------------------------------------------------------------------------ setup

before(async () => {
  for (const k of [owner, agent]) {
    await fund(connection, payer, k.publicKey, 50 * LAMPORTS_PER_SOL);
  }

  // Test USDC, ordered after the native mint so the pool is SOL (A) / USDC (B), like Orca's SOL/USDC.
  let usdcMint = Keypair.generate();
  while (Buffer.compare(usdcMint.publicKey.toBuffer(), NATIVE_MINT.toBuffer()) <= 0) usdcMint = Keypair.generate();
  usdc = usdcMint.publicKey;
  const payerUsdc = getAssociatedTokenAddressSync(usdc, payer.publicKey);
  ownerUsdc = getAssociatedTokenAddressSync(usdc, owner.publicKey);
  ownerWsol = getAssociatedTokenAddressSync(NATIVE_MINT, owner.publicKey);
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
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ownerUsdc, owner.publicKey, usdc),
      createMintToInstruction(usdc, payerUsdc, payer.publicKey, 1_000_000n * USDC),
      createMintToInstruction(usdc, ownerUsdc, payer.publicKey, 10_000n * USDC),
    ],
    [usdcMint],
  );
  await send(connection, owner, wrapSolInstructions(owner.publicKey, 20n * SOL));

  // The pool, on Orca's cloned devnet config, at $150.
  const initialSqrtPrice = referenceSqrtPriceX64(SOL_USD, 9, 6);
  const tokenVaultA = Keypair.generate();
  const tokenVaultB = Keypair.generate();
  [whirlpool] = whirlpoolAddress(NATIVE_MINT, usdc);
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
        initialSqrtPrice,
      ),
    ],
    [tokenVaultA, tokenVaultB],
  );
  const pool = await readPool(connection, whirlpool);
  const start = tickArrayStart(pool.tickCurrent);
  const starts = [-3, -2, -1, 0, 1, 2, 3].map((k) => start + k * TICK_ARRAY_TICKS);
  for (let i = 0; i < starts.length; i += 4) {
    await send(
      connection,
      payer,
      starts.slice(i, i + 4).map((s) => initializeTickArrayInstruction(payer.publicKey, whirlpool, s)),
    );
  }

  // Background liquidity from someone else, so the vault's swaps have a market while its own position is closed.
  const center = Math.floor(pool.tickCurrent / TICK_SPACING) * TICK_SPACING;
  const bgLower = center - 80 * TICK_SPACING;
  const bgUpper = center + 80 * TICK_SPACING;
  const bgMint = Keypair.generate();
  const payerWsol = getAssociatedTokenAddressSync(NATIVE_MINT, payer.publicKey);
  await send(connection, payer, wrapSolInstructions(payer.publicKey, 3_000n * SOL));
  const bgLiquidity = liquidityFor(2_000n * SOL, 300_000n * USDC, pool.sqrtPrice, bgLower, bgUpper);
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
        liquidity: bgLiquidity,
        maxA: 3_000n * SOL,
        maxB: 1_000_000n * USDC,
      }),
    ],
    [bgMint],
  );

  stakePool = await createStakePool(connection, payer, Keypair.generate());

  vault = pda([Buffer.from("vault"), owner.publicKey.toBuffer(), whirlpool.toBuffer()]);
  solVault = pda([Buffer.from("sol"), vault.toBuffer()]);
  stage = pda([Buffer.from("stage"), vault.toBuffer()]);
  vaultTokenA = getAssociatedTokenAddressSync(NATIVE_MINT, vault, true);
  vaultTokenB = getAssociatedTokenAddressSync(usdc, vault, true);
  vaultLst = getAssociatedTokenAddressSync(stakePool.poolMint, vault, true);
});

after(() => {
  const rows = [...computeUnits].sort(([a], [b]) => a.localeCompare(b));
  console.log(
    `compute units per vault instruction (most in this run):\n${rows.map(([n, u]) => `  ${n}: ${u}`).join("\n")}`,
  );
});

// ------------------------------------------------------------------------------------------------------ tests

test("create_vault makes the vault PDA and records each job's cap and cooldowns; every tier starts at 0", async () => {
  const cooldowns = [...DEFAULT_COOLDOWNS] as [number, number, number];
  const ix = await program.methods
    .createVault({
      agent: agent.publicKey,
      caps: [2, 2, 3, 2],
      cooldowns: [cooldowns, cooldowns, cooldowns, cooldowns],
      maxReferenceAgeSecs: 120,
      maxReferenceDeviationBps: 200,
    })
    .accountsPartial({
      owner: owner.publicKey,
      whirlpool,
      mintA: NATIVE_MINT,
      mintB: usdc,
      vault,
      solVault,
      vaultTokenA,
      vaultTokenB,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  await send(connection, owner, [ix]);

  const state = await vaultState();
  assert.equal(state.owner, owner.publicKey.toBase58());
  assert.equal(state.agent, agent.publicKey.toBase58());
  assert.equal(state.whirlpool, whirlpool.toBase58());
  assert.deepEqual(state.allowedPrograms, [WHIRLPOOL_PROGRAM.toBase58(), STAKE_POOL_PROGRAM.toBase58()]);
  assert.deepEqual(
    [state.jobs.lp, state.jobs.rebalance, state.jobs.hedge, state.jobs.lst].map((j) => [j.tier, j.cap, j.cooldowns]),
    [
      [0, 2, [1800, 900, 300]],
      [0, 2, [1800, 900, 300]],
      [0, 3, [1800, 900, 300]],
      [0, 2, [1800, 900, 300]],
    ],
  );
  assert.equal(state.maxReferenceAgeSecs, 120);
  // The client's decoder agrees with Anchor's.
  const fetched = await program.account.vault.fetch(vault, "confirmed");
  assert.equal(fetched.owner.toBase58(), state.owner);
  assert.equal(fetched.jobs[3]?.cap, state.jobs.lst.cap);
  assert.equal(fetched.maxReferenceDeviationBps, state.maxReferenceDeviationBps);
});

test("owner sets the stake pool and deposits SOL and USDC", async () => {
  await send(connection, owner, [
    await program.methods
      .setStakePool()
      .accountsPartial({
        owner: owner.publicKey,
        vault,
        stakePool: stakePool.stakePool,
        poolMint: stakePool.poolMint,
        vaultLst,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction(),
    await program.methods
      .deposit(new BN((12n * SOL).toString()))
      .accountsPartial({
        owner: owner.publicKey,
        vault,
        from: ownerWsol,
        to: vaultTokenA,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction(),
    await program.methods
      .deposit(new BN((1_500n * USDC).toString()))
      .accountsPartial({
        owner: owner.publicKey,
        vault,
        from: ownerUsdc,
        to: vaultTokenB,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction(),
  ]);
  assert.equal(await balance(vaultTokenA), 12n * SOL);
  assert.equal(await balance(vaultTokenB), 1_500n * USDC);
  assert.equal((await vaultState()).lstAccount, vaultLst.toBase58());
});

test("owner opens the first range; the vault PDA holds the position NFT", async () => {
  const pool = await readPool(connection, whirlpool);
  const center = Math.floor(pool.tickCurrent / TICK_SPACING) * TICK_SPACING;
  const mint = Keypair.generate();
  await send(connection, owner, [await openPositionIx(owner, mint, center - WIDTH / 2, center + WIDTH / 2)], [mint]);

  const state = await vaultState();
  assert.equal(state.positionMint, mint.publicKey.toBase58());
  assert.equal(state.hasRange, true);
  assert.equal(state.tickUpper - state.tickLower, WIDTH);
  const nft = await getAccount(connection, getAssociatedTokenAddressSync(mint.publicKey, vault, true), "confirmed");
  assert.equal(nft.amount, 1n);
  assert.equal(nft.owner.toBase58(), vault.toBase58());
  assert.ok((await readPosition(connection, new PublicKey(state.position))).liquidity > 0n);
  assert.ok(state.jobs.lp.lastActionAt > 0n, "the owner's placement starts the LP cooldown");
});

test("agent raises tiers one step up to the cap and lowers freely; anyone lowers a cap, only the owner raises it", async () => {
  for (const job of ["lp", "rebalance", "lst"] as const) {
    await send(connection, agent, [await setTierIx(agent, job, 1)]);
  }
  await expectProgramError(
    connection,
    "TierRaiseNotAllowed",
    send(connection, agent, [await setTierIx(agent, "lp", 3)]),
  );
  // A raise starts the new tier's cooldown: the next raise (or action) waits, so raises cannot be chained.
  const raisedAt = (await vaultState()).jobs.rebalance.lastActionAt;
  assert.ok(raisedAt >= BigInt(await chainTime(connection)) - 60n, "the raise started the cooldown");
  await expectProgramError(
    connection,
    "CooldownActive",
    send(connection, agent, [await setTierIx(agent, "rebalance", 2)]),
  );
  // Lowering needs no step rule.
  await send(connection, agent, [await setTierIx(agent, "lst", 0)]);
  await send(connection, agent, [await setTierIx(agent, "lst", 1)]);

  // The agent lowers a cap, which pulls the tier under it down; raising it back is the owner's call.
  await send(connection, agent, [await setTierIx(agent, "hedge", 1)]);
  await send(connection, agent, [await setCapIx(agent, "hedge", 0)]);
  let state = await vaultState();
  assert.deepEqual([state.jobs.hedge.cap, state.jobs.hedge.tier], [0, 0]);
  await expectProgramError(
    connection,
    "CapRaiseNeedsOwner",
    send(connection, agent, [await setCapIx(agent, "hedge", 1)]),
  );
  await send(connection, owner, [await setCapIx(owner, "hedge", 3)]);

  state = await vaultState();
  assert.deepEqual(
    [state.jobs.lp, state.jobs.rebalance, state.jobs.hedge, state.jobs.lst].map((j) => [j.tier, j.cap]),
    [
      [1, 2],
      [1, 2],
      [0, 3],
      [1, 2],
    ],
  );
});

test("CooldownActive: the agent cannot move the range during the LP cooldown", async () => {
  await expectProgramError(connection, "CooldownActive", send(connection, agent, [await closePositionIx(agent, true)]));
  // The owner shortens the cooldowns so the rest of the run does not wait.
  await send(connection, owner, [await updateCooldownsIx([0, 0, 0])]);
});

test("StaleReference: an agent action needs a reference no older than the limit", async () => {
  await expectProgramError(
    connection,
    "StaleReference",
    send(connection, agent, [
      await swapIx({ authority: agent, amount: USDC, aToB: false, job: "rebalance", reference: 180 }),
    ]),
  );
  await expectProgramError(
    connection,
    "StaleReference",
    send(connection, agent, [
      await swapIx({ authority: agent, amount: USDC, aToB: false, job: "rebalance", reference: null }),
    ]),
  );
  // A pool price 10% from the reference is refused too.
  const pool = await readPool(connection, whirlpool);
  const off = (pool.sqrtPrice * 105n) / 100n;
  await expectProgramError(
    connection,
    "ReferenceMismatch",
    send(connection, agent, [
      await swapIx({
        authority: agent,
        amount: USDC,
        aToB: false,
        job: "rebalance",
        reference: await reference(5, off),
      }),
    ]),
  );
});

test("ProgramNotAllowed: the vault only calls Orca Whirlpool and SPL Stake Pool", async () => {
  await expectProgramError(
    connection,
    "ProgramNotAllowed",
    send(connection, agent, [
      await swapIx({
        authority: agent,
        amount: USDC,
        aToB: false,
        job: "rebalance",
        whirlpoolProgram: new PublicKey(MEMO_PROGRAM_ID),
      }),
    ]),
  );
  // The same for the owner, and for the stake pool side.
  await expectProgramError(
    connection,
    "ProgramNotAllowed",
    send(connection, owner, [
      await swapIx({
        authority: owner,
        amount: USDC,
        aToB: false,
        job: "rebalance",
        whirlpoolProgram: TOKEN_PROGRAM_ID,
      }),
    ]),
  );
  await expectProgramError(
    connection,
    "ProgramNotAllowed",
    send(connection, agent, [await stakeIx(agent, SOL / 10n, TOKEN_PROGRAM_ID)]),
  );
});

test("agent moves the range within LP tier 1: close, one LP swap, reopen one width over", async () => {
  const before = await vaultState();
  const width = before.tickUpper - before.tickLower;
  await send(connection, agent, [await closePositionIx(agent, true)]);
  const closed = await vaultState();
  assert.equal(hasPosition(closed), false);
  assert.ok(closed.moveBudget > 0n, "the close records what it took out, for the reopen");

  // Narrower: the owner's call.
  let mint = Keypair.generate();
  await expectProgramError(
    connection,
    "WidthNeedsOwner",
    send(
      connection,
      agent,
      [await openPositionIx(agent, mint, before.tickLower + TICK_SPACING, before.tickUpper - TICK_SPACING)],
      [mint],
    ),
  );
  // Two widths over at tier 1 (one allowed): over the limit.
  mint = Keypair.generate();
  await expectProgramError(
    connection,
    "OverTierLimit",
    send(
      connection,
      agent,
      [await openPositionIx(agent, mint, before.tickLower + 2 * width, before.tickUpper + 2 * width)],
      [mint],
    ),
  );

  // The move's swap: 0.3 SOL of a ~$3,000 vault, within LP tier 1 (10%). Once per move.
  const usdcBefore = await balance(vaultTokenB);
  await send(connection, agent, [
    await swapIx({ authority: agent, amount: (3n * SOL) / 10n, aToB: true, job: "lp" }),
    memoIx("familiar · move · LP tier 1 · test"),
  ]);
  assert.ok((await balance(vaultTokenB)) > usdcBefore);
  await expectProgramError(
    connection,
    "LpSwapOutsideMove",
    send(connection, agent, [await swapIx({ authority: agent, amount: SOL / 10n, aToB: true, job: "lp" })]),
  );

  mint = Keypair.generate();
  await send(
    connection,
    agent,
    [await openPositionIx(agent, mint, before.tickLower - width, before.tickUpper - width)],
    [mint],
  );
  const after = await vaultState();
  assert.equal(after.positionMint, mint.publicKey.toBase58());
  assert.equal(after.tickLower, before.tickLower - width);
  assert.equal(after.tickUpper - after.tickLower, width);
  assert.equal(after.positionFunder, agent.publicKey.toBase58());
  assert.equal(after.moveBudget, 0n);
  const nft = await getAccount(connection, getAssociatedTokenAddressSync(mint.publicKey, vault, true), "confirmed");
  assert.equal(nft.owner.toBase58(), vault.toBase58());
  assert.ok(after.jobs.lp.lastActionAt >= before.jobs.lp.lastActionAt);
});

test("OverTierLimit: an agent swap over the rebalance share is refused; within it passes", async () => {
  // Rebalance tier 1: 10% of the vault (~$3,000) -> $300.
  await expectProgramError(
    connection,
    "OverTierLimit",
    send(connection, agent, [await swapIx({ authority: agent, amount: 400n * USDC, aToB: false, job: "rebalance" })]),
  );
  const solBefore = await balance(vaultTokenA);
  await send(connection, agent, [
    await swapIx({ authority: agent, amount: 100n * USDC, aToB: false, job: "rebalance" }),
    memoIx("familiar · rebalance · tier 1 · test"),
  ]);
  assert.ok((await balance(vaultTokenA)) > solBefore);
  assert.ok((await vaultState()).jobs.rebalance.lastActionAt > 0n);
});

test("agent stakes idle SOL within LST tier 1 and takes it back out; LST is valued at the pool's ratio", async () => {
  // LST tier 1: 5% of a ~$3,300 vault -> ~1.1 SOL per action. The pool is at 2 SOL per pool token.
  await expectProgramError(connection, "OverTierLimit", send(connection, agent, [await stakeIx(agent, 2n * SOL)]));
  const wsolBefore = await balance(vaultTokenA);
  await send(connection, agent, [await stakeIx(agent, SOL / 2n)]);
  assert.equal(await balance(vaultLst), SOL / 4n, "0.5 SOL buys 0.25 pool tokens");
  assert.equal(await balance(vaultTokenA), wsolBefore - SOL / 2n);
  assert.equal(await connection.getBalance(solVault, "confirmed"), 0, "the SOL account is empty again");
  assert.equal(await connection.getAccountInfo(stage, "confirmed"), null, "the temporary account is closed");
  await send(connection, agent, [await stakeIx(agent, SOL)]);
  assert.equal(await balance(vaultLst), (3n * SOL) / 4n);

  // 0.75 pool tokens are worth 1.5 SOL: over the tier, though the token count alone would fit.
  await expectProgramError(
    connection,
    "OverTierLimit",
    send(connection, agent, [await unstakeIx(agent, (3n * SOL) / 4n)]),
  );
  await send(connection, agent, [await unstakeIx(agent, SOL / 4n)]);
  await send(connection, agent, [await unstakeIx(agent, SOL / 2n)]);
  assert.equal(await balance(vaultLst), 0n);
  assert.equal(await balance(vaultTokenA), wsolBefore, "the 1.5 SOL comes back as wSOL");
  assert.equal(await connection.getBalance(solVault, "confirmed"), 0);
});

test("a paused agent can do nothing until the owner resumes it", async () => {
  const pause = (who: Keypair, paused: boolean) =>
    program.methods.setPaused(paused).accountsPartial({ authority: who.publicKey, vault }).instruction();
  await send(connection, owner, [await pause(owner, true)]);
  await expectProgramError(
    connection,
    "AgentPaused",
    send(connection, agent, [await swapIx({ authority: agent, amount: USDC, aToB: false, job: "rebalance" })]),
  );
  await expectProgramError(connection, "OwnerOnly", send(connection, agent, [await pause(agent, false)]));
  await send(connection, owner, [await pause(owner, false)]);
});

test("the agent's deposits into the pool stay within the LP share, on top of what its own move's close took out", async () => {
  const { tickLower, tickUpper } = await vaultState();
  // After the owner's close there is nothing to put back: the agent may add only its LP share (10% of ~$3,300).
  await send(connection, owner, [await closePositionIx(owner, false)]);
  assert.equal((await vaultState()).moveBudget, 0n);
  let mint = Keypair.generate();
  await expectProgramError(
    connection,
    "OverTierLimit",
    send(connection, agent, [await openPositionIx(agent, mint, tickLower, tickUpper, 0.9)], [mint]),
  );
  mint = Keypair.generate();
  await send(connection, agent, [await openPositionIx(agent, mint, tickLower, tickUpper, 0.05)], [mint]);

  // Adding to the position is an LP action too: at most the share each time.
  await expectProgramError(
    connection,
    "OverTierLimit",
    send(connection, agent, [await increaseLiquidityIx(agent, 0.5)]),
  );
  const usdcBefore = await balance(vaultTokenB);
  await send(connection, agent, [await increaseLiquidityIx(agent, 0.05)]);
  assert.ok((await balance(vaultTokenB)) < usdcBefore);

  // The owner stepping in between the agent's close and its open ends the move: a withdrawal, or a change of agent,
  // tier, cap, limits or pause. The agent then may put back only its LP share.
  await send(connection, agent, [await closePositionIx(agent, true)]);
  assert.ok((await vaultState()).moveBudget > 0n);
  await send(connection, owner, [await withdrawIx(owner.publicKey, vaultTokenB, ownerUsdc, 1n)]);
  assert.equal((await vaultState()).moveBudget, 0n);
  mint = Keypair.generate();
  await expectProgramError(
    connection,
    "OverTierLimit",
    send(connection, agent, [await openPositionIx(agent, mint, tickLower, tickUpper, 0.9)], [mint]),
  );
  mint = Keypair.generate();
  await send(connection, agent, [await openPositionIx(agent, mint, tickLower, tickUpper, 0.05)], [mint]);

  await send(connection, agent, [await closePositionIx(agent, true)]);
  assert.ok((await vaultState()).moveBudget > 0n);
  await send(connection, owner, [await setTierIx(owner, "lp", 1)]);
  assert.equal((await vaultState()).moveBudget, 0n, "an owner's tier change ends the move too");
  mint = Keypair.generate();
  await send(connection, agent, [await openPositionIx(agent, mint, tickLower, tickUpper, 0.05)], [mint]);
});

test("withdrawals go only to the owner", async () => {
  const agentUsdc = getAssociatedTokenAddressSync(usdc, agent.publicKey);
  await send(connection, agent, [
    createAssociatedTokenAccountIdempotentInstruction(agent.publicKey, agentUsdc, agent.publicKey, usdc),
  ]);
  // The agent cannot withdraw, even to the owner.
  await expectProgramError(
    connection,
    "OwnerOnly",
    send(connection, agent, [await withdrawIx(agent.publicKey, vaultTokenB, ownerUsdc, 1n)]),
  );
  // The owner cannot send the vault's tokens to anyone else.
  await expectProgramError(
    connection,
    "OwnerOnly",
    send(connection, owner, [await withdrawIx(owner.publicKey, vaultTokenB, agentUsdc, 1n)]),
  );

  // The owner closes the position (no reference needed) and takes everything.
  await send(connection, owner, [await closePositionIx(owner, false)]);
  const usdcInVault = await balance(vaultTokenB);
  const solInVault = await balance(vaultTokenA);
  const ownerUsdcBefore = await balance(ownerUsdc);
  const ownerWsolBefore = await balance(ownerWsol);
  await send(connection, owner, [
    await withdrawIx(owner.publicKey, vaultTokenB, ownerUsdc, usdcInVault),
    await withdrawIx(owner.publicKey, vaultTokenA, ownerWsol, solInVault),
  ]);
  assert.equal(await balance(vaultTokenA), 0n);
  assert.equal(await balance(vaultTokenB), 0n);
  assert.equal(await balance(ownerUsdc), ownerUsdcBefore + usdcInVault);
  assert.equal(await balance(ownerWsol), ownerWsolBefore + solInVault);
});
