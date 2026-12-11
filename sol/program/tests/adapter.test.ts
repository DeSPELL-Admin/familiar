/**
 * The vault adapter (`SolanaVaultProgram`, client/vault-program.ts) against familiar_vault on the local validator,
 * the way sol/agent's executor uses it: list the agent's vaults, read them, prepare -> simulate -> send the agent's
 * actions, build the owner's signature requests and check the owner's transactions. Steps share one vault and run
 * in order, after vault.test.ts, on a market of their own.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import anchor from "@anchor-lang/core";
import {
  createDefaultRpcTransport,
  createKeyPairSignerFromBytes,
  createSolanaRpcFromTransport,
  getBase58Decoder,
  getBase58Encoder,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionEncoder,
  type KeyPairSigner,
  partiallySignTransaction,
} from "@solana/kit";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  type Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import { decodeVault, type FamiliarVault, idl, type Job, PROGRAM_ID, type Tier } from "../client/index.ts";
import { instructionNameOf } from "../client/instructions.ts";
import {
  type PreparedTx,
  type ProgramAction,
  type ReferenceQuote,
  SolanaVaultProgram,
  type VaultState,
} from "../client/vault-program.ts";
import {
  chainTime,
  createMarket,
  createStakePool,
  fund,
  type Market,
  oracleAddress,
  readPool,
  type StakePoolAccounts,
  send,
  swapTickArrays,
  TICK_SPACING,
  tickArrayAddress,
  tickArrayStart,
  WHIRLPOOL_PROGRAM,
  wrapSolInstructions,
} from "./support.ts";

const { AnchorProvider, BN, Program } = anchor;

const SOL = BigInt(LAMPORTS_PER_SOL);
const USDC = 1_000_000n;
/** Cooldowns at tiers 1, 2 and 3: short enough to wait out here, tier 2 long enough to catch the clock running. */
const COOLDOWNS: [number, number, number] = [30, 6, 2];

const provider = AnchorProvider.env();
anchor.setProvider(provider);
const connection: Connection = provider.connection;
const program = new Program<FamiliarVault>(idl as unknown as FamiliarVault, provider);
const payer = (provider.wallet as unknown as { payer: Keypair }).payer;
const url = connection.rpcEndpoint;

const owner = Keypair.generate();
const agent = Keypair.generate();

let market: Market;
let stakePool: StakePoolAccounts;
let vault: PublicKey;
let vaultAddress: string;
let vaultTokenA: PublicKey;
let vaultTokenB: PublicKey;
let ownerSigner: KeyPairSigner;
let adapter: SolanaVaultProgram;

// ------------------------------------------------------------------------------------------------------ helpers

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** USD per SOL at a tick of this market: 1.0001^tick raw USDC per raw SOL, times 10^(9 - 6). */
const usdAtTick = (tick: number) => 1000 * 1.0001 ** tick;

/** Waits until the cluster clock (the program's `now`) reaches an ISO time. */
async function waitForChain(iso: string | null): Promise<void> {
  if (!iso) return;
  const target = Math.ceil(Date.parse(iso) / 1000);
  while ((await chainTime(connection)) < target) await sleep(500);
}

/** The executor's reference: here the pool's own price, observed `ageSecs` ago on the cluster clock. */
async function quote(ageSecs = 5): Promise<ReferenceQuote> {
  const state = await adapter.read(vaultAddress);
  return { price: state.price, at: new Date(((await chainTime(connection)) - ageSecs) * 1000).toISOString() };
}

async function waitForSignature(signature: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    const { value } = await connection.getSignatureStatus(signature);
    // A failed transaction too: confirmOwnerTx reads at "confirmed", where a merely processed one is not found yet.
    if (value?.confirmationStatus === "confirmed" || value?.confirmationStatus === "finalized") return;
    await sleep(250);
  }
  throw new Error(`${signature} did not land`);
}

/** The owner's wallet: signs a prepared owner transaction as it is and sends it. */
async function ownerSends(tx: PreparedTx, skipPreflight = false): Promise<string> {
  assert.equal(tx.signer, "owner");
  const decoded = getTransactionDecoder().decode(getBase64Encoder().encode(tx.base64));
  const signed = await partiallySignTransaction([ownerSigner.keyPair], decoded);
  const signature = await connection.sendRawTransaction(Buffer.from(getTransactionEncoder().encode(signed)), {
    skipPreflight,
  });
  await waitForSignature(signature);
  return signature;
}

async function ownerDoes(action: ProgramAction): Promise<string> {
  return ownerSends(await adapter.prepare(vaultAddress, action, "owner", null));
}

async function agentDoes(action: ProgramAction, reference: ReferenceQuote | null = null): Promise<string> {
  const tx = await adapter.prepare(vaultAddress, action, "agent", reference ?? (await quote()));
  const simulated = await adapter.simulate(tx);
  assert.ok(simulated.ok, `simulation failed: ${JSON.stringify(simulated)}`);
  return (await adapter.send(tx)).signature;
}

/** prepare -> simulate as the executor does, expecting the program's error `name`. */
async function agentRefused(action: ProgramAction, name: string, reference?: ReferenceQuote): Promise<void> {
  const tx = await adapter.prepare(vaultAddress, action, "agent", reference ?? (await quote()));
  const simulated = await adapter.simulate(tx);
  assert.equal(simulated.ok, false, `expected ${name}, but the simulation went through`);
  if (simulated.ok) return;
  assert.equal(simulated.programError, name, simulated.logs.join("\n"));
  assert.equal(simulated.message, `familiar_vault · ${name}`);
}

