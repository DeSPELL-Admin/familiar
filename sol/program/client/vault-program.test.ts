/**
 * Adapter checks that need no Solana toolchain (they run in CI): instruction data against Anchor's own Borsh coder,
 * account roles from the IDL, the Orca and Stake Pool decoders on hand-built accounts, Orca's fee math, ranges in
 * ticks, and the guard on what the agent key signs.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import anchor from "@anchor-lang/core";
import {
  AccountRole,
  type Address,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  type Instruction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import {
  amountsForLiquidity,
  decodeLookupTable,
  decodePosition,
  decodeStakePool,
  decodeTickArrayFees,
  decodeWhirlpool,
  liquidityForAmounts,
  positionFees,
  SYSTEM_PROGRAM_ID,
  stakePoolRatio,
  tickArrayStart,
  UNINITIALIZED_TICK,
  type WhirlpoolAccount,
} from "./accounts.ts";
import { idl, PROGRAM_ID, WHIRLPOOL_PROGRAM_ID } from "./index.ts";
import {
  Args,
  initializeTickArray,
  instructionNameOf,
  setComputeUnitLimit,
  setComputeUnitPrice,
  vaultInstruction,
} from "./instructions.ts";
import {
  type AgentTransactionScope,
  checkAgentTransaction,
  DEFAULT_USD_MINTS,
  fellShort,
  landedInstructions,
  OPEN_PRICE_BAND,
  pairSides,
  rangeTicks,
  reopenLiquidity,
} from "./vault-program.ts";

const { BN, BorshInstructionCoder } = anchor;
const coder = new BorshInstructionCoder(idl as never);
const encoder = getAddressEncoder();
const key = async () => (await generateKeyPairSigner()).address;
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function writer(size: number) {
  const data = new Uint8Array(size);
  const view = new DataView(data.buffer);
  return {
    data,
    key: (at: number, value: Address) => data.set(encoder.encode(value), at),
    u8: (at: number, v: number) => view.setUint8(at, v),
    u16: (at: number, v: number) => view.setUint16(at, v, true),
    i32: (at: number, v: number) => view.setInt32(at, v, true),
    u64: (at: number, v: bigint) => view.setBigUint64(at, v, true),
    u128: (at: number, v: bigint) => {
      view.setBigUint64(at, v & 0xffff_ffff_ffff_ffffn, true);
      view.setBigUint64(at + 8, v >> 64n, true);
    },
  };
}

test("vault instruction data matches Anchor's coder for the IDL", async () => {
  const ref = { sqrtPriceX64: 2n ** 64n * 3n + 5n, observedAt: 1_796_000_000n };
  const anchorRef = { sqrt_price_x64: new BN(ref.sqrtPriceX64.toString()), observed_at: new BN(1_796_000_000) };
  const accounts = new Proxy({}, { get: () => PROGRAM_ID }) as Record<string, Address>;
  const cases: [Parameters<typeof vaultInstruction>[0], Args, Record<string, unknown>][] = [
    [
      "open_position",
      new Args()
        .i32(-11_264)
        .i32(5_632)
        .u128(123_456_789_012_345n)
        .u64(10n ** 12n)
        .u64(7n)
        .reference(ref),
      {
        tick_lower: -11_264,
        tick_upper: 5_632,
        liquidity: new BN("123456789012345"),
        token_max_a: new BN(10).pow(new BN(12)),
        token_max_b: new BN(7),
        reference: anchorRef,
      },
    ],
    [
      "close_position",
      new Args().u64(0n).u64(1n).reference(null),
      { token_min_a: new BN(0), token_min_b: new BN(1), reference: null },
    ],
    [
      "swap",
      new Args().u64(5n).u64(4n).u128(0n).bool(true).job("rebalance").reference(ref),
      {
        amount: new BN(5),
        other_amount_threshold: new BN(4),
        sqrt_price_limit: new BN(0),
        a_to_b: true,
        job: { Rebalance: {} },
        reference: anchorRef,
      },
    ],
    [
      "stake",
      new Args().u64(1_000_000_000n).u64(990n).reference(ref),
      { lamports: new BN(1_000_000_000), min_pool_tokens: new BN(990), reference: anchorRef },
    ],
    [
      "unstake",
      new Args().u64(3n).u64(2n).reference(null),
      { pool_tokens: new BN(3), min_lamports: new BN(2), reference: null },
    ],
    ["set_tier", new Args().job("lst").u8(2), { job: { Lst: {} }, tier: 2 }],
  ];
  for (const [name, args, anchorArgs] of cases) {
    const ix = vaultInstruction(name, accounts, args);
    assert.equal(hex(ix.data as Uint8Array), coder.encode(name, anchorArgs).toString("hex"), name);
    assert.equal(instructionNameOf(ix.data as Uint8Array), name);
  }
});

test("vault instruction accounts follow the IDL: order, roles, fixed addresses and optional ones left out", async () => {
  const [authority, vault, whirlpool] = [await key(), await key(), await key()];
  const setTier = vaultInstruction("set_tier", { authority, vault }, new Args().job("lp").u8(1));
  assert.deepEqual(
    setTier.accounts?.map((a) => [a.address, a.role]),
    [
      [authority, AccountRole.READONLY_SIGNER],
      [vault, AccountRole.WRITABLE],
    ],
  );

  const named = async () => Object.fromEntries(await Promise.all(SWAP_ACCOUNTS.map(async (n) => [n, await key()])));
  const accounts = {
    ...(await named()),
    authority,
    vault,
    whirlpool,
    position: null,
    vault_lst: null,
    stake_pool: null,
  };
  const swap = vaultInstruction(
    "swap",
    accounts,
    new Args().u64(1n).u64(0n).u128(0n).bool(false).job("lp").reference(null),
  );
  const metas = swap.accounts ?? [];
  assert.equal(metas.length, 16);
  assert.equal(metas[12]?.address, address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"));
  // Anchor reads an optional account given as the program's own address as None.
  assert.deepEqual(
    metas.slice(13).map((a) => [a.address, a.role]),
    [
      [PROGRAM_ID, AccountRole.READONLY],
      [PROGRAM_ID, AccountRole.READONLY],
      [PROGRAM_ID, AccountRole.READONLY],
    ],
  );
  assert.throws(() => vaultInstruction("set_tier", { authority }, new Args()), /missing account vault/);
  assert.throws(() => vaultInstruction("set_tier", { authority, vault: null }, new Args()), /vault is required/);
});

const SWAP_ACCOUNTS = [
  "vault_token_a",
  "vault_token_b",
  "token_vault_a",
  "token_vault_b",
  "tick_array_0",
  "tick_array_1",
  "tick_array_2",
  "oracle",
  "whirlpool_program",
];

test("Args refuses values out of range", () => {
  assert.throws(() => new Args().u8(256), RangeError);
  assert.throws(() => new Args().u64(-1n), RangeError);
  assert.throws(() => new Args().u64(1n << 64n), RangeError);
  assert.throws(() => new Args().i32(2 ** 31), RangeError);
  assert.equal(hex(new Args().i32(-1).done()), "ffffffff");
  assert.equal(hex(new Args().i64(-2n).done()), "feffffffffffffff");
});

test("Orca accounts decode at the offsets of Orca's client", async () => {
  const [mintA, vaultA, mintB, vaultB, whirlpool, positionMint] = [
    await key(),
    await key(),
    await key(),
    await key(),
    await key(),
    await key(),
  ];
  const pool = writer(653);
  pool.u16(41, 64);
  pool.u16(45, 3_000);
  pool.u128(49, 10n ** 20n);
  pool.u128(65, 2n ** 64n * 7n);
  pool.i32(81, -12_345);
  pool.key(101, mintA);
  pool.key(133, vaultA);
  pool.u128(165, 99n << 64n);
  pool.key(181, mintB);
  pool.key(213, vaultB);
  pool.u128(245, 77n);
  assert.deepEqual(decodeWhirlpool(pool.data), {
    tickSpacing: 64,
    feeRate: 3_000,
    liquidity: 10n ** 20n,
    sqrtPrice: 2n ** 64n * 7n,
    tickCurrent: -12_345,
    mintA,
    vaultA,
    feeGrowthGlobalA: 99n << 64n,
    mintB,
    vaultB,
    feeGrowthGlobalB: 77n,
  });

  const position = writer(216);
  position.key(8, whirlpool);
  position.key(40, positionMint);
  position.u128(72, 5n);
  position.i32(88, -128);
  position.i32(92, 64);
  position.u128(96, 1n);
  position.u64(112, 2n);
  position.u128(120, 3n);
  position.u64(136, 4n);
  assert.deepEqual(decodePosition(position.data), {
    whirlpool,
    positionMint,
    liquidity: 5n,
    tickLower: -128,
    tickUpper: 64,
    feeGrowthCheckpointA: 1n,
    feeOwedA: 2n,
    feeGrowthCheckpointB: 3n,
    feeOwedB: 4n,
  });
});

test("tick arrays: fixed and dynamic layouts give the same fee growth per tick", () => {
  const fixed = writer(8 + 4 + 88 * 113 + 32);
  fixed.data.set([69, 97, 189, 190, 110, 7, 66, 187]);
  fixed.i32(8, -5_632);
  fixed.u8(12 + 3 * 113, 1);
  fixed.u128(12 + 3 * 113 + 33, 11n);
  fixed.u128(12 + 3 * 113 + 49, 22n);
  const a = decodeTickArrayFees(fixed.data);
  assert.equal(a.start, -5_632);
  assert.deepEqual(a.ticks[3], { initialized: true, feeGrowthOutsideA: 11n, feeGrowthOutsideB: 22n });
  assert.deepEqual(a.ticks[2], UNINITIALIZED_TICK);

  // Dynamic: tick 0 and 1 empty (1 byte each), tick 2 initialized (1 + 112), tick 3 initialized.
  const dynamic = writer(60 + 2 + 2 * 113 + 84);
  dynamic.data.set([17, 216, 246, 142, 225, 199, 218, 56]);
  dynamic.i32(8, 5_632);
  dynamic.u8(62, 1);
  dynamic.u128(63 + 32, 5n);
  dynamic.u8(62 + 113, 1);
  dynamic.u128(63 + 113 + 32, 11n);
  dynamic.u128(63 + 113 + 48, 22n);
  const b = decodeTickArrayFees(dynamic.data);
  assert.equal(b.start, 5_632);
  assert.equal(b.ticks[2]?.feeGrowthOutsideA, 5n);
  assert.deepEqual(b.ticks[3], { initialized: true, feeGrowthOutsideA: 11n, feeGrowthOutsideB: 22n });
  assert.deepEqual(b.ticks[4], UNINITIALIZED_TICK);
  assert.throws(() => decodeTickArrayFees(new Uint8Array(100)), /not an Orca tick array/);
  assert.equal(tickArrayStart(-1, 64), -5_632);
  assert.equal(tickArrayStart(5_632, 64), 5_632);
});

test("uncollected fees follow Orca's fee growth inside a range", () => {
  const Q64 = 1n << 64n;
  const pool = { tickCurrent: 0, feeGrowthGlobalA: 100n * Q64, feeGrowthGlobalB: 50n * Q64 } as WhirlpoolAccount;
  const position = {
    tickLower: -64,
    tickUpper: 64,
    liquidity: 10n,
    feeGrowthCheckpointA: 20n * Q64,
    feeOwedA: 3n,
    feeGrowthCheckpointB: 0n,
    feeOwedB: 0n,
  } as Parameters<typeof positionFees>[1];
  const lower = { initialized: true, feeGrowthOutsideA: 30n * Q64, feeGrowthOutsideB: 10n * Q64 };
  const upper = { initialized: true, feeGrowthOutsideA: 10n * Q64, feeGrowthOutsideB: 5n * Q64 };
  // In range: inside = global - below(lower.outside) - above(upper.outside) = 60 (A), 35 (B).
  assert.deepEqual(positionFees(pool, position, lower, upper), { a: 3n + 40n * 10n, b: 35n * 10n });
  // Below the range: below = global - lower.outside, above = upper.outside: inside = lower.out - upper.out.
  assert.deepEqual(positionFees({ ...pool, tickCurrent: -100 }, position, lower, upper), {
    a: 3n + 0n,
    b: 5n * 10n,
  });
  // The checkpoint can be "ahead" after a wrap: growth is counted modulo 2^128.
  const wrapped = positionFees(pool, { ...position, feeGrowthCheckpointA: (1n << 128n) - Q64 }, lower, upper);
  assert.equal(wrapped.a, 3n + 61n * 10n);
});

test("ranges in USDC per SOL become ticks in either token order", () => {
  const solA = {
    vault: { decimalsA: 9, decimalsB: 6, hasRange: false, tickLower: 0, tickUpper: 0 },
    pool: { tickSpacing: 64 },
    solIsA: true,
  };
  const owner = rangeTicks(solA, 140, 160, "owner");
  assert.ok(owner.tickLower % 64 === 0);
  assert.ok(owner.tickUpper % 64 === 0);
  // Widened out: the ticks hold the asked prices.
  const price = (tick: number) => 1.0001 ** tick * 1e3;
  assert.ok(price(owner.tickLower) <= 140 && price(owner.tickUpper) >= 160);

  // SOL as token B: USDC per SOL bounds swap places in the pool's own price.
  const solB = { ...solA, vault: { ...solA.vault, decimalsA: 6, decimalsB: 9 }, solIsA: false };
  const flipped = rangeTicks(solB, 140, 160, "owner");
  const usdPerSol = (tick: number) => 1 / (1.0001 ** tick * 1e-3);
  assert.ok(usdPerSol(flipped.tickUpper) <= 140 && usdPerSol(flipped.tickLower) >= 160);

  // The agent keeps the vault's width and moves its centre.
  const placed = { ...solA, vault: { ...solA.vault, hasRange: true, ...owner } };
  const width = owner.tickUpper - owner.tickLower;
  const moved = rangeTicks(placed, 150, 172, "agent");
  assert.equal(moved.tickUpper - moved.tickLower, width);
  assert.ok(moved.tickLower > owner.tickLower);
  // A different width goes through as asked: the program answers WidthNeedsOwner.
  const narrow = rangeTicks(placed, 148, 152, "agent");
  assert.ok(narrow.tickUpper - narrow.tickLower < width);
  assert.throws(() => rangeTicks(solA, 160, 140, "owner"), RangeError);
});

test("prices of aligned ticks come back as those ticks, in either token order", () => {
  const width = 5 * 64;
  const solA = {
    vault: { decimalsA: 9, decimalsB: 6, hasRange: false, tickLower: 0, tickUpper: 0 },
    pool: { tickSpacing: 64 },
    solIsA: true,
  };
  const solB = { ...solA, vault: { ...solA.vault, decimalsA: 6, decimalsB: 9 }, solIsA: false };
  // USDC per SOL at a tick, the way the agent's data package turns ticks into prices (sol/data tickToPrice).
  const usdA = (tick: number) => 1.0001 ** tick * 10 ** (9 - 6);
  const usdB = (tick: number) => 1 / (1.0001 ** tick * 10 ** (6 - 9));
  const missed: string[] = [];
  // About 225 aligned ticks either side of 150 USDC per SOL, and of its inverse with SOL as token B.
  for (const [s, start, prices] of [
    [solA, -19008, (t: number) => [usdA(t), usdA(t + width)]],
    [solB, 18944, (t: number) => [usdB(t + width), usdB(t)]],
  ] as const) {
    for (let t = start - 112 * 64; t <= start + 112 * 64; t += 64) {
      const [lower, upper] = prices(t) as [number, number];
      for (const signer of ["owner", "agent"] as const) {
        const placed = { ...s, vault: { ...s.vault, hasRange: signer === "agent", tickLower: 0, tickUpper: width } };
        const got = rangeTicks(placed, lower, upper, signer);
        if (got.tickLower !== t || got.tickUpper !== t + width) {
          missed.push(`${s.solIsA ? "solA" : "solB"} ${signer} ${t}: ${got.tickLower}..${got.tickUpper}`);
        }
      }
    }
  }
  assert.deepEqual(missed, []);
});

test("stake pool: layout offsets and SOL per pool token", async () => {
  const [reserve, poolMint, managerFee] = [await key(), await key(), await key()];
  const pool = writer(611);
  pool.u8(0, 1);
  pool.key(130, reserve);
  pool.key(162, poolMint);
  pool.key(194, managerFee);
  pool.u64(258, 1_315_600_000n);
  pool.u64(266, 1_000_000_000n);
  const decoded = decodeStakePool(pool.data);
  assert.deepEqual(decoded, {
    reserveStake: reserve,
    poolMint,
    managerFeeAccount: managerFee,
    totalLamports: 1_315_600_000n,
    poolTokenSupply: 1_000_000_000n,
  });
  assert.equal(stakePoolRatio(decoded), 1.3156);
  assert.equal(stakePoolRatio({ ...decoded, poolTokenSupply: 0n }), 1);
  assert.throws(() => decodeStakePool(new Uint8Array(300)), /not an SPL stake pool/);
});

test("lookup tables: authority and addresses", async () => {
  const [authority, a, b] = [await key(), await key(), await key()];
  const table = writer(56 + 64);
  table.u8(0, 1);
  table.u8(21, 1);
  table.key(22, authority);
  table.key(56, a);
  table.key(88, b);
  assert.deepEqual(decodeLookupTable(table.data), { authority, addresses: [a, b] });
});

test("the agent signs only its own actions on its vault", async () => {
  const agent = await generateKeyPairSigner();
  const other = await generateKeyPairSigner();
  const [vault, otherVault, pool, otherPool, table, filler] = [
    await key(),
    await key(),
    await key(),
    await key(),
    await key(),
    await key(),
  ];
  const blockhash = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0n } as never;
  const tx = (payer: Address, instructions: Instruction[], tables?: Record<Address, Address[]>) => {
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    return compileTransaction(tables ? compressTransactionMessageUsingAddressLookupTables(message, tables) : message);
  };
  const scope: AgentTransactionScope = { agent: agent.address, vault, maxMicroLamports: 0n };
  const accounts = (named: Record<string, Address>) =>
    new Proxy(named, { get: (target, name: string) => target[name] ?? filler }) as Record<string, Address>;
  const setTier = (authority = agent.address, on = vault) =>
    vaultInstruction("set_tier", { authority, vault: on }, new Args().job("lp").u8(1));
  const open = (whirlpool: Address) =>
    vaultInstruction(
      "open_position",
      accounts({ authority: agent.address, vault, whirlpool }),
      new Args().i32(0).i32(64).u128(1n).u64(1n).u64(1n).reference(null),
    );
  const tickArray = (start: number, on = pool, funder: Address = agent.address) =>
    initializeTickArray(on, funder, start);
  const refused = (transaction: ReturnType<typeof tx>, pattern: RegExp, at = scope) =>
    assert.throws(() => checkAgentTransaction(transaction, at), pattern);

  // Accepted: a tier change under the largest compute limit any action asks for; a move's open with its tick arrays.
  checkAgentTransaction(tx(agent.address, [setComputeUnitLimit(350_000), setTier()]), scope);
  checkAgentTransaction(
    tx(agent.address, [setComputeUnitPrice(1_000n), await tickArray(0), await tickArray(5_632), open(pool)]),
    { ...scope, maxMicroLamports: 1_000n },
  );

  refused(tx(other.address, [setTier()]), /pays for/);
  refused(tx(agent.address, [setComputeUnitPrice(1_001n), setTier()]), /priority fee/, {
    ...scope,
    maxMicroLamports: 1_000n,
  });
  refused(tx(agent.address, [setComputeUnitLimit(1_400_000), setTier()]), /compute unit limit/);
  // Vault instructions: only the agent's kinds, with the agent as authority, on this vault.
  const setCap = vaultInstruction("set_cap", accounts({ authority: agent.address, vault }), new Args().job("lp").u8(0));
  refused(tx(agent.address, [setCap]), /does not sign the vault's set_cap/);
  const setPaused = vaultInstruction(
    "set_paused",
    accounts({ authority: agent.address, vault }),
    new Args().bool(true),
  );
  refused(tx(agent.address, [setPaused]), /does not sign the vault's set_paused/);
  refused(tx(agent.address, [setTier(other.address)]), /only as its authority/);
  refused(tx(agent.address, [setTier(agent.address, otherVault)]), /not for vault/);
  // Tick arrays: two at most, funded by the agent, for the pool the transaction opens in, never on their own.
  const three = [await tickArray(0), await tickArray(5_632), await tickArray(11_264), open(pool)];
  refused(tx(agent.address, three), /too many tick arrays/);
  refused(tx(agent.address, [await tickArray(0), await tickArray(5_632)]), /act on its vault/);
  refused(tx(agent.address, [await tickArray(0), setTier()]), /pool its new range opens in/);
  refused(tx(agent.address, [await tickArray(0, otherPool), open(pool)]), /pool its new range opens in/);
  refused(tx(agent.address, [await tickArray(0, pool, other.address), open(pool)]), /funder/);
  // A SOL transfer out of the agent key (system program) or any other Orca instruction is refused.
  const transfer: Instruction = {
    programAddress: SYSTEM_PROGRAM_ID,
    accounts: [
      { address: agent.address, role: AccountRole.WRITABLE_SIGNER },
      { address: other.address, role: AccountRole.WRITABLE },
    ],
    data: new Args().u32(2).u64(1_000_000_000n).done(),
  };
  refused(tx(agent.address, [transfer, setTier()]), /does not sign an instruction/);
  const orcaSwap: Instruction = { programAddress: WHIRLPOOL_PROGRAM_ID, data: new Uint8Array(8) };
  refused(tx(agent.address, [orcaSwap, setTier()]), /does not sign an instruction/);
  // Accounts behind a lookup table are checked as read from the chain, not as the transaction claims.
  const compressed = tx(agent.address, [setTier()], { [table]: [vault] });
  checkAgentTransaction(compressed, { ...scope, lookups: { [table]: [vault] } });
  refused(compressed, /was not read/);
  refused(compressed, /not for vault/, { ...scope, lookups: { [table]: [otherVault] } });
});

test("landedInstructions: program ids resolved, inner instructions kept under their parent", () => {
  const keys = ["owner", "vaultProgram", "otherProgram"];
  const { instructions, inner } = landedInstructions(
    keys,
    [
      { programIdIndex: 2, accounts: [0], data: "2" },
      { programIdIndex: 1, accounts: [0], data: "3" },
    ],
    [{ index: 0, instructions: [{ programIdIndex: 1, accounts: [0, 2], data: "4" }] }],
  );
  assert.deepEqual(
    instructions.map((ix) => [ix.program, ix.parent, [...ix.data]]),
    [
      ["otherProgram", 0, [1]],
      ["vaultProgram", 1, [2]],
    ],
  );
  assert.deepEqual(
    inner.map((ix) => [ix.program, ix.parent, [...ix.accounts], [...ix.data]]),
    [["vaultProgram", 0, [0, 2], [3]]],
  );
  assert.deepEqual(landedInstructions(keys, [], null).inner, []);
});

test("a pair's base token: SOL when the pool has it, otherwise the token that is not USD", async () => {
  const { readFile } = await import("node:fs/promises");
  const sol = "So11111111111111111111111111111111111111112";
  const jup = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
  const devnet = JSON.parse(await readFile(new URL("../../devnet/deployments/devnet.json", import.meta.url), "utf8"));
  // Our devnet test USDC counts as USD without any option.
  assert.ok(DEFAULT_USD_MINTS.includes(devnet.usdcMint), "devnet test USDC in DEFAULT_USD_MINTS");
  const usdc = devnet.usdcMint as string;
  assert.deepEqual(pairSides(sol, usdc, DEFAULT_USD_MINTS), { baseIsA: true, baseIsSol: true });
  assert.deepEqual(pairSides(usdc, sol, DEFAULT_USD_MINTS), { baseIsA: false, baseIsSol: true });
  assert.deepEqual(pairSides(jup, usdc, DEFAULT_USD_MINTS), { baseIsA: true, baseIsSol: false });
  assert.deepEqual(pairSides(usdc, jup, DEFAULT_USD_MINTS), { baseIsA: false, baseIsSol: false });
  // SOL comes first, whatever the other token is (the SOL vaults' USDC on a local validator is in no list).
  assert.deepEqual(pairSides(sol, jup, []), { baseIsA: true, baseIsSol: true });
  assert.throws(() => pairSides(jup, usdc, []), /neither SOL nor one USD token/);
  assert.throws(() => pairSides(usdc, DEFAULT_USD_MINTS[0] ?? "", DEFAULT_USD_MINTS), /neither SOL nor one USD token/);
});

test("ranges for a 6/6-decimal pair with the base as token B: aligned ticks come back as those ticks", () => {
  const width = 5 * 64;
  const pair = {
    vault: { decimalsA: 6, decimalsB: 6, hasRange: false, tickLower: 0, tickUpper: 0 },
    pool: { tickSpacing: 64 },
    solIsA: false,
  };
  // USDC per base token at a pool tick (base per USDC): about $0.50 at tick 6931.
  const usd = (tick: number) => 1 / 1.0001 ** tick;
  const missed: string[] = [];
  for (let t = 6912 - 112 * 64; t <= 6912 + 112 * 64; t += 64) {
    for (const signer of ["owner", "agent"] as const) {
      const placed = {
        ...pair,
        vault: { ...pair.vault, hasRange: signer === "agent", tickLower: 0, tickUpper: width },
      };
      const got = rangeTicks(placed, usd(t + width), usd(t), signer);
      if (got.tickLower !== t || got.tickUpper !== t + width)
        missed.push(`${signer} ${t}: ${got.tickLower}..${got.tickUpper}`);
    }
  }
  assert.deepEqual(missed, []);
  // Widened out for the owner: the ticks hold the asked prices.
  const owner = rangeTicks(pair, 0.4, 0.6, "owner");
  assert.ok(usd(owner.tickUpper) <= 0.4 && usd(owner.tickLower) >= 0.6);
});

test("an opening from idle rides out its price band, wider ranges keeping less back, and gives way beside the price", () => {
  const sp = Math.sqrt(150);
  // Tokens that exactly fill a range at today's price: the band then costs the steeper side's slope times the move.
  const centred = (half: number) => {
    const sl = sp / Math.sqrt(1 + half);
    const su = sp * Math.sqrt(1 + half);
    const { a, b } = amountsForLiquidity(1_000_000, sp, sl, su);
    return (move?: number) => reopenLiquidity(a, b, sp, sl, su, move) / 1_000_000;
  };
  const wide = centred(0.13);
  const narrow = centred(0.02);
  assert.ok(wide() > 0.985 && wide() < 0.995, `13% either side: ${wide()}`);
  assert.ok(wide(OPEN_PRICE_BAND) > 0.95 && wide(OPEN_PRICE_BAND) < 0.97, `after a miss: ${wide(OPEN_PRICE_BAND)}`);
  assert.ok(narrow() > 0.94 && narrow() < 0.96, `2% either side: ${narrow()}`);
  assert.ok(narrow(OPEN_PRICE_BAND) > 0.7 && narrow(OPEN_PRICE_BAND) < 0.8, `after a miss: ${narrow(OPEN_PRICE_BAND)}`);

  // One tick spacing (0.32% either side): 0.5% is wider than the range, so after a miss it keeps the 0.1% band.
  const spacing = centred(0.0032);
  assert.equal(spacing(OPEN_PRICE_BAND), spacing());
  assert.ok(spacing() > 0.5 && spacing() < 0.9, `one spacing: ${spacing()}`);

  // A range just above the price, SOL only: a step up into it would need USDC there is none of. Rather than open next
  // to nothing, it opens what the SOL fills at today's price less 0.5%.
  const sl = sp * Math.sqrt(1.0005);
  const su = sp * Math.sqrt(1.27);
  const filled = liquidityForAmounts(5_000, 0, sp, sl, su);
  assert.equal(reopenLiquidity(5_000, 0, sp, sl, su), filled * 0.995);
  // Well clear of the price the band changes nothing but rounding.
  const clear = sp * Math.sqrt(1.02);
  assert.equal(reopenLiquidity(5_000, 0, sp, clear, su), liquidityForAmounts(5_000, 0, sp, clear, su) * 0.999);
});

test("a failed reopening fell short of tokens only when a program under the vault failed it", () => {
  const vault = PROGRAM_ID;
  const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  // Orca's transfer from the vault's token account: the token program fails first, then Orca, then the vault.
  const shortfall = [
    `Program ${vault} invoke [1]`,
    `Program ${WHIRLPOOL_PROGRAM_ID} invoke [2]`,
    `Program ${token} invoke [3]`,
    "Program log: Error: insufficient funds",
    `Program ${token} failed: custom program error: 0x1`,
    `Program ${WHIRLPOOL_PROGRAM_ID} failed: custom program error: 0x1`,
    `Program ${vault} failed: custom program error: 0x1`,
  ];
  assert.equal(fellShort(shortfall), true);
  // The vault's own check, and the vault failing otherwise.
  assert.equal(
    fellShort([`Program ${vault} invoke [1]`, `Program ${vault} failed: custom program error: 0x1771`]),
    false,
  );
  assert.equal(
    fellShort([`Program ${vault} invoke [1]`, `Program ${vault} failed: Program failed to complete`]),
    false,
  );
  // Before any program ran (the fee payer short of SOL, an expired blockhash): no failed program in the logs.
  assert.equal(fellShort([]), false);
  assert.equal(fellShort(["Program log: Instruction: OpenPosition"]), false);
});
