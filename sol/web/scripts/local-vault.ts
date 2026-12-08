/**
 * Runs the web's two "new vault" transactions (lib/vault-tx.ts) the way Phantom would send them, then reads the vault
 * back: create_vault (+ tick arrays), then deposit + open_position.
 *
 * Local validator (default): throwaway keys, a fresh test USDC and a SOL/USDC pool on Orca's cloned devnet config.
 *   solana-test-validator --rpc-port 8941 ... --clone-upgradeable-program whirLb... --clone <Orca config> \
 *     --clone <fee tier 64> --bpf-program <familiar_vault id> familiar_vault.so
 *   node sol/web/scripts/local-vault.ts [rpc]        (default http://127.0.0.1:8941)
 *
 * Devnet (the 962 rehearsal): our pool and test USDC from sol/devnet/deployments/devnet.json; the owner is the team key
 * (SOLANA_PRIVATE_KEY or CAPTURE_SOLANA_PRIVATE_KEY, base58, 64 bytes), which needs devnet SOL and test USDC. The key is
 * read from the environment only and never printed; the RPC is SOLANA_DEVNET_RPC_URL or the public devnet endpoint.
 *   node --env-file=<team key file> sol/web/scripts/local-vault.ts --cluster devnet [--sol 0.05] [--agent <pubkey>]
 *   node sol/web/scripts/local-vault.ts --cluster devnet --dry-run     (reads the pool and builds both transactions
 *                                                                       for a throwaway owner; sends nothing)
 * The agent key is --agent, else SOL_AGENT_ADDRESS, else a throwaway key (the agent then can't act for the vault).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeVault } from "@familiar/sol-program";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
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

// ------------------------------------------------------------------------------------------------------- options

function flag(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return null;
  const next = process.argv[i + 1];
  return next && !next.startsWith("--") ? next : "true";
}

const devnet = flag("cluster") === "devnet";
const dryRun = flag("dry-run") !== null;
if (!devnet && flag("cluster") !== null && flag("cluster") !== "localnet")
  throw new Error(`Unknown --cluster "${flag("cluster")}": use localnet or devnet`);
const positional = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));
const rpc = devnet
  ? process.env.SOLANA_DEVNET_RPC_URL?.trim() || "https://api.devnet.solana.com"
  : (positional ?? "http://127.0.0.1:8941");
const connection = new Connection(rpc, "confirmed");
/** The RPC's origin only: a keyed URL may carry its key in the path or query. */
const rpcShown = (() => {
  try {
    return new URL(rpc).origin;
  } catch {
    return "(invalid RPC URL)";
  }
})();

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58 to bytes (the team key's format, as Phantom and solana-keygen export it). */
function fromBase58(text: string): Uint8Array {
  let n = 0n;
  for (const c of text) {
    const v = BASE58.indexOf(c);
    if (v < 0) throw new Error("The key isn’t base58");
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of text) {
    if (c !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** The team key from the environment (never printed), as sol/devnet's scripts read it. */
function teamKey(): Keypair {
  const encoded = (process.env.SOLANA_PRIVATE_KEY || process.env.CAPTURE_SOLANA_PRIVATE_KEY)?.trim();
  if (!encoded)
    throw new Error("devnet needs SOLANA_PRIVATE_KEY or CAPTURE_SOLANA_PRIVATE_KEY (pass it with --env-file)");
  const bytes = fromBase58(encoded);
  if (bytes.length !== 64) throw new Error(`The devnet key must be 64 bytes in base58, got ${bytes.length}`);
  return Keypair.fromSecretKey(bytes);
}

function agentKey(): PublicKey {
  const given = flag("agent") ?? process.env.SOL_AGENT_ADDRESS?.trim();
  if (given && given !== "true") return new PublicKey(given);
  console.log("agent: a throwaway key (pass --agent or SOL_AGENT_ADDRESS for the real agent)");
  return Keypair.generate().publicKey;
}

// ----------------------------------------------------------------------------------------------------- helpers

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

/** Token B for `sol` of token A at `price`, so both sides fill a range centred on the price (SOL / USDC). */
const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;

// -------------------------------------------------------------------------------------------------------- setup

/** A fresh test USDC and SOL/USDC pool at $142.38 on the local validator, with throwaway owner and payer. */
async function localSetup(): Promise<{ owner: Keypair; whirlpool: PublicKey; agent: PublicKey; sol: number }> {
  const payer = Keypair.generate();
  const owner = Keypair.generate();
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
  return { owner, whirlpool, agent: Keypair.generate().publicKey, sol: 1.5 };
}

/** Our devnet pool (962's deployment record) and the team key as owner; a throwaway owner on --dry-run. */
function devnetSetup(): { owner: Keypair; whirlpool: PublicKey; agent: PublicKey; sol: number } {
  const deployment = JSON.parse(
    readFileSync(new URL("../../devnet/deployments/devnet.json", import.meta.url), "utf8"),
  ) as { pool: string };
  const sol = Number(flag("sol") ?? 0.05);
  if (!(sol > 0 && sol <= 1)) throw new Error("--sol must be above 0 and at most 1 on devnet");
  const owner = dryRun ? Keypair.generate() : teamKey();
  return { owner, whirlpool: new PublicKey(deployment.pool), agent: agentKey(), sol };
}

// ---------------------------------------------------------------------------------------------------------- run

console.log(`${devnet ? "devnet" : "local validator"} · ${rpcShown}${dryRun ? " · dry run, nothing is sent" : ""}`);
const { owner, whirlpool, agent, sol } = devnet ? devnetSetup() : await localSetup();

// What the web does once Phantom is connected: read the pool, build signature 1, then signature 2.
const pool = await readWhirlpool(connection, whirlpool);
const decimals = (await readDecimals(connection, [pool.mintA, pool.mintB])) as [number, number];
const sqrt = Number(pool.sqrtPriceX64) / 2 ** 64;
const price = sqrt * sqrt * 10 ** (decimals[0] - decimals[1]);
// A range 5% each side of the pool price; at its centre both sides are worth about the same.
const range = { lo: round(price * 0.95, 2), hi: round(price * 1.05, 2) };
const plan: VaultPlan = {
  owner: owner.publicKey,
  agent,
  pool,
  decimals,
  caps: [2, 2, 3, 0],
  range,
  amounts: [sol, round(sol * price * 1.02, 2)],
};
console.log(
  `pool ${whirlpool.toBase58()} at ${price.toFixed(2)} · range ${range.lo}–${range.hi} · ${plan.amounts[0]} SOL + ${plan.amounts[1]} USDC`,
);
const missing = await missingTickArrays(connection, plan);
const positionMint = Keypair.generate();
const tx1 = new Transaction().add(...createVaultInstructions(plan, missing));
const tx2 = new Transaction().add(...depositAndOpenInstructions(plan, positionMint.publicKey));
for (const tx of [tx1, tx2]) {
  tx.feePayer = owner.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
}
const sizes = [tx1, tx2].map((tx) => tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length);
console.log(`signature 1: create_vault + ${missing.length} tick array(s), ${sizes[0]} bytes`);
console.log(`signature 2: deposit + open_position, ${sizes[1]} bytes`);
if (dryRun) {
  console.log(`vault would be ${vaultAccounts(plan).vault.toBase58()}; nothing sent`);
  process.exit(0);
}

const sig1 = await sendAndConfirmTransaction(connection, tx1, [owner], { commitment: "confirmed" });
console.log(`create_vault: ${sig1}`);
tx2.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
const sig2 = await sendAndConfirmTransaction(connection, tx2, [owner, positionMint], { commitment: "confirmed" });
console.log(`deposit + open_position: ${sig2}`);

const { vault } = vaultAccounts(plan);
const info = await connection.getAccountInfo(vault, "confirmed");
assert.ok(info, "vault account");
const state = decodeVault(info.data);
assert.equal(state.owner, owner.publicKey.toBase58());
assert.equal(state.agent, agent.toBase58());
assert.deepEqual([state.jobs.lp.cap, state.jobs.rebalance.cap, state.jobs.hedge.cap, state.jobs.lst.cap], [2, 2, 3, 0]);
assert.equal(state.positionMint, positionMint.publicKey.toBase58());
assert.equal(state.hasRange, true);
const nft = await connection.getTokenAccountBalance(associatedTokenAddress(positionMint.publicKey, vault));
assert.equal(nft.value.amount, "1");
console.log(
  `vault ${vault.toBase58()}: owner ok, agent ok, caps [2,2,3,0], range ticks ${state.tickLower}..${state.tickUpper}, position NFT held by the vault`,
);
if (devnet) console.log(`https://explorer.solana.com/address/${vault.toBase58()}?cluster=devnet`);
