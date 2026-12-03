/**
 * The executor's settings from the server environment (names in .env.example):
 *
 * - AGENT_WALLET_MNEMONIC: the agent wallets' master mnemonic. Unset = the executor is off.
 * - UNICHAIN_VAULT_FACTORY / HEDERA_VAULT_FACTORY: the FamiliarVaultFactory whose vaults the executor serves on that
 *   chain (the `factory` of contracts/deployments/<chainId>.json). A chain without one is off.
 * - UNICHAIN_ERC8004_IDENTITY / HEDERA_ERC8004_IDENTITY: the ERC-8004 Identity registry. Hedera testnet defaults to the
 *   official registry; Unichain Sepolia has none until ours is deployed (DES-831).
 * - UNICHAIN_SEPOLIA_RPC_URL / HEDERA_RPC_URL: the chains' RPC, as for the replayer (public RPC when unset).
 */
import type { ChainKey, Hex } from "@familiar/shared";
import { getAddress, http, isAddress } from "viem";
import { hederaTestnet, unichainSepolia } from "viem/chains";
import type { ExecutorChain } from "./executor.ts";
import { OFFICIAL_IDENTITY_REGISTRY } from "./identity.ts";
import { type AgentWallets, agentWalletsFromEnv } from "./wallets.ts";

export type ExecutorSettings =
  | {
      state: "on";
      wallets: AgentWallets;
      chains: Partial<Record<ChainKey, ExecutorChain>>;
      /** Chains left out, and why. */
      off: { chain: ChainKey; reason: string }[];
    }
  | { state: "off"; reason: string };

const CHAIN_ENV = {
  "unichain-sepolia": {
    chain: unichainSepolia,
    rpc: "UNICHAIN_SEPOLIA_RPC_URL",
    factory: "UNICHAIN_VAULT_FACTORY",
    identity: "UNICHAIN_ERC8004_IDENTITY",
    defaultIdentity: null,
  },
  "hedera-testnet": {
    chain: hederaTestnet,
    rpc: "HEDERA_RPC_URL",
    factory: "HEDERA_VAULT_FACTORY",
    identity: "HEDERA_ERC8004_IDENTITY",
    defaultIdentity: OFFICIAL_IDENTITY_REGISTRY,
  },
} as const;

function address(env: NodeJS.ProcessEnv, name: string): Hex | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  if (!isAddress(raw, { strict: false })) throw new Error(`${name} is not an address`);
  return getAddress(raw);
}

/**
 * Reads the executor's settings. A chain with an address that is not one is left out with the reason; a mnemonic that
 * is not one throws (see `loadExecutorSettingsOrOff`).
 */
export function loadExecutorSettings(env: NodeJS.ProcessEnv = process.env): ExecutorSettings {
  const wallets = agentWalletsFromEnv(env);
  if (!wallets) return { state: "off", reason: "AGENT_WALLET_MNEMONIC is not set" };
  const chains: Partial<Record<ChainKey, ExecutorChain>> = {};
  const off: { chain: ChainKey; reason: string }[] = [];
  for (const [key, spec] of Object.entries(CHAIN_ENV) as [ChainKey, (typeof CHAIN_ENV)[ChainKey]][]) {
    let factory: Hex | null;
    let identity: Hex | null;
    try {
      factory = address(env, spec.factory);
      identity = address(env, spec.identity);
    } catch (error) {
      off.push({ chain: key, reason: (error as Error).message });
      continue;
    }
    if (!factory) {
      off.push({ chain: key, reason: `${spec.factory} is not set` });
      continue;
    }
    const rpc = env[spec.rpc]?.trim() || spec.chain.rpcUrls.default.http[0];
    chains[key] = {
      chain: spec.chain,
      transport: http(rpc),
      factory,
      identityRegistry: identity ?? spec.defaultIdentity,
    };
  }
  if (Object.keys(chains).length === 0) {
    return { state: "off", reason: off.map((o) => `${o.chain}: ${o.reason}`).join("; ") };
  }
  return { state: "on", wallets, chains, off };
}

/** Like loadExecutorSettings, but a bad mnemonic turns the executor off with the reason instead of stopping the server. */
export function loadExecutorSettingsOrOff(env: NodeJS.ProcessEnv = process.env): ExecutorSettings {
  try {
    return loadExecutorSettings(env);
  } catch (error) {
    return { state: "off", reason: (error as Error).message };
  }
}
