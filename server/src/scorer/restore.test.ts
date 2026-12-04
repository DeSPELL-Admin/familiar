import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hex } from "@familiar/shared";
import { encodeAbiParameters, encodeEventTopics, getAddress, pad, parseAbiItem, parseAbiParameters } from "viem";
import type { ChainLog, LogFilter, LogSource } from "../collector/logs.ts";
import { NEW_FEEDBACK_EVENT } from "../erc8004/registries.ts";
import { feedbackArgs } from "../erc8004/reputation.ts";
import type { LoggedEntry, VaultLog } from "../hcs/mirror.ts";
import {
  ChainScoreEvidence,
  feedbackOf,
  matchMove,
  moveOf,
  nextSameMove,
  type RecordedMove,
  restoreWhenRead,
} from "./restore.ts";

const REGISTRY: Hex = "0x8004b663056a597dffe9eccc1965a193b7388713";
const SCORER: Hex = "0xaa1ad3e8d3529356ac58e28fed9080ff530f07ee";
const VAULT: Hex = "0x92c82efeebf7819b6da5ab44b59b7d49acc5b0bc";
const SNAPSHOT: Hex = `0x${"ab".repeat(32)}`;
const AT = Date.parse("2026-12-04T15:01:24Z");

/** The `NewFeedback` log the registry emits for one of the scorer's results, encoded as the chain encodes it. */
function feedbackLog(over: { agent?: "kit" | "lumen" | "nyx"; value?: bigint; sequenceNumber?: number; tx?: number }) {
  const [agentId, value, decimals, tag1, tag2, endpoint, uri, hash] = feedbackArgs({
    chain: "hedera-testnet",
    agentId: "227",
    agent: over.agent ?? "kit",
    vault: VAULT,
    value: over.value ?? 6786n,
    decimals: 6,
    record: { topicId: "0.0.11718992", sequenceNumber: over.sequenceNumber ?? 238 },
    snapshotHash: SNAPSHOT,
  });
  const topics = encodeEventTopics({
    abi: [NEW_FEEDBACK_EVENT],
    eventName: "NewFeedback",
    args: { agentId, clientAddress: SCORER, indexedTag1: tag1 },
  }) as Hex[];
  const data = encodeAbiParameters(
    parseAbiParameters("uint64, int128, uint8, string, string, string, string, bytes32"),
    [12n, value, decimals, tag1, tag2, endpoint, uri, hash],
  );
  return chainLog(REGISTRY, topics, data, over.tx ?? 1);
}

const rebalanced = parseAbiItem(
  "event Rebalanced(int24 fromLower, int24 fromUpper, int24 toLower, int24 toUpper, uint256 swapValue, uint256 vaultValue, uint8 indexed mover)",
);

function rebalancedLog(from: [number, number], to: [number, number], tx: number): ChainLog {
  const topics = encodeEventTopics({ abi: [rebalanced], eventName: "Rebalanced", args: { mover: 1 } }) as Hex[];
  const data = encodeAbiParameters(parseAbiParameters("int24, int24, int24, int24, uint256, uint256"), [
    from[0],
    from[1],
    to[0],
    to[1],
    5n * 10n ** 18n,
    1980n * 10n ** 18n,
  ]);
  return chainLog(VAULT, topics, data, tx);
}

function chainLog(address: Hex, topics: Hex[], data: Hex, tx: number): ChainLog {
  return {
    address: getAddress(address),
    topics,
    data,
    blockNumber: 100 + tx,
    logIndex: 0,
    txHash: `0x${tx.toString(16).padStart(64, "0")}`,
    timestampMs: AT + tx * 1000,
  };
}

test("a NewFeedback log the scorer wrote reads back as its result: agent, vault, value and the HCS message", () => {
  const log = feedbackLog({ value: -6786n });
  const f = feedbackOf("hedera-testnet", log);
  assert.ok(f);
  assert.equal(f.agent, "kit");
  assert.equal(f.vault, getAddress(VAULT));
  assert.equal(f.value, -0.006786);
  assert.equal(f.topicId, "0.0.11718992");
  assert.equal(f.sequenceNumber, 238);
  assert.equal(f.at, log.timestampMs);
  assert.equal(f.receipt.agentId, "227");
  assert.equal(f.receipt.feedbackIndex, "12");
  assert.equal(f.receipt.scorer, getAddress(SCORER));
  assert.equal(f.receipt.reputationRegistry, getAddress(REGISTRY));
  assert.equal(f.receipt.feedbackHash, SNAPSHOT);
  assert.equal(f.receipt.txHash, log.txHash);
  assert.equal(feedbackOf("hedera-testnet", { ...feedbackLog({ agent: "nyx" }) })?.agent, "nyx");
  // Not the scorer's shape: another event, or a log cut short.
  assert.equal(feedbackOf("hedera-testnet", rebalancedLog([1, 2], [3, 4], 2)), null);
  assert.equal(feedbackOf("hedera-testnet", { ...log, data: "0x" }), null);
});

