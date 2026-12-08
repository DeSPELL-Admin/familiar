/**
 * Client checks that need no Solana toolchain (they run in CI): the hand-written Vault decoder against Anchor's own
 * Borsh coder for the IDL, PDAs against web3.js, the reference price helpers, and reading errors from logs.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import anchor from "@anchor-lang/core";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  decodeVault,
  ERROR_CODES,
  errorFromLogs,
  errorName,
  findSolVaultPda,
  findVaultPda,
  idl,
  NAMED_ERRORS,
  PROGRAM_ID,
  priceFromSqrtPriceX64,
  reference,
  referenceSqrtPriceX64,
} from "./index.ts";

const { BN, BorshAccountsCoder } = anchor;

const key = () => Keypair.generate().publicKey;

test("decodeVault reads every field the way Anchor's coder writes it", async () => {
  const jobs = [0, 1, 2, 3].map((i) => ({
    tier: i,
    cap: 3 - i,
    cooldowns: [1_800 + i, 900 + i, 300 + i],
    last_action_at: new BN(1_796_000_000 + i),
  }));
  const vault = {
    owner: key(),
    agent: key(),
    whirlpool: key(),
    mint_a: key(),
    mint_b: key(),
    decimals_a: 9,
    decimals_b: 6,
    token_a: key(),
    token_b: key(),
    allowed_programs: [key(), key()],
    stake_pool: key(),
    lst_mint: key(),
    lst_account: key(),
    jobs,
    max_reference_age_secs: 120,
    max_reference_deviation_bps: 200,
    paused: true,
    position: key(),
    position_mint: key(),
    position_funder: key(),
    has_range: true,
    tick_lower: -19_648,
    tick_upper: -18_368,
    lp_swap_used: true,
    bump: 254,
    sol_bump: 253,
    move_budget: new BN("340282366920938463463374607431768211455"),
    reserved: new Array(48).fill(0),
  };
  const coder = new BorshAccountsCoder(idl as never);
  const data = await coder.encode("Vault", vault);
  const decoded = decodeVault(data);

  const b58 = (k: PublicKey) => k.toBase58();
  assert.equal(decoded.owner, b58(vault.owner));
  assert.equal(decoded.agent, b58(vault.agent));
  assert.equal(decoded.whirlpool, b58(vault.whirlpool));
  assert.equal(decoded.mintA, b58(vault.mint_a));
  assert.equal(decoded.mintB, b58(vault.mint_b));
  assert.deepEqual([decoded.decimalsA, decoded.decimalsB], [9, 6]);
  assert.equal(decoded.tokenA, b58(vault.token_a));
  assert.equal(decoded.tokenB, b58(vault.token_b));
  assert.deepEqual(decoded.allowedPrograms, vault.allowed_programs.map(b58));
  assert.equal(decoded.stakePool, b58(vault.stake_pool));
  assert.equal(decoded.lstMint, b58(vault.lst_mint));
  assert.equal(decoded.lstAccount, b58(vault.lst_account));
  assert.deepEqual(
    [decoded.jobs.lp, decoded.jobs.rebalance, decoded.jobs.hedge, decoded.jobs.lst],
    jobs.map((j) => ({
      tier: j.tier,
      cap: j.cap,
      cooldowns: j.cooldowns,
      lastActionAt: BigInt(j.last_action_at.toString()),
    })),
  );
  assert.equal(decoded.maxReferenceAgeSecs, 120);
  assert.equal(decoded.maxReferenceDeviationBps, 200);
  assert.equal(decoded.paused, true);
  assert.equal(decoded.position, b58(vault.position));
  assert.equal(decoded.positionMint, b58(vault.position_mint));
  assert.equal(decoded.positionFunder, b58(vault.position_funder));
  assert.equal(decoded.hasRange, true);
  assert.deepEqual([decoded.tickLower, decoded.tickUpper], [-19_648, -18_368]);
  assert.equal(decoded.lpSwapUsed, true);
  assert.deepEqual([decoded.bump, decoded.solBump], [254, 253]);
  assert.equal(decoded.moveBudget, (1n << 128n) - 1n);
});

test("decodeVault refuses an account that is not a Vault", () => {
  assert.throws(() => decodeVault(new Uint8Array(600)), /not a familiar_vault Vault account/);
});

test("vault PDAs match web3.js for the program's seeds", async () => {
  const owner = key();
  const whirlpool = key();
  const program = new PublicKey(PROGRAM_ID);
  const [vault] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), owner.toBuffer(), whirlpool.toBuffer()],
    program,
  );
  const [solVault] = PublicKey.findProgramAddressSync([Buffer.from("sol"), vault.toBuffer()], program);
  const [kitVault] = await findVaultPda(owner.toBase58() as never, whirlpool.toBase58() as never);
  assert.equal(kitVault, vault.toBase58());
  assert.equal((await findSolVaultPda(kitVault))[0], solVault.toBase58());
});

test("reference price: SOL at $150 in a SOL (9) / USDC (6) pool", () => {
  const sqrt = referenceSqrtPriceX64(150, 9, 6);
  // sqrt(150 * 10^(6 - 9)) * 2^64
  const expected = BigInt(Math.floor(Math.sqrt(0.15) * 2 ** 64));
  const diff = sqrt > expected ? sqrt - expected : expected - sqrt;
  assert.ok(diff < 1n << 12n, `sqrt price off by ${diff}`);
  assert.ok(Math.abs(priceFromSqrtPriceX64(sqrt, 9, 6) - 150) < 1e-9);
  const ref = reference(150, "2026-12-08T00:00:00Z", 9, 6);
  assert.equal(ref.sqrtPriceX64, sqrt);
  assert.equal(ref.observedAt, BigInt(Date.parse("2026-12-08T00:00:00Z") / 1000));
});

test("errors: the five named errors come first, and only the vault's own failure is read from logs", () => {
  assert.deepEqual(
    NAMED_ERRORS.map((name) => ERROR_CODES[name]),
    [6000, 6001, 6002, 6003, 6004],
  );
  assert.deepEqual(NAMED_ERRORS, [
    "OverTierLimit",
    "CooldownActive",
    "ProgramNotAllowed",
    "StaleReference",
    "WidthNeedsOwner",
  ]);
  assert.equal(errorName(6004), "WidthNeedsOwner");
  assert.equal(errorName(1), null);

  const ours = [
    `Program ${PROGRAM_ID} invoke [1]`,
    "Program log: AnchorError thrown in programs/familiar_vault/src/limits.rs:61. Error Code: WidthNeedsOwner.",
    `Program ${PROGRAM_ID} failed: custom program error: 0x1774`,
  ];
  assert.equal(errorFromLogs(ours), "WidthNeedsOwner");
  // Orca failing inside the vault's call is Orca's error, not the vault's.
  const inner = [
    `Program ${PROGRAM_ID} invoke [1]`,
    "Program whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc invoke [2]",
    "Program whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc failed: custom program error: 0x1770",
    `Program ${PROGRAM_ID} failed: custom program error: 0x1770`,
  ];
  assert.equal(errorFromLogs(inner), null);
  assert.equal(errorFromLogs(["Program log: hello"]), null);
});