/** The vault swap in a landed transaction: its job, and the request it would answer by side and amount. */
async function ownerSwapIn(signature: string): Promise<{ job: Job; asked: ProgramAction }> {
  const landed = await connection.getTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  assert.ok(landed);
  const message = landed.transaction.message;
  const keys = message.staticAccountKeys.map((k) => k.toBase58());
  for (const ix of message.compiledInstructions) {
    if (keys[ix.programIdIndex] !== PROGRAM_ID) continue;
    const data = Buffer.from(ix.data);
    if (instructionNameOf(data) !== "swap") continue;
    const amount = Number(data.readBigUInt64LE(8));
    // SOL is token A here: A to B sells SOL.
    const sellSol = data[40] === 1;
    const price = (await adapter.read(vaultAddress)).price;
    const asked: ProgramAction = sellSol
      ? { kind: "swap", side: "sell_sol", amountUsd: (amount / 1e9) * price }
      : { kind: "swap", side: "buy_sol", amountUsd: amount / 1e6 };
    return { job: (["lp", "rebalance", "hedge", "lst"] as Job[])[data[41] ?? 0] as Job, asked };
  }
  throw new Error(`no vault swap in ${signature}`);
}

async function vaultAccount() {
  const info = await connection.getAccountInfo(vault, "confirmed");
  assert.ok(info);
  return decodeVault(info.data);
}

async function lookupTablesOf(authority: PublicKey): Promise<number> {
  const tables = await connection.getProgramAccounts(new PublicKey("AddressLookupTab1e1111111111111111111111111"), {
    commitment: "confirmed",
    filters: [{ memcmp: { offset: 22, bytes: authority.toBase58() } }],
    dataSlice: { offset: 0, length: 0 },
  });
  return tables.length;
}

