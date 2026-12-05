/**
 * The executor's settings from the server environment (names in .env.example):
 *
 * - AGENT_WALLET_MNEMONIC: the agent wallets' master mnemonic. Unset = the executor is off.
 * - UNICHAIN_VAULT_FACTORY / HEDERA_VAULT_FACTORY: the FamiliarVaultFactory whose vaults the executor serves on that
 *   chain (the `factory` of contracts/deployments/<chainId>.json). A chain without one is off.
 * - <CHAIN>_ERC8004_IDENTITY: the ERC-8004 Identity registry; unset = the chain's default in erc8004/registries.ts
 *   (Hedera testnet: the official one; Unichain Sepolia: ours, DES-831).
 * - UNICHAIN_SEPOLIA_RPC_URL / HEDERA_RPC_URL: the chains' RPC, as for the replayer (public RPC when unset).
 */
import type { ChainKey, Hex } from "@familiar/shared";
import { getAddress, isAddress } from "viem";
import { hederaTestnet, unichainSepolia } from "viem/chains";
import { identityRegistryFromEnv } from "../erc8004/registries.ts";
import { rpcTransport } from "../rpc-transport.ts";
import type { ExecutorChain } from "./executor.ts";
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
  },
  "hedera-testnet": {
    chain: hederaTestnet,
    rpc: "HEDERA_RPC_URL",
    factory: "HEDERA_VAULT_FACTORY",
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
      identity = identityRegistryFromEnv(key, env);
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
      transport: rpcTransport(rpc),
      factory,
      identityRegistry: identity,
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
