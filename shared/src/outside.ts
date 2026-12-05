/**
 * Market signals outside the pool (DES-933): what Lumen reads besides the pool itself. All of it is third-party data,
 * so it enters a meeting only as numbers (tool facts) and the names of our own calendar entries; it can wake the
 * council and make it more careful, never loosen a limit.
 *
 *   funding         HBAR perpetual funding rate per hour, and its 7-day average (Hyperliquid)
 *   open-interest   HBAR perpetual open interest, and its change over the last hour (Hyperliquid)
 *   spot-gap        the pool's price against the HBAR-USD exchange price (Coinbase)
 *   event           the next scheduled US macro release (a small calendar file in this repo)
 *
 * Hedera vaults only: the Unichain pool replays a day of mainnet trades, so live market data would not match it.
 */

import type { ChainKey } from "./chains.ts";

/** The chains whose meetings read outside signals; the screen shows the others as replaying past trades. */
export const OUTSIDE_CHAINS: readonly ChainKey[] = ["hedera-testnet"];

export const OUTSIDE_SIGNAL_IDS = ["funding", "open-interest", "spot-gap", "event"] as const;
export type OutsideSignalId = (typeof OUTSIDE_SIGNAL_IDS)[number];

export type OutsideSource = "hyperliquid" | "coinbase" | "calendar";

/** Where each signal comes from. */
export const OUTSIDE_SOURCE: Record<OutsideSignalId, OutsideSource> = {
  funding: "hyperliquid",
  "open-interest": "hyperliquid",
  "spot-gap": "coinbase",
  event: "calendar",
};

export interface OutsideSignal {
  id: OutsideSignalId;
  /**
   * funding: the funding rate per hour (0.00001 = 0.001% an hour). open-interest: its change over the last hour, as a
   * ratio. spot-gap: pool price / exchange price - 1. event: hours until the release (negative once it is out).
   */
  value: number;
  /**
   * funding: the 7-day average funding rate per hour. open-interest: the open interest now, in USD. spot-gap: the
   * exchange price (USD per HBAR). event: null.
   */
  baseline: number | null;
  /** Past its alert line: it can wake the council, and the meeting is more careful while it is on. */
  alert: boolean;
  /** event only: the release's name from our calendar file (never third-party text). */
  name?: string;
  /** The fact id the meeting cites for `value` (meeting records only, not the HCS hold summary). */
  fact?: string;
}

/** One read of the outside signals, as a meeting saw it. */
export interface OutsideRead {
  /** ISO time of the oldest value in the read. */
  at: string;
  signals: OutsideSignal[];
  /** Sources that could not be read: their signals are missing and the meeting went on without them. */
  failed: OutsideSource[];
}

/** The wake signal id of an outside signal (`ExtraSignal.id` on the server, `MeetingRecord.signals`). */
export function outsideSignalKey(id: OutsideSignalId): string {
  return `outside:${id}`;
}

export function isOutsideRead(value: unknown): value is OutsideRead {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.at === "string" && Array.isArray(v.signals) && v.signals.every(isOutsideSignal) && Array.isArray(v.failed)
  );
}

export function isOutsideSignal(value: unknown): value is OutsideSignal {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    (OUTSIDE_SIGNAL_IDS as readonly string[]).includes(v.id) &&
    typeof v.value === "number" &&
    Number.isFinite(v.value) &&
    (v.baseline === null || (typeof v.baseline === "number" && Number.isFinite(v.baseline))) &&
    typeof v.alert === "boolean" &&
    (v.name === undefined || typeof v.name === "string")
  );
}
