/**
 * The goal's wake signals (DES-932): the council wakes when the vault's loss against holding reaches 80% of the owner's
 * limit (it holds and offers a wider range) and again when it reaches the limit (every move stops and the owner is
 * asked first). They wake during the tier cooldown too, but like every automatic wake they wait for the vault's
 * meeting gap (30 minutes, an hour on the calm pace).
 *
 * Both signals are reported at every check, on or off, from the goal book's last measure. The wake check keeps which
 * were on, so a signal wakes the council only when it turns on: once on crossing 80%, once on reaching the limit, and
 * again only after the loss has dropped back below. A measure that is missing or old throws instead of answering
 * "off", so the wake check keeps what it had and nothing turns off and on again by itself.
 */
import { formatLoss, type GoalRecord, type GoalStatus } from "@familiar/shared";
import type { ExtraSignal } from "../collector/wake.ts";
import type { SignalSource } from "../collector/watcher.ts";
import type { GoalBook } from "./book.ts";

export type GoalSignalId = "goal:80" | "goal:limit";

/** Wakes during the tier cooldown too (t15z, DES-932); it still waits for the meeting gap. */
export interface GoalSignal extends ExtraSignal {
  id: GoalSignalId;
  reason: "goal";
  ignoresCooldown: true;
}

/** The book measures each vault once a minute; a measure older than this is not read as where the vault is now. */
export const GOAL_MEASURE_MAX_AGE_MS = 3 * 60_000;

const signal = (id: GoalSignalId, on: boolean, wakeOn: string, detail: string): GoalSignal => ({
  id,
  reason: "goal",
  on,
  wakeOn,
  detail,
  ignoresCooldown: true,
});

export function goalSignals(record: GoalRecord | null, status: GoalStatus | null, nowMs: number): GoalSignal[] {
  const limit = record ? formatLoss(record.goal.lossLimit) : "";
  if (!record) {
    return [
      signal("goal:80", false, "loss at 80% of limit", "no goal"),
      signal("goal:limit", false, "loss at the limit", "no goal"),
    ];
  }
  if (!status) throw new Error("the vault's goal is not measured yet");
  const age = nowMs - Date.parse(status.at);
  if (!(age <= GOAL_MEASURE_MAX_AGE_MS)) {
    throw new Error(`the vault's goal was last measured ${Math.round(age / 60_000)} min ago`);
  }
  const behind = Math.max(0, -status.vsHold);
  const detail = `goal: ${(behind * 100).toFixed(2)}% behind holding, ${Math.round(status.used * 100)}% of the ${limit} limit`;
  return [
    signal("goal:80", status.state !== "ok", "loss at 80% of limit", detail),
    signal("goal:limit", status.state === "over", `loss at the ${limit} limit`, detail),
  ];
}

/**
 * The wake loop's source of goal signals (`WakeLoopOptions.signals`), from the book's last measure of each vault.
 * While the book is still reading the topic after a restart it throws: it does not know the vault's goal yet, and an
 * "off" then would make the goal signal the last meeting handled look new again.
 */
export function goalSignalSource(
  book: Pick<GoalBook, "ready" | "current" | "status">,
  now: () => number = Date.now,
): SignalSource {
  return (chain, vault) => {
    if (!book.ready) throw new Error("the goal book is still reading the topic");
    return goalSignals(book.current(chain, vault.vault), book.status(chain, vault.vault), now());
  };
}
