import { DEFAULT_COOLDOWNS, idl, PROGRAM_ID } from "@familiar/sol-program";
import { type AccountInfo, type Connection, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";

/**
 * The owner's two transactions for a new vault, built from the familiar_vault IDL (@familiar/sol-program, DES-961)
 * with web3.js, the library the wallet adapter signs with:
 * 1. create_vault (its settings carry the caps, cooldowns and reference limits, so no update_limits is needed),
 *    set_stake_pool when the LST job is on (the vault's JitoSOL account and pool, else LST always holds), plus Orca
 *    tick arrays the range needs that do not exist yet.
 * 2. wrap SOL, deposit token A and token B, then open_position as the owner (no tier limits, no reference).
 * Account order, writable and signer flags come from the IDL; arguments are Borsh-encoded from its types.
 */

export const VAULT_PROGRAM = new PublicKey(PROGRAM_ID);
export const WHIRLPOOL_PROGRAM = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const NATIVE_MINT = new PublicKey("So11111111111111111111111111111111111111112");
export const RENT_SYSVAR = new PublicKey("SysvarRent111111111111111111111111111111111");
export const STAKE_POOL_PROGRAM = new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");

/** An SPL stake pool the vault's idle SOL may stake into, and its pool token (the LST). */
export interface StakePoolChoice {
  stakePool: PublicKey;
  poolMint: PublicKey;
}

/** Our devnet stake pool with test JitoSOL (sol/devnet/deployments/stake-devnet.json, ratio set to Jito's mainnet). */
export const DEVNET_STAKE_POOL: StakePoolChoice = {
  stakePool: new PublicKey("32eBnkov7JATom3nLbJHnSrnKguDEobUk41AN8V2hiW7"),
  poolMint: new PublicKey("8yFYe3uBqTUYQzaVQ9zEkqguYGgr9Th9rXVCPg27ND6c"),
};

// ------------------------------------------------------------------------------------------------------ Borsh from the IDL

type IdlType =
  | string
  | { array: [IdlType, number] }
  | { option: IdlType }
  | { vec: IdlType }
  | { defined: { name: string } };

interface IdlField {
  name: string;
  type: IdlType;
}

interface IdlTypeDef {
  name: string;
  type: { kind: "struct"; fields?: IdlField[] } | { kind: "enum"; variants: { name: string }[] };
}

interface IdlAccountItem {
  name: string;
  writable?: boolean;
  signer?: boolean;
  optional?: boolean;
  address?: string;
}

interface IdlInstruction {
  name: string;
  discriminator: number[];
  accounts: IdlAccountItem[];
  args: IdlField[];
}

const INSTRUCTIONS = idl.instructions as unknown as IdlInstruction[];
const TYPES = idl.types as unknown as IdlTypeDef[];

/** snake_case → camelCase, the way Anchor's TypeScript names fields ("max_reference_age_secs" → "maxReferenceAgeSecs"). */
export const camel = (name: string) => name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

class Writer {
  private chunks: Uint8Array[] = [];
  bytes(b: Uint8Array) {
    this.chunks.push(b);
  }
  int(value: bigint, size: number, signed: boolean) {
    const min = signed ? -(1n << BigInt(size * 8 - 1)) : 0n;
    const max = signed ? (1n << BigInt(size * 8 - 1)) - 1n : (1n << BigInt(size * 8)) - 1n;
    if (value < min || value > max) throw new RangeError(`${value} does not fit in ${signed ? "i" : "u"}${size * 8}`);
    let v = BigInt.asUintN(size * 8, value);
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      out[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    this.chunks.push(out);
  }
  done(): Uint8Array {
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of this.chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }
}

const INTS: Record<string, [number, boolean]> = {
  u8: [1, false],
  u16: [2, false],
  u32: [4, false],
  u64: [8, false],
  u128: [16, false],
  i8: [1, true],
  i16: [2, true],
  i32: [4, true],
  i64: [8, true],
  i128: [16, true],
};

const toBigInt = (v: unknown): bigint => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  throw new TypeError(`not an integer: ${String(v)}`);
};

function encodeValue(w: Writer, type: IdlType, value: unknown): void {
  if (typeof type === "string") {
    const int = INTS[type];
    if (int) w.int(toBigInt(value), int[0], int[1]);
    else if (type === "bool") w.int(value ? 1n : 0n, 1, false);
    else if (type === "pubkey") w.bytes(new PublicKey(value as string | PublicKey).toBytes());
    else throw new TypeError(`unsupported IDL type ${type}`);
    return;
  }
  if ("array" in type) {
    const [inner, length] = type.array;
    if (!Array.isArray(value) || value.length !== length) throw new TypeError(`expected an array of ${length}`);
    for (const item of value) encodeValue(w, inner, item);
    return;
  }
  if ("vec" in type) {
    if (!Array.isArray(value)) throw new TypeError("expected an array");
    w.int(BigInt(value.length), 4, false);
    for (const item of value) encodeValue(w, type.vec, item);
    return;
  }
  if ("option" in type) {
    const some = value !== null && value !== undefined;
    w.int(some ? 1n : 0n, 1, false);
    if (some) encodeValue(w, type.option, value);
    return;
  }
  const def = TYPES.find((t) => t.name === type.defined.name);
  if (!def) throw new TypeError(`unknown IDL type ${type.defined.name}`);
  if (def.type.kind === "enum") {
    // Accepts "lp" or { lp: {} }, like Anchor.
    const key = typeof value === "string" ? value : Object.keys(value as object)[0];
    const index = def.type.variants.findIndex((v) => v.name.toLowerCase() === String(key).toLowerCase());
    if (index < 0) throw new TypeError(`no variant ${String(key)} in ${def.name}`);
    w.int(BigInt(index), 1, false);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const field of def.type.fields ?? []) encodeValue(w, field.type, record[camel(field.name)]);
}

/**
 * One familiar_vault instruction. `args` and `accounts` use Anchor's camelCase names; accounts with a fixed address in
 * the IDL (token program, system program, rent) may be left out.
 */
export function vaultInstruction(
  name: string,
  args: Record<string, unknown>,
  accounts: Record<string, PublicKey>,
): TransactionInstruction {
  const ix = INSTRUCTIONS.find((i) => i.name === name);
  if (!ix) throw new Error(`familiar_vault has no instruction ${name}`);
  const w = new Writer();
  w.bytes(Uint8Array.from(ix.discriminator));
  for (const arg of ix.args) encodeValue(w, arg.type, args[camel(arg.name)]);
  const keys = ix.accounts.map((a) => {
    const given = accounts[camel(a.name)];
    const pubkey = given ?? (a.address ? new PublicKey(a.address) : a.optional ? VAULT_PROGRAM : null);
    if (!pubkey) throw new Error(`${name}: missing account ${camel(a.name)}`);
    return { pubkey, isWritable: a.writable === true, isSigner: a.signer === true };
  });
  return new TransactionInstruction({ programId: VAULT_PROGRAM, keys, data: Buffer.from(w.done()) });
}

// ------------------------------------------------------------------------------------------------------ addresses

const utf8 = (s: string) => new TextEncoder().encode(s);

export function vaultAddress(owner: PublicKey, whirlpool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([utf8("vault"), owner.toBytes(), whirlpool.toBytes()], VAULT_PROGRAM)[0];
}

export function solVaultAddress(vault: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([utf8("sol"), vault.toBytes()], VAULT_PROGRAM)[0];
}

export function associatedTokenAddress(mint: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBytes(), TOKEN_PROGRAM.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM,
  )[0];
}