const close = (actual: number, expected: number, tolerance: number, what: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} is not within ${tolerance} of ${expected}`);

// ------------------------------------------------------------------------------------------------------ setup

before(async () => {
  for (const k of [owner, agent]) await fund(connection, payer, k.publicKey, 50 * LAMPORTS_PER_SOL);
  // Tick arrays around the price only: the owner's first range reaches into one that does not exist yet.
  market = await createMarket(connection, payer, [owner.publicKey], { arrays: [-1, 0, 1] });
  stakePool = await createStakePool(connection, payer, Keypair.generate());
  await send(connection, owner, wrapSolInstructions(owner.publicKey, 20n * SOL));

  const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, new PublicKey(PROGRAM_ID))[0];
  vault = pda([Buffer.from("vault"), owner.publicKey.toBuffer(), market.whirlpool.toBuffer()]);
  vaultAddress = vault.toBase58();
  vaultTokenA = getAssociatedTokenAddressSync(NATIVE_MINT, vault, true);
  vaultTokenB = getAssociatedTokenAddressSync(market.usdc, vault, true);
  const vaultLst = getAssociatedTokenAddressSync(stakePool.poolMint, vault, true);
  await send(connection, owner, [
    await program.methods
      .createVault({
        agent: agent.publicKey,
        caps: [3, 3, 3, 3],
        cooldowns: [COOLDOWNS, COOLDOWNS, COOLDOWNS, COOLDOWNS],
        maxReferenceAgeSecs: 120,
        maxReferenceDeviationBps: 200,
      })
      .accountsPartial({
        owner: owner.publicKey,
        whirlpool: market.whirlpool,
        mintA: NATIVE_MINT,
        mintB: market.usdc,
        vault,
        solVault: pda([Buffer.from("sol"), vault.toBuffer()]),
        vaultTokenA,
        vaultTokenB,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction(),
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
  ]);
  await deposit(12n * SOL, 1_500n * USDC);

  ownerSigner = await createKeyPairSignerFromBytes(owner.secretKey);
  // The agent key as the server holds it: base58 of the 64-byte secret.
  adapter = new SolanaVaultProgram({ rpc: url, agent: getBase58Decoder().decode(agent.secretKey) });
});

async function deposit(sol: bigint, usdc: bigint): Promise<void> {
  const from = (mint: PublicKey) => getAssociatedTokenAddressSync(mint, owner.publicKey);
  await send(connection, owner, [
    await program.methods
      .deposit(new BN(sol.toString()))
      .accountsPartial({
        owner: owner.publicKey,
        vault,
        from: from(NATIVE_MINT),
        to: vaultTokenA,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction(),
    await program.methods
      .deposit(new BN(usdc.toString()))
      .accountsPartial({
        owner: owner.publicKey,
        vault,
        from: from(market.usdc),
        to: vaultTokenB,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction(),
  ]);
}

/** The owner takes `amount` of a vault token account's tokens out to the owner's own account. */
async function withdraw(from: PublicKey, mint: PublicKey, amount: bigint): Promise<void> {
  await send(connection, owner, [
    await program.methods
      .withdraw(new BN(amount.toString()))
      .accountsPartial({
        owner: owner.publicKey,
        vault,
        solVault: PublicKey.findProgramAddressSync(
          [Buffer.from("sol"), vault.toBuffer()],
          new PublicKey(PROGRAM_ID),
        )[0],
        from,
        to: getAssociatedTokenAddressSync(mint, owner.publicKey),
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction(),
  ]);
}

const tokens = async (account: PublicKey) =>
  BigInt((await connection.getTokenAccountBalance(account, "confirmed")).value.amount);

/**
 * Someone else trades on the pool and moves its price by `move`: 0.005 buys SOL with USDC (half a percent up), -0.005
 * sells SOL for USDC (half a percent down).
 */
async function someoneTrades(move: number): Promise<void> {
  const pool = await readPool(connection, market.whirlpool);
  const sp = Number(pool.sqrtPrice) / 2 ** 64;
  const liquidity = Number(pool.liquidity);
  const buy = move > 0;
  // In raw units, before the pool's fee: USDC in raises the sqrt price by in / liquidity, SOL in raises its inverse.
  const exact = buy ? (Math.sqrt(1 + move) - 1) * sp * liquidity : (1 / Math.sqrt(1 + move) - 1) * (liquidity / sp);
  const amount = BigInt(Math.floor(exact / 0.99));
  const payerSol = getAssociatedTokenAddressSync(NATIVE_MINT, payer.publicKey);
  const data = Buffer.alloc(42);
  Buffer.from([248, 198, 158, 145, 225, 117, 135, 200]).copy(data, 0); // sha256("global:swap")[0..8]
  data.writeBigUInt64LE(amount, 8);
  data.writeBigUInt64LE(0n, 16); // no minimum out
  const limit = buy ? 79226673515401279992447579055n : 4295048016n; // Orca's max and min sqrt price
  data.writeBigUInt64LE(limit & 0xffff_ffff_ffff_ffffn, 24);
  data.writeBigUInt64LE(limit >> 64n, 32);
  data[40] = 1; // the amount is the input
  data[41] = buy ? 0 : 1; // USDC (B) to SOL (A), or SOL to USDC
  const writable = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
  await send(connection, payer, [
    ...(buy
      ? [createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, payerSol, payer.publicKey, NATIVE_MINT)]
      : wrapSolInstructions(payer.publicKey, amount)),
    new TransactionInstruction({
      programId: WHIRLPOOL_PROGRAM,
      keys: [
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: payer.publicKey, isSigner: true, isWritable: false },
        writable(market.whirlpool),
        writable(payerSol),
        writable(pool.vaultA),
        writable(getAssociatedTokenAddressSync(market.usdc, payer.publicKey)),
        writable(pool.vaultB),
        ...swapTickArrays(market.whirlpool, pool.tickCurrent, !buy).map(writable),
        writable(oracleAddress(market.whirlpool)),
      ],
      data,
    }),
  ]);
}

interface JsonInstruction {
  programIdIndex: number | bigint;
  accounts: (number | bigint)[];
  data: string;
  stackHeight?: number | bigint | null;
}

/**
 * An adapter whose RPC returns landed transactions with the vault's swap turned into another program's instruction
 * at the top level, and with `inner`, that swap put back as an inner instruction under it, as if that program had
 * called the vault.
 */
async function swapCalledFromElsewhere(inner: boolean): Promise<SolanaVaultProgram> {
  const real = createDefaultRpcTransport({ url });
  const transport = (async (config: Parameters<typeof real>[0]) => {
    const response = (await real(config)) as {
      result?: {
        transaction: { message: { accountKeys: string[]; instructions: JsonInstruction[] } };
        meta: { innerInstructions?: { index: number | bigint; instructions: JsonInstruction[] }[] | null };
      } | null;
    };
    if ((config.payload as { method?: string }).method !== "getTransaction" || !response.result) return response;
    const { message } = response.result.transaction;
    const programOf = (ix: JsonInstruction) => message.accountKeys[Number(ix.programIdIndex)];
    const at = message.instructions.findIndex(
      (ix) =>
        programOf(ix) === PROGRAM_ID && instructionNameOf(Buffer.from(getBase58Encoder().encode(ix.data))) === "swap",
    );
    const other = message.instructions.find((ix) => programOf(ix) !== PROGRAM_ID);
    assert.ok(at >= 0 && other, "a vault swap and another program's instruction in the transaction");
    const swap = message.instructions[at] as JsonInstruction;
    message.instructions[at] = { ...swap, programIdIndex: other.programIdIndex };
    if (inner) {
      const groups = response.result.meta.innerInstructions ?? [];
      const group = groups.find((g) => Number(g.index) === at);
      const called = { ...swap, stackHeight: 2 };
      if (group) group.instructions.unshift(called);
      else groups.push({ index: at, instructions: [called] });
      response.result.meta.innerInstructions = groups;
    }
    return response;
  }) as typeof real;
  return new SolanaVaultProgram({
    rpc: createSolanaRpcFromTransport(transport),
    agent: await createKeyPairSignerFromBytes(agent.secretKey),
  });
}

async function setPaused(paused: boolean): Promise<void> {
  await send(connection, owner, [
    await program.methods.setPaused(paused).accountsPartial({ authority: owner.publicKey, vault }).instruction(),
  ]);
}

// ------------------------------------------------------------------------------------------------------ tests

test("list() finds the vaults whose agent is this key", async () => {
  assert.deepEqual(await adapter.list(), [vaultAddress]);
  const stranger = new SolanaVaultProgram({
    rpc: url,
    agent: await createKeyPairSignerFromBytes(Keypair.generate().secretKey),
  });
  assert.deepEqual(await stranger.list(), []);
  // It serves only its own vaults, the owner's transactions included (a move's lookup table is the agent's to pay).
  const setLp: ProgramAction = { kind: "set_tier", job: "lp", tier: 1 };
  await assert.rejects(stranger.prepare(vaultAddress, setLp, "owner", null), /another agent key/);
});

test("read(): a new vault holds idle tokens, no range, every tier 0, and names its stake pool's token", async () => {
  const state = await adapter.read(vaultAddress);
  assert.equal(state.address, vaultAddress);
  assert.equal(state.owner, owner.publicKey.toBase58());
  assert.equal(state.agent, agent.publicKey.toBase58());
  assert.equal(state.program, PROGRAM_ID);
  assert.equal(state.pool, market.whirlpool.toBase58());
  assert.deepEqual(state.mints, {
    sol: NATIVE_MINT.toBase58(),
    usdc: market.usdc.toBase58(),
    jitoSol: stakePool.poolMint.toBase58(),
  });
  assert.equal(state.provider, "solana");
  assert.ok(state.feeBps > 0);
  close(state.price, 150, 0.01, "price");
  assert.deepEqual(state.range, { lower: 0, upper: 0 });
  assert.deepEqual(state.holdings, { lpSol: 0, usdc: 1_500, lpUsdc: 0, jitoSol: 0, jitoSolInSol: 0, idleSol: 12 });
  close(state.valueUsd, 12 * 150 + 1_500, 1, "valueUsd");
  assert.equal(state.feesUsd, 0);
  for (const job of ["lp", "rebalance", "hedge", "lst"] as Job[]) {
    assert.deepEqual(state.tiers[job], { tier: 0, cap: 3 });
    assert.equal(state.lastActionAt[job], null);
    assert.equal(state.readyAt[job], null);
  }
  assert.equal(state.paused, false);
  // What the chain does not hold comes from the agent's store; these are the defaults.
  assert.equal(state.name, "SOL/USDC");
  assert.equal(state.depositUsd, state.valueUsd);
});

test("owner signature requests: built for the owner's wallet, checked against what was asked", async () => {
  const setLp: ProgramAction = { kind: "set_tier", job: "lp", tier: 2 };
  const tx = await adapter.prepare(vaultAddress, setLp, "owner", null);
  assert.equal(tx.signer, "owner");
  assert.ok(tx.expiresAt && Date.parse(tx.expiresAt) > Date.now());
  // The agent key never signs the owner's transactions.
  await assert.rejects(adapter.send(tx), /its own transactions/);
  await assert.rejects(adapter.send({ ...tx, signer: "agent" }), /pays for/);

  const signature = await ownerSends(tx);
  const expected = { vault: vaultAddress, owner: owner.publicKey.toBase58(), action: setLp };
  assert.equal(await adapter.confirmOwnerTx(signature, expected), "confirmed");
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, action: { ...setLp, tier: 3 } }), "mismatch");
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, action: { ...setLp, job: "lst" } }), "mismatch");
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, owner: agent.publicKey.toBase58() }), "mismatch");
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, action: { kind: "stake", sol: 1 } }), "mismatch");
  const unknown = getBase58Decoder().decode(new Uint8Array(64).fill(7));
  assert.equal(await adapter.confirmOwnerTx(unknown, expected), "not-found");
  // Bound to the request's time: a transaction from before the request cannot answer it.
  const now = await chainTime(connection);
  const at = (secs: number) => new Date((now + secs) * 1000).toISOString();
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, after: at(-30) }), "confirmed");
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, after: at(600) }), "mismatch");
  // Its block's time, which the agent records an owner's tier change at (DES-1038).
  const landed = await adapter.blockTime(signature);
  assert.ok(landed && Math.abs(Date.parse(landed) / 1000 - now) < 60, `block time ${landed} near chain time ${now}`);
  assert.equal(await adapter.blockTime(unknown), null);

  // A transaction that landed and failed (tier 4 does not exist).
  const bad: ProgramAction = { kind: "set_tier", job: "hedge", tier: 4 as Tier };
  const failed = await ownerSends(await adapter.prepare(vaultAddress, bad, "owner", null), true);
  assert.equal(await adapter.confirmOwnerTx(failed, { ...expected, action: bad }), "failed");

  assert.equal((await adapter.read(vaultAddress)).tiers.lp.tier, 2);
});

test("owner's first range: one transaction from prepare(owner), with the tick array it needs created", async () => {
  // Up to $340 reaches the second tick array above the price, which createMarket left out.
  const action: ProgramAction = { kind: "move_range", lower: 120, upper: 340 };
  const before = await adapter.read(vaultAddress);
  const upperArray = tickArrayAddress(market.whirlpool, tickArrayStart(Math.floor(Math.log(0.34) / Math.log(1.0001))));
  assert.equal(await connection.getAccountInfo(upperArray, "confirmed"), null);

  const signature = await ownerSends(await adapter.prepare(vaultAddress, action, "owner", null));
  const expected = { vault: vaultAddress, owner: owner.publicKey.toBase58(), action };
  assert.equal(await adapter.confirmOwnerTx(signature, expected), "confirmed");
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, action: { ...action, upper: 400 } }), "mismatch");
  assert.ok(await connection.getAccountInfo(upperArray, "confirmed"), "the upper tick array exists now");
  // The range's own swap (job lp), read back with its side and amount, does not answer a rebalance swap request.
  const lpSwap = await ownerSwapIn(signature);
  assert.equal(lpSwap.job, "lp");
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, action: lpSwap.asked }), "mismatch");
  // Nor a request to move without a swap.
  assert.equal(
    await adapter.confirmOwnerTx(signature, { ...expected, action: { ...action, swap: false } }),
    "mismatch",
  );
  // Nor when another program calls that swap: the same transaction read back with the swap moved out of the top
  // level, once into the inner instructions under it and once gone.
  const noSwap = { ...expected, action: { ...action, swap: false as const } };
  assert.equal(await (await swapCalledFromElsewhere(true)).confirmOwnerTx(signature, noSwap), "mismatch");
  assert.equal(await (await swapCalledFromElsewhere(true)).confirmOwnerTx(signature, expected), "confirmed");
  assert.equal(await (await swapCalledFromElsewhere(false)).confirmOwnerTx(signature, noSwap), "confirmed");

  const state = await adapter.read(vaultAddress);
  assert.ok(state.range.lower <= 120 && state.range.lower > 118, `lower ${state.range.lower}`);
  assert.ok(state.range.upper >= 340 && state.range.upper < 343, `upper ${state.range.upper}`);
  assert.ok(state.holdings.lpSol > 5, `lpSol ${state.holdings.lpSol}`);
  // Nearly everything went in; the owner's swap paid the pool fee and some price impact.
  const idle = async (account: PublicKey) =>
    Number((await connection.getTokenAccountBalance(account, "confirmed")).value.uiAmount);
  const idleUsd = (await idle(vaultTokenA)) * state.price + (await idle(vaultTokenB));
  assert.ok(idleUsd < 0.1 * before.valueUsd, `idle $${idleUsd}`);
  close(state.valueUsd, before.valueUsd, 0.01 * before.valueUsd, "valueUsd after the first range");
  // Every range placement starts the LP clock, the owner's too.
  assert.ok(state.lastActionAt.lp);
  assert.equal(Date.parse(state.readyAt.lp ?? "") - Date.parse(state.lastActionAt.lp ?? ""), COOLDOWNS[1] * 1000);
});

test("agent move: close, swap and open in one transaction, the width kept", async () => {
  const before = await vaultAccount();
  const state = await adapter.read(vaultAddress);
  await waitForChain(state.readyAt.lp);
  const tablesBefore = await lookupTablesOf(agent.publicKey);

  // Five percent up: the same width in ticks, shifted by under a width (LP tier 2 allows two).
  const action: ProgramAction = {
    kind: "move_range",
    lower: state.range.lower * 1.05,
    upper: state.range.upper * 1.05,
  };
  const tx = await adapter.prepare(vaultAddress, action, "agent", await quote());
  const simulated = await adapter.simulate(tx);
  assert.ok(simulated.ok, JSON.stringify(simulated));
  assert.ok(simulated.units && simulated.units < 350_000, `units ${simulated.units}`);
  // Signed only for the vault it was prepared for.
  const elsewhere = Keypair.generate().publicKey.toBase58();
  await assert.rejects(adapter.send({ ...tx, vault: elsewhere }), /not for vault/);
  const { signature } = await adapter.send(tx);

  const after = await vaultAccount();
  assert.notEqual(after.position, before.position);
  assert.equal(after.tickUpper - after.tickLower, before.tickUpper - before.tickLower);
  assert.ok(after.tickLower > before.tickLower);
  assert.equal(after.moveBudget, 0n);

  const landed = await connection.getTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  const logs = landed?.meta?.logMessages ?? [];
  // The vault program's own steps, in order (Orca's inner instructions log under their own names).
  const steps = logs
    .map((l) => /^Program log: Instruction: (ClosePosition|Swap|OpenPosition)$/.exec(l)?.[1])
    .filter((name) => name !== undefined);
  assert.equal(steps[0], "ClosePosition");
  assert.equal(steps.at(-1), "OpenPosition");
  const lookups = landed?.transaction.message.addressTableLookups ?? [];
  console.log(
    `agent move: ${landed?.meta?.computeUnitsConsumed} compute units, ${lookups.length} lookup table(s), ` +
      `${Buffer.from(getBase64Encoder().encode(tx.base64)).length} bytes`,
  );
  // The vault's lookup table is made once and found again by a fresh adapter (a restarted server).
  assert.ok((await lookupTablesOf(agent.publicKey)) <= tablesBefore + 1);
  const restarted = new SolanaVaultProgram({ rpc: url, agent: await createKeyPairSignerFromBytes(agent.secretKey) });
  const tables = await lookupTablesOf(agent.publicKey);
  await restarted.prepare(vaultAddress, action, "agent", await quote());
  assert.equal(await lookupTablesOf(agent.publicKey), tables);

  const read = await adapter.read(vaultAddress);
  assert.ok(Date.parse(read.lastActionAt.lp ?? "") > Date.parse(state.lastActionAt.lp ?? ""));
});

test("CooldownActive: the next move right after one", async () => {
  const state = await adapter.read(vaultAddress);
  await agentRefused(
    { kind: "move_range", lower: state.range.lower * 1.02, upper: state.range.upper * 1.02 },
    "CooldownActive",
  );
});

test("WidthNeedsOwner: the agent asks for a narrower range", async () => {
  const state = await adapter.read(vaultAddress);
  await waitForChain(state.readyAt.lp);
  await agentRefused(
    { kind: "move_range", lower: state.range.lower * 1.2, upper: state.range.upper * 0.8 },
    "WidthNeedsOwner",
  );
});

test("move without a swap: close and open only, landing after the price moved half a percent", async () => {
  const state = await adapter.read(vaultAddress);
  await waitForChain(state.readyAt.lp);
  // Take the idle tokens out, so the new position can only use what the close gives back.
  const idle = { sol: await tokens(vaultTokenA), usdc: await tokens(vaultTokenB) };
  assert.ok(idle.sol > 0n && idle.usdc > 0n, "idle tokens to set aside");
  const setAside = async () => {
    const sol = await tokens(vaultTokenA);
    const usdc = await tokens(vaultTokenB);
    if (sol > 0n) await withdraw(vaultTokenA, NATIVE_MINT, sol);
    if (usdc > 0n) await withdraw(vaultTokenB, market.usdc, usdc);
    return { sol, usdc };
  };
  const aside = await setAside();
  try {
    const before = await vaultAccount();
    const held = await adapter.read(vaultAddress);
    // Two percent down, the same width: the tokens on hand do not quite fit it, so some stay idle.
    const action: ProgramAction = {
      kind: "move_range",
      lower: held.range.lower * 0.98,
      upper: held.range.upper * 0.98,
      swap: false,
    };
    const tx = await adapter.prepare(vaultAddress, action, "agent", await quote());
    assert.ok((await adapter.simulate(tx)).ok);

    // The price moves before the move lands: the close gives back more USDC, the new range wants more of it too.
    await someoneTrades(0.005);
    const moved = await adapter.read(vaultAddress);
    console.log(
      `move without a swap: the price moved ${((moved.price / held.price - 1) * 100).toFixed(3)}% before it landed`,
    );
    assert.ok(moved.price > held.price * 1.003, `price ${held.price} -> ${moved.price}`);

    const { signature } = await adapter.send(tx);
    const landed = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    // The vault program's instructions in the transaction (program ids are never behind a lookup table).
    assert.ok(landed);
    const message = landed.transaction.message;
    const keys = message.staticAccountKeys.map((k) => k.toBase58());
    const vaultSteps = message.compiledInstructions
      .filter((ix) => keys[ix.programIdIndex] === PROGRAM_ID)
      .map((ix) => instructionNameOf(Buffer.from(ix.data)));
    assert.deepEqual(vaultSteps, ["close_position", "open_position"]);

    const after = await vaultAccount();
    assert.notEqual(after.position, before.position);
    assert.equal(after.tickUpper - after.tickLower, before.tickUpper - before.tickLower);
    assert.ok(after.tickLower < before.tickLower);
    const read = await adapter.read(vaultAddress);
    // What did not fit stays in the vault's token accounts (holdings.usdc counts the position's USDC too).
    const leftSol = Number(await tokens(vaultTokenA)) / 1e9;
    const leftUsdc = Number(await tokens(vaultTokenB)) / 1e6;
    const lpUsd = read.holdings.lpSol * read.price + (read.holdings.usdc - leftUsdc);
    // The position's own USDC, apart from idle.
    close(read.holdings.lpUsdc ?? -1, read.holdings.usdc - leftUsdc, 1e-6, "lpUsdc");
    console.log(
      `move without a swap: left idle ${leftSol.toFixed(4)} SOL (${((leftSol * read.price * 100) / lpUsd).toFixed(2)}% ` +
        `of the position's value), ${leftUsdc.toFixed(2)} USDC (${((leftUsdc * 100) / lpUsd).toFixed(2)}%)`,
    );
    // One token fits all but the 0.5% kept back (and what the price move shifted); the other keeps the rest.
    assert.ok(Math.min(leftSol * read.price, leftUsdc) < 0.01 * lpUsd, "one token goes in nearly whole");
    close(read.valueUsd, moved.valueUsd, 0.002 * moved.valueUsd, "no value lost to a swap");

    // The owner may move without a swap too, and a request for that is answered only by such a transaction.
    const back: ProgramAction = { kind: "move_range", lower: held.range.lower, upper: held.range.upper, swap: false };
    const ownerMove = await ownerDoes(back);
    const expected = { vault: vaultAddress, owner: owner.publicKey.toBase58(), action: back };
    assert.equal(await adapter.confirmOwnerTx(ownerMove, expected), "confirmed");
    assert.equal(
      await adapter.confirmOwnerTx(ownerMove, {
        ...expected,
        action: { kind: "move_range", lower: held.range.lower, upper: held.range.upper },
      }),
      "confirmed",
    );

    // The other way: two percent down again with nothing idle, and the price falls half a percent before it lands, so
    // the close gives back less of the USDC the new range is short of. The half percent kept back covers it.
    const more = await setAside();
    aside.sol += more.sol;
    aside.usdc += more.usdc;
    const placed = await vaultAccount();
    const held2 = await adapter.read(vaultAddress);
    // Three spacings (about 2%) lower, at ticks the owner's widening to spacings leaves as they are, so the width holds.
    const shift = 3 * TICK_SPACING;
    const down: ProgramAction = {
      kind: "move_range",
      lower: usdAtTick(placed.tickLower - shift + 0.5),
      upper: usdAtTick(placed.tickUpper - shift - 0.5),
      swap: false,
    };
    const ownerTx = await adapter.prepare(vaultAddress, down, "owner", null);
    await someoneTrades(-0.005);
    const fell = await adapter.read(vaultAddress);
    console.log(
      `move without a swap, the price falling: ${((fell.price / held2.price - 1) * 100).toFixed(3)}% before it landed`,
    );
    assert.ok(fell.price < held2.price * 0.997, `price ${held2.price} -> ${fell.price}`);
    await ownerSends(ownerTx);
    const lowered = await vaultAccount();
    assert.equal(lowered.tickLower, placed.tickLower - shift);
    assert.equal(lowered.tickUpper - lowered.tickLower, placed.tickUpper - placed.tickLower);
    const fellRead = await adapter.read(vaultAddress);
    const fellUsdc = Number(await tokens(vaultTokenB)) / 1e6;
    const fellSol = Number(await tokens(vaultTokenA)) / 1e9;
    const fellLp = fellRead.holdings.lpSol * fellRead.price + (fellRead.holdings.lpUsdc ?? 0);
    console.log(
      `move without a swap, the price falling: left idle ${fellSol.toFixed(4)} SOL ` +
        `(${((fellSol * fellRead.price * 100) / fellLp).toFixed(2)}%), ${fellUsdc.toFixed(2)} USDC ` +
        `(${((fellUsdc * 100) / fellLp).toFixed(2)}%)`,
    );
    assert.ok(fellUsdc < 0.01 * fellLp, "the USDC the range is short of goes in nearly whole");
  } finally {
    await deposit(aside.sol, aside.usdc);
  }
});

