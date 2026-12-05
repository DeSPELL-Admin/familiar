/**
 * The wake check (docs/plan.md "When agents wake"): plain numeric comparisons, once a minute per vault, deciding whether
 * the agents meet. No LLM runs here.
 *
 *   out-of-range   the pool tick left the vault's range (zero fees from now)
 *   near-edge      the price is within the preset's wake distance of a range edge
 *   market-shift   last-hour volume or volatility at 2x its usual hourly level
 *
 * A vault with no meeting on the decision log (a new vault) meets once at its first check, woken as `new-vault`
 * (DES-889): the owner's chat answers from the last meeting, so a vault created in range would otherwise never have one.
 *
 * Nothing else wakes the agents on its own (DES-828, to keep the model and the HCS topic's cost down): with the price
 * in range and no signal, the vault holds by these rules alone, with no meeting, no model and nothing on HCS. The
 * wake log notes that hold once per preset interval (`ruleCheckMin`). A gap from the reference price is not a signal
 * either: past 2% Nyx's reference gate holds anyway, so a meeting would only cost. The owner's chat meets outside this
 * check (`ChatTurns`) and tells the loop when its meeting starts (`WakeLoop.meetingStarted`).
 *
 * A market signal wakes once when it starts; it wakes again only after it clears and comes back, so a price parked near
 * an edge does not call a meeting every minute. Signals that start during a meeting have a later start than the
 * meeting and wake the next one.
 *
 * Meeting gap: an automatic wake comes at least `MEETING_GAP_MS` (30 minutes) after the vault's last meeting, the
 * owner's included. A signal that starts sooner waits, is logged once, and wakes when the gap ends if it is still on.
 * The owner's chat is never held back by it.
 *
 * Failed meeting: a meeting that fails (it rejects, so nothing was decided) is not the vault's last meeting; the gap
 * still runs from the one before. Its signals wake again, but no sooner than `FAILED_RETRY_MS` after the failure, so a
 * meeting that keeps failing (an RPC or model outage) is tried every few minutes, not at every check.
 *
 * Restart: the memory lives in the process. A restarted server starts a vault's memory from its last meeting on the
 * HCS topic (`restoredMemory`), so the gap still counts from it. A signal already on at the first check counts as
 * handled when that meeting woke for it (and, for a range signal, the range has not moved since); any other signal
 * is new and waits for the gap like one that starts then. So a vault parked out of range does not meet again on every
 * deploy, and one whose signal was waiting for the gap still meets when it ends.
 *
 * Cooldown: after any range move the vault's tier cooldown (read from the contract, never kept here) runs; market
 * signals are ignored until it ends, and each ignored signal is logged once. A signal still on when the cooldown ends
 * wakes then. A range move restarts the range signals (out-of-range, near-edge), so the new range leaving the price
 * behind is a new signal.
 *
 * Extra signals (DES-933): sources outside this check (`ExtraSignal`: a market signal outside the pool, the owner's goal)
 * add signals by id, and each id follows the same rules as a market signal: it wakes once when it turns on and again
 * only after it turns off and back on, it waits for the meeting gap, and it is ignored during the cooldown unless it
 * says `ignoresCooldown` (it then still waits for the gap). An id its source did not report this check (the source
 * failed) keeps its memory, so a source that comes back does not wake again for a signal already met on. After a
 * restart the ids the last meeting recorded as on (`MeetingRecord.signals`) count as handled by it.
 */
import { clampWakeOn, type PoolSnapshot, type Preset, type WakeReason } from "@familiar/shared";
import type { VaultView } from "./chain.ts";

export type MarketSignal = "out-of-range" | "near-edge" | "market-shift";

/**
 * Queue order (docs/plan.md "Burst control"): out of range, then near edge, sudden change. `routine` no longer wakes
 * anything; it stays last for records and jobs from before.
 */
export const WAKE_PRIORITY: readonly WakeReason[] = [
  "out-of-range",
  "user-request",
  "signature-result",
  "goal",
  "near-edge",
  "outside",
  "market-shift",
  "new-vault",
  "routine",
];

/**
 * A wake signal from a source outside this check: a market signal outside the pool (`outside`) or the owner's goal
 * close to being missed (`goal`). Its source reports it at every check, on or off.
 */