export function positionAddress(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([utf8("position"), mint.toBytes()], WHIRLPOOL_PROGRAM)[0];
}

/** Ticks per Orca tick array: 88 initializable ticks. (`+ 0` turns -0 into 0 for the address seed.) */
export const tickArrayStart = (tick: number, spacing: number) => Math.floor(tick / (spacing * 88)) * spacing * 88 + 0;

export function tickArrayAddress(whirlpool: PublicKey, start: number): PublicKey {
  return PublicKey.findProgramAddressSync(
    [utf8("tick_array"), whirlpool.toBytes(), utf8(String(start))],
    WHIRLPOOL_PROGRAM,
  )[0];
}

// ------------------------------------------------------------------------------------------------------ Orca reads

export interface WhirlpoolState {
  address: PublicKey;
  tickSpacing: number;
  sqrtPriceX64: bigint;
  tickCurrent: number;
  mintA: PublicKey;
  mintB: PublicKey;
  vaultA: PublicKey;
  vaultB: PublicKey;
}

const u128At = (d: Uint8Array, at: number) => {
  const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return view.getBigUint64(at, true) + (view.getBigUint64(at + 8, true) << 64n);
};

/** Orca's Whirlpool account layout (whirlpool.rs): the fields a deposit needs. */
export function decodeWhirlpool(address: PublicKey, d: Uint8Array): WhirlpoolState {
  if (d.length < 245) throw new Error("not an Orca Whirlpool account");
  const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return {
    address,
    tickSpacing: view.getUint16(41, true),
    sqrtPriceX64: u128At(d, 65),
    tickCurrent: view.getInt32(81, true),
    mintA: new PublicKey(d.subarray(101, 133)),
    vaultA: new PublicKey(d.subarray(133, 165)),
    mintB: new PublicKey(d.subarray(181, 213)),
    vaultB: new PublicKey(d.subarray(213, 245)),
  };
}

