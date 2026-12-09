export function fmt(n: number, decimals = 2): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/**
 * A token amount at the usual decimals, but a non-zero amount never shows as 0: below the smallest step it keeps
 * three significant digits (0.001 USDC stays "0.001", not "0.00").
 */
export function amount(n: number, decimals: number): string {
  if (n !== 0 && Math.abs(n) < 10 ** -decimals) {
    return n.toLocaleString("en-US", { maximumSignificantDigits: 3 });
  }
  return fmt(n, decimals);
}

export function usd(n: number, decimals = 2): string {
  return `$${fmt(n, decimals)}`;
}

/** A large dollar figure as the pool cards show it: $38.6M, $2.9M, $940.5K. */
export function compactUsd(n: number): string {
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return usd(n, 0);
}

export function pct(fraction: number, decimals = 0): string {
  return `${(fraction * 100).toFixed(decimals)}%`;
}

/** A share with its sign ("+1.2%", "−0.4%"); one that rounds to zero gets none ("0.0%", not "−0.0%"). */
export function signedPct(fraction: number, decimals = 0): string {
  const s = pct(Math.abs(fraction), decimals);
  // A value that rounds to zero gets no sign ("0.0%", not "−0.0%").
  if (Number(s.replace(/[^0-9.]/g, "")) === 0) return s;
  return fraction < 0 ? `−${s}` : `+${s}`;
}

/** The text an amount box shows when not being typed in: like `amount`, but plain digits (no commas). */
export function amountInputText(n: number, decimals: number): string {
  if (n !== 0 && Math.abs(n) < 10 ** -decimals) {
    return n.toLocaleString("en-US", { maximumSignificantDigits: 3, useGrouping: false });
  }
  return n.toFixed(decimals);
}

/** A count as the pool cards show it: 85k, 9.4k, 512. */
export function compactCount(n: number): string {
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}