test("a Rebalanced log reads back as the move, negative ticks included", () => {
  const log = rebalancedLog([-887_220, -886_200], [29_710, 30_710], 3);
  assert.deepEqual(moveOf(log), {
    txHash: log.txHash,
    at: log.timestampMs,
    from: { tickLower: -887_220, tickUpper: -886_200 },
    to: { tickLower: 29_710, tickUpper: 30_710 },
  });
  assert.equal(moveOf(feedbackLog({})), null);
});

test("a decision's move: same ranges, from the decision on, before the next move decision, not already taken", () => {
  const from = { tickLower: 29_010, tickUpper: 30_010 };
  const to = { tickLower: 29_710, tickUpper: 30_710 };
  const decision = { from, to, decidedAt: new Date(AT).toISOString() };
  const move = (at: number, tx: number, ranges = { from, to }): RecordedMove => ({
    txHash: `0x${tx.toString(16).padStart(64, "0")}`,
    at,
    ...ranges,
  });
  const early = move(AT - 3 * 60_000, 1);
  const right = move(AT + 20_000, 2);
  const other = move(AT + 10_000, 3, { from, to: { tickLower: 29_770, tickUpper: 30_770 } });
  assert.equal(matchMove([early, other, right], decision), right);
  assert.equal(matchMove([right], decision, new Set([right.txHash])), null, "taken by another record");
  assert.equal(matchMove([right], decision, new Set(), AT + 20_000), null, "the next decision's, not this one's");
  assert.equal(matchMove([right], decision, new Set(), AT + 20_001), right);
  assert.equal(matchMove([right], { ...decision, to: null }), null);
});

/** A log feed that serves `pages` one call at a time, caught up after the last. */
class PagedSource implements LogSource {
  readonly label = "test";
  caughtUp = false;
  #pages: ChainLog[][];
  constructor(pages: ChainLog[][]) {
    this.#pages = [...pages];
  }
  async next(): Promise<ChainLog[]> {
    const page = this.#pages.shift() ?? [];
    this.caughtUp = this.#pages.length === 0;
    return page;
  }
}

test("the chain evidence reads the scorer's own results to the head, and one read serves the next restore", async () => {
  let now = AT + 3_600_000;
  const opened: { filters: LogFilter[]; lookbackMs: number }[] = [];
  let fail = false;
  const evidence = new ChainScoreEvidence({
    sources: (chain, filters, lookbackMs) => {
      if (chain !== "hedera-testnet") return null;
      opened.push({ filters, lookbackMs });
      if (fail) return { label: "test", caughtUp: false, next: async () => Promise.reject(new Error("mirror down")) };
      const isFeedback = filters[0]?.address === REGISTRY;
      return new PagedSource(
        isFeedback
          ? [
              [feedbackLog({ tx: 1 })],
              [],
              [feedbackLog({ agent: "lumen", tx: 2 }), feedbackLog({ agent: "nyx", tx: 3 })],
            ]
          : [[rebalancedLog([29_010, 30_010], [29_710, 30_710], 4)]],
      );
    },
    scorer: SCORER,
    registries: { "hedera-testnet": REGISTRY },
    now: () => now,
  });

  const since = AT - 60_000;
  const all = await evidence.feedback("hedera-testnet", since);
  assert.deepEqual(
    all.map((f) => f.agent),
    ["kit", "lumen", "nyx"],
    "read in parts until caught up",
  );
  assert.deepEqual(opened[0]?.filters, [
    { address: REGISTRY, topics: [opened[0]?.filters[0]?.topics[0], null, pad(SCORER, { size: 32 })] },
  ]);
  assert.equal(opened[0]?.lookbackMs, now - since);

  // A later start within the minute is served from the same read; an earlier one, or one after the minute, reads again.
  assert.deepEqual(
    (await evidence.feedback("hedera-testnet", AT + 1500)).map((f) => f.agent),
    ["lumen", "nyx"],
  );
  assert.equal(opened.length, 1);
  await evidence.feedback("hedera-testnet", since - 1);
  assert.equal(opened.length, 2);
  now += 61_000;
  await evidence.feedback("hedera-testnet", since);
  assert.equal(opened.length, 3);

  // A failed read is not kept: the next restore tries again.
  fail = true;
  now += 61_000;
  await assert.rejects(evidence.feedback("hedera-testnet", since), /mirror down/);
  fail = false;
  assert.equal((await evidence.feedback("hedera-testnet", since)).length, 3);

  const moves = await evidence.moves("hedera-testnet", VAULT, since);
  assert.deepEqual(
    moves.map((m) => m.to),
    [{ tickLower: 29_710, tickUpper: 30_710 }],
  );
  // A chain without a registry has no results; a chain without a log feed cannot be restored.
  assert.deepEqual(await evidence.feedback("unichain-sepolia", since), []);
  await assert.rejects(evidence.moves("unichain-sepolia", VAULT, since), /no log feed/);
});

