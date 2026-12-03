/**
 * The wake check (docs/plan.md "When agents wake"): plain numeric comparisons, once a minute per vault, deciding whether
 * the agents meet. No LLM runs here.
 *
 *   out-of-range   the pool tick left the vault's range (zero fees from now)
 *   near-edge      the price is within the preset's wake distance of a range edge
 *   market-shift   last-hour volume or volatility at 2x its usual hourly level
 *   routine        the preset's routine interval passed since the last meeting
 *
 * A market signal wakes once when it starts; it wakes again only after it clears and comes back, so a price parked near
 * an edge does not call a meeting every minute (the routine check still looks at it). Signals that start during a
 * meeting have a later start than the meeting and wake the next one.
 *
 * Cooldown: after any range move the vault's tier cooldown (read from the contract, never kept here) runs; market
 * signals and routine checks are ignored until it ends, and each ignored signal is logged once. A signal still on when
 * the cooldown ends wakes then. A range move restarts the range signals (out-of-range, near-edge), so the new range
 * leaving the price behind is a new signal.
 */
import type { PoolSnapshot, Preset, WakeReason } from "@familiar/shared";
import type { VaultView } from "./chain.ts";

export type MarketSignal = "out-of-range" | "near-edge" | "market-shift";

/** Queue order (docs/plan.md "Burst control"): out of range, then near edge, sudden change, routine. */
export const WAKE_PRIORITY: readonly WakeReason[] = [
  "out-of-range",
  "user-request",
  "signature-result",
  "near-edge",
  "market-shift",
  "routine",
];

export function wakeRank(reason: WakeReason): number {
  return WAKE_PRIORITY.indexOf(reason);
}

export const MARKET_SHIFT_RATIO = 2;

/** What the wake check remembers per vault between ticks. In memory: a restart starts every signal fresh. */
export interface VaultMemory {
  /** When each market signal started being continuously on, wall ms. */
  signalSince: Partial<Record<MarketSignal, number>>;
  lastMeeting: {
    /** Wall ms the meeting started. */
    at: number;
    /** Last pool swap block the meeting's snapshot had seen. */
    swapBlock: number;
    tickLower: number;
    tickUpper: number;
    tier: number;
  } | null;
  /** Routine interval counts from here: the last meeting, the last deterministic hold, or when watching began. */
  routineFrom: number;
  /** `${signal}@${since}` already logged as ignored during a cooldown. */
  ignoredLogged: Set<string>;
  /** The range (and its last move) the signals were last checked against: `${tickLower}:${tickUpper}:${lastMoveAt}`. */
  range?: string;
}

export function newVaultMemory(now: number): VaultMemory {
  return { signalSince: {}, lastMeeting: null, routineFrom: now, ignoredLogged: new Set() };
}

/** Signals measured against the vault's range: a new range starts them fresh. */
const RANGE_SIGNALS: readonly MarketSignal[] = ["out-of-range", "near-edge"];

export type WakeLogEntry =
  | { kind: "wake"; reasons: WakeReason[]; detail: string }
  | {
      kind: "ignored";
      signal: MarketSignal | "routine";
      readyAt: string;
      cooldownSec: number;
      tier: number;
      detail: string;
    }
  | { kind: "routine-hold"; detail: string };

export interface WakeInput {
  /** Wall ms. */
  now: number;
  vault: VaultView;
  snapshot: PoolSnapshot;
  preset: Preset;
  /** Block of the pool's last swap the collector has seen. */
  lastSwapBlock: number;
  memory: VaultMemory;
}

export interface WakeResult {
  /** Reasons to meet, highest priority first; empty when the agents stay asleep. */
  reasons: WakeReason[];
  entries: WakeLogEntry[];
}

const LN_TICK = Math.log(1.0001);

/** Exact (fractional) tick of a sqrtPriceX96: the floored `tick` loses up to one basis point. */
export function exactTick(sqrtPriceX96: string): number {
  const sqrt = Number(BigInt(sqrtPriceX96)) / 2 ** 96;
  return (2 * Math.log(sqrt)) / LN_TICK;
}

/** Distance from the price to the nearest range edge as a fraction of the price (negative when out of range). */
export function toEdge(tick: number, tickLower: number, tickUpper: number): number {
  const belowUpper = 1.0001 ** (tickUpper - tick) - 1; // (Pb - P) / P
  const aboveLower = 1 - 1.0001 ** (tickLower - tick); // (P - Pa) / P
  return Math.min(belowUpper, aboveLower);
}

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

