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
  if (e.entry.kind === "hold") {
    const h = e.entry.hold;
    return [
      `hold ${e.entry.id} ${e.entry.chain} vault ${e.entry.vault} | ${where}`,
      `  input hash ${h.snapshotHash} | wake ${h.wake} | tier ${h.tier} | range [${h.range.tickLower}, ${h.range.tickUpper}) | nyx ${h.nyx}${h.blocks.length ? ` | blocked by ${h.blocks.join(", ")}` : ""}`,
      `  kit: ${h.why}`,
    ].join("\n");
  }
  if (e.entry.kind === "reverted") {
    const m = e.entry.move;
    return [
      `reverted ${m.meetingId} ${m.chain} vault ${m.vault} | ${where}`,
      `  tx ${m.txHash} (block ${m.blockNumber}, fee ${m.fee}) | via ${m.via} | tried [${m.to.tickLower}, ${m.to.tickUpper}) from [${m.from.tickLower}, ${m.from.tickUpper})`,
      `  ${m.revert ? `${m.revert.origin}: ${m.revert.reason}` : "no reason from a re-run"}`,
    ].join("\n");
  }
  if (e.entry.kind === "goal") {
    const g = e.entry.goal;
    const goal = `loss limit ${g.goal.lossLimit} | pace ${g.goal.pace} | end token ${g.goal.endToken}`;
    return [
      `goal ${g.chain} vault ${g.vault} | ${where}`,
      `  ${goal}${g.previous ? ` | was loss limit ${g.previous.lossLimit}, ${g.previous.pace}, ${g.previous.endToken}` : " | first goal"}`,
      `  baseline ${g.baseline.amount0} / ${g.baseline.amount1} at price ${g.baseline.price} (${g.baseline.at})`,
    ].join("\n");
  }
  const c = e.entry.change;
  return [
    `tier-change ${c.chain} vault ${c.vault} | ${where}`,
    `  Tier ${c.from} -> ${c.to} by ${c.by} | ${c.reason}${c.meetings.length ? ` | meetings ${c.meetings.join(", ")}` : ""}`,
  ].join("\n");
}
