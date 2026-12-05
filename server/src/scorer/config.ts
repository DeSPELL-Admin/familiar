/**
 * The scorer's settings from the server environment (names in .env.example):
 *
 * - SCORER_PRIVATE_KEY: the scorer key, the `scorer` the vault factory gives every vault (DeployFamiliar's
 *   SCORER_ADDRESS). It writes tier changes, and the same key writes ERC-8004 results (DES-831's writer reads it too).
 *   Unset = the scorer is off.
 * - UNICHAIN_VAULT_FACTORY / HEDERA_VAULT_FACTORY and UNICHAIN_SEPOLIA_RPC_URL / HEDERA_RPC_URL: as for the executor.
 * - SCORER_UNICHAIN_MINUTES (default 8: four pool hours of the 30x replay) and SCORER_HEDERA_MINUTES (default 30): how
 *   long after a move it is scored, in wall-clock minutes.
 */
import type { ChainKey, Hex } from "@familiar/shared";
import { getAddress, isAddress } from "viem";
import { type LocalAccount, privateKeyToAccount } from "viem/accounts";
import { hederaTestnet, unichainSepolia } from "viem/chains";
import type { BaseCurrency } from "../replayer/pool-math.ts";
import { rpcTransport } from "../rpc-transport.ts";
import type { ScorerChainLink } from "./chain.ts";

export const DEFAULT_MINUTES: Record<ChainKey, number> = { "unichain-sepolia": 8, "hedera-testnet": 30 };

const CHAIN_ENV = {
  "unichain-sepolia": {
    chain: unichainSepolia,
    rpc: "UNICHAIN_SEPOLIA_RPC_URL",
    factory: "UNICHAIN_VAULT_FACTORY",
    minutes: "SCORER_UNICHAIN_MINUTES",
  },
  "hedera-testnet": {
    chain: hederaTestnet,
    rpc: "HEDERA_RPC_URL",
    factory: "HEDERA_VAULT_FACTORY",
    minutes: "SCORER_HEDERA_MINUTES",
  },
} as const;

export type ScorerSettings =
  | {
      state: "on";
      account: LocalAccount;
      chains: Partial<Record<ChainKey, ScorerChainLink>>;
      horizonMs: Partial<Record<ChainKey, number>>;
      off: { chain: ChainKey; reason: string }[];
    }
  | { state: "off"; reason: string };

/**
 * Reads the scorer's settings. `bases` is each chain's reference base currency from the collector's pool lines (the
 * pools are ours, so the vaults the factory makes are on them); a chain without one is off.
 */
export function loadScorerSettings(
  bases: Partial<Record<ChainKey, BaseCurrency>>,
  env: NodeJS.ProcessEnv = process.env,
): ScorerSettings {
  const key = env.SCORER_PRIVATE_KEY?.trim();
  if (!key) return { state: "off", reason: "SCORER_PRIVATE_KEY is not set" };
  // The same rule as the reputation writer's (erc8004/config.ts), so the two are on or off together. Never put the value
  // in a message.
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    return { state: "off", reason: "SCORER_PRIVATE_KEY must be 32 bytes of 0x-prefixed hex" };
  }
  let account: LocalAccount;
  try {
    account = privateKeyToAccount(key as Hex);
  } catch {
    // The library error may echo the key; say only what is wrong with it.
    return { state: "off", reason: "SCORER_PRIVATE_KEY is not a valid secp256k1 private key" };
  }
  const chains: Partial<Record<ChainKey, ScorerChainLink>> = {};
  const horizonMs: Partial<Record<ChainKey, number>> = {};
  const off: { chain: ChainKey; reason: string }[] = [];
  for (const [chain, spec] of Object.entries(CHAIN_ENV) as [ChainKey, (typeof CHAIN_ENV)[ChainKey]][]) {
    const factory = env[spec.factory]?.trim();
    if (!factory) {
      off.push({ chain, reason: `${spec.factory} is not set` });
      continue;
    }
    if (!isAddress(factory, { strict: false })) {
      off.push({ chain, reason: `${spec.factory} is not an address` });
      continue;
    }
    const base = bases[chain];
    if (!base) {
      off.push({ chain, reason: "no pool line for this chain (the collector's), so the USD side is unknown" });
      continue;
    }
    const minutesRaw = env[spec.minutes]?.trim();
    const minutes = minutesRaw ? Number(minutesRaw) : DEFAULT_MINUTES[chain];
    if (!Number.isFinite(minutes) || minutes <= 0) {
      off.push({ chain, reason: `${spec.minutes} must be a positive number of minutes` });
      continue;
    }
    const rpc = env[spec.rpc]?.trim() || spec.chain.rpcUrls.default.http[0];
    chains[chain] = { chain: spec.chain, transport: rpcTransport(rpc), factory: getAddress(factory), base };
    horizonMs[chain] = minutes * 60_000;
  }
  if (Object.keys(chains).length === 0) {
    return { state: "off", reason: off.map((o) => `${o.chain}: ${o.reason}`).join("; ") };
  }
  return { state: "on", account, chains, horizonMs, off };
}