test("one read of the results serves restores while it runs and for a minute after it ends", async () => {
  let now = AT + 3_600_000;
  let opened = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const evidence = new ChainScoreEvidence({
    sources: () => {
      opened++;
      const source: LogSource = {
        label: "test",
        caughtUp: false,
        next: async () => {
          await gate;
          (source as { caughtUp: boolean }).caughtUp = true;
          return [feedbackLog({ tx: 1 })];
        },
      };
      return source;
    },
    scorer: SCORER,
    registries: { "hedera-testnet": REGISTRY },
    now: () => now,
  });
  const first = evidence.feedback("hedera-testnet", AT);
  // A slow Mirror Node: the next vault's restore asks while the first read is still under way.
  now += 90_000;
  const second = evidence.feedback("hedera-testnet", AT);
  assert.equal(opened, 1, "served by the read under way");
  release();
  assert.equal((await first).length, 1);
  assert.equal((await second).length, 1);
  now += 59_000;
  await evidence.feedback("hedera-testnet", AT);
  assert.equal(opened, 1, "a minute from when the read ended");
  now += 2_000;
  await evidence.feedback("hedera-testnet", AT);
  assert.equal(opened, 2);
});

test("a decision's move ends at the next decision for the same move, less the clock slack", () => {
  const range = (lower: number) => ({ tickLower: lower, tickUpper: lower + 1000 });
  const decision = { from: range(29_010), to: range(29_710), decidedAt: new Date(AT).toISOString() };
  assert.equal(nextSameMove(decision, []), Infinity);
  assert.equal(
    nextSameMove(decision, [
      { from: range(29_010), to: range(29_770), at: AT + 60_000 },
      { from: range(28_950), to: range(29_710), at: AT + 70_000 },
      { from: range(29_010), to: range(29_710), at: AT },
      { from: range(29_010), to: range(29_710), at: AT + 600_000 },
      { from: range(29_010), to: range(29_710), at: AT + 900_000 },
    ]),
    AT + 600_000 - 120_000,
    "another move, an earlier or the same time, and a later one do not end it",
  );
  assert.equal(nextSameMove({ ...decision, to: null }, [{ ...decision, to: range(29_710), at: AT + 1 }]), Infinity);
});

/** Waits for `done` on real timers, up to a second. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(done(), "timed out");
}

test("the restore waits for the topic, restores each scored vault once, and tries failed ones again until stopped", async () => {
  const other: Hex = "0x0000000000000000000000000000000000000b0b";
  const entry = (chain: string, vault: string) => ({ entry: { chain, vault } }) as unknown as LoggedEntry;
  const reader = {
    caughtUp: false,
    entries: () => [
      entry("hedera-testnet", VAULT),
      entry("hedera-testnet", VAULT.toUpperCase().replace("0X", "0x")),
      entry("hedera-testnet", other),
      entry("unichain-sepolia", VAULT),
    ],
    vault: (chain: string, vault: string) => ({ chain, vault }) as unknown as VaultLog,
  };
  const calls: string[] = [];
  const lines: string[] = [];
  let otherFails = 1;
  const scorer = {
    chains: () => ["hedera-testnet" as const],
    restore: async (chain: string, vault: Hex, log: VaultLog) => {
      assert.deepEqual(log, { chain, vault });
      calls.push(vault.toLowerCase() === VAULT ? "demo" : "other");
      if (vault === other && otherFails-- > 0) throw new Error("mirror down\nat …");
    },
  };
  const run = restoreWhenRead(scorer, reader, { pollMs: 5, retryMs: 10, attempts: 3, log: (l) => lines.push(l) });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(calls, [], "not before the topic is read");
  reader.caughtUp = true;
  await until(() => calls.length >= 3);
  assert.deepEqual(
    calls,
    ["demo", "other", "other"],
    "the other chain's vault is not scored; a failed one is tried again",
  );
  assert.deepEqual(lines, [`restore of hedera-testnet ${other} failed (try 1 of 3): mirror down`]);
  run.stop();

  // Tries at most `attempts` times, and stop() ends the tries.
  calls.length = 0;
  lines.length = 0;
  otherFails = 99;
  const capped = restoreWhenRead(
    scorer,
    { ...reader, caughtUp: true },
    { retryMs: 5, attempts: 3, log: (l) => lines.push(l) },
  );
  await until(() => lines.length >= 3);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(calls, ["demo", "other", "other", "other"]);
  assert.match(lines.at(-1) ?? "", /try 3 of 3/);
  capped.stop();
  otherFails = 99;
  calls.length = 0;
  const stopped = restoreWhenRead(scorer, { ...reader, caughtUp: true }, { retryMs: 20, attempts: 3, log: () => {} });
  await until(() => calls.length >= 2);
  stopped.stop();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(calls, ["demo", "other"]);
});
