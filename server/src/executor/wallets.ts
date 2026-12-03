/**
 * Per-user agent wallets (DES-826). Every vault owner gets one agent wallet: the operator their vault accepts in-limit
 * moves from, and their agent's ERC-8004 identity (DES-831). A plain secp256k1 account has the same address on every
 * EVM chain, so the wallet is the same on Unichain Sepolia and Hedera testnet.
 *
 * Keys are derived, never stored: one BIP-39 master mnemonic (server env `AGENT_WALLET_MNEMONIC`) and the BIP-44 path
 * m/44'/60'/0'/0/<n>, where n is the owner's number: the first 31 bits of HMAC-SHA256(number key, owner address), the
 * number key itself an HMAC of the BIP-39 seed. The same owner always gets the same wallet, after a restart or on another
 * server holding the same mnemonic, with nothing to back up but the mnemonic. Without the seed nobody can compute a
 * number, so nobody can pick an address that lands on another owner's wallet. Two owners still share a number by chance
 * with probability about users^2 / 2^32 (one in ten thousand at a thousand users).
 *
 * Only the executor holds this object. The agent council (and its LLM) gets addresses and the executor's answers, never
 * a key: nothing here prints the mnemonic or a key, and errors never echo them.
 */
import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import type { Hex } from "@familiar/shared";
import { getAddress, hexToBytes, isAddress, toHex } from "viem";
import { english, HDKey, type LocalAccount, privateKeyToAccount } from "viem/accounts";

/** BIP-44 path of an agent wallet; `<n>` is `AgentWallets.numberOf(owner)`. */
export const AGENT_WALLET_PATH = "m/44'/60'/0'/0/<n>";
/** Label of the owner-number key derived from the seed (a new label would renumber every owner). */
const NUMBER_KEY_LABEL = "familiar/agent-wallet-number/v1";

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
  /** The owner's number in `AGENT_WALLET_PATH` (`AgentWallets.numberOf`). */
  index: number;
}

/** The derivation, behind which only the executor signs. */
export class AgentWallets {
  readonly #root: HDKey;
  readonly #numberKey: Buffer;
  readonly #accounts = new Map<number, LocalAccount>();

  /** Throws (without the phrase in the message) when it is not a valid mnemonic. */
  constructor(mnemonic: string) {
    if (!isValidMnemonic(mnemonic)) {
      throw new Error("AGENT_WALLET_MNEMONIC is not a BIP-39 English mnemonic with a valid checksum");
    }
    // BIP-39 seed: PBKDF2-HMAC-SHA512, 2048 rounds, salt "mnemonic" (no passphrase).
    const words = mnemonic.normalize("NFKD").trim().split(/\s+/).join(" ");
    const seed = pbkdf2Sync(words, "mnemonic", 2048, 64, "sha512");
    this.#root = HDKey.fromMasterSeed(seed);
    this.#numberKey = createHmac("sha256", seed).update(NUMBER_KEY_LABEL).digest();
  }

  /**
   * The owner's number in the derivation path: the first 31 bits (non-hardened) of HMAC-SHA256(number key, the 20
   * address bytes). Keyed by the seed, so it cannot be computed, or ground for a collision, from outside.
   */
  numberOf(owner: Hex): number {
    if (!isAddress(owner, { strict: false })) throw new Error(`not an address: ${owner}`);
    const mac = createHmac("sha256", this.#numberKey)
      .update(hexToBytes(owner.toLowerCase() as Hex))
      .digest();
    return mac.readUInt32BE(0) >>> 1;
  }

  /** The agent wallet of a vault owner. */
  of(owner: Hex): AgentWallet {
    const index = this.numberOf(owner);
    return { owner: getAddress(owner), address: this.#account(index).address, index };
  }

  /** The signing account of an owner's agent wallet. For the executor's own transactions only. */
  signer(owner: Hex): LocalAccount {
    return this.#account(this.numberOf(owner));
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
