import assert from "node:assert/strict";
import { test } from "node:test";
import { consensusIso, councilCsv, csvCell } from "./council-csv.ts";
import type { VaultLog } from "./council-log.ts";

const VAULT = "0x00000000000000000000000000000000000000aa";
const meta = (ts: string, seq: number) => ({
  topicId: "0.0.5",
  transactionId: `0.0.9-${seq}`,
  sequenceNumbers: [seq],
  consensusTimestamp: ts,
});

test("cells with commas, quotes or a leading formula sign are kept as text", () => {
  assert.equal(csvCell('Kit said "wait", then held'), '"Kit said ""wait"", then held"');
  assert.equal(csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(3), "3");
});

test("consensus time turns into ISO time", () => {
  assert.equal(consensusIso("1796350416.667193104"), new Date(1796350416667).toISOString());
});

test("one row per entry (a reverted move too), oldest first, with the HCS transaction to find it by", () => {
  const log = {
    decisions: [],
    holds: [
      {
        ...meta("200.0", 2),
        entry: {
          p: "familiar/1",
          kind: "hold",
          id: "m2",
          chain: "hedera-testnet",
          vault: VAULT,
          hold: { tier: 1, why: "Price sits mid range, so we keep it." },
        },
      },
    ],
    tierChanges: [
      {
        ...meta("100.0", 1),
        entry: {
          p: "familiar/1",
          kind: "tier-change",
          id: "tier:1",
          chain: "hedera-testnet",
          vault: VAULT,
          change: { from: 0, to: 1, by: "owner", reason: "The owner raised it.", txHash: null },
        },
      },
    ],
    reverted: [
      {
        ...meta("300.0", 3),
        entry: {
          p: "familiar/1",
          kind: "reverted",
          id: "reverted:hedera-testnet:0xab",
          chain: "hedera-testnet",
          vault: VAULT,
          move: {
            meetingId: "m2",
            txHash: "0xab",
            revert: { error: "TierShareExceeded", origin: "hook", reason: "The move is bigger than this tier allows." },
          },
        },
      },
    ],
  } as unknown as VaultLog;
  const lines = councilCsv(log).trimEnd().split("\r\n");
  assert.equal(lines[0], "consensus_time,hcs_sequence,hcs_transaction_id,kind,id,tier,action,outcome,reason,tx_hash");
  assert.equal(lines.length, 4);
  assert.ok((lines[1] ?? "").includes(",0.0.9-1,tier-change,tier:1,0>1,tier-change,owner,The owner raised it.,"));
  assert.ok((lines[2] ?? "").endsWith(',hold,m2,1,hold,held,"Price sits mid range, so we keep it.",'));
  assert.ok(
    (lines[3] ?? "").endsWith(
      ",reverted,reverted:hedera-testnet:0xab,,move,reverted,The move is bigger than this tier allows.,0xab",
    ),
  );
});
