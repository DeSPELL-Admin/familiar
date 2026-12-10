import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BN, BorshAccountsCoder } from "@anchor-lang/core";
import { idl } from "@familiar/sol-program";
import { Keypair, PublicKey, type Transaction } from "@solana/web3.js";
import { createDevnetVaultClient, VaultExistsError } from "./devnet-vault-client.ts";
import { existingVaults, readsVaultFirst, vaultOn, vaultStanding, vaultsOf, withOpenVault } from "./existing-vaults.ts";
import { DEFAULT_CEILINGS, DEFAULT_SWITCHES } from "./jobs.ts";
import { POOLS, poolById } from "./pools.ts";
import type { SignStep, VaultDraft } from "./vault-client.ts";
import {
  DEVNET_STAKE_POOL,
  NATIVE_MINT,
  STAKE_POOL_PROGRAM,
  setStakePoolInstruction,
  VAULT_PROGRAM,
  vaultAddress,
  WHIRLPOOL_PROGRAM,
} from "./vault-tx.ts";

const key = () => Keypair.generate().publicKey;
const coder = new BorshAccountsCoder(idl as never);

/** A familiar_vault Vault account as the program writes it, holding `position` (the default key for none). */
async function vaultData(position: PublicKey): Promise<Uint8Array> {
  const job = { tier: 0, cap: 2, cooldowns: [1_800, 900, 300], last_action_at: new BN(0) };
  return coder.encode("Vault", {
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
    stake_pool: PublicKey.default,
    lst_mint: PublicKey.default,
    lst_account: PublicKey.default,
    jobs: [job, job, job, job],
    max_reference_age_secs: 120,
    max_reference_deviation_bps: 200,
    paused: false,
    position,
    position_mint: position,
    position_funder: position,
    has_range: !position.equals(PublicKey.default),
    tick_lower: -19_648,
    tick_upper: -18_368,
    lp_swap_used: false,
    bump: 254,
    sol_bump: 253,
    move_budget: new BN(0),
    reserved: new Array(48).fill(0),
  });
}

const owner = key();
const solUsdc = poolById("sol-usdc");
const solUsdcPool = new PublicKey(solUsdc.devnetPool ?? "");
const here = vaultAddress(owner, solUsdcPool);

describe("vaultStanding (DES-1022)", () => {
  it("reads a vault holding a position as open, and an empty one as not", async () => {
    const open = vaultStanding(here, { owner: VAULT_PROGRAM, data: await vaultData(key()) });
    assert.deepEqual(open, { address: here.toBase58(), open: true });
    const empty = vaultStanding(here, { owner: VAULT_PROGRAM, data: await vaultData(PublicKey.default) });
    assert.deepEqual(empty, { address: here.toBase58(), open: false });
  });

  it("finds no vault without an account, or in one familiar_vault doesn't own (lamports sent to the address)", () => {
    assert.equal(vaultStanding(here, null), null);
    assert.equal(vaultStanding(here, { owner: PublicKey.default, data: new Uint8Array(0) }), null);
  });

  it("takes a vault account it can't read as open, so the flow sends the owner to it instead of failing there", () => {
    assert.deepEqual(vaultStanding(here, { owner: VAULT_PROGRAM, data: new Uint8Array(600) }), {
      address: here.toBase58(),
      open: true,
    });
  });
});

