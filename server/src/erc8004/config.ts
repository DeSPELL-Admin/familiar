/**
 * The reputation writer's settings from the server environment (names in .env.example):
 *
 * - SCORER_PRIVATE_KEY: the scorer wallet, which writes every score. Unset = reputation is off. Never the key of an
 *   agent wallet (the registry refuses feedback from an identity's owner). The vault factory's scorer (DES-828) is the
 *   same account by default.
 * - <CHAIN>_ERC8004_IDENTITY and _REPUTATION: the registries (registries.ts); a chain without any is off.
 * - UNICHAIN_SEPOLIA_RPC_URL / HEDERA_RPC_URL: the chains' RPC (public RPC when unset).
 * - HEDERA_MIRROR_NODE_URL: the Mirror Node a score's feedbackURI points at (testnet's when unset).
 */
import { CHAIN_KEYS, type ChainKey, type Hex } from "@familiar/shared";
import { privateKeyToAccount } from "viem/accounts";
import { hederaTestnet, unichainSepolia } from "viem/chains";
import { rpcTransport } from "../rpc-transport.ts";
import { registriesFromEnv } from "./registries.ts";
import { DEFAULT_MIRROR_NODE_URL, type ReputationChain, ReputationWriter } from "./reputation.ts";

const CHAIN_ENV = {
  "unichain-sepolia": { chain: unichainSepolia, rpc: "UNICHAIN_SEPOLIA_RPC_URL" },
  "hedera-testnet": { chain: hederaTestnet, rpc: "HEDERA_RPC_URL" },
} as const;

export type ReputationSettings =
  | { state: "on"; writer: ReputationWriter; off: { chain: ChainKey; reason: string }[] }
  | { state: "off"; reason: string };

/** The chains' registries and RPCs, and which chains have none. */
export function reputationChainsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  chains: Partial<Record<ChainKey, ReputationChain>>;
  off: { chain: ChainKey; reason: string }[];
} {
  const chains: Partial<Record<ChainKey, ReputationChain>> = {};
  const off: { chain: ChainKey; reason: string }[] = [];
  for (const key of CHAIN_KEYS) {
    const spec = CHAIN_ENV[key];
    let registries: ReturnType<typeof registriesFromEnv>;
    try {
      registries = registriesFromEnv(key, env);
    } catch (error) {
      off.push({ chain: key, reason: (error as Error).message });
      continue;
    }
    if (!registries) {
      off.push({ chain: key, reason: "no ERC-8004 registries are deployed or configured" });
      continue;
    }
    const rpc = env[spec.rpc]?.trim() || spec.chain.rpcUrls.default.http[0];
    chains[key] = { chain: spec.chain, transport: rpcTransport(rpc), registries };
  }
  return { chains, off };
}

/** Reads the writer's settings; a bad key or no usable chain turns reputation off with the reason. */
export function loadReputationSettings(env: NodeJS.ProcessEnv = process.env): ReputationSettings {
  const key = env.SCORER_PRIVATE_KEY?.trim();
  if (!key) return { state: "off", reason: "SCORER_PRIVATE_KEY is not set" };
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    return { state: "off", reason: "SCORER_PRIVATE_KEY must be 32 bytes of 0x-prefixed hex" };
  }
  let scorer: ReturnType<typeof privateKeyToAccount>;
  try {
    scorer = privateKeyToAccount(key as Hex);
  } catch {
    // The library error may echo the key; say only what is wrong with it.
    return { state: "off", reason: "SCORER_PRIVATE_KEY is not a valid secp256k1 private key" };
  }
  const { chains, off } = reputationChainsFromEnv(env);
  if (Object.keys(chains).length === 0) {
    return { state: "off", reason: off.map((o) => `${o.chain}: ${o.reason}`).join("; ") };
  }
  const mirrorNodeUrl = env.HEDERA_MIRROR_NODE_URL?.trim() || DEFAULT_MIRROR_NODE_URL;
  return { state: "on", writer: new ReputationWriter({ scorer, chains, mirrorNodeUrl }), off };
}
