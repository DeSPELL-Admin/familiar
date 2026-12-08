/**
 * Our test JitoSOL: an SPL Stake Pool (program SPoo1…, the program Jito's pool runs on) with its own pool mint.
 * Instructions are encoded here from the program's source (solana-program/stake-pool, program/src/instruction.rs)
 * because the JS client (@solana/spl-stake-pool) has no Initialize and is built on web3.js v1.
 *
 * The pool ratio is SOL per pool token: total_lamports / pool_token_supply in the stake pool account.
 */
import {
  type AccountMeta,
  AccountRole,
  type Address,
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import type { StakePoolDeployment } from "./deployment.ts";

export const STAKE_POOL_PROGRAM: Address = address("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");
export const STAKE_PROGRAM: Address = address("Stake11111111111111111111111111111111111111");
export const SYSTEM_PROGRAM: Address = address("11111111111111111111111111111111");
export const TOKEN_PROGRAM: Address = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const SYSVAR_RENT: Address = address("SysvarRent111111111111111111111111111111111");
const SYSVAR_CLOCK: Address = address("SysvarC1ock11111111111111111111111111111111");
const SYSVAR_STAKE_HISTORY: Address = address("SysvarStakeHistory1111111111111111111111111");

/** Jito's stake pool on mainnet (read only, for the ratio our test pool copies). */
export const JITO_MAINNET_STAKE_POOL: Address = address("Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb");

/** Borsh size of the StakePool account with every Option and FutureEpoch at its largest. */
export const STAKE_POOL_SIZE = 611;
/** Stake account size (StakeStateV2). */
export const STAKE_ACCOUNT_SIZE = 200;
/** The pool mint must have native SOL's 9 decimals. */
export const POOL_MINT_DECIMALS = 9;

/** Validator list account: header (account type u8, max validators u32), vec length u32, 73 bytes per validator. */
export function validatorListSize(maxValidators: number): number {
  return 1 + 4 + 4 + 73 * maxValidators;
}

/** Instruction tags: the variant order of StakePoolInstruction. */
const TAG = { initialize: 0, updateStakePoolBalance: 7, depositSol: 14, withdrawSol: 16 } as const;

export interface Fee {
  denominator: bigint;
  numerator: bigint;
}
const NO_FEE: Fee = { denominator: 100n, numerator: 0n };

function u64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function fee(f: Fee): Uint8Array {
  return concat(u64(f.denominator), u64(f.numerator));
}

export function encodeInitialize(options: {
  epochFee?: Fee;
  withdrawalFee?: Fee;
  depositFee?: Fee;
  referralFee?: number;
  maxValidators: number;
}): Uint8Array {
  const tail = new Uint8Array(5);
  const view = new DataView(tail.buffer);
  view.setUint8(0, options.referralFee ?? 0);
  view.setUint32(1, options.maxValidators, true);
  return concat(
    Uint8Array.of(TAG.initialize),
    fee(options.epochFee ?? NO_FEE),
    fee(options.withdrawalFee ?? NO_FEE),
    fee(options.depositFee ?? NO_FEE),
    tail,
  );
}

export function encodeDepositSol(lamports: bigint): Uint8Array {
  return concat(Uint8Array.of(TAG.depositSol), u64(lamports));
}

export function encodeWithdrawSol(poolTokens: bigint): Uint8Array {
  return concat(Uint8Array.of(TAG.withdrawSol), u64(poolTokens));
}

/** Stake program Initialize: tag u32, Authorized { staker, withdrawer }, Lockup none. */
export function encodeStakeInitialize(authority: Address): Uint8Array {
  const key = getAddressEncoder().encode(authority) as Uint8Array;
  return concat(Uint8Array.of(0, 0, 0, 0), key, key, new Uint8Array(8 + 8 + 32));
}

export async function findWithdrawAuthority(stakePool: Address): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: STAKE_POOL_PROGRAM,
    seeds: [getAddressEncoder().encode(stakePool), "withdraw"],
  });
  return pda;
}

const w = (a: Address): AccountMeta => ({ address: a, role: AccountRole.WRITABLE });
const r = (a: Address): AccountMeta => ({ address: a, role: AccountRole.READONLY });
const ws = (s: KeyPairSigner) => ({ address: s.address, role: AccountRole.WRITABLE_SIGNER, signer: s });
const rs = (s: KeyPairSigner) => ({ address: s.address, role: AccountRole.READONLY_SIGNER, signer: s });

/** The accounts of one pool, as the instructions need them. */
export interface PoolAccounts {
  stakePool: Address;
  withdrawAuthority: Address;
  validatorList: Address;
  reserveStake: Address;
  poolMint: Address;
  managerFeeAccount: Address;
}

export function stakeInitializeInstruction(stakeAccount: Address, authority: Address): Instruction {
  return {
    programAddress: STAKE_PROGRAM,
    accounts: [w(stakeAccount), r(SYSVAR_RENT)],
    data: encodeStakeInitialize(authority),
  };
}

