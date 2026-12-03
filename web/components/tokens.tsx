import { CHAINS, type ChainKey } from "@familiar/shared";
import type { TokenSymbol } from "../lib/pools.ts";

export function TokenIcon({ symbol, size = 20 }: { symbol: TokenSymbol; size?: number }) {
  if (symbol === "ETH") {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" aria-label="ETH" role="img">
        <circle cx="16" cy="16" r="16" fill="#627EEA" />
        <path d="M16 5v8.3l7 3.1z" fill="#fff" fillOpacity=".6" />
        <path d="M16 5l-7 11.4 7-3.1z" fill="#fff" />
        <path d="M16 21.9V27l7-9.7z" fill="#fff" fillOpacity=".6" />
        <path d="M16 27v-5.1l-7-4.6z" fill="#fff" />
        <path d="M16 20.6l7-4.2-7-3.1z" fill="#fff" fillOpacity=".2" />
        <path d="M9 16.4l7 4.2v-7.3z" fill="#fff" fillOpacity=".6" />
      </svg>
    );
  }
  if (symbol === "USDC") {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" aria-label="USDC" role="img">
        <circle cx="16" cy="16" r="16" fill="#3E73C4" />
        <circle cx="16" cy="16" r="10.5" fill="none" stroke="#fff" strokeWidth="1.6" />
        <text x="16" y="21" textAnchor="middle" fontSize="14" fontWeight="700" fill="#fff" fontFamily="system-ui">
          $
        </text>
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-label="HBAR" role="img">
      <circle cx="12" cy="12" r="11.4" fill="#0a0a0a" stroke="#6b6b7e" strokeWidth="1.2" />
      <path fill="#fff" d="M7.2 6.5h1.6v3.4h6.4V6.5h1.6v11h-1.6v-3.4H8.8v3.4H7.2zm1.6 4.8v1.4h6.4v-1.4z" />
    </svg>
  );
}

export function ChainLogo({ chain, size = 16 }: { chain: ChainKey; size?: number }) {
  if (chain === "unichain-sepolia") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-label="Unichain" role="img">
        <rect width="24" height="24" rx="6.5" fill="#F50DB4" />
        <path d="M12 4c.5 4.4 3.6 7.5 8 8-4.4.5-7.5 3.6-8 8-.5-4.4-3.6-7.5-8-8 4.4-.5 7.5-3.6 8-8z" fill="#fff" />
      </svg>
    );
  }
  return <TokenIcon symbol="HBAR" size={size} />;
}

/** Two overlapping token icons with the chain badge at the bottom right. */
export function PairIcon({
  token0,
  token1,
  chain,
  size = 36,
}: {
  token0: TokenSymbol;
  token1: TokenSymbol;
  chain?: ChainKey;
  size?: number;
}) {
  const badge = Math.round(size * 0.44);
  return (
    <span style={{ position: "relative", display: "inline-block", width: size * 1.7, height: size, flex: "none" }}>
      <span style={{ position: "absolute", left: 0, top: 0, display: "flex" }}>
        <TokenIcon symbol={token0} size={size} />
      </span>
      <span
        style={{
          position: "absolute",
          left: size * 0.7,
          top: 0,
          borderRadius: "50%",
          boxShadow: "0 0 0 2px var(--bg)",
          display: "flex",
        }}
      >
        <TokenIcon symbol={token1} size={size} />
      </span>
      {chain && (
        <span
          style={{
            position: "absolute",
            left: size * 1.7 - badge + 2,
            top: size - badge + 3,
            borderRadius: "30%",
            boxShadow: "0 0 0 2px var(--bg)",
            display: "flex",
          }}
        >
          <ChainLogo chain={chain} size={badge} />
        </span>
      )}
    </span>
  );
}

export function ChainChip({ chain }: { chain: ChainKey }) {
  return (
    <span className="chip">
      <ChainLogo chain={chain} size={16} />
      {CHAINS[chain].name}
    </span>
  );
}
