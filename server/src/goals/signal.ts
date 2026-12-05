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

export type GoalSignalId = "goal:80" | "goal:limit";

export interface GoalSignal {
  id: GoalSignalId;
  on: boolean;
  /** The wake chip's text ("Woke on: …"). */
  wakeOn: string;
  /** The wake log's line. */
  detail: string;
}

/** The book measures each vault once a minute; a measure older than this is not read as where the vault is now. */
export const GOAL_MEASURE_MAX_AGE_MS = 3 * 60_000;

export function goalSignals(record: GoalRecord | null, status: GoalStatus | null, nowMs: number): GoalSignal[] {
  const limit = record ? formatLoss(record.goal.lossLimit) : "";
  if (!record) {
    return [
      { id: "goal:80", on: false, wakeOn: "loss at 80% of limit", detail: "no goal" },
      { id: "goal:limit", on: false, wakeOn: "loss at the limit", detail: "no goal" },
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
    { id: "goal:80", on: status.state !== "ok", wakeOn: "loss at 80% of limit", detail },
    { id: "goal:limit", on: status.state === "over", wakeOn: `loss at the ${limit} limit`, detail },
  ];
}
