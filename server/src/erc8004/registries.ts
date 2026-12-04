/**
 * The ERC-8004 registries Familiar writes to (DES-831), one Identity and one Reputation registry per chain, both on the
 * reference v2.0.0 implementation. Hedera testnet has the official deployment. Unichain Sepolia's official proxies were
 * never upgraded past their placeholder, so it has ours, made by contracts/script/DeployERC8004.s.sol (record in
 * contracts/deployments/<chainId>-erc8004.json). Server env can point a chain elsewhere (`registriesFromEnv`).
 */
import type { ChainKey, Hex } from "@familiar/shared";
import { getAddress, isAddress, parseAbi, parseAbiItem } from "viem";

export interface Registries {
  identity: Hex;
  reputation: Hex;
}

/** The official ERC-8004 v2.0.0 registries (Hedera testnet, Ethereum Sepolia). */
export const OFFICIAL_REGISTRIES: Registries = {
  identity: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  reputation: "0x8004B663056A597Dffe9eCcC1965A193B7388713",
};

/** Ours on Unichain Sepolia (contracts/deployments/1301-erc8004.json, deployed 2026-12-04). */
export const UNICHAIN_SEPOLIA_REGISTRIES: Registries = {
  identity: "0x3884Baee7c2EDe2727F716efBB50A4E6e53467FC",
  reputation: "0xB7beB978A8B25fAFE3010B0beCA823a00391894D",
};

/** Each chain's registries when the env names none. */
export const DEFAULT_REGISTRIES: Record<ChainKey, Registries | null> = {
  "unichain-sepolia": UNICHAIN_SEPOLIA_REGISTRIES,
  "hedera-testnet": OFFICIAL_REGISTRIES,
};

const ENV: Record<ChainKey, { identity: string; reputation: string }> = {
  "unichain-sepolia": { identity: "UNICHAIN_ERC8004_IDENTITY", reputation: "UNICHAIN_ERC8004_REPUTATION" },
  "hedera-testnet": { identity: "HEDERA_ERC8004_IDENTITY", reputation: "HEDERA_ERC8004_REPUTATION" },
};

function envAddress(env: NodeJS.ProcessEnv, name: string): Hex | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  if (!isAddress(raw, { strict: false })) throw new Error(`${name} is not an address`);
  return getAddress(raw);
}

/**
 * A chain's registries: the env's (`<CHAIN>_ERC8004_IDENTITY` and `_REPUTATION`, both or neither) or the default.
 * Throws on an address that is not one or on only one of the two.
 */
export function registriesFromEnv(chain: ChainKey, env: NodeJS.ProcessEnv = process.env): Registries | null {
  const names = ENV[chain];
  const identity = envAddress(env, names.identity);
  const reputation = envAddress(env, names.reputation);
  if (identity && reputation) return { identity, reputation };
  if (identity || reputation) {
    throw new Error(`set both ${names.identity} and ${names.reputation}, or neither for the default registries`);
  }
  return DEFAULT_REGISTRIES[chain];
}

/**
 * A chain's Identity registry only, for the executor's registration: `<CHAIN>_ERC8004_IDENTITY` or the default. The
 * reputation variable is not read, so a missing or bad one never turns the executor off.
 */
export function identityRegistryFromEnv(chain: ChainKey, env: NodeJS.ProcessEnv = process.env): Hex | null {
  return envAddress(env, ENV[chain].identity) ?? DEFAULT_REGISTRIES[chain]?.identity ?? null;
}

export const IDENTITY_ABI = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function balanceOf(address owner) view returns (uint256)",
  "function ownerOf(uint256 agentId) view returns (address)",
  "function isAuthorizedOrOwner(address spender, uint256 agentId) view returns (bool)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);

export const REGISTERED_EVENT = parseAbiItem(
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
);

export const REPUTATION_ABI = parseAbi([
  "function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
  "function getLastIndex(uint256 agentId, address clientAddress) view returns (uint64)",
  "function readFeedback(uint256 agentId, address clientAddress, uint64 feedbackIndex) view returns (int128 value, uint8 valueDecimals, string tag1, string tag2, bool isRevoked)",
  "function getIdentityRegistry() view returns (address)",
  "event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
]);

export const NEW_FEEDBACK_EVENT = parseAbiItem(
  "event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
);
