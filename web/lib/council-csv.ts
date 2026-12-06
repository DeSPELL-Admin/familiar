import { type GoalSymbols, goalChips, type HcsEntry } from "@familiar/shared";
import type { Logged, VaultLog } from "./council-log.ts";

/**
 * The vault's council log as CSV (DES-900, the vault menu's "Export council log"): one row per HCS entry, oldest first,
 * with the HCS transaction id so each row can be found on HashScan.
 */
export const COUNCIL_CSV_COLUMNS = [
  "consensus_time",
  "hcs_sequence",
  "hcs_transaction_id",
  "kind",
  "id",
  "tier",
  "action",
  "outcome",
  "reason",
  "tx_hash",
] as const;

/** HCS consensus time "seconds.nanos" as ISO time (to the millisecond). */
export function consensusIso(timestamp: string): string {
  const [s = "0", ns = "0"] = timestamp.split(".");
  const ms = Number(s) * 1000 + Math.floor(Number(ns.padEnd(9, "0").slice(0, 9)) / 1e6);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : timestamp;
}

/** One CSV cell: quoted when it has a comma, quote or line break; a leading = + - @ is kept as text in spreadsheets. */
export function csvCell(value: string | number | null): string {
  if (value === null) return "";
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function fields(
  e: HcsEntry,
  symbols: GoalSymbols,
): Record<"tier" | "action" | "outcome" | "reason" | "tx_hash", string | number | null> {
  switch (e.kind) {
    case "decision":
      return {
        tier: e.record.decision.tier,
        action: e.record.decision.action,
        outcome: e.record.outcome,
        reason: e.record.decision.reasons.kit ?? null,
        tx_hash: null,
      };
    case "hold":
      return { tier: e.hold.tier, action: "hold", outcome: "held", reason: e.hold.why, tx_hash: null };
    case "tier-change":
      return {
        tier: `${e.change.from}>${e.change.to}`,
        action: "tier-change",
        outcome: e.change.by,
        reason: e.change.reason,
        tx_hash: e.change.txHash,
      };
    case "goal":
      return {
        tier: null,
        action: "goal",
        outcome: "owner",
        reason: goalChips(e.goal.goal, symbols).join(", "),
        tx_hash: null,
      };
    case "reverted":
      return {
        tier: null,
        action: "move",
        outcome: "reverted",
        reason: e.move.revert?.reason ?? null,
        tx_hash: e.move.txHash,
      };
  }
}

/** `symbols`: the pool's token0 and token1, in the pool's order, for a goal's end token ("Stack HBAR"). */
export function councilCsv(log: VaultLog, symbols: GoalSymbols = { token0: "token0", token1: "token1" }): string {
  const all: Logged[] = [...log.decisions, ...log.holds, ...log.tierChanges, ...log.reverted];
  all.sort((a, b) => Number(a.consensusTimestamp) - Number(b.consensusTimestamp));
  const rows = all.map((l) => {
    const f = fields(l.entry, symbols);
    return [
      consensusIso(l.consensusTimestamp),
      l.sequenceNumbers.join(" "),
      l.transactionId,
      l.entry.kind,
      l.entry.id,
      f.tier,
      f.action,
      f.outcome,
      f.reason,
      f.tx_hash,
    ]
      .map(csvCell)
      .join(",");
  });
  return `${[COUNCIL_CSV_COLUMNS.join(","), ...rows].join("\r\n")}\r\n`;
}
