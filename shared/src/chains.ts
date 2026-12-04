/** The two chains Familiar runs on. Both host the same contracts, deployed by the same scripts. */
export const CHAINS = {
  "unichain-sepolia": {
    key: "unichain-sepolia",
    chainId: 1301,
    name: "Unichain Sepolia",
    explorerUrl: "https://sepolia.uniscan.xyz",
    nativeSymbol: "ETH",
    /** Where the pool's reference price comes from (decision dec-2026-12-03-020). */
    referencePrice: "mainnet-replay",
  },
  "hedera-testnet": {
    key: "hedera-testnet",
    chainId: 296,
    name: "Hedera Testnet",
    explorerUrl: "https://hashscan.io/testnet",
    nativeSymbol: "HBAR",
    /** Chainlink HBAR/USD on Hedera testnet (DES-821: Pyth dropped Hedera; replaces Pyth from dec-2026-12-03-020). */
    referencePrice: "chainlink",
  },
} as const;

export type ChainKey = keyof typeof CHAINS;
export type Chain = (typeof CHAINS)[ChainKey];
export type ReferencePriceSource = Chain["referencePrice"];

export const CHAIN_KEYS = Object.keys(CHAINS) as ChainKey[];

export function chainByChainId(chainId: number): Chain | undefined {
  return Object.values(CHAINS).find((chain) => chain.chainId === chainId);
}
