/**
 * Runs the web's two "new vault" transactions (lib/vault-tx.ts) against familiar_vault on a local validator, the way
 * Phantom would send them, and reads the vault back. Nothing touches devnet: the validator clones Orca from it once.
 *
 *   solana-test-validator --rpc-port 8941 ... --clone-upgradeable-program whirLb... --clone <Orca config> \
 *     --clone <fee tier 64> --bpf-program <familiar_vault id> familiar_vault.so
 *   node sol/web/scripts/local-vault.ts [rpc]        (default http://127.0.0.1:8941)
 *
 * Throwaway keys are made here; the owner key stands in for Phantom.
 */
import assert from "node:assert/strict";
import { decodeVault } from "@familiar/sol-program";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  type PublicKey,
  SystemProgram,
  sendAndConfirmTransaction,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { initializePoolInstruction, whirlpoolAddress } from "../../program/tests/support.ts";
import {
  associatedTokenAddress,
  createAtaIdempotent,
  createVaultInstructions,
  depositAndOpenInstructions,
  missingTickArrays,
  NATIVE_MINT,
  readDecimals,
  readWhirlpool,
  TOKEN_PROGRAM,
  type VaultPlan,
  vaultAccounts,
} from "../lib/vault-tx.ts";

const rpc = process.argv[2] ?? "http://127.0.0.1:8941";
const connection = new Connection(rpc, "confirmed");

async function send(payer: Keypair, ixs: TransactionInstruction[], signers: Keypair[] = []): Promise<string> {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = payer.publicKey;
  return sendAndConfirmTransaction(connection, tx, [payer, ...signers], { commitment: "confirmed" });
}

/** SPL Token InitializeMint2 (no freeze authority). */
function initializeMint(mint: PublicKey, decimals: number, authority: PublicKey): TransactionInstruction {
  const data = Buffer.alloc(67);
  data.writeUInt8(20, 0);
  data.writeUInt8(decimals, 1);
  authority.toBuffer().copy(data, 2);
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [{ pubkey: mint, isWritable: true, isSigner: false }],
    data,
  });
}

/** SPL Token MintTo. */
function mintTo(mint: PublicKey, to: PublicKey, authority: PublicKey, amount: bigint): TransactionInstruction {
  const data = Buffer.alloc(9);
  data.writeUInt8(7, 0);
  data.writeBigUInt64LE(amount, 1);
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: mint, isWritable: true, isSigner: false },
      { pubkey: to, isWritable: true, isSigner: false },
      { pubkey: authority, isWritable: false, isSigner: true },
    ],
    data,
  });
}

async function airdrop(to: PublicKey, sol: number) {
  const sig = await connection.requestAirdrop(to, sol * LAMPORTS_PER_SOL);
  await connection.confirmTransaction(sig, "confirmed");
}

const payer = Keypair.generate();
const owner = Keypair.generate();
const agent = Keypair.generate();
await airdrop(payer.publicKey, 100);
await airdrop(owner.publicKey, 20);

// A test USDC whose address sorts after wSOL, so the pool is SOL (A) / USDC (B) like the devnet pool.
let usdc = Keypair.generate();
while (Buffer.compare(NATIVE_MINT.toBuffer(), usdc.publicKey.toBuffer()) >= 0) usdc = Keypair.generate();
const ownerUsdc = associatedTokenAddress(usdc.publicKey, owner.publicKey);
await send(
  payer,
  [
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: usdc.publicKey,
      lamports: await connection.getMinimumBalanceForRentExemption(82),
      space: 82,
      programId: TOKEN_PROGRAM,
    }),
    initializeMint(usdc.publicKey, 6, payer.publicKey),
    createAtaIdempotent(payer.publicKey, ownerUsdc, owner.publicKey, usdc.publicKey),
    mintTo(usdc.publicKey, ownerUsdc, payer.publicKey, 1_000n * 1_000_000n),
  ],
  [usdc],
);

// The pool at $142.38 on Orca's cloned devnet config (tick spacing 64).
const [whirlpool] = whirlpoolAddress(NATIVE_MINT, usdc.publicKey);
const raw = 142.38 * 10 ** (6 - 9);
const sqrtPrice = BigInt(Math.round(Math.sqrt(raw) * 2 ** 64));
const tokenVaultA = Keypair.generate();
const tokenVaultB = Keypair.generate();
await send(
  payer,
  [
    initializePoolInstruction(
      payer.publicKey,
      NATIVE_MINT,
      usdc.publicKey,
      tokenVaultA.publicKey,
      tokenVaultB.publicKey,
      sqrtPrice,
    ),
  ],
  [tokenVaultA, tokenVaultB],
);

// What the web does once Phantom is connected: read the pool, build signature 1, then signature 2.
const pool = await readWhirlpool(connection, whirlpool);
const decimals = (await readDecimals(connection, [pool.mintA, pool.mintB])) as [number, number];
const plan: VaultPlan = {
  owner: owner.publicKey,
  agent: agent.publicKey,
  pool,
  decimals,
  caps: [2, 2, 3, 0],
  range: { lo: 135.2, hi: 149.6 },
  amounts: [1.5, 213.57],
};
const missing = await missingTickArrays(connection, plan);
const sig1 = await send(owner, createVaultInstructions(plan, missing));
console.log(`create_vault + ${missing.length} tick array(s): ${sig1}`);

const positionMint = Keypair.generate();
const tx2 = new Transaction().add(...depositAndOpenInstructions(plan, positionMint.publicKey));
tx2.feePayer = owner.publicKey;
tx2.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
const size = tx2.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
const sig2 = await sendAndConfirmTransaction(connection, tx2, [owner, positionMint], { commitment: "confirmed" });
console.log(`deposit + open_position (${size} bytes): ${sig2}`);

const { vault } = vaultAccounts(plan);
const info = await connection.getAccountInfo(vault, "confirmed");
assert.ok(info, "vault account");
const state = decodeVault(info.data);
assert.equal(state.owner, owner.publicKey.toBase58());
assert.equal(state.agent, agent.publicKey.toBase58());
assert.deepEqual([state.jobs.lp.cap, state.jobs.rebalance.cap, state.jobs.hedge.cap, state.jobs.lst.cap], [2, 2, 3, 0]);
assert.equal(state.positionMint, positionMint.publicKey.toBase58());
assert.equal(state.hasRange, true);
const nft = await connection.getTokenAccountBalance(associatedTokenAddress(positionMint.publicKey, vault));
assert.equal(nft.value.amount, "1");
console.log(
  `vault ${vault.toBase58()}: owner ok, agent ok, caps [2,2,3,0], range ticks ${state.tickLower}..${state.tickUpper}, position NFT held by the vault`,
);