describe("existingVaults (DES-1022)", () => {
  it("reads the owner's vault address on every pool with a devnet pool in one call", async () => {
    const asked: PublicKey[][] = [];
    const open = await vaultData(key());
    const connection = {
      async getMultipleAccountsInfo(addresses: PublicKey[]) {
        asked.push(addresses);
        return addresses.map((a) => (a.equals(here) ? { owner: VAULT_PROGRAM, data: open } : null)) as never;
      },
    };
    const found = await existingVaults(connection, owner, POOLS);
    assert.deepEqual(found, { "sol-usdc": { address: here.toBase58(), open: true } });
    const onDevnet = POOLS.filter((p) => p.devnetPool);
    assert.equal(asked.length, 1);
    assert.deepEqual(
      asked[0]?.map((a) => a.toBase58()),
      onDevnet.map((p) => vaultAddress(owner, new PublicKey(p.devnetPool ?? "")).toBase58()),
    );
  });

  it("reads one pool's vault for the sign step, and nothing for a pool without a devnet pool", async () => {
    const asked: string[] = [];
    const empty = await vaultData(PublicKey.default);
    const connection = {
      async getAccountInfo(address: PublicKey) {
        asked.push(address.toBase58());
        return address.equals(here) ? { owner: VAULT_PROGRAM, data: empty } : null;
      },
    };
    assert.deepEqual(await vaultOn(connection as never, owner, solUsdc), { address: here.toBase58(), open: false });
    assert.equal(await vaultOn(connection as never, key(), solUsdc), null);
    assert.equal(await vaultOn(connection as never, owner, { ...solUsdc, devnetPool: null }), null);
    assert.deepEqual(asked.slice(0, 1), [here.toBase58()]);
    assert.equal(asked.length, 2);
  });

  it("asks nothing when no pool has a devnet pool", async () => {
    let calls = 0;
    const connection = {
      async getMultipleAccountsInfo() {
        calls += 1;
        return [];
      },
    };
    const none = POOLS.map((p) => ({ ...p, devnetPool: null }));
    assert.deepEqual(await existingVaults(connection, owner, none), {});
    assert.equal(calls, 0);
  });
});

describe("the devnet client's Create vault step on a pool where the wallet has a vault (DES-1022)", () => {
  const usdc = key();
  const draft: VaultDraft = {
    pool: solUsdc,
    range: { lo: 140, hi: 160 },
    amounts: [0.1, 15],
    ceilings: DEFAULT_CEILINGS,
    switches: DEFAULT_SWITCHES,
    slippagePct: 0.5,
  };
  const whirlpool = new Uint8Array(653);
  new DataView(whirlpool.buffer).setUint16(41, 64, true);
  whirlpool.set(NATIVE_MINT.toBytes(), 101);
  whirlpool.set(key().toBytes(), 133);
  whirlpool.set(usdc.toBytes(), 181);
  whirlpool.set(key().toBytes(), 213);
  const mint = (decimals: number) => {
    const d = new Uint8Array(82);
    d[44] = decimals;
    return { owner: key(), data: d };
  };

  /** A client whose chain has `vault` at this pool's vault address; `stakePool` puts our devnet stake pool there too. */
  const clientWith = (
    vault: { owner: PublicKey; data: Uint8Array } | null,
    o: { stakePool?: boolean; phantom?: "signs" | "refuses" } = {},
  ) => {
    const sent: Transaction[] = [];
    const connection = {
      async getAccountInfo(address: PublicKey) {
        if (address.equals(solUsdcPool)) return { owner: WHIRLPOOL_PROGRAM, data: whirlpool };
        if (address.equals(here)) return vault;
        if (o.stakePool && address.equals(DEVNET_STAKE_POOL.stakePool))
          return { owner: STAKE_POOL_PROGRAM, data: new Uint8Array(0) };
        return null;
      },
      async getMultipleAccountsInfo(addresses: PublicKey[]) {
        return addresses.map((a) => (a.equals(NATIVE_MINT) ? mint(9) : mint(6)));
      },
      async getLatestBlockhash() {
        return { blockhash: key().toBase58(), lastValidBlockHeight: 1 };
      },
      async confirmTransaction() {
        return { context: { slot: 1 }, value: { err: null } };
      },
    };
    const client = createDevnetVaultClient({
      connection: connection as never,
      endpoint: "https://api.devnet.solana.com",
      owner,
      agent: key(),
      sendTransaction: async (tx: Transaction) => {
        if (o.phantom === "refuses")
          throw Object.assign(new Error("User rejected the request."), { name: "WalletSignTransactionError" });
        sent.push(tx);
        return "sig";
      },
    });
    return { client, sent: () => sent.length, txs: sent };
  };
  const create: SignStep = { kind: "create", chip: "Create vault", title: "Create vault", rows: [] };

  it("stops before anything is signed when that vault holds a position, naming the vault", async () => {
    const { client, sent } = clientWith({ owner: VAULT_PROGRAM, data: await vaultData(key()) });
    await assert.rejects(client.signStep(create, draft), (error: unknown) => {
      assert.ok(error instanceof VaultExistsError);
      assert.equal(error.address, here.toBase58());
      return true;
    });
    assert.equal(sent(), 0);
  });

  it("goes on to the deposit with an empty vault, sending nothing for Create vault, as before", async () => {
    const { client, sent } = clientWith({ owner: VAULT_PROGRAM, data: await vaultData(PublicKey.default) });
    assert.deepEqual(await client.signStep(create, draft), { signature: null });
    assert.equal(sent(), 0);
  });

  it("offers an empty vault with an LST cap and no stake pool set_stake_pool, as before", async () => {
    const empty = { owner: VAULT_PROGRAM, data: await vaultData(PublicKey.default) };
    const { client, txs } = clientWith(empty, { stakePool: true });
    assert.deepEqual(await client.signStep(create, draft), { signature: "sig" });
    assert.equal(txs.length, 1);
    const [ix] = txs[0]?.instructions ?? [];
    const expected = setStakePoolInstruction(owner, here, DEVNET_STAKE_POOL);
    assert.ok(ix?.programId.equals(VAULT_PROGRAM));
    assert.deepEqual(ix?.data, expected.data);
  });

  it("goes on to the deposit when set_stake_pool is turned down in Phantom", async () => {
    const empty = { owner: VAULT_PROGRAM, data: await vaultData(PublicKey.default) };
    const { client, sent } = clientWith(empty, { stakePool: true, phantom: "refuses" });
    assert.deepEqual(await client.signStep(create, draft), { signature: null });
    assert.equal(sent(), 0);
  });

  it("sends Create vault when the address holds only lamports, with no vault there", async () => {
    const { client, txs } = clientWith({
      owner: new PublicKey("11111111111111111111111111111111"),
      data: new Uint8Array(0),
    });
    assert.deepEqual(await client.signStep(create, draft), { signature: "sig" });
    assert.equal(txs.length, 1);
    const discriminator = Buffer.from(idl.instructions.find((ix) => ix.name === "create_vault")?.discriminator ?? []);
    assert.equal(discriminator.length, 8);
    const calls = (txs[0]?.instructions ?? []).filter((ix) => ix.programId.equals(VAULT_PROGRAM));
    assert.ok(calls.some((ix) => ix.data.subarray(0, 8).equals(discriminator)));
  });
});

