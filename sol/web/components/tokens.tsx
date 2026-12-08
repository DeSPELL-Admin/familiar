import type { TokenSymbol } from "../lib/pools.ts";

/** Official logos, served from public/tokens. */
const TOKEN_SRC: Record<TokenSymbol | "ORCA", string> = {
  SOL: "/tokens/SOL.svg",
  USDC: "/tokens/USDC.svg",
  JUP: "/tokens/JUP.png",
  JitoSOL: "/tokens/JitoSOL.png",
  ORCA: "/tokens/ORCA.svg",
};

export function TokenIcon({ symbol, size = 20 }: { symbol: TokenSymbol | "ORCA"; size?: number }) {
  return (
    // biome-ignore lint/performance/noImgElement: tiny static logos; next/image adds nothing here
    <img
      src={TOKEN_SRC[symbol]}
      width={size}
      height={size}
      alt={symbol}
      style={{ borderRadius: "50%", display: "block" }}
    />
  );
}

export function SolanaLogo({ size = 16 }: { size?: number }) {
  return (
    // biome-ignore lint/performance/noImgElement: tiny static logo
    <img
      src="/tokens/solana.svg"
      width={size}
      height={size}
      alt="Solana"
      style={{ borderRadius: "28%", display: "block" }}
    />
  );
}

/** Two overlapping token icons with the Solana badge at the bottom right. */
export function PairIcon({ token0, token1, size = 36 }: { token0: TokenSymbol; token1: TokenSymbol; size?: number }) {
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
        <SolanaLogo size={badge} />
      </span>
    </span>
  );
}

/** SOL → JitoSOL: where idle SOL is staked. */
export function LstIcon({ size = 16 }: { size?: number }) {
  const a = Math.round(size * 0.55);
  return (
    <span className="lsti" style={{ gap: Math.round(size * 0.15) }} role="img" aria-label="SOL to JitoSOL">
      <TokenIcon symbol="SOL" size={size} />
      <svg width={a} height={a} viewBox="0 0 10 10" style={{ color: "var(--dim)" }} aria-hidden>
        <path
          d="M2 5h6M5.5 2.5 8 5 5.5 7.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <TokenIcon symbol="JitoSOL" size={size} />
    </span>
  );
}

export function SolanaChip() {
  return (
    <span className="chip">
      <SolanaLogo size={16} />
      Solana Devnet
    </span>
  );
}

export function OrcaChip() {
  return (
    <span className="chip">
      <TokenIcon symbol="ORCA" size={16} />
      Orca Whirlpool
    </span>
  );
}
