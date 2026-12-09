/**
 * Out of the pool and back (DES-991): the agent closes the LP position alone and leaves its tokens idle, then puts
 * them back alone from idle without a swap, within what its close took out; the owner stepping in between leaves it
 * only its LP share; past the tier's distance the owner opens from idle with one signature. A SOL/USDC vault of its
 * own on the local validator, against the familiar_vault program as deployed. Steps share the vault and run in order.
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
import { decodeVault, type FamiliarVault, idl, PROGRAM_ID } from "../client/index.ts";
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
  fund,
  type Market,
  oracleAddress,
  readPool,
  send,
  swapTickArrays,
  TICK_SPACING,
  WHIRLPOOL_PROGRAM,
  wrapSolInstructions,
} from "./support.ts";

const { AnchorProvider, BN, Program } = anchor;

const SOL = BigInt(LAMPORTS_PER_SOL);
const USDC = 1_000_000n;
/** Cooldowns at tiers 1, 2 and 3; the LP job runs at tier 2 here (6 s, long enough to catch the clock running). */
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
let vault: PublicKey;
let vaultAddress: string;
let ownerSigner: KeyPairSigner;
let adapter: SolanaVaultProgram;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** USD per SOL at a tick of this market: 1.0001^tick raw USDC per raw SOL, times 10^(9 - 6). */
const usdAtTick = (tick: number) => 1000 * 1.0001 ** tick;