describe("the flow's view of a wallet's vaults (DES-1022)", () => {
  const a = key().toBase58();
  const b = key().toBase58();
  const vault = { address: here.toBase58(), open: true };

  it("shows vaults only to the wallet they were read for", () => {
    const found = { owner: a, vaults: { "sol-usdc": vault } };
    assert.deepEqual(vaultsOf(found, a), { "sol-usdc": vault });
    assert.deepEqual(vaultsOf(found, b), {});
    assert.deepEqual(vaultsOf(found, null), {});
    assert.deepEqual(vaultsOf(null, a), {});
  });

  it("marks a pool taken for a wallet, keeping that wallet's other vaults and dropping another wallet's", () => {
    const empty = { address: key().toBase58(), open: false };
    assert.deepEqual(withOpenVault({ owner: a, vaults: { "jup-usdc": empty } }, a, "sol-usdc", vault.address), {
      owner: a,
      vaults: { "jup-usdc": empty, "sol-usdc": vault },
    });
    assert.deepEqual(withOpenVault({ owner: b, vaults: { "jup-usdc": empty } }, a, "sol-usdc", vault.address), {
      owner: a,
      vaults: { "sol-usdc": vault },
    });
    assert.deepEqual(withOpenVault(null, a, "sol-usdc", vault.address), { owner: a, vaults: { "sol-usdc": vault } });
  });

  it("reads the vault before signing from Create vault, or for another wallet, on devnet only", () => {
    assert.equal(readsVaultFirst({ simulated: false, signDone: 0, signer: null, owner: a }), true);
    assert.equal(readsVaultFirst({ simulated: false, signDone: 1, signer: b, owner: a }), true);
    assert.equal(readsVaultFirst({ simulated: false, signDone: 1, signer: a, owner: a }), false);
    assert.equal(readsVaultFirst({ simulated: true, signDone: 0, signer: null, owner: a }), false);
  });
});
