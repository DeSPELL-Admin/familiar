import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRecords, summarize } from "./report.ts";

const line = (t: string, extra: object) =>
  JSON.stringify({
    t,
    pool: "P",
    referencePrice: 100,
    referenceUpdatedAt: t,
    referenceAgeSec: 5,
    poolPriceBefore: 100,
    ...extra,
  });

test("parses a log being written and sums it up", () => {
  const text = [
    line("2026-12-08T10:00:00Z", { driftBeforePct: 0.1, action: "hold" }),
    line("2026-12-08T10:00:10Z", { driftBeforePct: -2.6, action: "swap", driftAfterPct: 0.01 }),
    line("2026-12-08T10:00:20Z", { driftBeforePct: 0.7, action: "error" }),
    '{"t":"2026-12-08T10:00:30Z","po',
  ].join("\n");
  const records = parseRecords(text);
  assert.equal(records.length, 3);
  assert.deepEqual(summarize(records), {
    from: "2026-12-08T10:00:00Z",
    to: "2026-12-08T10:00:20Z",
    ticks: 3,
    swaps: 1,
    errors: 1,
    staleReference: 0,
    maxSettledDriftPct: 0.7,
    maxDriftBeforePct: 2.6,
    withinFollowPct: 66.7,
  });
  assert.equal(summarize([]), null);
});

test("a long log does not overflow the stack", () => {
  const records = parseRecords(
    Array.from({ length: 200_000 }, (_, i) =>
      line(`2026-12-08T10:00:${i}Z`, { driftBeforePct: 0.1, action: "hold" }),
    ).join("\n"),
  );
  assert.equal(summarize(records)?.ticks, 200_000);
});