const close = (actual: number, expected: number, tolerance: number, what: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} is not within ${tolerance} of ${expected}`);

async function waitForChain(iso: string | null | undefined): Promise<void> {
  if (!iso) return;
  const target = Math.ceil(Date.parse(iso) / 1000);
  while ((await chainTime(connection)) < target) await sleep(500);
}

/** The executor's reference: the pool's own price, observed 5 s ago on the cluster clock. */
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

const ownerDoes = async (action: ProgramAction) =>
  ownerSends(await adapter.prepare(vaultAddress, action, "owner", null));

/** prepare -> simulate -> send, as the executor does; the simulated compute units too. */
async function agentDoes(action: ProgramAction): Promise<{ signature: string; units: number }> {
  const tx = await adapter.prepare(vaultAddress, action, "agent", await quote());
  const simulated = await adapter.simulate(tx);
  assert.ok(simulated.ok, `simulation failed: ${JSON.stringify(simulated)}`);
  return { signature: (await adapter.send(tx)).signature, units: simulated.units ?? 0 };
}

async function agentRefused(action: ProgramAction, name: string): Promise<void> {
  const tx = await adapter.prepare(vaultAddress, action, "agent", await quote());
  const simulated = await adapter.simulate(tx);
  assert.equal(simulated.ok, false, `expected ${name}, but the simulation went through`);
  if (!simulated.ok) assert.equal(simulated.programError, name, simulated.logs.join("\n"));
}

async function vaultAccount() {
  const info = await connection.getAccountInfo(vault, "confirmed");
  assert.ok(info);
  return decodeVault(info.data);
}

/** The close, swap and open steps logged in a landed transaction (the vault's and Orca's), in order. */
async function steps(signature: string): Promise<string[]> {
  const landed = await connection.getTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  assert.ok(landed);
  return (landed.meta?.logMessages ?? [])
    .map((l) => /^Program log: Instruction: (ClosePosition|Swap|OpenPosition)$/.exec(l)?.[1])
    .filter((name) => name !== undefined);
}

const lpUsd = (state: VaultState) => state.holdings.lpSol * state.price + (state.holdings.lpUsdc ?? 0);
const idleUsd = (state: VaultState) =>
  state.holdings.idleSol * state.price + state.holdings.usdc - (state.holdings.lpUsdc ?? 0);

/** A range of the vault's width around the pool's price, on aligned ticks, as the agent asks for it. */
async function centredRange(): Promise<{ tickLower: number; tickUpper: number; action: ProgramAction }> {
  const placed = await vaultAccount();
  const width = placed.tickUpper - placed.tickLower;
  const { tickCurrent } = await readPool(connection, market.whirlpool);
  const tickLower = Math.round((tickCurrent - width / 2) / TICK_SPACING) * TICK_SPACING;
  const tickUpper = tickLower + width;
  return {
    tickLower,
    tickUpper,
    action: { kind: "move_range", lower: usdAtTick(tickLower), upper: usdAtTick(tickUpper), swap: false },
  };
}

/** Someone else trades on the pool: `move` 0.004 buys SOL with USDC (0.4% up), -0.004 sells SOL (0.4% down). */
async function someoneTrades(move: number): Promise<void> {
  const pool = await readPool(connection, market.whirlpool);
  const sp = Number(pool.sqrtPrice) / 2 ** 64;
  const liquidity = Number(pool.liquidity);
  const buy = move > 0;
  const exact = buy ? (Math.sqrt(1 + move) - 1) * sp * liquidity : (1 / Math.sqrt(1 + move) - 1) * (liquidity / sp);
  const amount = BigInt(Math.floor(exact / 0.99));
  const payerSol = getAssociatedTokenAddressSync(NATIVE_MINT, payer.publicKey);
  const data = Buffer.alloc(42);
  Buffer.from([248, 198, 158, 145, 225, 117, 135, 200]).copy(data, 0); // sha256("global:swap")[0..8]
  data.writeBigUInt64LE(amount, 8);
  data.writeBigUInt64LE(0n, 16);
  const limit = buy ? 79226673515401279992447579055n : 4295048016n;
  data.writeBigUInt64LE(limit & 0xffff_ffff_ffff_ffffn, 24);
  data.writeBigUInt64LE(limit >> 64n, 32);
  data[40] = 1;
  data[41] = buy ? 0 : 1;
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

before(async () => {
  for (const k of [owner, agent]) await fund(connection, payer, k.publicKey, 50 * LAMPORTS_PER_SOL);
  market = await createMarket(connection, payer, [owner.publicKey], { arrays: [-1, 0, 1] });
  await send(connection, owner, wrapSolInstructions(owner.publicKey, 20n * SOL));

  const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, new PublicKey(PROGRAM_ID))[0];
  vault = pda([Buffer.from("vault"), owner.publicKey.toBuffer(), market.whirlpool.toBuffer()]);
  vaultAddress = vault.toBase58();
  const vaultTokenA = getAssociatedTokenAddressSync(NATIVE_MINT, vault, true);
  const vaultTokenB = getAssociatedTokenAddressSync(market.usdc, vault, true);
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
      .deposit(new BN((12n * SOL).toString()))
      .accountsPartial({
        owner: owner.publicKey,
        vault,
        from: from(NATIVE_MINT),
        to: vaultTokenA,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction(),
    await program.methods
      .deposit(new BN((1_500n * USDC).toString()))
      .accountsPartial({
        owner: owner.publicKey,
        vault,
        from: from(market.usdc),
        to: vaultTokenB,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction(),
  ]);
  ownerSigner = await createKeyPairSignerFromBytes(owner.secretKey);
  adapter = new SolanaVaultProgram({ rpc: url, agent: await createKeyPairSignerFromBytes(agent.secretKey) });
});

test("the agent leaves the pool alone: close only, the tokens and fees idle, the range kept for the way back", async (t) => {
  await ownerDoes({ kind: "set_tier", job: "lp", tier: 2 });
  await ownerDoes({ kind: "move_range", lower: 130, upper: 170 });
  const inPool = await adapter.read(vaultAddress);
  assert.equal(inPool.positionOpen, true);
  assert.equal(inPool.moveBudgetUsd, 0);

  // The owner's range started the LP clock: the agent waits it out (closing does not restart it).
  await agentRefused({ kind: "close_range" }, "CooldownActive");
  await waitForChain(inPool.readyAt.lp);
  const { signature, units } = await agentDoes({ kind: "close_range" });
  t.diagnostic(`close_range: ${units} compute units`);
  assert.ok(units > 0 && units < 150_000, `close_range used ${units} units`);
  const logged = await steps(signature);
  assert.ok(logged.includes("ClosePosition"), logged.join(", "));
  assert.ok(!logged.includes("OpenPosition") && !logged.includes("Swap"), logged.join(", "));

  const out = await adapter.read(vaultAddress);
  assert.equal(out.positionOpen, false);
  assert.equal(out.holdings.lpSol, 0);
  assert.equal(out.holdings.lpUsdc, 0);
  assert.deepEqual(out.range, inPool.range);
  assert.equal(out.lastActionAt.lp, inPool.lastActionAt.lp);
  close(out.valueUsd, inPool.valueUsd, 0.001 * inPool.valueUsd, "valueUsd out of the pool");
  close(out.moveBudgetUsd ?? 0, lpUsd(inPool), 0.001 * lpUsd(inPool), "moveBudgetUsd = what the close took out");
  close(idleUsd(out), out.valueUsd, 0.01, "everything idle");

  // Nothing left to close.
  await assert.rejects(adapter.prepare(vaultAddress, { kind: "close_range" }, "agent", await quote()), /no position/);
});

test("the agent puts it back alone from idle without a swap: a centred range of the same width, all of it", async (t) => {
  await someoneTrades(0.004);
  const out = await adapter.read(vaultAddress);
  const { tickLower, tickUpper, action } = await centredRange();
  const { signature } = await agentDoes(action);
  const logged = await steps(signature);
  assert.ok(logged.includes("OpenPosition"), logged.join(", "));
  assert.ok(!logged.includes("ClosePosition") && !logged.includes("Swap"), logged.join(", "));

  const placed = await vaultAccount();
  assert.equal(placed.tickLower, tickLower);
  assert.equal(placed.tickUpper, tickUpper);
  const back = await adapter.read(vaultAddress);
  assert.equal(back.positionOpen, true);
  assert.equal(back.moveBudgetUsd, 0);
  assert.ok(
    Date.parse(back.lastActionAt.lp ?? "") > Date.parse(out.lastActionAt.lp ?? ""),
    "the open restarts the clock",
  );
  close(back.valueUsd, out.valueUsd, 0.001 * out.valueUsd, "valueUsd back in the pool");
  // What did not fit stays idle: the scarcer token's leftover is what riding out a 0.1% price move keeps back.
  const idleSol = back.holdings.idleSol / (back.holdings.idleSol + back.holdings.lpSol);
  const idleUsdc = (back.holdings.usdc - (back.holdings.lpUsdc ?? 0)) / back.holdings.usdc;
  t.diagnostic(
    `idle after the reopen: ${(idleSol * 100).toFixed(2)}% of the SOL, ${(idleUsdc * 100).toFixed(2)}% of the USDC`,
  );
  assert.ok(Math.min(idleSol, idleUsdc) < 0.015, `scarcer token idle ${Math.min(idleSol, idleUsdc)}`);
});

/** Which way the price going hurts a range opened from idle alone: up when USDC is the scarcer token, down for SOL. */
function against(state: VaultState, tickLower: number, tickUpper: number): 1 | -1 {
  const sp = Math.sqrt(state.price);
  const perLiquiditySol = 1 / sp - 1 / Math.sqrt(usdAtTick(tickUpper));
  const perLiquidityUsdc = sp - Math.sqrt(usdAtTick(tickLower));
  const usdc = state.holdings.usdc - (state.holdings.lpUsdc ?? 0);
  return state.holdings.idleSol / perLiquiditySol < usdc / perLiquidityUsdc ? -1 : 1;
}

test("a reopen the price moves against before it lands fails, and the vault's next rides out more and lands", async (t) => {
  await waitForChain((await adapter.read(vaultAddress)).readyAt.lp);
  await agentDoes({ kind: "close_range" });
  const out = await adapter.read(vaultAddress);
  const { tickLower, tickUpper, action } = await centredRange();
  // 0.25% against the scarcer token: more than the first rides out (0.1%), half what the next does (0.5%).
  const move = 0.0025 * against(out, tickLower, tickUpper);

  // Built and simulated as the executor does, then someone trades before it is sent.
  const first = await adapter.prepare(vaultAddress, action, "agent", await quote());
  assert.ok((await adapter.simulate(first)).ok);
  await someoneTrades(move);
  await assert.rejects(adapter.send(first));
  assert.equal((await adapter.read(vaultAddress)).positionOpen, false);

  const second = await adapter.prepare(vaultAddress, action, "agent", await quote());
  assert.ok((await adapter.simulate(second)).ok);
  await someoneTrades(move);
  const { signature } = await adapter.send(second);
  await waitForSignature(signature);
  const back = await adapter.read(vaultAddress);
  assert.equal(back.positionOpen, true);
  const idleSol = back.holdings.idleSol / (back.holdings.idleSol + back.holdings.lpSol);
  const idleUsdc = (back.holdings.usdc - (back.holdings.lpUsdc ?? 0)) / back.holdings.usdc;
  const scarce = move < 0 ? idleSol : idleUsdc;
  t.diagnostic(
    `price ${move > 0 ? "up" : "down"} 0.25% twice; scarcer token idle after the second: ${(scarce * 100).toFixed(2)}%`,
  );
  assert.ok(scarce > 0.005 && scarce < 0.05, `scarcer token idle ${scarce}`);

  // It landed: the vault's next rides out 0.1% again (with no trade in between, under 1.5% of the scarcer token idle).
  await waitForChain(back.readyAt.lp);
  await agentDoes({ kind: "close_range" });
  await agentDoes((await centredRange()).action);
  const again = await adapter.read(vaultAddress);
  const againSol = again.holdings.idleSol / (again.holdings.idleSol + again.holdings.lpSol);
  const againUsdc = (again.holdings.usdc - (again.holdings.lpUsdc ?? 0)) / again.holdings.usdc;
  t.diagnostic(`the reopen after: ${(Math.min(againSol, againUsdc) * 100).toFixed(2)}% of the scarcer token idle`);
  assert.ok(Math.min(againSol, againUsdc) < 0.015, `scarcer token idle ${Math.min(againSol, againUsdc)}`);
});

test("the owner stepping in between the close and the reopen leaves the agent only its LP share", async () => {
  await waitForChain((await adapter.read(vaultAddress)).readyAt.lp);
  await agentDoes({ kind: "close_range" });
  assert.ok(((await adapter.read(vaultAddress)).moveBudgetUsd ?? 0) > 0);
  // Any owner setting ends the agent's move: here the same LP tier again.
  await ownerDoes({ kind: "set_tier", job: "lp", tier: 2 });
  const out = await adapter.read(vaultAddress);
  assert.equal(out.moveBudgetUsd, 0);

  const { action } = await centredRange();
  await agentDoes(action);
  const back = await adapter.read(vaultAddress);
  assert.equal(back.positionOpen, true);
  // LP tier 2 is 25% of the vault's value, of which the adapter asks for 95%.
  const share = lpUsd(back) / back.valueUsd;
  assert.ok(share > 0.1 && share <= 0.25, `LP share after the owner stepped in: ${share}`);
});

test("past the tier's distance the agent is refused, and the owner opens from idle with one signature", async () => {
  // The owner takes it out of the pool: checked against the request, not a move.
  const ownerClose = await ownerDoes({ kind: "close_range" });
  const expected = { vault: vaultAddress, owner: owner.publicKey.toBase58() };
  assert.equal(await adapter.confirmOwnerTx(ownerClose, { ...expected, action: { kind: "close_range" } }), "confirmed");
  const out = await adapter.read(vaultAddress);
  assert.equal(out.positionOpen, false);
  assert.equal(out.moveBudgetUsd, 0);
  assert.equal(
    await adapter.confirmOwnerTx(ownerClose, { ...expected, action: { kind: "move_range", lower: 140, upper: 160 } }),
    "mismatch",
  );

  // Three widths above the last range: over tier 2's two.
  await waitForChain(out.readyAt.lp);
  const placed = await vaultAccount();
  const width = placed.tickUpper - placed.tickLower;
  const tickLower = placed.tickLower + 3 * width;
  const far: ProgramAction = {
    kind: "move_range",
    lower: usdAtTick(tickLower),
    upper: usdAtTick(tickLower + width),
    swap: false,
  };
  await agentRefused(far, "OverTierLimit");

  // The signature request instead: the owner's range opens from all the idle tokens it fits.
  const signature = await ownerDoes(far);
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, action: far }), "confirmed");
  assert.equal(await adapter.confirmOwnerTx(signature, { ...expected, action: { kind: "close_range" } }), "mismatch");
  const opened = await vaultAccount();
  assert.equal(opened.tickLower, tickLower);
  assert.equal(opened.tickUpper, tickLower + width);
  const back = await adapter.read(vaultAddress);
  assert.equal(back.positionOpen, true);
  // A range above the price takes only SOL: all of it but the margin kept back for the owner (3%).
  const sol = back.holdings.lpSol / (back.holdings.lpSol + back.holdings.idleSol);
  assert.ok(sol > 0.96 && sol < 0.98, `SOL in the owner's range: ${sol}`);

  // The owner moving the range closes and opens in one transaction: not out of the pool.
  const centred = await centredRange();
  const moveBack: ProgramAction = {
    kind: "move_range",
    lower: usdAtTick(centred.tickLower),
    upper: usdAtTick(centred.tickUpper),
  };
  const moved = await ownerDoes(moveBack);
  assert.ok((await steps(moved)).includes("ClosePosition"));
  assert.equal(await adapter.confirmOwnerTx(moved, { ...expected, action: moveBack }), "confirmed");
  assert.equal(await adapter.confirmOwnerTx(moved, { ...expected, action: { kind: "close_range" } }), "mismatch");
});