test("rebalance swap: over the tier is OverTierLimit, an old reference StaleReference, a far one ReferenceMismatch", async () => {
  await deposit(3n * SOL, 300n * USDC);
  await ownerDoes({ kind: "set_tier", job: "rebalance", tier: 1 });
  const state = await adapter.read(vaultAddress);

  await agentRefused({ kind: "swap", side: "sell_sol", amountUsd: 0.5 * state.valueUsd }, "OverTierLimit");
  await agentRefused({ kind: "swap", side: "sell_sol", amountUsd: 50 }, "StaleReference", await quote(600));
  const far = await quote();
  await agentRefused({ kind: "swap", side: "sell_sol", amountUsd: 50 }, "ReferenceMismatch", {
    ...far,
    price: far.price * 1.1,
  });

  // Within tier 1's 10%: sized at the reference price, as the meeting sized it.
  await agentDoes({ kind: "swap", side: "sell_sol", amountUsd: 0.05 * state.valueUsd });
  const after = await adapter.read(vaultAddress);
  close(state.holdings.idleSol - after.holdings.idleSol, (0.05 * state.valueUsd) / state.price, 0.01, "SOL sold");
  assert.ok(after.holdings.usdc > state.holdings.usdc);
  assert.ok(after.lastActionAt.rebalance);
  // The vault's own position earned part of the fee on that swap.
  assert.ok(after.feesUsd > 0, `feesUsd ${after.feesUsd}`);

  // The owner's rebalance swap answers its request: the same side and, buying SOL, exactly the USDC asked.
  const buy: ProgramAction = { kind: "swap", side: "buy_sol", amountUsd: 20 };
  const signature = await ownerDoes(buy);
  const expected = { vault: vaultAddress, owner: owner.publicKey.toBase58(), action: buy };
  assert.equal(await adapter.confirmOwnerTx(signature, expected), "confirmed");
  assert.equal((await ownerSwapIn(signature)).job, "rebalance");
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, action: { ...buy, amountUsd: 21 } }), "mismatch");
  assert.equal(
    await adapter.confirmOwnerTx(signature, { ...expected, action: { ...buy, side: "sell_sol" } }),
    "mismatch",
  );
});

