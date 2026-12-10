/**
 * Runs the vault screen's Add liquidity · Remove · Collect (lib/vault-funds.ts, DES-1017) the way Phantom would send
 * them, signed by the owner's key, and checks the vault and the wallet after each.
 *
 * Local validator: run after local-vault.ts made a vault, from inside it (`local-vault.ts --funds`), which passes its
 * throwaway owner: add 0.2 SOL and its USDC, a stranger's collect refused, collect, remove 50%, remove all.
 *
 * Devnet (one move on a rehearsal vault): the owner's key from the environment (SOLANA_PRIVATE_KEY, base58, 64 bytes;
 * never printed), the RPC from SOLANA_DEVNET_RPC_URL or the public devnet endpoint.
 *   node --env-file=<owner key file> sol/web/scripts/vault-funds.ts --vault <address> --add <a>,<b>
 *   node --env-file=<owner key file> sol/web/scripts/vault-funds.ts --vault <address> --collect
 *   node --env-file=<owner key file> sol/web/scripts/vault-funds.ts --vault <address> --remove <percent|all>
 * `--evidence <file.json>` writes what each step saw.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  sendAndConfirmTransaction,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  ALL,
  collectInstructions,
  type FundsState,
  type OwnerSend,
  positionAmounts,
  readFunds,
  runAdd,
  runCollect,
  runRemove,
} from "../lib/vault-funds.ts";
import { associatedTokenAddress, NATIVE_MINT, toRaw } from "../lib/vault-tx.ts";

type Evidence = Record<string, unknown>[];

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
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

/** Sends as `owner` with a keypair, the way Phantom signs and sends on the screen. */
function keySend(connection: Connection, owner: Keypair, sizes: number[]): OwnerSend {
  return async (ixs: TransactionInstruction[], signers: Keypair[]) => {
    const tx = new Transaction().add(...ixs);
    tx.feePayer = owner.publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
    sizes.push(tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length);
    return sendAndConfirmTransaction(connection, tx, [owner, ...signers], { commitment: "confirmed" });
  };
}

/** The owner's wallet: SOL (lamports) and token B, raw. */
async function wallet(connection: Connection, s: FundsState): Promise<[bigint, bigint]> {
  const read = async (mint: PublicKey) => {
    if (mint.equals(NATIVE_MINT)) return BigInt(await connection.getBalance(s.owner, "confirmed"));
    const ata = associatedTokenAddress(mint, s.owner);
    if (!(await connection.getAccountInfo(ata, "confirmed"))) return 0n;
    return BigInt((await connection.getTokenAccountBalance(ata, "confirmed")).value.amount);
  };
  return [await read(s.pool.mintA), await read(s.pool.mintB)];
}

function snapshot(s: FundsState, w: [bigint, bigint]) {
  const [a, b] = positionAmounts(s);
  return {
    idle: s.idle.map(String),
    position: s.position
      ? {
          address: s.position.address.toBase58(),
          liquidity: String(s.position.liquidity),
          ticks: [s.position.tickLower, s.position.tickUpper],
          amounts: [Math.floor(a), Math.floor(b)],
        }
      : null,
    wallet: w.map(String),
  };
}

async function step(
  connection: Connection,
  vault: PublicKey,
  evidence: Evidence,
  name: string,
  sizes: number[],
  run: () => Promise<unknown>,
) {
  const before = await readFunds(connection, vault);
  const wBefore = await wallet(connection, before);
  sizes.length = 0;
  const result = await run();
  const after = await readFunds(connection, vault);
  const wAfter = await wallet(connection, after);
  const row = {
    step: name,
    result,
    sizes: [...sizes],
    before: snapshot(before, wBefore),
    after: snapshot(after, wAfter),
  };
  evidence.push(row);
  console.log(`${name}: ${JSON.stringify({ result, sizes })}`);
  console.log(`  before ${JSON.stringify(row.before)}`);
  console.log(`  after  ${JSON.stringify(row.after)}`);
  return { before, after, wBefore, wAfter };
}