export interface ExtraSignal {
  /** Stable id, e.g. "outside:funding" or "goal:80". The wake memory is per id. */
  id: string;
  reason: "outside" | "goal";
  on: boolean;
  /** The "Woke on" chip text when it wakes the meeting: server-written, at most `WAKE_ON_MAX` characters. */
  wakeOn: string;
  /** The wake log's line for it. */
  detail: string;
  /** Wakes during the tier cooldown too (it still waits for the meeting gap). */
  ignoresCooldown?: boolean;
}

export function wakeRank(reason: WakeReason): number {
  return WAKE_PRIORITY.indexOf(reason);
}

export const MARKET_SHIFT_RATIO = 2;

/** Least time between a vault's last meeting and an automatic wake. */
export const MEETING_GAP_MS = 30 * 60_000;

/** Least time between a failed meeting and the automatic wake that tries again. */
export const FAILED_RETRY_MS = 5 * 60_000;

/** What the wake check remembers per vault between ticks. In memory; a restart rebuilds it with `restoredMemory`. */
export interface VaultMemory {
  /** When each signal (a market signal, or an extra signal's id) started being continuously on, wall ms. */
  signalSince: Record<string, number>;
  /** Wall ms the vault's last meeting started (any kind), or null. */
  lastMeeting: { at: number } | null;
  /** Wall ms a meeting failed, since the last one that did not: automatic wakes wait `FAILED_RETRY_MS` from it. */
  failedAt?: number;
  /** The rule-only hold is next noted `ruleCheckMin` after this: the last meeting, the last note, or when watching began. */
  quietFrom: number;
  /** `${signal}@${since}` already logged as ignored during a cooldown (a market signal or an extra signal's id). */
  ignoredLogged: Set<string>;
  /** `${signal}@${since}` already logged as waiting for the meeting gap. */
  deferredLogged: Set<string>;
  /** The range (and its last move) the signals were last checked against: `${tickLower}:${tickUpper}:${lastMoveAt}`. */
  range?: string;
  /**
   * Until the vault's first check: the signals on at that check that count as handled by `lastMeeting`, all of them
   * (a meeting this process saw start) or, read back from the topic after a restart, the market signal it woke for and
   * the extra signals it recorded as on. An extra signal its source did not report at that check stays here until the
   * source reports it, so a source that fails across a restart does not wake the council again for the same signal.
   */
  handledAtFirstCheck?: readonly string[] | "all";
  /** The decision log was read and has no meeting of this vault: it meets once (`new-vault`) unless a signal wakes it. */
  firstMeeting?: boolean;
}

export function newVaultMemory(now: number, firstMeeting = false): VaultMemory {
  return {
    signalSince: {},
    lastMeeting: null,
    quietFrom: now,
    ignoredLogged: new Set(),
    deferredLogged: new Set(),
    ...(firstMeeting ? { firstMeeting } : {}),
  };
}

const MARKET_SIGNALS: readonly MarketSignal[] = ["out-of-range", "near-edge", "market-shift"];

/**
 * A vault's last meeting as the decision log has it: when it started (wall ms), what woke it, and the extra signals
 * that were on when it was called (`MeetingRecord.signals`).
 */
export interface LastMeeting {
  at: number;
  wake: WakeReason;
  signals?: readonly string[];
}

/** The memory of a vault first seen after a restart, starting from its last meeting on the topic. */
export function restoredMemory(now: number, last: LastMeeting): VaultMemory {
  const woke = (MARKET_SIGNALS as readonly WakeReason[]).includes(last.wake) ? [last.wake as string] : [];
  return {
    ...newVaultMemory(now),
    lastMeeting: { at: last.at },
    handledAtFirstCheck: [...woke, ...(last.signals ?? [])],
  };
}

/** Signals measured against the vault's range: a new range starts them fresh. */
const RANGE_SIGNALS: readonly string[] = ["out-of-range", "near-edge"];

/** `signal` is a market signal, or an extra signal's id. */
export type WakeLogEntry =
  | { kind: "wake"; reasons: WakeReason[]; detail: string }
  | {
      kind: "ignored";
      signal: string;
      readyAt: string;
      cooldownSec: number;
      tier: number;
      detail: string;
    }
  | { kind: "deferred"; signal: string; readyAt: string; gapMin: number; detail: string }
  | { kind: "rule-hold"; detail: string };

export interface WakeInput {
  /** Wall ms. */
  now: number;
  vault: VaultView;
  snapshot: PoolSnapshot;
  preset: Preset;
  memory: VaultMemory;
  /** Least ms from the last meeting to an automatic wake. Default `MEETING_GAP_MS`. */
  gapMs?: number;
  /** Signals from sources outside this check, as reported this time. */
  extra?: readonly ExtraSignal[];
}

