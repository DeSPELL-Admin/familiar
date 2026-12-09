/**
 * The vault adapter on a pair without SOL (DES-991): a JUP/USDC-like vault of two plain SPL tokens on the local
 * validator, against the familiar_vault program as deployed. The base token is token B here (SOL is token A in the
 * SOL markets), so the adapter's flipped side is the one exercised: create, deposit, read, an owner's swap and first
 * range, and the agent's move without a swap. Steps share one vault and run in order, on a market of their own.
 */
import assert from "node:assert/strict";
import { before, test } from "node:test";
import anchor from "@anchor-lang/core";
import {
  createKeyPairSignerFromBytes,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionEncoder,
  type KeyPairSigner,
  partiallySignTransaction,
} from "@solana/kit";
import { ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { type Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { decodeVault, type FamiliarVault, idl, PROGRAM_ID } from "../client/index.ts";
import {
  type PreparedTx,
  type ProgramAction,
  type ReferenceQuote,
  SolanaVaultProgram,
} from "../client/vault-program.ts";
import { chainTime, createPairMarket, fund, type PairMarket, send, TICK_SPACING } from "./support.ts";

const { AnchorProvider, BN, Program } = anchor;

const UNIT = 1_000_000n;
const COOLDOWNS: [number, number, number] = [30, 6, 2];

const provider = AnchorProvider.env();
anchor.setProvider(provider);
const connection: Connection = provider.connection;
const program = new Program<FamiliarVault>(idl as unknown as FamiliarVault, provider);
const payer = (provider.wallet as unknown as { payer: Keypair }).payer;
const url = connection.rpcEndpoint;

const owner = Keypair.generate();
const agent = Keypair.generate();

let market: PairMarket;
let vault: PublicKey;
let vaultAddress: string;
let vaultUsdc: PublicKey;
let vaultBase: PublicKey;
let ownerSigner: KeyPairSigner;
let adapter: SolanaVaultProgram;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** USDC per base token at a pool tick: the pool's price is base per USDC, both with 6 decimals. */
const usdAtTick = (tick: number) => 1 / 1.0001 ** tick;

const close = (actual: number, expected: number, tolerance: number, what: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} is not within ${tolerance} of ${expected}`);

async function waitForChain(iso: string | null): Promise<void> {
  if (!iso) return;
  const target = Math.ceil(Date.parse(iso) / 1000);
  while ((await chainTime(connection)) < target) await sleep(500);
}

/** The executor's reference: the pool's own price in USD per base token, observed 5 s ago on the cluster clock. */
async function quote(): Promise<ReferenceQuote> {
  const state = await adapter.read(vaultAddress);
  return { price: state.price, at: new Date(((await chainTime(connection)) - 5) * 1000).toISOString() };
}

async function waitForSignature(signature: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    const { value } = await connection.getSignatureStatus(signature);
    if (value?.confirmationStatus === "confirmed" || value?.confirmationStatus === "finalized") return;
    await sleep(250);
  }
  throw new Error(`${signature} did not land`);
}

async function ownerSends(tx: PreparedTx): Promise<string> {
  assert.equal(tx.signer, "owner");
  const decoded = getTransactionDecoder().decode(getBase64Encoder().encode(tx.base64));
  const signed = await partiallySignTransaction([ownerSigner.keyPair], decoded);
  const signature = await connection.sendRawTransaction(Buffer.from(getTransactionEncoder().encode(signed)));
  await waitForSignature(signature);
  return signature;
}

async function vaultAccount() {
  const info = await connection.getAccountInfo(vault, "confirmed");
  assert.ok(info);
  return decodeVault(info.data);
}

const tokens = async (account: PublicKey) =>
  Number((await connection.getTokenAccountBalance(account, "confirmed")).value.uiAmount);

/** The close, swap and open steps logged in a landed transaction, in order (the vault's and Orca's). */
async function vaultSteps(signature: string): Promise<string[]> {
  const landed = await connection.getTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  assert.ok(landed);
  return (landed.meta?.logMessages ?? [])
    .map((l) => /^Program log: Instruction: (ClosePosition|Swap|OpenPosition)$/.exec(l)?.[1])
    .filter((name) => name !== undefined);
}

before(async () => {
  for (const k of [owner, agent]) await fund(connection, payer, k.publicKey, 20 * LAMPORTS_PER_SOL);
  market = await createPairMarket(connection, payer, [owner.publicKey]);

  const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, new PublicKey(PROGRAM_ID))[0];
  vault = pda([Buffer.from("vault"), owner.publicKey.toBuffer(), market.whirlpool.toBuffer()]);
  vaultAddress = vault.toBase58();
  vaultUsdc = getAssociatedTokenAddressSync(market.usdc, vault, true);
  vaultBase = getAssociatedTokenAddressSync(market.base, vault, true);
  const from = (mint: PublicKey) => getAssociatedTokenAddressSync(mint, owner.publicKey);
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
        mintA: market.usdc,
        mintB: market.base,
        vault,
        solVault: pda([Buffer.from("sol"), vault.toBuffer()]),
        vaultTokenA: vaultUsdc,
        vaultTokenB: vaultBase,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction(),
    await program.methods
      .deposit(new BN((1_000n * UNIT).toString()))
      .accountsPartial({
        owner: owner.publicKey,
        vault,
        from: from(market.usdc),
        to: vaultUsdc,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction(),
    await program.methods
      .deposit(new BN((4_000n * UNIT).toString()))
      .accountsPartial({
        owner: owner.publicKey,
        vault,
        from: from(market.base),
        to: vaultBase,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction(),
  ]);

  ownerSigner = await createKeyPairSignerFromBytes(owner.secretKey);
  adapter = new SolanaVaultProgram({
    rpc: url,
    agent: await createKeyPairSignerFromBytes(agent.secretKey),
    usdMints: [market.usdc.toBase58()],
  });
});

test("a vault without SOL: listed and read with its base token as the port's sol side", async () => {
  assert.deepEqual(await adapter.list(), [vaultAddress]);
  const state = await adapter.read(vaultAddress);
  const base = market.base.toBase58();
  assert.deepEqual(state.mints, { sol: base, usdc: market.usdc.toBase58(), jitoSol: null });
  assert.deepEqual(state.decimals, { base: 6, quote: 6 });
  assert.equal(state.name, `${base.slice(0, 4)}…${base.slice(-4)}/USDC`);
  close(state.price, 0.5, 0.001, "price, USDC per base token");
  assert.deepEqual(state.holdings, {
    lpSol: 0,
    usdc: 1_000,
    lpUsdc: 0,
    jitoSol: 0,
    jitoSolInSol: 0,
    idleSol: 4_000,
  });
  close(state.valueUsd, 3_000, 5, "valueUsd");
  assert.deepEqual(state.range, { lower: 0, upper: 0 });

  // Without the USD mint the pair has no base: the read throws, and the agent's vault list leaves it out.
  const unaware = new SolanaVaultProgram({ rpc: url, agent: await createKeyPairSignerFromBytes(agent.secretKey) });
  await assert.rejects(unaware.read(vaultAddress), /has neither SOL nor one USD token/);
  // No SOL, no staking.
  await assert.rejects(adapter.prepare(vaultAddress, { kind: "stake", sol: 1 }, "owner", null), /holds no SOL/);
  await assert.rejects(adapter.prepare(vaultAddress, { kind: "unstake", sol: 1 }, "owner", null), /holds no SOL/);
});

test("owner's swap: sell_sol sells the base token, sized in its own decimals at the pool price", async () => {
  const before = { base: await tokens(vaultBase), usdc: await tokens(vaultUsdc) };
  const action: ProgramAction = { kind: "swap", side: "sell_sol", amountUsd: 50 };
  const signature = await ownerSends(await adapter.prepare(vaultAddress, action, "owner", null));
  const expected = { vault: vaultAddress, owner: owner.publicKey.toBase58(), action };
  assert.equal(await adapter.confirmOwnerTx(signature, expected), "confirmed");
  assert.equal(
    await adapter.confirmOwnerTx(signature, { ...expected, action: { ...action, side: "buy_sol" } }),
    "mismatch",
  );
  const after = { base: await tokens(vaultBase), usdc: await tokens(vaultUsdc) };
  close(before.base - after.base, 100, 0.01, "base tokens sold for $50");
  assert.ok(after.usdc - before.usdc > 49 && after.usdc - before.usdc < 50, `USDC in ${after.usdc - before.usdc}`);
});

test("owner's first range on a pair without SOL: one transaction, checked like a SOL vault's", async () => {
  const before = await adapter.read(vaultAddress);
  const action: ProgramAction = { kind: "move_range", lower: 0.4, upper: 0.6 };
  const signature = await ownerSends(await adapter.prepare(vaultAddress, action, "owner", null));
  const expected = { vault: vaultAddress, owner: owner.publicKey.toBase58(), action };
  assert.equal(await adapter.confirmOwnerTx(signature, expected), "confirmed");
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, action: { ...action, upper: 0.7 } }), "mismatch");

  const state = await adapter.read(vaultAddress);
  // Widened out to tick spacings, in USDC per base token.
  assert.ok(state.range.lower <= 0.4 && state.range.lower > 0.396, `lower ${state.range.lower}`);
  assert.ok(state.range.upper >= 0.6 && state.range.upper < 0.604, `upper ${state.range.upper}`);
  assert.ok(state.holdings.lpSol > 1_000, `lpSol ${state.holdings.lpSol}`);
  assert.ok((state.holdings.lpUsdc ?? 0) > 500, `lpUsdc ${state.holdings.lpUsdc}`);
  const idleUsd = (await tokens(vaultBase)) * state.price + (await tokens(vaultUsdc));
  assert.ok(idleUsd < 0.1 * before.valueUsd, `idle $${idleUsd}`);
  close(state.valueUsd, before.valueUsd, 0.01 * before.valueUsd, "valueUsd after the first range");
});

test("agent's move without a swap on a pair without SOL: close and open only, the width kept", async () => {
  await ownerSends(await adapter.prepare(vaultAddress, { kind: "set_tier", job: "lp", tier: 2 }, "owner", null));
  const placed = await vaultAccount();
  const width = placed.tickUpper - placed.tickLower;
  const state = await adapter.read(vaultAddress);
  await waitForChain(state.readyAt.lp);

  // Two spacings down in pool ticks (base per USDC) is up in USDC per base token; the price stays inside.
  const tickLower = placed.tickLower - 2 * TICK_SPACING;
  const action: ProgramAction = {
    kind: "move_range",
    lower: usdAtTick(tickLower + width),
    upper: usdAtTick(tickLower),
    swap: false,
  };
  const tx = await adapter.prepare(vaultAddress, action, "agent", await quote());
  const simulated = await adapter.simulate(tx);
  assert.ok(simulated.ok, JSON.stringify(simulated));
  const { signature } = await adapter.send(tx);

  const after = await vaultAccount();
  assert.equal(after.tickLower, tickLower);
  assert.equal(after.tickUpper - after.tickLower, width);
  // No swap at all; the vault's close and open (Orca's own log under each with the same names).
  const steps = await vaultSteps(signature);
  assert.ok(!steps.includes("Swap"), steps.join(", "));
  assert.equal(steps[0], "ClosePosition");
  assert.equal(steps.at(-1), "OpenPosition");
  const moved = await adapter.read(vaultAddress);
  close(moved.range.lower, action.lower, 1e-9, "range lower, USDC per base token");
  close(moved.range.upper, action.upper, 1e-9, "range upper, USDC per base token");
  close(moved.valueUsd, state.valueUsd, 0.005 * state.valueUsd, "valueUsd after the move");
  assert.ok(Date.parse(moved.lastActionAt.lp ?? "") > Date.parse(state.lastActionAt.lp ?? ""));
});

test("agent's close_range on a pair without SOL: the budget, kept in token B (the base token), read in USD", async () => {
  const state = await adapter.read(vaultAddress);
  await waitForChain(state.readyAt.lp);
  const lpUsd = state.holdings.lpSol * state.price + (state.holdings.lpUsdc ?? 0);
  const tx = await adapter.prepare(vaultAddress, { kind: "close_range" }, "agent", await quote());
  const simulated = await adapter.simulate(tx);
  assert.ok(simulated.ok, JSON.stringify(simulated));
  await adapter.send(tx);

  const out = await adapter.read(vaultAddress);
  assert.equal(out.positionOpen, false);
  assert.equal(out.holdings.lpSol, 0);
  close(out.moveBudgetUsd ?? 0, lpUsd, 0.002 * lpUsd, "moveBudgetUsd = what the close took out");
  close(out.valueUsd, state.valueUsd, 0.002 * state.valueUsd, "valueUsd out of the pool");
});
