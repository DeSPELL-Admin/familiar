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

/** Below this a dollar figure has nothing `fineUsd` can write: "under $0.000001", and the screen shows it as zero. */
const DUST_USD = 0.000_001;

/**
 * A dollar amount that keeps small values apart, by the rule the agent writes its facts with (DES-1032): under $1 two
 * significant digits ($0.21, $0.019, never $0), under $10 cents ($3.90), anything larger at `decimals` ($255). So a
 * $2 vault's tiers read $0.21 / $0.54 / $1.07 instead of $0 / $1 / $1 (DES-1034).
 */
export function fineUsd(n: number, decimals = 2): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? "−" : "";
  if (abs !== 0 && abs < DUST_USD) return n < 0 ? "a loss under $0.000001" : "under $0.000001";
  if (abs !== 0 && abs < 1) {
    const digits = Math.max(2, 1 - Math.floor(Math.log10(abs)));
    const text = fmt(abs, digits);
    // 0.996 rounds up to "1.00": past $1 it takes the cents below.
    if (Number(text) < 1) return `${sign}$${text.replace(/(\.\d\d\d*?)0+$/, "$1")}`;
  }
  // Zero stays plain ("$0" for an empty vault's tiers); a non-zero amount under $10 keeps its cents.
  const cents = abs !== 0 && Number(fmt(abs, 2).replace(/,/g, "")) < 10;
  return `${sign}$${fmt(abs, cents ? Math.max(2, decimals) : decimals)}`;
}

/**
 * A wallet balance at `decimals`, rounded down: what the shown figure promises is there, so typing it back fits
 * ("3.90", not "4" for 3.90 USDC; 3.899 shows "3.89"). A non-zero balance below the smallest step keeps three
 * significant digits, also cut rather than rounded.
 */
export function balanceText(n: number, decimals: number): string {
  if (n !== 0 && Math.abs(n) < 10 ** -decimals) {
    // Down here too: 0.009999 USDC shows "0.00999", not "0.01".
    return n.toLocaleString("en-US", { maximumSignificantDigits: 3, roundingMode: "trunc" });
  }
  const step = 10 ** decimals;
  // The small nudge keeps a float like 0.29 * 100 = 28.999… from flooring a whole step away.
  return fmt(Math.floor(n * step + 1e-6) / step, decimals);
}

/**
 * The vault card's gain since deposit: "−$0.0036 (−0.17%)", the amount at `fineUsd` so a small vault's cent-less loss
 * and its percent agree on the sign (DES-1034). Zero (no sign, no colour) only when both round to zero: the amount
 * under half a cent and the percent at 0.00%, so a large vault's dust doesn't read "−$0.0036 (0.00%)" either.
 */
export function gainText(gainUsd: number, fraction: number): { text: string; tone: "zero" | "neg" | "pos" } {
  const pctText = signedPct(fraction, 2);
  if (Math.abs(gainUsd) < 0.005 && !/[1-9]/.test(pctText)) return { text: "$0.00 (0.00%)", tone: "zero" };
  // fineUsd signs a loss itself ("−$0.0036", "a loss under $0.000001"); a gain written in dollars gets its "+".
  const amountText = fineUsd(gainUsd);
  const text = gainUsd > 0 && amountText.startsWith("$") ? `+${amountText}` : amountText;
  return { text: `${text} (${pctText})`, tone: gainUsd < 0 ? "neg" : "pos" };
}

/**
 * The fees line under "Fees earned": each token at its usual places (SOL 4, the rest 2), but a non-zero fee never reads
 * as nothing ("0.000012 SOL · 0.0031 USDC", not "0.0000 SOL · 0.00 USDC") on a small vault (DES-1039).
 */
export function feeAmountsText(amounts: [number, number], token0: string, token1: string): string {
  return `${amount(amounts[0], token0 === "SOL" ? 4 : 2)} ${token0} · ${amount(amounts[1], 2)} ${token1}`;
}

/**
 * Which way a dollar figure leans on screen, decided on what `signedUsd` shows: a fee under a cent is still a gain
 * (mint) and a loss under a cent still a loss (coral). Only a real zero is plain (DES-1041).
 */
export function usdTone(n: number | null): "zero" | "pos" | "neg" {
  if (n === null || !(Math.abs(n) >= DUST_USD)) return "zero";
  return n > 0 ? "pos" : "neg";
}

/** A dollar figure with its sign, at `fineUsd`: "+$0.0042", "−$0.18", "+$12.40"; a real zero is "$0.00" (DES-1041). */
export function signedUsd(n: number): string {
  const t = usdTone(n);
  if (t === "zero") return "$0.00";
  return `${t === "pos" ? "+" : "−"}${fineUsd(Math.abs(n))}`;
}

/** A dollar figure that may be negative, without a "+": "−$0.18", "$0.0042", "$0.00". */
export function plainUsd(n: number): string {
  const t = usdTone(n);
  if (t === "zero") return "$0.00";
  return t === "neg" ? `−${fineUsd(-n)}` : fineUsd(n);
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
