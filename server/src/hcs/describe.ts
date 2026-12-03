import type { LoggedEntry } from "./mirror.ts";

/** One line per joined entry, for the scripts. */
export function describeEntry(e: LoggedEntry): string {
  const seq = e.sequenceNumbers;
  const where = `seq ${seq[0]}${seq.length > 1 ? `-${seq.at(-1)}` : ""} (${seq.length} chunk(s), ${e.bytes} bytes) tx ${e.transactionId}`;
  if (e.entry.kind === "decision") {
    const r = e.entry.record;
    const d = r.decision;
    return [
      `decision ${r.id} ${r.chain} vault ${r.vault} | ${where}`,
      `  input hash ${r.snapshotHash} | wake ${r.wake} | tier ${d.tier} | ${d.action}${d.action === "move" ? ` -> ${d.candidate} via ${d.route}` : ""} | outcome ${r.outcome}`,
      `  tool calls ${r.toolCalls.length}, facts ${r.facts.length}`,
      ...(["lumen", "nyx", "kit"] as const).map((a) => `  ${a}: ${d.reasons[a]}`),
    ].join("\n");
  }
  const c = e.entry.change;
  return [
    `tier-change ${c.chain} vault ${c.vault} | ${where}`,
    `  Tier ${c.from} -> ${c.to} by ${c.by} | ${c.reason}${c.meetings.length ? ` | meetings ${c.meetings.join(", ")}` : ""}`,
  ].join("\n");
}