test("stake and unstake idle SOL within the LST tier", async () => {
  await ownerDoes({ kind: "set_tier", job: "lst", tier: 2 });
  const before = await adapter.read(vaultAddress);
  await agentDoes({ kind: "stake", sol: 0.4 });
  const staked = await adapter.read(vaultAddress);
  // createStakePool's pool holds 2 SOL per pool token.
  close(staked.holdings.jitoSol, 0.2, 1e-6, "pool tokens");
  close(staked.holdings.jitoSolInSol, 0.4, 1e-6, "pool tokens in SOL");
  close(before.holdings.idleSol - staked.holdings.idleSol, 0.4, 1e-6, "idle SOL staked");

  await waitForChain(staked.readyAt.lst);
  await agentDoes({ kind: "unstake", sol: 0.1 });
  const unstaked = await adapter.read(vaultAddress);
  close(unstaked.holdings.jitoSolInSol, 0.3, 1e-6, "left staked");
  close(unstaked.holdings.idleSol - staked.holdings.idleSol, 0.1, 1e-6, "idle SOL back");

  // The owner's stake answers its request only for the lamports asked.
  const stake: ProgramAction = { kind: "stake", sol: 0.05 };
  const signature = await ownerDoes(stake);
  const expected = { vault: vaultAddress, owner: owner.publicKey.toBase58(), action: stake };
  assert.equal(await adapter.confirmOwnerTx(signature, expected), "confirmed");
  assert.equal(
    await adapter.confirmOwnerTx(signature, { ...expected, action: { kind: "stake", sol: 0.06 } }),
    "mismatch",
  );
});

