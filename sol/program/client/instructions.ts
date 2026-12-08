/**
 * Instructions for @solana/kit: the vault program's, built from its IDL (account order, signer and writable flags,
 * fixed addresses, discriminators), plus the few others a vault transaction carries (compute budget, Orca's tick
 * array initializer, address lookup tables).
 */
import {
  type AccountMeta,
  AccountRole,
  type Address,
  address,
  getAddressEncoder,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  findTickArray,
  SYSTEM_PROGRAM_ID,
} from "./accounts.ts";
import { idl, JOBS, type Job, PROGRAM_ID, type Reference, WHIRLPOOL_PROGRAM_ID } from "./index.ts";

const addressEncoder = getAddressEncoder();

// ------------------------------------------------------------------------------------------------------ args

/** Little-endian Borsh writer for the vault's argument types. */
export class Args {
  readonly #bytes: number[] = [];

  bytes(value: ArrayLike<number>): this {
    for (let i = 0; i < value.length; i++) this.#bytes.push(value[i] as number);
    return this;
  }

  u8(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new RangeError(`u8 out of range: ${value}`);
    this.#bytes.push(value);
    return this;
  }

  bool(value: boolean): this {
    return this.u8(value ? 1 : 0);
  }

  #int(value: bigint, bytes: number, signed: boolean): this {
    const bits = BigInt(bytes * 8);
    const min = signed ? -(1n << (bits - 1n)) : 0n;
    const max = signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
    if (value < min || value > max) throw new RangeError(`${signed ? "i" : "u"}${bits} out of range: ${value}`);
    let v = value < 0n ? (1n << bits) + value : value;
    for (let i = 0; i < bytes; i++) {
      this.#bytes.push(Number(v & 0xffn));
      v >>= 8n;
    }
    return this;
  }

  u32(value: number): this {
    return this.#int(BigInt(value), 4, false);
  }

  i32(value: number): this {
    return this.#int(BigInt(value), 4, true);
  }

  u64(value: bigint): this {
    return this.#int(value, 8, false);
  }

  i64(value: bigint): this {
    return this.#int(value, 8, true);
  }

  u128(value: bigint): this {
    return this.#int(value, 16, false);
  }

  job(job: Job): this {
    return this.u8(JOBS.indexOf(job));
  }

  reference(reference: Reference | null): this {
    if (!reference) return this.u8(0);
    return this.u8(1).u128(reference.sqrtPriceX64).i64(reference.observedAt);
  }

  done(): Uint8Array {
    return Uint8Array.from(this.#bytes);
  }
}

// ------------------------------------------------------------------------------------------------------ vault program

interface IdlAccount {
  name: string;
  writable?: boolean;
  signer?: boolean;
  optional?: boolean;
  address?: string;
}

interface IdlInstruction {
  name: string;
  discriminator: number[];
  accounts: IdlAccount[];
}

const INSTRUCTIONS = new Map<string, IdlInstruction>(
  (idl.instructions as unknown as IdlInstruction[]).map((ix) => [ix.name, ix]),
);

export type VaultInstructionName =
  | "open_position"
  | "close_position"
  | "increase_liquidity"
  | "swap"
  | "stake"
  | "unstake"
  | "set_tier"
  | "set_cap"
  | "set_paused";

export function instructionDiscriminator(name: string): Uint8Array {
  const ix = INSTRUCTIONS.get(name);
  if (!ix) throw new Error(`no instruction ${name} in the IDL`);
  return Uint8Array.from(ix.discriminator);
}

/** The IDL instruction a vault instruction's data starts with, or null. */
export function instructionNameOf(data: Uint8Array): string | null {
  for (const ix of INSTRUCTIONS.values()) {
    if (data.length >= 8 && ix.discriminator.every((b, i) => data[i] === b)) return ix.name;
  }
  return null;
}

/** The index of an account in an instruction's IDL account list. */
export function accountIndex(name: string, account: string): number {
  const index = INSTRUCTIONS.get(name)?.accounts.findIndex((a) => a.name === account) ?? -1;
  if (index < 0) throw new Error(`no account ${account} in ${name}`);
  return index;
}

/** An account value: an address, a signer (for a signing account), or null for an optional account left out. */
export type AccountInput = Address | TransactionSigner | null;

const isSigner = (value: AccountInput): value is TransactionSigner =>
  value !== null && typeof value === "object" && "address" in value;