export interface WakeResult {
  /** Reasons to meet, highest priority first; empty when the agents stay asleep. */
  reasons: WakeReason[];
  entries: WakeLogEntry[];
  /** With reasons: the "Woke on" text of the signal behind the first reason. */
  wakeOn?: string;
  /** With reasons: the ids of the extra signals on at this check (`MeetingRecord.signals`). */
  signals?: string[];
}

/** One signal as the check weighs it: a market signal or an extra one. */
interface Signal {
  key: string;
  reason: WakeReason;
  on: boolean;
  why: string;
  wakeOn: string;
  ignoresCooldown: boolean;
  /** Measured against the vault's range (a range move restarts it). */
  range: boolean;
  extra: boolean;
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
  const gapMs = input.gapMs ?? MEETING_GAP_MS;
  const entries: WakeLogEntry[] = [];
  if (!vault.hasRange) return { reasons: [], entries };

  // v4: a position is in range when tickLower <= tick < tickUpper.
  const outOfRange = snapshot.tick < vault.tickLower || snapshot.tick >= vault.tickUpper;
  const edge = toEdge(exactTick(snapshot.sqrtPriceX96), vault.tickLower, vault.tickUpper);
  const shift = Math.max(snapshot.volume1hRatio, snapshot.volatility1hRatio);
  const market = (key: MarketSignal, on: boolean, why: string, wakeOn: string): Signal => ({
    key,
    reason: key,
    on,
    why,
    wakeOn,
    ignoresCooldown: false,
    range: RANGE_SIGNALS.includes(key),
    extra: false,
  });
  const all: Signal[] = [
    market(
      "out-of-range",
      outOfRange,
      `tick ${snapshot.tick} outside [${vault.tickLower}, ${vault.tickUpper})`,
      `${pct(-edge)} out of range`,
    ),
    market(
      "near-edge",
      !outOfRange && edge <= preset.wakeDistance,
      `${pct(edge)} to the edge <= ${pct(preset.wakeDistance)} (${preset.name})`,
      `${pct(edge)} from range edge`,
    ),
    market(
      "market-shift",
      snapshot.volume1hRatio >= MARKET_SHIFT_RATIO || snapshot.volatility1hRatio >= MARKET_SHIFT_RATIO,
      `volume ${snapshot.volume1hRatio.toFixed(2)}x, volatility ${snapshot.volatility1hRatio.toFixed(2)}x usual`,
      `${snapshot.volume1hRatio >= snapshot.volatility1hRatio ? "volume" : "volatility"} ${shift.toFixed(1)}× usual`,
    ),
  ];
  const seen = new Set(all.map((x) => x.key));
  for (const x of input.extra ?? []) {
    if (seen.has(x.id)) continue; // one report per id: the first wins
    seen.add(x.id);
    all.push({
      key: x.id,
      reason: x.reason,
      on: x.on,
      why: x.detail,
      wakeOn: x.wakeOn,
      ignoresCooldown: x.ignoresCooldown === true,
      range: false,
      extra: true,
    });
  }

  // After a range move, out of range or near the edge of the new range is a new signal, even when the old range was
  // in the same state at the last check: otherwise it would date from before the last meeting and never wake.
  const range = `${vault.tickLower}:${vault.tickUpper}:${vault.lastMoveAt}`;
  if (memory.range !== undefined && memory.range !== range) {
    for (const signal of RANGE_SIGNALS) delete memory.signalSince[signal];
  }
  memory.range = range;
  const lastAt = memory.lastMeeting?.at ?? -Infinity;
  // The vault's first check: a signal the last meeting handled dates from that meeting, unless it is a range signal and
  // the range has moved since. Anything else on now dates from now.
  const handledFirst = memory.handledAtFirstCheck;
  const unreported = Array.isArray(handledFirst) ? handledFirst.filter((key) => !seen.has(key)) : [];
  if (unreported.length) memory.handledAtFirstCheck = unreported;
  else delete memory.handledAtFirstCheck;
  const handled = (x: Signal) =>
    (handledFirst === "all" || (handledFirst?.includes(x.key) ?? false)) &&
    !(x.range && vault.lastMoveAt * 1000 > lastAt);
  // An extra signal its source did not report keeps its memory (see the header).
  for (const x of all) {
    if (x.on) memory.signalSince[x.key] ??= handled(x) ? lastAt : now;
    else delete memory.signalSince[x.key];
  }
  const fresh = all.filter((x) => x.on && (memory.signalSince[x.key] ?? 0) > lastAt);
  const keyOf = (x: Signal) => `${x.key}@${memory.signalSince[x.key]}`;

