import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { BorshInstructionCoder } from "@anchor-lang/core";
import { idl } from "@familiar/sol-program";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  associatedTokenAddress,
  createVaultInstructions,
  DEVNET_STAKE_POOL,
  decodeWhirlpool,
  depositAndOpenInstructions,
  liquidityFor,
  NATIVE_MINT,
  priceToTick,
  rangeTickArrays,
  rangeTicks,
  STAKE_POOL_PROGRAM,
  tickArrayStart,
  toRaw,
  VAULT_PROGRAM,
  type VaultPlan,
  vaultAccounts,
  vaultInstruction,
} from "./vault-tx.ts";

// Anchor's own coder decodes what we encode: the same bytes the program reads.
const coder = new BorshInstructionCoder(idl as never);
const decode = (data: Buffer) => {
  const out = coder.decode(data);
  assert.ok(out, "Anchor decodes the instruction");
  return out as { name: string; data: Record<string, unknown> };
};
const text = (v: unknown) => String(v);

const key = (n: number) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? n : 7)));
const USDC = key(2);
const pool = {
  address: key(3),
  tickSpacing: 64,
  // SOL at $142.38: raw price 142.38e6 / 1e9.
  sqrtPriceX64: BigInt(Math.round(Math.sqrt(0.14238) * 2 ** 64)),
  tickCurrent: -19_493,
  mintA: NATIVE_MINT,
  mintB: USDC,
  vaultA: key(4),
  vaultB: key(5),
};
const plan: VaultPlan = {
  owner: key(1),
  agent: key(9),
  pool,
  decimals: [9, 6],
  caps: [2, 2, 3, 0],
  range: { lo: 135.2, hi: 149.6 },
  amounts: [1.5, 213.57],
};

describe("vault instructions", () => {
  it("create_vault carries the caps, the default cooldowns and the reference limits", () => {
    const [ix, ...rest] = createVaultInstructions(plan, []);
    assert.equal(rest.length, 0);
    assert.ok(ix);
    assert.ok(ix.programId.equals(VAULT_PROGRAM));
    const { name, data } = decode(ix.data);
    assert.equal(name, "create_vault");
    const s = data.settings as Record<string, unknown>;
    assert.equal(text(s.agent), plan.agent.toBase58());
    assert.deepEqual(s.caps, [2, 2, 3, 0]);
    assert.deepEqual(s.cooldowns, Array(4).fill([1800, 900, 300]));
    assert.equal(s.max_reference_age_secs, 120);
    assert.equal(s.max_reference_deviation_bps, 200);
    const a = vaultAccounts(plan);
    assert.deepEqual(
      ix.keys.map((k) => [k.pubkey.toBase58(), k.isWritable, k.isSigner]),
      [
        [plan.owner.toBase58(), true, true],
        [pool.address.toBase58(), false, false],
        [NATIVE_MINT.toBase58(), false, false],
        [USDC.toBase58(), false, false],
        [a.vault.toBase58(), true, false],
        [a.solVault.toBase58(), false, false],
        [a.vaultTokenA.toBase58(), true, false],
        [a.vaultTokenB.toBase58(), true, false],
        ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", false, false],
        ["ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", false, false],
        ["11111111111111111111111111111111", false, false],
      ],
    );
  });

  it("adds an Orca tick array init for each missing array", () => {
    const starts = rangeTickArrays(plan);
    const ixs = createVaultInstructions(plan, starts);
    assert.equal(ixs.length, 1 + starts.length);
    for (const ix of ixs.slice(1)) assert.equal(ix.programId.toBase58(), "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
  });

  it("with the LST job on, sets our devnet stake pool in the same signature and still fits one transaction", () => {
    // A wide range needs two new tick arrays: the largest signature 1.
    const withStake: VaultPlan = { ...plan, caps: [2, 2, 3, 2], stake: DEVNET_STAKE_POOL, range: { lo: 90, hi: 220 } };
    const starts = rangeTickArrays(withStake);
    assert.equal(starts.length, 2);
    const ixs = createVaultInstructions(withStake, starts);
    assert.deepEqual(
      ixs.filter((ix) => ix.programId.equals(VAULT_PROGRAM)).map((ix) => decode(ix.data).name),
      ["create_vault", "set_stake_pool"],
    );
    const set = ixs[1];
    assert.ok(set);
    const a = vaultAccounts(withStake);
    const keys = set.keys.map((k) => [k.pubkey.toBase58(), k.isWritable, k.isSigner]);
    assert.deepEqual(keys.slice(0, 5), [
      [plan.owner.toBase58(), true, true],
      [a.vault.toBase58(), true, false],
      [DEVNET_STAKE_POOL.stakePool.toBase58(), false, false],
      [DEVNET_STAKE_POOL.poolMint.toBase58(), false, false],
      [associatedTokenAddress(DEVNET_STAKE_POOL.poolMint, a.vault).toBase58(), true, false],
    ]);
    const tx = new Transaction({
      feePayer: plan.owner,
      recentBlockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi",
    });
    tx.add(...ixs);
    const size = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
    assert.ok(size <= 1232, `signature 1 is ${size} bytes`);
  });

  it("leaves the stake pool out when the LST job is off, there is none, or the pool has no SOL", () => {
    const off = createVaultInstructions({ ...plan, caps: [2, 2, 3, 0], stake: DEVNET_STAKE_POOL }, []);
    const none = createVaultInstructions({ ...plan, caps: [2, 2, 3, 2], stake: null }, []);
    const noSol = createVaultInstructions(
      { ...plan, pool: { ...pool, mintA: key(7) }, caps: [2, 2, 3, 2], stake: DEVNET_STAKE_POOL },
      [],
    );
    assert.equal(off.length, 1);
    assert.equal(none.length, 1);
    assert.equal(noSol.length, 1);
  });

  it("names the stake pool recorded in sol/devnet/deployments/stake-devnet.json", () => {
    const recorded = JSON.parse(
      readFileSync(new URL("../../devnet/deployments/stake-devnet.json", import.meta.url), "utf8"),
    ) as { stakePool: string; poolMint: string; program: string };
    assert.equal(DEVNET_STAKE_POOL.stakePool.toBase58(), recorded.stakePool);
    assert.equal(DEVNET_STAKE_POOL.poolMint.toBase58(), recorded.poolMint);
    assert.equal(STAKE_POOL_PROGRAM.toBase58(), recorded.program);
  });

  it("wraps SOL, deposits both tokens and opens the position as the owner", () => {
    const mint = Keypair.generate().publicKey;
    const ixs = depositAndOpenInstructions(plan, mint);
    // create wSOL account, transfer, sync, deposit A, deposit B, open_position
    assert.equal(ixs.length, 6);
    const vaultIxs = ixs.filter((ix) => ix.programId.equals(VAULT_PROGRAM)).map((ix) => decode(ix.data));
    assert.deepEqual(
      vaultIxs.map((x) => x.name),
      ["deposit", "deposit", "open_position"],
    );
    assert.equal(text(vaultIxs[0]?.data.amount), "1500000000");
    assert.equal(text(vaultIxs[1]?.data.amount), "213570000");
    const open = vaultIxs[2]?.data ?? {};
    const [lower, upper] = rangeTicks(plan);
    assert.equal(open.tick_lower, lower);
    assert.equal(open.tick_upper, upper);
    assert.equal(open.reference, null);
    assert.equal(text(open.token_max_a), "1500000000");
    assert.equal(
      text(open.liquidity),
      liquidityFor(1_500_000_000n, 213_570_000n, pool.sqrtPriceX64, lower, upper).toString(),
    );
    const openIx = ixs.at(-1);
    assert.ok(openIx);
    const signers = openIx.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58());
    assert.deepEqual(signers, [plan.owner.toBase58(), mint.toBase58()]);
  });

  it("refuses an instruction it does not know or an account left out", () => {
    assert.throws(() => vaultInstruction("drain", {}, {}), /no instruction drain/);
    assert.throws(
      () => vaultInstruction("set_paused", { paused: true }, { authority: plan.owner }),
      /missing account vault/,
    );
  });
});