function need<T>(info: AccountInfo<T> | null, what: string): AccountInfo<T> {
  if (!info) throw new Error(`${what} not found on this cluster`);
  return info;
}

export async function readWhirlpool(connection: Connection, address: PublicKey): Promise<WhirlpoolState> {
  const info = need(await connection.getAccountInfo(address, "confirmed"), "Whirlpool");
  if (!info.owner.equals(WHIRLPOOL_PROGRAM)) throw new Error("that account is not an Orca Whirlpool");
  return decodeWhirlpool(address, info.data);
}

/** An SPL mint's decimals (byte 44 of the mint account). */
export async function readDecimals(connection: Connection, mints: PublicKey[]): Promise<number[]> {
  const infos = await connection.getMultipleAccountsInfo(mints, "confirmed");
  return infos.map((info, i) => {
    const data = need(info, `mint ${mints[i]?.toBase58()}`).data;
    return data[44] ?? 0;
  });
}

/** True when the vault program is deployed on the cluster this connection talks to. */
export async function programDeployed(connection: Connection): Promise<boolean> {
  try {
    const info = await connection.getAccountInfo(VAULT_PROGRAM, "confirmed");
    return info?.executable === true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------------------------------------------ range math

/** Tick for a price (token B per token A, whole tokens), rounded down (`up` false) or up onto the spacing. */
export function priceToTick(price: number, decimalsA: number, decimalsB: number, spacing: number, up: boolean): number {
  if (!(price > 0)) throw new RangeError("price must be positive");
  const raw = price * 10 ** (decimalsB - decimalsA);
  const tick = Math.log(raw) / Math.log(1.0001);
  const steps = up ? Math.ceil(tick / spacing - 1e-9) : Math.floor(tick / spacing + 1e-9);
  return steps * spacing + 0; // -0 → 0
}

const sqrtAtTick = (tick: number) => Math.sqrt(1.0001 ** tick);

/**
 * Liquidity that fits in the raw amounts over [tickLower, tickUpper] at the pool price, 98% of it so Orca's rounding
 * never asks for more than `amountA`/`amountB` (the same rule as the program's tests).
 */
export function liquidityFor(
  amountA: bigint,
  amountB: bigint,
  sqrtPriceX64: bigint,
  tickLower: number,
  tickUpper: number,
): bigint {
  const sp = Number(sqrtPriceX64) / 2 ** 64;
  const sl = sqrtAtTick(tickLower);
  const su = sqrtAtTick(tickUpper);
  const fromA = Number(amountA) / (1 / Math.max(sp, sl) - 1 / su);
  const fromB = Number(amountB) / (Math.min(sp, su) - sl);
  const liquidity = sp <= sl ? fromA : sp >= su ? fromB : Math.min(fromA, fromB);
  return BigInt(Math.max(0, Math.floor(liquidity * 0.98)));
}

/** Whole tokens → raw units, without float drift on the last digit. */
export function toRaw(amount: number, decimals: number): bigint {
  const [whole = "0", frac = ""] = amount.toFixed(decimals).split(".");
  return BigInt(whole + frac.padEnd(decimals, "0").slice(0, decimals));
}

// ------------------------------------------------------------------------------------------------------ transactions

export interface VaultPlan {
  owner: PublicKey;
  /** The agent key from the agent's settings: fee payer for its actions, never able to withdraw. */
  agent: PublicKey;
  pool: WhirlpoolState;
  decimals: [number, number];
  /** Highest tier the agent may reach per job, `[lp, rebalance, hedge, lst]`. */
  caps: [number, number, number, number];
  range: { lo: number; hi: number };
  /** Whole tokens of token A and token B. */
  amounts: [number, number];
  /** The stake pool the LST job uses; null when the job is off or the cluster has none (LST then always holds). */
  stake?: StakePoolChoice | null;
}

export function vaultAccounts(plan: Pick<VaultPlan, "owner" | "pool">) {
  const vault = vaultAddress(plan.owner, plan.pool.address);
  return {
    vault,
    solVault: solVaultAddress(vault),
    vaultTokenA: associatedTokenAddress(plan.pool.mintA, vault),
    vaultTokenB: associatedTokenAddress(plan.pool.mintB, vault),
  };
}

export function rangeTicks(plan: Pick<VaultPlan, "range" | "decimals" | "pool">): [number, number] {
  const [da, db] = plan.decimals;
  const s = plan.pool.tickSpacing;
  const lower = priceToTick(plan.range.lo, da, db, s, false);
  let upper = priceToTick(plan.range.hi, da, db, s, true);
  if (upper <= lower) upper = lower + s;
  return [lower, upper];
}

function initializeTickArray(funder: PublicKey, whirlpool: PublicKey, start: number): TransactionInstruction {
  const data = new Uint8Array(12);
  data.set([11, 188, 193, 214, 141, 91, 149, 184]);
  new DataView(data.buffer).setInt32(8, start, true);
  return new TransactionInstruction({
    programId: WHIRLPOOL_PROGRAM,
    keys: [
      { pubkey: whirlpool, isWritable: false, isSigner: false },
      { pubkey: funder, isWritable: true, isSigner: true },
      { pubkey: tickArrayAddress(whirlpool, start), isWritable: true, isSigner: false },
      { pubkey: SystemProgram.programId, isWritable: false, isSigner: false },
    ],
    data: Buffer.from(data),
  });
}

/** Tick arrays the range needs, as their start ticks (one when both ends share an array). */
export function rangeTickArrays(plan: Pick<VaultPlan, "range" | "decimals" | "pool">): number[] {
  const [lower, upper] = rangeTicks(plan);
  const s = plan.pool.tickSpacing;
  return [...new Set([tickArrayStart(lower, s), tickArrayStart(upper, s)])];
}

/** set_stake_pool: the owner picks the vault's stake pool; the program checks it and creates the vault's LST account. */
export function setStakePoolInstruction(owner: PublicKey, vault: PublicKey, stake: StakePoolChoice) {
  return vaultInstruction(
    "set_stake_pool",
    {},
    {
      owner,
      vault,
      stakePool: stake.stakePool,
      poolMint: stake.poolMint,
      vaultLst: associatedTokenAddress(stake.poolMint, vault),
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM,
    },
  );
}

/**
 * Signature 1: create_vault with the owner's caps and the app's default cooldowns, set_stake_pool when the plan has
 * one (SOL pools with the LST job on), and any missing tick arrays.
 */
export function createVaultInstructions(plan: VaultPlan, missingTickArrays: number[]): TransactionInstruction[] {
  const a = vaultAccounts(plan);
  const cooldowns = [...DEFAULT_COOLDOWNS];
  const create = vaultInstruction(
    "create_vault",
    {
      settings: {
        agent: plan.agent,
        caps: plan.caps,
        cooldowns: [cooldowns, cooldowns, cooldowns, cooldowns],
        maxReferenceAgeSecs: 120,
        maxReferenceDeviationBps: 200,
      },
    },
    {
      owner: plan.owner,
      whirlpool: plan.pool.address,
      mintA: plan.pool.mintA,
      mintB: plan.pool.mintB,
      vault: a.vault,
      solVault: a.solVault,
      vaultTokenA: a.vaultTokenA,
      vaultTokenB: a.vaultTokenB,
    },
  );
  // set_stake_pool refuses a pool without SOL (NotSolPool), which would fail create_vault with it.
  const sol = plan.pool.mintA.equals(NATIVE_MINT) || plan.pool.mintB.equals(NATIVE_MINT);
  const stake = plan.stake && sol && plan.caps[3] > 0 ? [setStakePoolInstruction(plan.owner, a.vault, plan.stake)] : [];
  return [
    create,
    ...stake,
    ...missingTickArrays.map((start) => initializeTickArray(plan.owner, plan.pool.address, start)),
  ];
}

/** Creates the owner's associated token account when missing (the ATA program's idempotent create). */
export function createAtaIdempotent(payer: PublicKey, ata: PublicKey, owner: PublicKey, mint: PublicKey) {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM,
    keys: [
      { pubkey: payer, isWritable: true, isSigner: true },
      { pubkey: ata, isWritable: true, isSigner: false },
      { pubkey: owner, isWritable: false, isSigner: false },
      { pubkey: mint, isWritable: false, isSigner: false },
      { pubkey: SystemProgram.programId, isWritable: false, isSigner: false },
      { pubkey: TOKEN_PROGRAM, isWritable: false, isSigner: false },
    ],
    data: Buffer.from([1]),
  });
}