test("agent tiers: one step up after the cooldown, never a jump, down any time", async () => {
  await agentRefused({ kind: "set_tier", job: "hedge", tier: 2 }, "TierRaiseNotAllowed");
  await agentDoes({ kind: "set_tier", job: "hedge", tier: 1 });
  const raised = await adapter.read(vaultAddress);
  assert.equal(raised.tiers.hedge.tier, 1);
  assert.equal(
    Date.parse(raised.readyAt.hedge ?? "") - Date.parse(raised.lastActionAt.hedge ?? ""),
    COOLDOWNS[0] * 1000,
  );
  await agentRefused({ kind: "set_tier", job: "hedge", tier: 2 }, "CooldownActive");
  await agentDoes({ kind: "set_tier", job: "hedge", tier: 0 });
  assert.equal((await adapter.read(vaultAddress)).tiers.hedge.tier, 0);
});

test("AgentPaused: the owner paused the agent", async () => {
  await setPaused(true);
  try {
    assert.equal((await adapter.read(vaultAddress)).paused, true);
    await agentRefused({ kind: "swap", side: "buy_sol", amountUsd: 10 }, "AgentPaused");
  } finally {
    await setPaused(false);
  }
});

test("owner moves the range wholly above the price: every USDC the close takes out is swapped, no more", async () => {
  // Withdraw the idle USDC first, so the swap can only spend what the close takes out of the position.
  await withdraw(vaultTokenB, market.usdc, await tokens(vaultTokenB));
  const state = await adapter.read(vaultAddress);
  assert.ok(state.holdings.usdc > 10, `the position holds USDC: ${state.holdings.usdc}`);

  const action: ProgramAction = { kind: "move_range", lower: state.price * 1.2, upper: state.price * 1.6 };
  const signature = await ownerDoes(action);
  const expected = { vault: vaultAddress, owner: owner.publicKey.toBase58(), action };
  assert.equal(await adapter.confirmOwnerTx(signature, expected), "confirmed");
  const after = await adapter.read(vaultAddress);
  // Above the price a position holds SOL only; what is left in USDC is the close's rounding.
  assert.ok(after.range.lower >= state.price * 1.19, `lower ${after.range.lower}`);
  assert.ok(after.holdings.usdc < 0.01 * state.holdings.usdc + 0.01, `USDC left ${after.holdings.usdc}`);
  assert.equal(after.holdings.lpUsdc, 0);
  close(after.valueUsd, state.valueUsd, 0.02 * state.valueUsd, "valueUsd after the move");

  // Without a swap, SOL alone fills no range below the price or across it: prepare refuses rather than closing the
  // position into an empty one.
  for (const [lower, upper] of [
    [after.price * 0.6, after.price * 0.8],
    [after.price * 0.95, after.price * 1.05],
  ] as const) {
    const action: ProgramAction = { kind: "move_range", lower, upper, swap: false };
    await assert.rejects(adapter.prepare(vaultAddress, action, "owner", null), /nothing to put into ticks/);
  }
});