describe("range math", () => {
  it("puts the range on the pool's tick spacing, lower down and upper up", () => {
    const [lower, upper] = rangeTicks(plan);
    assert.ok(Number.isInteger(lower / 64));
    assert.ok(Number.isInteger(upper / 64));
    const price = (t: number) => 1.0001 ** t * 1e3;
    assert.ok(price(lower) <= 135.2 && price(lower + 64) > 135.2);
    assert.ok(price(upper) >= 149.6 && price(upper - 64) < 149.6);
  });

  it("finds tick array starts on 88 spacings", () => {
    assert.equal(tickArrayStart(-19_493, 64), -22_528);
    assert.equal(tickArrayStart(0, 64), 0);
    assert.equal(tickArrayStart(5_631, 64), 0);
    assert.equal(tickArrayStart(5_632, 64), 5_632);
  });

  it("an exact tick stays put", () => {
    assert.equal(priceToTick(1, 6, 6, 64, false), 0);
    assert.equal(priceToTick(1, 6, 6, 64, true), 0);
  });

  it("converts whole tokens to raw units without float drift", () => {
    assert.equal(toRaw(0.1, 9), 100_000_000n);
    assert.equal(toRaw(213.57, 6), 213_570_000n);
    assert.equal(toRaw(0, 6), 0n);
  });

  it("reads Orca's Whirlpool layout", () => {
    const d = new Uint8Array(653);
    const v = new DataView(d.buffer);
    v.setUint16(41, 64, true);
    v.setBigUint64(65, 123n, true);
    v.setInt32(81, -19_493, true);
    d.set(NATIVE_MINT.toBytes(), 101);
    d.set(pool.vaultA.toBytes(), 133);
    d.set(USDC.toBytes(), 181);
    d.set(pool.vaultB.toBytes(), 213);
    const w = decodeWhirlpool(pool.address, d);
    assert.equal(w.tickSpacing, 64);
    assert.equal(w.sqrtPriceX64, 123n);
    assert.equal(w.tickCurrent, -19_493);
    assert.ok(w.mintA.equals(NATIVE_MINT));
    assert.ok(w.mintB.equals(USDC));
    assert.ok(w.vaultB.equals(pool.vaultB));
  });
});
