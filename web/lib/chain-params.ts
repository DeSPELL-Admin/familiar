import { CHAINS, type ChainKey } from "@familiar/shared";

/**
 * What MetaMask needs to add each chain (EIP-3085 `wallet_addEthereumChain`), and the public RPC the browser reads
 * balances from. Sources: Hedera's JSON-RPC relay docs (Hashio testnet, chain 296, HBAR with 18 decimals on the wire,
 * HashScan) and Unichain's network table (Unichain Sepolia, chain 1301). Both RPCs allow any origin (CORS).
 */
export const CHAIN_PARAMS: Record<
  ChainKey,
  { rpcUrl: string; nativeCurrency: { name: string; symbol: string; decimals: number } }
> = {
  "unichain-sepolia": {
    rpcUrl: "https://sepolia.unichain.org",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  },
  "hedera-testnet": {
    rpcUrl: "https://testnet.hashio.io/api",
    nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
  },
};

export const toHexChainId = (id: number) => `0x${id.toString(16)}`;

/** The one parameter of `wallet_addEthereumChain` for `chain`. */
export function addChainParams(chain: ChainKey) {
  const c = CHAINS[chain];
  return {
    chainId: toHexChainId(c.chainId),
    chainName: c.name,
    rpcUrls: [CHAIN_PARAMS[chain].rpcUrl],
    nativeCurrency: CHAIN_PARAMS[chain].nativeCurrency,
    blockExplorerUrls: [c.explorerUrl],
  };
}

function codeOf(e: unknown): unknown {
  return typeof e === "object" && e !== null && "code" in e ? (e as { code: unknown }).code : undefined;
}

/** 4001: the user closed or rejected the request in the wallet. */
export function isUserRejection(e: unknown): boolean {
  return codeOf(e) === 4001;
}

/**
 * The wallet does not know the chain: 4902 from `wallet_switchEthereumChain` (MetaMask's docs: "Network not added").
 * Some MetaMask builds wrap it in an internal error (-32603) with the 4902 in `data.originalError`, or say
 * "Unrecognized chain ID" without the code.
 */
export function isChainMissing(e: unknown): boolean {
  if (codeOf(e) === 4902) return true;
  if (typeof e !== "object" || e === null) return false;
  const data = (e as { data?: unknown }).data;
  if (
    typeof data === "object" &&
    data !== null &&
    codeOf((data as { originalError?: unknown }).originalError) === 4902
  ) {
    return true;
  }
  const message = (e as { message?: unknown }).message;
  return typeof message === "string" && /unrecognized chain id/i.test(message);
}