/** SPL Token SyncNative: counts lamports sent to a wSOL account as its balance. */
export function syncNative(account: PublicKey) {
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [{ pubkey: account, isWritable: true, isSigner: false }],
    data: Buffer.from([17]),
  });
}

/**
 * Signature 2: deposit both tokens from the owner's wallet into the vault, then open the position in the owner's
 * range with them. SOL is wrapped first. `positionMint` is a fresh key that co-signs (Orca makes it the position NFT,
 * held by the vault).
 */
export function depositAndOpenInstructions(plan: VaultPlan, positionMint: PublicKey): TransactionInstruction[] {
  const a = vaultAccounts(plan);
  const { owner, pool } = plan;
  const rawA = toRaw(plan.amounts[0], plan.decimals[0]);
  const rawB = toRaw(plan.amounts[1], plan.decimals[1]);
  const fromA = associatedTokenAddress(pool.mintA, owner);
  const fromB = associatedTokenAddress(pool.mintB, owner);
  const ixs: TransactionInstruction[] = [];
  for (const [mint, from, raw] of [
    [pool.mintA, fromA, rawA],
    [pool.mintB, fromB, rawB],
  ] as const) {
    if (raw === 0n) continue;
    if (mint.equals(NATIVE_MINT)) {
      ixs.push(
        createAtaIdempotent(owner, from, owner, mint),
        SystemProgram.transfer({ fromPubkey: owner, toPubkey: from, lamports: raw }),
        syncNative(from),
      );
    }
    const to = mint.equals(pool.mintA) ? a.vaultTokenA : a.vaultTokenB;
    ixs.push(vaultInstruction("deposit", { amount: raw }, { owner, vault: a.vault, from, to }));
  }
  const [tickLower, tickUpper] = rangeTicks(plan);
  const s = pool.tickSpacing;
  ixs.push(
    vaultInstruction(
      "open_position",
      {
        tickLower,
        tickUpper,
        liquidity: liquidityFor(rawA, rawB, pool.sqrtPriceX64, tickLower, tickUpper),
        tokenMaxA: rawA,
        tokenMaxB: rawB,
        reference: null,
      },
      {
        authority: owner,
        vault: a.vault,
        whirlpool: pool.address,
        position: positionAddress(positionMint),
        positionMint,
        positionTokenAccount: associatedTokenAddress(positionMint, a.vault),
        vaultTokenA: a.vaultTokenA,
        vaultTokenB: a.vaultTokenB,
        tokenVaultA: pool.vaultA,
        tokenVaultB: pool.vaultB,
        tickArrayLower: tickArrayAddress(pool.address, tickArrayStart(tickLower, s)),
        tickArrayUpper: tickArrayAddress(pool.address, tickArrayStart(tickUpper, s)),
        whirlpoolProgram: WHIRLPOOL_PROGRAM,
      },
    ),
  );
  return ixs;
}

/** Start ticks of the arrays the range needs that are not on chain yet. */
export async function missingTickArrays(
  connection: Connection,
  plan: Pick<VaultPlan, "range" | "decimals" | "pool">,
): Promise<number[]> {
  const starts = rangeTickArrays(plan);
  const infos = await connection.getMultipleAccountsInfo(
    starts.map((s) => tickArrayAddress(plan.pool.address, s)),
    "confirmed",
  );
  return starts.filter((_, i) => infos[i] === null);
}
