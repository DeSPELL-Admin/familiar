/**
 * Per-user agent wallets (DES-826). Every vault owner gets one agent wallet: the operator their vault accepts in-limit
 * moves from, and their agent's ERC-8004 identity (DES-831). A plain secp256k1 account has the same address on every
 * EVM chain, so the wallet is the same on Unichain Sepolia and Hedera testnet.
 *
 * Keys are derived, never stored: one BIP-39 master mnemonic (server env `AGENT_WALLET_MNEMONIC`) and the BIP-44 path
 * m/44'/60'/<a>'/0/<b>, where (a, b) is the owner's slot: two 31-bit numbers cut from HMAC-SHA256(slot key, owner
 * address), the slot key itself an HMAC of the BIP-39 seed. The same owner always gets the same wallet, after a restart
 * or on another server holding the same mnemonic, with nothing to back up but the mnemonic. Without the seed nobody can
 * compute a slot, so nobody can pick an address that lands on another owner's wallet, and 62 bits leave no search to
 * run through the server either. Two owners share a slot by chance with probability about users^2 / 2^63 (one in ten
 * trillion at a thousand users, one in ten million at a million). Any BIP-44 tool recovers a wallet from the mnemonic
 * and its path.
 *
 * Only the executor holds this object. The agent council (and its LLM) gets addresses and the executor's answers, never
 * a key: nothing here prints the mnemonic or a key, and errors never echo them.
 */
import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import type { Hex } from "@familiar/shared";
import { getAddress, hexToBytes, isAddress, toHex } from "viem";
import { english, HDKey, type LocalAccount, privateKeyToAccount } from "viem/accounts";

/** BIP-44 path of an agent wallet; `<a>` and `<b>` are the owner's slot (`AgentWallets.slotOf`). */
export const AGENT_WALLET_PATH = "m/44'/60'/<a>'/0/<b>";
/** Label of the slot key derived from the seed (a new label would move every owner to another wallet). */
const SLOT_KEY_LABEL = "familiar/agent-wallet-slot/v1";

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

/** Where an owner's agent wallet sits: `m/44'/60'/<account>'/0/<index>`, each below 2^31. */
export interface AgentSlot {
  account: number;
  index: number;
}

export interface AgentWallet extends AgentSlot {
  owner: Hex;
  address: Hex;
}

/** The derivation, behind which only the executor signs. */
export class AgentWallets {
  readonly #root: HDKey;
  readonly #slotKey: Buffer;
  readonly #accounts = new Map<string, LocalAccount>();

  /** Throws (without the phrase in the message) when it is not a valid mnemonic. */
  constructor(mnemonic: string) {
    if (!isValidMnemonic(mnemonic)) {
      throw new Error("AGENT_WALLET_MNEMONIC is not a BIP-39 English mnemonic with a valid checksum");
    }
    // BIP-39 seed: PBKDF2-HMAC-SHA512, 2048 rounds, salt "mnemonic" (no passphrase).
    const words = mnemonic.normalize("NFKD").trim().split(/\s+/).join(" ");
    const seed = pbkdf2Sync(words, "mnemonic", 2048, 64, "sha512");
    this.#root = HDKey.fromMasterSeed(seed);
    this.#slotKey = createHmac("sha256", seed).update(SLOT_KEY_LABEL).digest();
  }

  /**
   * The owner's slot in the derivation path: the first two 32-bit words of HMAC-SHA256(slot key, the 20 address bytes),
   * each cut to 31 bits (the account is then hardened, the index stays non-hardened). Keyed by the seed, so it cannot be
   * computed, or ground for a collision, from outside.
   */
  slotOf(owner: Hex): AgentSlot {
    if (!isAddress(owner, { strict: false })) throw new Error(`not an address: ${owner}`);
    const mac = createHmac("sha256", this.#slotKey)
      .update(hexToBytes(owner.toLowerCase() as Hex))
      .digest();
    return { account: mac.readUInt32BE(0) >>> 1, index: mac.readUInt32BE(4) >>> 1 };
  }

  /** The agent wallet of a vault owner. Derived each time: a lookup for any address must not grow the cache. */
  of(owner: Hex): AgentWallet {
    const slot = this.slotOf(owner);
    return { owner: getAddress(owner), address: this.#account(slot, false).address, ...slot };
  }

  /**
   * The signing account of an owner's agent wallet. For the executor's own transactions only, after it checked the
   * vault, so only owners with a vault are kept.
   */
  signer(owner: Hex): LocalAccount {
    return this.#account(this.slotOf(owner), true);
  }

  #account(slot: AgentSlot, keep: boolean): LocalAccount {
    const path = AGENT_WALLET_PATH.replace("<a>", String(slot.account)).replace("<b>", String(slot.index));
    const known = this.#accounts.get(path);
    if (known) return known;
    const key = this.#root.derive(path).privateKey;
    if (!key) throw new Error("agent wallet derivation gave no private key");
    const account = privateKeyToAccount(toHex(key));
    if (keep) this.#accounts.set(path, account);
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