/** The local sequence, on a vault local-vault.ts just made with a position open. */
export async function rehearseFunds(connection: Connection, owner: Keypair, vault: PublicKey, out: string | null) {
  const evidence: Evidence = [];
  const sizes: number[] = [];
  const send = keySend(connection, owner, sizes);
  const s0 = await readFunds(connection, vault);
  assert.ok(s0.position, "local-vault.ts opens a position");
  const liquidity0 = s0.position.liquidity;
  const sp = Number(s0.pool.sqrtPriceX64) / 2 ** 64;
  const price = sp * sp * 10 ** (s0.decimals[0] - s0.decimals[1]);

  // Add 0.2 SOL and its USDC: both leave the wallet, the position grows.
  const addWhole: [number, number] = [0.2, Math.round(0.2 * price * 100) / 100];
  const add: [bigint, bigint] = [toRaw(addWhole[0], s0.decimals[0]), toRaw(addWhole[1], s0.decimals[1])];
  const a = await step(connection, vault, evidence, "add", sizes, () =>
    runAdd(connection, vault, owner.publicKey, addWhole, send),
  );
  assert.ok(a.after.position && a.after.position.liquidity > liquidity0, "the position grew");
  assert.equal(a.wBefore[1] - a.wAfter[1], add[1], "the USDC left the wallet");
  // The SOL left with the fee; closing the wrap account gives back its rent (an earlier deposit's too).
  const solLeft = a.wBefore[0] - a.wAfter[0];
  assert.ok(solLeft > add[0] - 5_000_000n && solLeft < add[0] + 5_000_000n, `the SOL left the wallet (${solLeft})`);

  // A stranger can't collect (the program refuses anyone but the owner and the agent).
  const stranger = Keypair.generate();
  await connection.confirmTransaction(
    await connection.requestAirdrop(stranger.publicKey, LAMPORTS_PER_SOL),
    "confirmed",
  );
  const s1 = await readFunds(connection, vault);
  const mint = Keypair.generate();
  const strangerTx = new Transaction().add(
    ...collectInstructions({ ...s1, owner: stranger.publicKey }, mint.publicKey).ixs,
  );
  await assert.rejects(
    sendAndConfirmTransaction(connection, strangerTx, [stranger, mint]),
    "a stranger's collect fails",
  );
  evidence.push({ step: "stranger-collect", result: "refused" });
  console.log("stranger-collect: refused");
  await assert.rejects(
    runCollect(connection, vault, stranger.publicKey, keySend(connection, stranger, [])),
    /only the vault's owner/,
  );

  // Collect: same range, nearly all the liquidity, a new position.
  const c = await step(connection, vault, evidence, "collect", sizes, () =>
    runCollect(connection, vault, owner.publicKey, send),
  );
  assert.ok(c.before.position && c.after.position);
  assert.notEqual(c.after.position.address.toBase58(), c.before.position.address.toBase58());
  assert.deepEqual(
    [c.after.position.tickLower, c.after.position.tickUpper],
    [c.before.position.tickLower, c.before.position.tickUpper],
  );
  const l1 = c.before.position.liquidity;
  assert.equal(c.after.position.liquidity, l1 - (l1 + 9_999n) / 10_000n);

  // Remove 50%: two signatures; about half the liquidity stays.
  const r = await step(connection, vault, evidence, "remove-50", sizes, () =>
    runRemove(connection, vault, owner.publicKey, 5_000, send),
  );
  assert.ok(r.before.position && r.after.position);
  const half = r.before.position.liquidity / 2n;
  assert.ok(r.after.position.liquidity <= half && r.after.position.liquidity >= (half * 9_998n) / 10_000n);
  assert.ok(r.wAfter[1] > r.wBefore[1], "USDC came back");
  assert.ok(r.wAfter[0] > r.wBefore[0], "SOL came back, unwrapped");

  // Remove all: no position, nothing idle, everything in the wallet.
  const all = await step(connection, vault, evidence, "remove-all", sizes, () =>
    runRemove(connection, vault, owner.publicKey, ALL, send),
  );
  assert.equal(all.after.position, null);
  assert.deepEqual(all.after.idle, [0n, 0n]);
  assert.ok(all.wAfter[1] > all.wBefore[1]);
  if (out) writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log("vault funds: add, stranger refused, collect, remove 50%, remove all: ok");
}

// ---------------------------------------------------------------------------------------------------------- devnet

function flag(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return null;
  const next = process.argv[i + 1];
  return next && !next.startsWith("--") ? next : "true";
}

async function devnetMove() {
  const vaultArg = flag("vault");
  if (!vaultArg) throw new Error("--vault <address> is required");
  const encoded = process.env.SOLANA_PRIVATE_KEY?.trim();
  if (!encoded) throw new Error("the owner's key comes from SOLANA_PRIVATE_KEY (pass it with --env-file)");
  const bytes = fromBase58(encoded);
  if (bytes.length !== 64) throw new Error(`the key must be 64 bytes in base58, got ${bytes.length}`);
  const owner = Keypair.fromSecretKey(bytes);
  const rpc = process.env.SOLANA_DEVNET_RPC_URL?.trim() || "https://api.devnet.solana.com";
  const connection = new Connection(rpc, "confirmed");
  const vault = new PublicKey(vaultArg);
  const evidence: Evidence = [];
  const sizes: number[] = [];
  const send = keySend(connection, owner, sizes);
  const add = flag("add");
  const remove = flag("remove");
  if (add) {
    const [x, y] = add.split(",").map(Number);
    if (!(x !== undefined && y !== undefined && x >= 0 && y >= 0)) throw new Error("--add <a>,<b> in whole tokens");
    await step(connection, vault, evidence, "add", sizes, () =>
      runAdd(connection, vault, owner.publicKey, [x, y], send),
    );
  } else if (flag("collect")) {
    await step(connection, vault, evidence, "collect", sizes, () =>
      runCollect(connection, vault, owner.publicKey, send),
    );
  } else if (remove) {
    const share = remove === "all" ? ALL : Math.round(Number(remove) * 100);
    if (!(share > 0 && share <= ALL)) throw new Error("--remove <percent 1-100|all>");
    await step(connection, vault, evidence, `remove-${remove}`, sizes, () =>
      runRemove(connection, vault, owner.publicKey, share, send),
    );
  } else throw new Error("one of --add <a>,<b>, --collect, --remove <percent|all>");
  const out = flag("evidence");
  if (out) writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
}

if (process.argv[1]?.endsWith("vault-funds.ts")) await devnetMove();
