/**
 * Per-user agent wallets (DES-826). Every vault owner gets one agent wallet: the operator their vault accepts in-limit
 * moves from, and their agent's ERC-8004 identity (DES-831). A plain secp256k1 account has the same address on every
 * EVM chain, so the wallet is the same on Unichain Sepolia and Hedera testnet.
 *
 * Keys are derived, never stored: one BIP-39 master mnemonic (server env `AGENT_WALLET_MNEMONIC`) and the BIP-44 path
 * m/44'/60'/0'/0/<n>, where n is the owner's number: the first 31 bits of keccak256(owner address). The same owner always
 * gets the same wallet, after a restart or on another server holding the same mnemonic, with nothing to back up but the
 * mnemonic. Two owners share a number with probability about users^2 / 2^32 (one in ten thousand at a thousand users).
 *
 * Only the executor holds this object. The agent council (and its LLM) gets addresses and the executor's answers, never
 * a key: nothing here prints the mnemonic or a key, and errors never echo them.
 */
import { createHash, pbkdf2Sync } from "node:crypto";
import type { Hex } from "@familiar/shared";
import { getAddress, isAddress, keccak256, toHex } from "viem";
import { english, HDKey, type LocalAccount, privateKeyToAccount } from "viem/accounts";

/** BIP-44 path of an agent wallet; `<n>` is `ownerNumber(owner)`. */
export const AGENT_WALLET_PATH = "m/44'/60'/0'/0/<n>";

/** The owner's number in the derivation path: the first 31 bits of keccak256 of the 20 address bytes (non-hardened). */
export function ownerNumber(owner: Hex): number {
  if (!isAddress(owner, { strict: false })) throw new Error(`not an address: ${owner}`);
  const hash = keccak256(owner.toLowerCase() as Hex);
  return Number.parseInt(hash.slice(2, 10), 16) >>> 1;
}

const WORD_COUNTS = new Set([12, 15, 18, 21, 24]);
const WORD_INDEX = new Map(english.map((word, i) => [word, i]));

/**
 * Whether a phrase is a BIP-39 English mnemonic with a valid checksum. A typo would otherwise derive a different set of
 * wallets without any error, and every vault would refuse the executor.
 */
export function isValidMnemonic(phrase: string): boolean {
  const words = phrase.normalize("NFKD").trim().split(/\s+/);
  if (!WORD_COUNTS.has(words.length)) return false;
  let bits = "";
  for (const word of words) {
    const index = WORD_INDEX.get(word);
    if (index === undefined) return false;
    bits += index.toString(2).padStart(11, "0");
  }
  const checksumBits = bits.length / 33;
  const entropyBits = bits.slice(0, bits.length - checksumBits);
  const entropy = Buffer.from(entropyBits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
  const hash = createHash("sha256").update(entropy).digest();
  const expected = hash[0]?.toString(2).padStart(8, "0").slice(0, checksumBits);
  return expected === bits.slice(bits.length - checksumBits);
}

export interface AgentWallet {
  owner: Hex;
  address: Hex;
  /** The owner's number in `AGENT_WALLET_PATH`. */
  index: number;
}

/** The derivation, behind which only the executor signs. */
export class AgentWallets {
  readonly #root: HDKey;
  readonly #accounts = new Map<number, LocalAccount>();

  /** Throws (without the phrase in the message) when it is not a valid mnemonic. */
  constructor(mnemonic: string) {
    if (!isValidMnemonic(mnemonic)) {
      throw new Error("AGENT_WALLET_MNEMONIC is not a BIP-39 English mnemonic with a valid checksum");
    }
    // BIP-39 seed: PBKDF2-HMAC-SHA512, 2048 rounds, salt "mnemonic" (no passphrase).
    const words = mnemonic.normalize("NFKD").trim().split(/\s+/).join(" ");
    this.#root = HDKey.fromMasterSeed(pbkdf2Sync(words, "mnemonic", 2048, 64, "sha512"));
  }

  /** The agent wallet of a vault owner. */
  of(owner: Hex): AgentWallet {
    const index = ownerNumber(owner);
    return { owner: getAddress(owner), address: this.#account(index).address, index };
  }

  /** The signing account of an owner's agent wallet. For the executor's own transactions only. */
  signer(owner: Hex): LocalAccount {
    return this.#account(ownerNumber(owner));
  }

  #account(index: number): LocalAccount {
    let account = this.#accounts.get(index);
    if (!account) {
      const key = this.#root.derive(AGENT_WALLET_PATH.replace("<n>", String(index))).privateKey;
      if (!key) throw new Error("agent wallet derivation gave no private key");
      account = privateKeyToAccount(toHex(key));
      this.#accounts.set(index, account);
    }
    return account;
  }

  toJSON(): string {
    return "[AgentWallets]";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[AgentWallets]";
  }
}

/** The wallets from `AGENT_WALLET_MNEMONIC`, or null when it is not set (the executor is then off). */
export function agentWalletsFromEnv(env: NodeJS.ProcessEnv = process.env): AgentWallets | null {
  const phrase = env.AGENT_WALLET_MNEMONIC?.trim();
  return phrase ? new AgentWallets(phrase) : null;
}
