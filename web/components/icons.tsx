import type { ReactElement } from "react";

const stroke = { stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round" } as const;

export const Icon = {
  plus: () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M8 3v10M3 8h10" {...stroke} strokeWidth="1.8" />
    </svg>
  ),
  minus: () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M3 8h10" {...stroke} strokeWidth="1.8" />
    </svg>
  ),
  up: () => (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden>
      <path
        d="M9 14V4M4.5 8.5 9 4l4.5 4.5"
        stroke="#2a1406"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  down: () => (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10" {...stroke} strokeWidth="1.6" />
    </svg>
  ),
  ext: () => (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path d="M4.5 2.5h5v5M9.5 2.5 3 9" {...stroke} strokeWidth="1.4" />
    </svg>
  ),
  down: () => (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path d="M6 1.5v6.5M3 5.5 6 8.5l3-3M2 10.5h8" {...stroke} strokeWidth="1.4" />
    </svg>
  ),
  chev: () => (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
      <path d="M3.5 5.5 7 9l3.5-3.5" {...stroke} strokeWidth="1.6" />
    </svg>
  ),
  replay: () => (
    <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden>
      <path d="M2.5 7a4.5 4.5 0 1 0 1.4-3.3M2.5 2.5v2.8h2.8" {...stroke} strokeWidth="1.5" />
    </svg>
  ),
  check: () => (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
      <path d="M3 7.5 5.8 10 11 4" {...stroke} strokeWidth="1.8" />
    </svg>
  ),
  lock: () => (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
      <rect x="2.5" y="6" width="9" height="6.5" rx="1.6" stroke="currentColor" strokeWidth="1.4" />
      <path d="M4.6 6V4.6a2.4 2.4 0 0 1 4.8 0V6" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  ),
  wallet: () => (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden>
      <rect x="2.5" y="5" width="15" height="11" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M13 10.5h2" {...stroke} strokeWidth="1.8" />
      <path d="M4.5 5 13 2.6V5" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  ),
  eye: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"
        stroke="currentColor"
        strokeWidth="1.7"
      />
      <circle cx="12" cy="12" r="3" fill="currentColor" />
    </svg>
  ),
  shield: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M12 3l7.5 3v5.5c0 4.6-3.2 8-7.5 9.5-4.3-1.5-7.5-4.9-7.5-9.5V6z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  ),
  moon: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.7" />
      <path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" />
    </svg>
  ),
  flame: () => (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M12 2.8c1 3.6 5.8 5.8 5.8 11a5.8 5.8 0 0 1-11.6 0c0-2.6 1.4-4.2 2.6-5.3.2 1.8 1 2.8 2 3.3C10.4 8.8 11.2 5.4 12 2.8z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  ),
} satisfies Record<string, () => ReactElement>;

/** Tier diamonds: the first `n` lit, those above `cap` faded. */
export function Pips({ n, cap = 3 }: { n: number; cap?: number }) {
  return (
    <span className="pips" title={`Tier ${n}`}>
      {[1, 2, 3].map((i) => (
        <i key={i} className={`pip${i <= n ? " on" : ""}${i > cap ? " over" : ""}`} />
      ))}
    </span>
  );
}