export function initializeInstruction(
  pool: PoolAccounts,
  manager: KeyPairSigner,
  options: { maxValidators: number },
): Instruction {
  return {
    programAddress: STAKE_POOL_PROGRAM,
    accounts: [
      w(pool.stakePool),
      rs(manager),
      r(manager.address), // staker
      r(pool.withdrawAuthority),
      w(pool.validatorList),
      r(pool.reserveStake),
      // Writable (the doc comment in instruction.rs says read-only, but initialize() marks them writable):
      // Initialize mints the reserve's seed SOL 1:1 as pool tokens to the manager.
      w(pool.poolMint),
      w(pool.managerFeeAccount),
      r(TOKEN_PROGRAM),
    ],
    data: encodeInitialize({ maxValidators: options.maxValidators }),
  };
}

/** Recounts total_lamports from the reserve (and validators) and marks the pool current for this epoch. */
export function updateStakePoolBalanceInstruction(pool: PoolAccounts): Instruction {
  return {
    programAddress: STAKE_POOL_PROGRAM,
    accounts: [
      w(pool.stakePool),
      r(pool.withdrawAuthority),
      w(pool.validatorList),
      r(pool.reserveStake),
      w(pool.managerFeeAccount),
      w(pool.poolMint),
      r(TOKEN_PROGRAM),
    ],
    data: Uint8Array.of(TAG.updateStakePoolBalance),
  };
}

/** SOL in, pool tokens out at the pool ratio. Permissionless (no SOL deposit authority is set). */
export function depositSolInstruction(
  pool: PoolAccounts,
  from: KeyPairSigner,
  poolTokensTo: Address,
  lamports: bigint,
): Instruction {
  return {
    programAddress: STAKE_POOL_PROGRAM,
    accounts: [
      w(pool.stakePool),
      r(pool.withdrawAuthority),
      w(pool.reserveStake),
      ws(from),
      w(poolTokensTo),
      w(pool.managerFeeAccount),
      w(pool.managerFeeAccount), // referral fee account
      w(pool.poolMint),
      r(SYSTEM_PROGRAM),
      r(TOKEN_PROGRAM),
    ],
    data: encodeDepositSol(lamports),
  };
}

/** Pool tokens in, SOL out of the reserve at the pool ratio. */
export function withdrawSolInstruction(
  pool: PoolAccounts,
  owner: KeyPairSigner,
  poolTokensFrom: Address,
  lamportsTo: Address,
  poolTokens: bigint,
): Instruction {
  return {
    programAddress: STAKE_POOL_PROGRAM,
    accounts: [
      w(pool.stakePool),
      r(pool.withdrawAuthority),
      rs(owner),
      w(poolTokensFrom),
      w(pool.reserveStake),
      w(lamportsTo),
      w(pool.managerFeeAccount),
      w(pool.poolMint),
      r(SYSVAR_CLOCK),
      r(SYSVAR_STAKE_HISTORY),
      r(STAKE_PROGRAM),
      r(TOKEN_PROGRAM),
    ],
    data: encodeWithdrawSol(poolTokens),
  };
}

/** The fixed-offset head of the StakePool account (everything up to the epoch fee). */
export interface StakePoolState {
  manager: Address;
  staker: Address;
  validatorList: Address;
  reserveStake: Address;
  poolMint: Address;
  managerFeeAccount: Address;
  tokenProgram: Address;
  totalLamports: bigint;
  poolTokenSupply: bigint;
  lastUpdateEpoch: bigint;
}

export function decodeStakePool(data: Uint8Array): StakePoolState {
  if (data.length < 346 || data[0] !== 1) throw new Error("Not an initialized stake pool account");
  const decoder = getAddressDecoder();
  const key = (at: number) => decoder.decode(data.subarray(at, at + 32));
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    manager: key(1),
    staker: key(33),
    // 65: stake deposit authority, 97: withdraw bump seed
    validatorList: key(98),
    reserveStake: key(130),
    poolMint: key(162),
    managerFeeAccount: key(194),
    tokenProgram: key(226),
    totalLamports: view.getBigUint64(258, true),
    poolTokenSupply: view.getBigUint64(266, true),
    lastUpdateEpoch: view.getBigUint64(274, true),
  };
}

/** SOL per pool token, or null for a pool with no tokens. */
export function ratioOf(state: Pick<StakePoolState, "totalLamports" | "poolTokenSupply">): number | null {
  if (state.poolTokenSupply === 0n) return null;
  const scale = 10n ** 12n;
  return Number((state.totalLamports * scale) / state.poolTokenSupply) / 1e12;
}

export function poolAccountsOf(deployment: StakePoolDeployment): PoolAccounts {
  return {
    stakePool: address(deployment.stakePool),
    withdrawAuthority: address(deployment.withdrawAuthority),
    validatorList: address(deployment.validatorList),
    reserveStake: address(deployment.reserveStake),
    poolMint: address(deployment.poolMint),
    managerFeeAccount: address(deployment.managerFeeAccount),
  };
}

/** Lamports to send to the reserve so total / supply reaches `ratio`. 0 when the pool is already there. */
export function topUpLamports(totalLamports: bigint, poolTokenSupply: bigint, ratio: number): bigint {
  const scale = 1_000_000_000_000n;
  const target = (poolTokenSupply * BigInt(Math.round(ratio * 1e12)) + scale - 1n) / scale;
  return target > totalLamports ? target - totalLamports : 0n;
}
