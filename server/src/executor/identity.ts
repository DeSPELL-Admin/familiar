/**
 * ERC-8004 identity of a user's agent (decision dec-2026-12-03-022): the agent wallet itself registers in the chain's
 * Identity registry, so the identity's owner is that wallet and the scorer (DES-831) can leave reputation on it. The
 * registry address is set per chain: Hedera testnet has the official v2.0.0 deployment; Unichain Sepolia gets our own
 * deployment of the reference implementation (DES-831), at another address.
 */
import type { ChainKey, Hex } from "@familiar/shared";
import { parseAbi, parseAbiItem } from "viem";

/** The official ERC-8004 v2.0.0 Identity registry (Hedera testnet, Ethereum Sepolia). */
export const OFFICIAL_IDENTITY_REGISTRY: Hex = "0x8004A818BFB912233c491871b3d84c89A494BD9e";

export const IDENTITY_ABI = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function balanceOf(address owner) view returns (uint256)",
  "function ownerOf(uint256 agentId) view returns (address)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);

export const REGISTERED_EVENT = parseAbiItem(
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
);

/**
 * The agent's registration file (ERC-8004 `registration-v1`), inlined as a base64 data URI so registering needs no
 * hosting. It names the agent by its wallet only; the vault and its owner are found on chain through the wallet.
 */
export function agentRegistrationUri(agent: Hex): string {
  const file = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: `Familiar agent ${agent}`,
    description:
      "Familiar's agent council (Lumen, Nyx, Kit) for one vault owner: moves the owner's Uniswap v4 liquidity range " +
      "within the tier limits the owner allows, and asks for the owner's signature beyond them.",
    image: "",
    services: [],
    active: true,
    supportedTrust: ["reputation"],
  };
  return `data:application/json;base64,${Buffer.from(JSON.stringify(file)).toString("base64")}`;
}

export interface AgentIdentity {
  chain: ChainKey;
  registry: Hex;
  /** The agent wallet, owner of the identity. */
  address: Hex;
  /** ERC-8004 agent id on this chain's registry (ids start at 0), or null when registered but not found again. */
  agentId: string | null;
  /** The registration transaction, when this server sent it. */
  txHash: Hex | null;
}