export function checkWake(input: WakeInput): WakeResult {
  const { now, vault, snapshot, preset, memory } = input;
  const entries: WakeLogEntry[] = [];
  if (!vault.hasRange) return { reasons: [], entries };

  // v4: a position is in range when tickLower <= tick < tickUpper.
  const outOfRange = snapshot.tick < vault.tickLower || snapshot.tick >= vault.tickUpper;
  const edge = toEdge(exactTick(snapshot.sqrtPriceX96), vault.tickLower, vault.tickUpper);
  const active: Record<MarketSignal, boolean> = {
    "out-of-range": outOfRange,
    "near-edge": !outOfRange && edge <= preset.wakeDistance,
    "market-shift": snapshot.volume1hRatio >= MARKET_SHIFT_RATIO || snapshot.volatility1hRatio >= MARKET_SHIFT_RATIO,
  };
  const why: Record<MarketSignal, string> = {
    "out-of-range": `tick ${snapshot.tick} outside [${vault.tickLower}, ${vault.tickUpper})`,
    "near-edge": `${pct(edge)} to the edge <= ${pct(preset.wakeDistance)} (${preset.name})`,
    "market-shift": `volume ${snapshot.volume1hRatio.toFixed(2)}x, volatility ${snapshot.volatility1hRatio.toFixed(2)}x usual`,
  };

  // After a range move, out of range or near the edge of the new range is a new signal, even when the old range was
  // in the same state at the last check: otherwise it would date from before the last meeting and never wake.
  const range = `${vault.tickLower}:${vault.tickUpper}:${vault.lastMoveAt}`;
  if (memory.range !== undefined && memory.range !== range) {
    for (const signal of RANGE_SIGNALS) delete memory.signalSince[signal];
  }
  memory.range = range;
  for (const signal of Object.keys(active) as MarketSignal[]) {
    if (active[signal]) memory.signalSince[signal] ??= now;
    else delete memory.signalSince[signal];
  }
  const lastAt = memory.lastMeeting?.at ?? -Infinity;
  const fresh = (Object.keys(active) as MarketSignal[]).filter(
    (s) => active[s] && (memory.signalSince[s] ?? 0) > lastAt,
  );
  const routineDue = now - memory.routineFrom >= preset.routineMin * 60_000;

  // Cooldown from the contract: lastMoveAt + the current tier's cooldown.
  const readyAtMs = (vault.lastMoveAt + vault.cooldownSec) * 1000;
  if (vault.lastMoveAt > 0 && vault.cooldownSec > 0 && now < readyAtMs) {
    const readyAt = new Date(readyAtMs).toISOString();
    const ignored: (MarketSignal | "routine")[] = [...fresh, ...(routineDue ? ["routine" as const] : [])];
    for (const signal of ignored) {
      const key = `${signal}@${signal === "routine" ? memory.routineFrom : memory.signalSince[signal]}`;
      if (memory.ignoredLogged.has(key)) continue;
      memory.ignoredLogged.add(key);
      entries.push({
        kind: "ignored",
        signal,
        readyAt,
        cooldownSec: vault.cooldownSec,
        tier: vault.tier,
        detail: `${signal === "routine" ? "routine check due" : why[signal]}; cooling down until ${readyAt} (tier ${vault.tier}, ${vault.cooldownSec} s from the vault)`,
      });
    }
    return { reasons: [], entries };
  }
  memory.ignoredLogged.clear();

  if (fresh.length > 0) {
    const reasons = sortReasons([...fresh, ...(routineDue ? ["routine" as const] : [])]);
    entries.push({ kind: "wake", reasons, detail: fresh.map((s) => why[s]).join("; ") });
    return { reasons, entries };
  }
  if (!routineDue) return { reasons: [], entries };

  const last = memory.lastMeeting;
  const unchanged =
    last !== null &&
    input.lastSwapBlock <= last.swapBlock &&
    last.tickLower === vault.tickLower &&
    last.tickUpper === vault.tickUpper &&
    last.tier === vault.tier;
  if (unchanged) {
    // Nothing moved since the last meeting: record "hold" without calling the LLM.
    memory.routineFrom = now;
    entries.push({
      kind: "routine-hold",
      detail: `no swaps since block ${last.swapBlock} and the same range and tier: hold, no meeting`,
    });
    return { reasons: [], entries };
  }
  const reasons: WakeReason[] = ["routine"];
  entries.push({ kind: "wake", reasons, detail: `${preset.routineMin} min routine check (${preset.name})` });
  return { reasons, entries };
}

export function sortReasons(reasons: readonly WakeReason[]): WakeReason[] {
  return [...new Set(reasons)].sort((a, b) => wakeRank(a) - wakeRank(b));
}