/**
 * A vault instruction with accounts in IDL order. Fixed addresses come from the IDL; an optional account left out
 * (null) is passed as the program's own address, Anchor's convention for None.
 */
export function vaultInstruction(
  name: VaultInstructionName,
  accounts: Record<string, AccountInput | undefined>,
  args: Args,
): Instruction {
  const ix = INSTRUCTIONS.get(name);
  if (!ix) throw new Error(`no instruction ${name} in the IDL`);
  const metas: AccountMeta[] = ix.accounts.map((a) => {
    const value = a.address ? address(a.address) : accounts[a.name];
    if (value === undefined) throw new Error(`${name}: missing account ${a.name}`);
    if (value === null) {
      if (!a.optional) throw new Error(`${name}: account ${a.name} is required`);
      return { address: PROGRAM_ID, role: AccountRole.READONLY };
    }
    const role = a.signer
      ? a.writable
        ? AccountRole.WRITABLE_SIGNER
        : AccountRole.READONLY_SIGNER
      : a.writable
        ? AccountRole.WRITABLE
        : AccountRole.READONLY;
    if (isSigner(value)) return { address: value.address, role, signer: value } as AccountMeta;
    return { address: value, role };
  });
  return {
    programAddress: PROGRAM_ID,
    accounts: metas,
    data: new Args().bytes(ix.discriminator).bytes(args.done()).done(),
  };
}

// ------------------------------------------------------------------------------------------------------ others

export function setComputeUnitLimit(units: number): Instruction {
  return { programAddress: COMPUTE_BUDGET_PROGRAM_ID, data: new Args().u8(2).u32(units).done() };
}

export function setComputeUnitPrice(microLamports: bigint): Instruction {
  return { programAddress: COMPUTE_BUDGET_PROGRAM_ID, data: new Args().u8(3).u64(microLamports).done() };
}

/** sha256("global:initialize_tick_array")[0..8], Orca's Anchor discriminator. */
const INITIALIZE_TICK_ARRAY = Uint8Array.from([11, 188, 193, 214, 141, 91, 149, 184]);

/** Orca's initialize_tick_array (the fixed kind), paid by `funder`. */
export async function initializeTickArray(
  whirlpool: Address,
  funder: TransactionSigner | Address,
  start: number,
): Promise<Instruction> {
  const funderMeta: AccountMeta =
    typeof funder === "object"
      ? ({ address: funder.address, role: AccountRole.WRITABLE_SIGNER, signer: funder } as AccountMeta)
      : { address: funder, role: AccountRole.WRITABLE_SIGNER };
  return {
    programAddress: WHIRLPOOL_PROGRAM_ID,
    accounts: [
      { address: whirlpool, role: AccountRole.READONLY },
      funderMeta,
      { address: await findTickArray(whirlpool, start), role: AccountRole.WRITABLE },
      { address: SYSTEM_PROGRAM_ID, role: AccountRole.READONLY },
    ],
    data: new Args().bytes(INITIALIZE_TICK_ARRAY).i32(start).done(),
  };
}

/** Address lookup table program: CreateLookupTable (0) by `authority`, paid by it. */
export function createLookupTable(
  table: Address,
  authority: TransactionSigner,
  recentSlot: bigint,
  bump: number,
): Instruction {
  return {
    programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM_ID,
    accounts: [
      { address: table, role: AccountRole.WRITABLE },
      { address: authority.address, role: AccountRole.READONLY_SIGNER, signer: authority } as AccountMeta,
      { address: authority.address, role: AccountRole.WRITABLE_SIGNER, signer: authority } as AccountMeta,
      { address: SYSTEM_PROGRAM_ID, role: AccountRole.READONLY },
    ],
    data: new Args().u32(0).u64(recentSlot).u8(bump).done(),
  };
}

/** Address lookup table program: ExtendLookupTable (2). */
export function extendLookupTable(table: Address, authority: TransactionSigner, addresses: Address[]): Instruction {
  const args = new Args().u32(2).u64(BigInt(addresses.length));
  for (const a of addresses) args.bytes(addressEncoder.encode(a));
  return {
    programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM_ID,
    accounts: [
      { address: table, role: AccountRole.WRITABLE },
      { address: authority.address, role: AccountRole.READONLY_SIGNER, signer: authority } as AccountMeta,
      { address: authority.address, role: AccountRole.WRITABLE_SIGNER, signer: authority } as AccountMeta,
      { address: SYSTEM_PROGRAM_ID, role: AccountRole.READONLY },
    ],
    data: args.done(),
  };
}
