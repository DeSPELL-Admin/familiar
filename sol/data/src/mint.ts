import { solanaAddress } from "./parse.ts";
import { type AccountRead, base58, ChainDataError, getAccount, type RpcOptions, readAccount } from "./solana-rpc.ts";

/**
 * A token's mint account, read straight from the chain (DES-969). CoinGecko's token info only says "yes"/"no" for the
 * mint and freeze authorities; the safety check needs the addresses, to see that USDC's authority is still Circle's.
 *
 * Layout (SPL Token `Mint`, 82 bytes, the same in Token-2022): mint_authority COption<Pubkey> @0 (u32 tag + 32),
 * supply u64 @36, decimals u8 @44, is_initialized u8 @45, freeze_authority COption<Pubkey> @46 (u32 tag + 32).
 * Token-2022 pads the mint to 165 bytes, puts the account type (1 = mint) at 165 and its extensions as TLV entries
 * (type u16, length u16, value) from 166 (token-2022 interface/src/extension/mod.rs).
 */

export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** Token-2022 `ExtensionType`, in its declared order. */
export const TOKEN_2022_EXTENSIONS = [
  "Uninitialized",
  "TransferFeeConfig",
  "TransferFeeAmount",
  "MintCloseAuthority",
  "ConfidentialTransferMint",
  "ConfidentialTransferAccount",
  "DefaultAccountState",
  "ImmutableOwner",
  "MemoTransfer",
  "NonTransferable",
  "InterestBearingConfig",
  "CpiGuard",
  "PermanentDelegate",
  "NonTransferableAccount",
  "TransferHook",
  "TransferHookAccount",
  "ConfidentialTransferFeeConfig",
  "ConfidentialTransferFeeAmount",
  "MetadataPointer",
  "TokenMetadata",
  "GroupPointer",
  "TokenGroup",
  "GroupMemberPointer",
  "TokenGroupMember",
  "ConfidentialMintBurn",
  "ScaledUiAmount",
  "Pausable",
  "PausableAccount",
  "PermissionedBurn",
] as const;

export interface MintExtension {
  type: number;
  /** The extension's name, or `Unknown(<type>)` for one newer than this list. */
  name: string;
  /** Raw value bytes. */
  value: Buffer;
}

export interface MintAccount {
  address: string;
  slot: number;
  readAt: string;
  program: "spl-token" | "token-2022";
  decimals: number;
  /** Raw supply, u64 as a decimal string. */
  supply: string;
  /** Null when revoked: no one can mint more. */
  mintAuthority: string | null;
  /** Null when there is none: no one can freeze holders' accounts. */
  freezeAuthority: string | null;
  /** Token-2022 extensions; empty for SPL Token. */
  extensions: MintExtension[];
}

/** What a read found: a mint, no account at all, or an account that is not a token mint. */
export type MintRead =
  | { kind: "mint"; mint: MintAccount }
  | { kind: "missing"; address: string; slot: number; readAt: string }
  | { kind: "not-a-mint"; address: string; slot: number; readAt: string; owner: string };

export async function getMintAccount(address: string, options: RpcOptions = {}): Promise<MintRead> {
  return mintFrom(await getAccount(solanaAddress(address, "mint"), options));
}

export function readMint(body: unknown, address: string, readAt: string): MintRead {
  return mintFrom(readAccount(body, address, readAt));
}

function mintFrom(read: AccountRead): MintRead {
  const { address, slot, readAt } = read;
  if (read.account === null) return { kind: "missing", address, slot, readAt };
  const { owner, data } = read.account;
  const program = owner === TOKEN_PROGRAM_ID ? "spl-token" : owner === TOKEN_2022_PROGRAM_ID ? "token-2022" : null;
  // An 82-byte SPL mint, or a Token-2022 mint with its account type byte set to 1 (mint). Token accounts are 165 bytes;
  // a multisig is 355, a size Token-2022 never gives an account with extensions (it pads past it).
  const isMint =
    data.length === 82 ||
    (program === "token-2022" && data.length > 165 && data.length !== MULTISIG_LEN && data[165] === 1);
  if (program === null || !isMint || data[45] !== 1) return { kind: "not-a-mint", address, slot, readAt, owner };
  return {
    kind: "mint",
    mint: {
      address,
      slot,
      readAt,
      program,
      decimals: data.readUInt8(44),
      supply: data.readBigUInt64LE(36).toString(),
      mintAuthority: optionalKey(data, 0),
      freezeAuthority: optionalKey(data, 46),
      extensions: program === "token-2022" ? extensions(data) : [],
    },
  };
}

const MULTISIG_LEN = 355;

function optionalKey(data: Buffer, offset: number): string | null {
  const tag = data.readUInt32LE(offset);
  if (tag === 0) return null;
  if (tag !== 1) throw new ChainDataError(`bad COption tag ${tag} at ${offset}`);
  return base58(data.subarray(offset + 4, offset + 36));
}

function extensions(data: Buffer): MintExtension[] {
  const out: MintExtension[] = [];
  let i = 166;
  while (i + 4 <= data.length) {
    const type = data.readUInt16LE(i);
    const length = data.readUInt16LE(i + 2);
    // Type 0 marks the unused space after the last extension.
    if (type === 0) break;
    const end = i + 4 + length;
    if (end > data.length) throw new ChainDataError(`Token-2022 extension ${type} runs past the account`);
    out.push({ type, name: TOKEN_2022_EXTENSIONS[type] ?? `Unknown(${type})`, value: data.subarray(i + 4, end) });
    i = end;
  }
  return out;
}