test("a failed lookup table search stops the move: no second table on an RPC error", async () => {
  const real = createDefaultRpcTransport({ url });
  const transport = ((config: Parameters<typeof real>[0]) =>
    (config.payload as { method?: string }).method === "getProgramAccounts"
      ? Promise.reject(new Error("search refused"))
      : real(config)) as typeof real;
  const noSearch = new SolanaVaultProgram({
    rpc: createSolanaRpcFromTransport(transport),
    agent: await createKeyPairSignerFromBytes(agent.secretKey),
  });
  const state = await adapter.read(vaultAddress);
  const tables = await lookupTablesOf(agent.publicKey);
  const action: ProgramAction = {
    kind: "move_range",
    lower: state.range.lower * 0.98,
    upper: state.range.upper * 0.98,
  };
  await assert.rejects(noSearch.prepare(vaultAddress, action, "agent", await quote()), /search refused/);
  assert.equal(await lookupTablesOf(agent.publicKey), tables);
});

test("a range right beside the price, without a swap, still opens when the price steps into it first", async () => {
  // What the agent does once the price has left the range: the same width on the aligned ticks right next to the
  // price. The position holds SOL only (the last move put it above the price); USDC waits idle.
  await deposit(0n, 200n * USDC);
  let pool = await readPool(connection, market.whirlpool);
  const nextAbove = () => (Math.floor(pool.tickCurrent / TICK_SPACING) + 1) * TICK_SPACING;
  // Bring the price within 15 ticks of that tick, so stepping 10 ticks into the range stays inside the price band.
  if (nextAbove() - pool.tickCurrent > 15) {
    await someoneTrades(1.0001 ** (nextAbove() - pool.tickCurrent - 15) - 1);
    pool = await readPool(connection, market.whirlpool);
  }
  const tickLower = nextAbove();
  const placed = await vaultAccount();
  const width = placed.tickUpper - placed.tickLower;
  assert.ok(placed.tickLower > tickLower, "the position sits above the new range");
  const state = await adapter.read(vaultAddress);
  await waitForChain(state.readyAt.lp);
  const action: ProgramAction = {
    kind: "move_range",
    lower: usdAtTick(tickLower + 0.5),
    upper: usdAtTick(tickLower + width - 0.5),
    swap: false,
  };
  const usdcBefore = await tokens(vaultTokenB);
  const tx = await adapter.prepare(vaultAddress, action, "agent", await quote());
  assert.ok((await adapter.simulate(tx)).ok);

  // The price steps 10 ticks into the new range before the move lands: the range now wants USDC too.
  await someoneTrades(1.0001 ** (tickLower + 10 - pool.tickCurrent) - 1);
  const stepped = await readPool(connection, market.whirlpool);
  console.log(
    `range beside the price: the price moved ${(((Number(stepped.sqrtPrice) / Number(pool.sqrtPrice)) ** 2 - 1) * 100).toFixed(3)}% ` +
      `before it landed, ${stepped.tickCurrent - tickLower} ticks into the range`,
  );
  assert.ok(stepped.tickCurrent >= tickLower, `tick ${stepped.tickCurrent} not in the range from ${tickLower}`);

  await adapter.send(tx);
  const after = await vaultAccount();
  assert.equal(after.tickLower, tickLower);
  assert.equal(after.tickUpper - after.tickLower, width);
  const read = await adapter.read(vaultAddress);
  const usdcAfter = await tokens(vaultTokenB);
  console.log(
    `range beside the price: the position took ${((Number(usdcBefore) - Number(usdcAfter)) / 1e6).toFixed(4)} USDC ` +
      `from idle; lpUsdc ${(read.holdings.lpUsdc ?? 0).toFixed(4)}`,
  );
  assert.ok((read.holdings.lpUsdc ?? 0) > 0, "the position holds USDC");
  assert.ok(usdcAfter < usdcBefore, "its USDC came from idle");
});

test("read({ view: true }) keeps the last good state while the RPC is down; read() throws", async () => {
  let down = false;
  const real = createDefaultRpcTransport({ url });
  const transport = ((config: Parameters<typeof real>[0]) =>
    down ? Promise.reject(new Error("RPC down")) : real(config)) as typeof real;
  const flaky = new SolanaVaultProgram({
    rpc: createSolanaRpcFromTransport(transport),
    agent: await createKeyPairSignerFromBytes(agent.secretKey),
  });
  const good: VaultState = await flaky.read(vaultAddress);
  down = true;
  await assert.rejects(flaky.read(vaultAddress), /RPC down/);
  const shown = await flaky.read(vaultAddress, { view: true });
  assert.deepEqual(shown, good);
  down = false;
  assert.ok(Date.parse((await flaky.read(vaultAddress, { view: true })).readAt) >= Date.parse(good.readAt));
  // A vault never read has nothing to fall back on.
  down = true;
  await assert.rejects(flaky.read(Keypair.generate().publicKey.toBase58(), { view: true }), /RPC down/);
});