  // Cooldown from the contract: lastMoveAt + the current tier's cooldown. A signal that ignores it goes on to the gap.
  let due = fresh;
  const readyAtMs = (vault.lastMoveAt + vault.cooldownSec) * 1000;
  if (vault.lastMoveAt > 0 && vault.cooldownSec > 0 && now < readyAtMs) {
    const readyAt = new Date(readyAtMs).toISOString();
    for (const x of fresh) {
      if (x.ignoresCooldown || memory.ignoredLogged.has(keyOf(x))) continue;
      memory.ignoredLogged.add(keyOf(x));
      entries.push({
        kind: "ignored",
        signal: x.key,
        readyAt,
        cooldownSec: vault.cooldownSec,
        tier: vault.tier,
        detail: `${x.why}; cooling down until ${readyAt} (tier ${vault.tier}, ${vault.cooldownSec} s from the vault)`,
      });
    }
    due = fresh.filter((x) => x.ignoresCooldown);
    if (due.length === 0) return { reasons: [], entries };
  } else {
    memory.ignoredLogged.clear();
  }

  // A meeting that failed is tried again no sooner than FAILED_RETRY_MS after it (later still if the gap ends later).
  const retryAtMs = (memory.failedAt ?? -Infinity) + FAILED_RETRY_MS;
  if (due.length > 0) {
    const retrying = retryAtMs > lastAt + gapMs;
    const gapEndsMs = Math.max(lastAt + gapMs, retryAtMs);
    if (now < gapEndsMs) {
      const readyAt = new Date(gapEndsMs).toISOString();
      const gapMin = (retrying ? FAILED_RETRY_MS : gapMs) / 60_000;
      for (const x of due) {
        if (memory.deferredLogged.has(keyOf(x))) continue;
        memory.deferredLogged.add(keyOf(x));
        entries.push({
          kind: "deferred",
          signal: x.key,
          readyAt,
          gapMin,
          detail: retrying
            ? `${x.why}; a meeting failed at ${new Date(memory.failedAt ?? 0).toISOString()}, so the agents try again from ${readyAt} if it is still on (${gapMin} min after a failure)`
            : `${x.why}; the last meeting started at ${new Date(lastAt).toISOString()}, so the agents meet from ${readyAt} if it is still on (${gapMin} min between meetings)`,
        });
      }
      return { reasons: [], entries };
    }
    memory.deferredLogged.clear();
    const reasons = sortReasons(due.map((x) => x.reason));
    const first = due.find((x) => x.reason === reasons[0]) as Signal;
    entries.push({ kind: "wake", reasons, detail: due.map((x) => x.why).join("; ") });
    return {
      reasons,
      entries,
      wakeOn: clampWakeOn(first.wakeOn),
      signals: all.filter((x) => x.extra && x.on).map((x) => x.key),
    };
  }
  memory.deferredLogged.clear();

  // A vault's first meeting: once, until a meeting starts (`WakeLoop.meetingStarted` sets `lastMeeting`); after a
  // failed first meeting, again once FAILED_RETRY_MS has passed.
  if (memory.firstMeeting && memory.lastMeeting === null && now >= retryAtMs) {
    const reasons: WakeReason[] = ["new-vault"];
    entries.push({
      kind: "wake",
      reasons,
      detail: "no meeting of this vault on the decision log yet: its first meeting",
    });
    return { reasons, entries, wakeOn: "first meeting", signals: all.filter((x) => x.extra && x.on).map((x) => x.key) };
  }

  if (now - memory.quietFrom < preset.ruleCheckMin * 60_000) return { reasons: [], entries };
  memory.quietFrom = now;
  const met = all.filter((x) => x.on);
  entries.push({
    kind: "rule-hold",
    detail: met.length
      ? `${met.map((x) => x.why).join("; ")}, already met on: hold by rule, no meeting`
      : `in range, no signal: hold by rule, no meeting`,
  });
  return { reasons: [], entries };
}

export function sortReasons(reasons: readonly WakeReason[]): WakeReason[] {
  return [...new Set(reasons)].sort((a, b) => wakeRank(a) - wakeRank(b));
}
