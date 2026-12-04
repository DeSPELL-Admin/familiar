import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChainKey, Hex, MeetingRecord, PoolSnapshot, ReferencePrice, Tier } from "@familiar/shared";
import type { MeetingJob } from "../collector/queue.ts";
import { poolIdOf } from "../replayer/v4.ts";
import { Council } from "./council.ts";
import { demoModel, type FakeWorld } from "./fake.ts";
import {
  chatHandler,
  decisionRef,
  inVaultTurn,
  type LivePool,
  liveActuators,
  liveCosts,
  livePoolData,
  liveReference,
  loadCouncilSettings,
  MemoryMeetingStore,
  MOVE_GAS,
  meetingRunner,
  oneMeetingPerVault,
} from "./live.ts";
import { trendMove, VAULT } from "./scenarios.ts";

const CHAIN = "unichain-sepolia" as const;
const TOKEN0: Hex = "0x0000000000000000000000000000000000000a00";
const TOKEN1: Hex = "0x0000000000000000000000000000000000000b00";
const POOL: LivePool = {
  key: {
    currency0: TOKEN0,
    currency1: TOKEN1,
    fee: 3000,
    tickSpacing: 60,
    hooks: "0x0000000000000000000000000000000000000000",
  },
  base: "currency0",
  decimals1: 6,
};
const POOL_ID = poolIdOf(POOL.key).toLowerCase() as Hex;
const REF: ReferencePrice = { source: "mainnet-replay", price: 3000, at: "2026-11-01T00:00:00.000Z" };

test("council settings: off unless COUNCIL_MODEL names a model; claude needs its key", () => {
  assert.deepEqual(loadCouncilSettings({}), { state: "off", reason: "COUNCIL_MODEL is not set (claude or scripted)" });
  assert.equal(loadCouncilSettings({ COUNCIL_MODEL: "off", ANTHROPIC_API_KEY: "k" }).state, "off");
  assert.deepEqual(loadCouncilSettings({ COUNCIL_MODEL: " Scripted " }), { state: "on", model: "scripted" });
  assert.deepEqual(loadCouncilSettings({ COUNCIL_MODEL: "claude" }), {
    state: "off",
    reason: "COUNCIL_MODEL=claude needs ANTHROPIC_API_KEY",
  });
  assert.deepEqual(loadCouncilSettings({ COUNCIL_MODEL: "claude", ANTHROPIC_API_KEY: "k" }), {
    state: "on",
    model: "claude",
  });
  assert.match((loadCouncilSettings({ COUNCIL_MODEL: "gpt" }) as { reason: string }).reason, /claude or scripted/);
});

test("live ports: pool info from the key and the tokens (read once), bars from the collector, gas priced at the reference", async () => {
  const reads: string[] = [];
  const client = {
    async readContract(args: { address: Hex; functionName: string }) {
      reads.push(`${args.address}.${args.functionName}`);
      if (args.functionName === "decimals") return 18;
      if (args.address === TOKEN0) return "fWETH";
      throw new Error("symbol() reverted");
    },
    async getGasPrice() {
      return 2_000_000_000n;
    },
  };
  const asked: unknown[] = [];
  const pools = livePoolData({
    clients: { [CHAIN]: client },
    pools: { [CHAIN]: POOL },
    history: {
      hourly: (chain, poolId, hours, atBlock) => {
        asked.push([chain, poolId, hours, atBlock]);
        return [{ t: "2026-12-04T00:00:00.000Z", price: 3000, volumeUsd: 5, block: 7 }];
      },
    },
  });
  const info = await pools.info(CHAIN, POOL_ID);
  assert.deepEqual(info, {
    decimals0: 18,
    decimals1: 6,
    symbol0: "fWETH",
    // A token without a readable symbol is named by its address.
    symbol1: "0x0000…0b00",
    feePips: 3000,
    tickSpacing: 60,
    base: "currency0",
  });
  await pools.info(CHAIN, POOL_ID);
  assert.deepEqual(reads, [`${TOKEN0}.decimals`, `${TOKEN0}.symbol`, `${TOKEN1}.symbol`], "decimals1 was configured");
  assert.equal((await pools.hourly(CHAIN, POOL_ID, 168, 9)).length, 1);
  assert.deepEqual(asked, [[CHAIN, POOL_ID, 168, 9]]);
  await assert.rejects(async () => pools.info(CHAIN, `0x${"ee".repeat(32)}`), /not ours/);
  await assert.rejects(async () => pools.info("hedera-testnet", POOL_ID), /not ours/);

  // The chain's gas token as a currency, and a dynamic-fee pool.
  const native: LivePool = { ...POOL, key: { ...POOL.key, currency0: "0x0000000000000000000000000000000000000000" } };
  const nativeInfo = await livePoolData({
    clients: { "hedera-testnet": client },
    pools: { "hedera-testnet": native },
    history: { hourly: () => [] },
  }).info("hedera-testnet", poolIdOf(native.key));
  assert.equal(nativeInfo.symbol0, "HBAR");
  assert.equal(nativeInfo.decimals0, 18);
  const dynamic: LivePool = { ...POOL, key: { ...POOL.key, fee: 0x800000 } };
  await assert.rejects(
    livePoolData({ clients: { [CHAIN]: client }, pools: { [CHAIN]: dynamic }, history: { hourly: () => [] } }).info(
      CHAIN,
      poolIdOf(dynamic.key),
    ),
    /dynamic fee/,
  );

  let reference: ReferencePrice | null = REF;
  const source = { read: (_chain: ChainKey, _poolId: Hex) => reference };
  const prices = liveReference({ [CHAIN]: POOL }, source);
  assert.deepEqual(await prices.read(CHAIN, POOL_ID), REF);
  assert.equal(await prices.read(CHAIN, `0x${"ee".repeat(32)}`), null);
  const costs = liveCosts({ clients: { [CHAIN]: client }, pools: { [CHAIN]: POOL }, reference: source });
  // 600k gas at 2 gwei = 0.0012 ETH, at 3000 USD.
  assert.ok(Math.abs((await costs.moveGasUsd(CHAIN)) - (MOVE_GAS * 2e9 * 3000) / 1e18) < 1e-12);
  assert.ok(Math.abs((await costs.moveGasUsd(CHAIN)) - 3.6) < 1e-9);
  reference = null;
  await assert.rejects(costs.moveGasUsd(CHAIN), /no unichain-sepolia reference price/);
  await assert.rejects(costs.moveGasUsd("hedera-testnet"), /no RPC client/);
});

test("meeting store keeps the last meeting per vault", async () => {
  const store = new MemoryMeetingStore();
  const m = (id: string, vault: Hex) => ({ id, chain: CHAIN, vault }) as MeetingRecord;
  await store.save(m("a", VAULT));
  await store.save(m("b", VAULT.toUpperCase().replace("0X", "0x") as Hex));
  await store.save(m("c", "0x000000000000000000000000000000000000fa09"));
  assert.equal((await store.latest(CHAIN, VAULT))?.id, "b");
  assert.equal(await store.latest("hedera-testnet", VAULT), null);
});

/** A vault-view client for the runner, answering from the fake world's vault. */
function viewClient(world: FakeWorld, over: { hasRange?: boolean; tierCeiling?: number; paused?: boolean } = {}) {
  return {
    async getBlockNumber() {
      return 1n;
    },
    async readContract(args: { functionName: string }) {
      const v = world.vault(CHAIN, VAULT);
      const answers: Record<string, unknown> = {
        poolId: v.poolId,
        tickLower: v.range.tickLower,
        tickUpper: v.range.tickUpper,
        hasRange: over.hasRange ?? true,
        tier: v.tier,
        tierCeiling: over.tierCeiling ?? v.tier,
        lastMoveAt: 0n,
        limit: { shareBps: 0, moveMultiple: 0, cooldown: 0 },
        agent: over.paused
          ? "0x0000000000000000000000000000000000000000"
          : "0x00000000000000000000000000000000000a9e17",
      };
      if (!(args.functionName in answers)) throw new Error(`unexpected ${args.functionName}`);
      return answers[args.functionName];
    },
  };
}

function scorerFake(fail = false) {
  const observed: { meeting: MeetingRecord; ref: string | null }[] = [];
  const lowered: { chain: ChainKey; vault: Hex; toTier: Tier; message: string | undefined }[] = [];
  return {
    observed,
    lowered,
    async observe(meeting: MeetingRecord, ref: string | null) {
      if (fail) throw new Error("rpc down");
      observed.push({ meeting, ref });
    },
    async lowerTier(chain: ChainKey, vault: Hex, toTier: Tier, message?: string) {
      lowered.push({ chain, vault, toTier, message });
    },
  };
}

const job = (poolId: Hex): MeetingJob => ({
  chain: CHAIN,
  vault: VAULT,
  poolId,
  reasons: ["out-of-range", "market-shift"],
  enqueuedAt: 0,
});

test("meeting runner: a woken vault meets at its tier ceiling and width; the scorer gets the decision with Kit's HCS ref", async () => {
  const s = trendMove();
  const { world } = s;
  const lines: string[] = [];
  const scorer = scorerFake();
  const council = new Council({ ports: world.ports(), model: demoModel(), now: () => world.now });
  const run = meetingRunner({
    council,
    clients: { [CHAIN]: viewClient(world, { tierCeiling: 3 }) },
    scorer,
    log: (l) => lines.push(l),
  });
  const meeting = await run(job(s.request.snapshot.poolId), s.request.snapshot);
  assert.ok(meeting);
  assert.equal(meeting.wake, "out-of-range", "the job's first reason");
  assert.equal(meeting.decision.action, "move");
  assert.equal(world.executed.length, 1, "Kit handed the move to the executor");
  const range = world.vault(CHAIN, VAULT).range;
  assert.equal(
    meeting.decision.to ? meeting.decision.to.tickUpper - meeting.decision.to.tickLower : 0,
    s.request.widthTicks,
  );
  assert.equal(range.tickUpper - range.tickLower, s.request.widthTicks, "the width read from the vault");
  // The ref Kit's log_decision got is the one the scorer gets.
  assert.equal(world.logged.length, 1);
  assert.equal(decisionRef(meeting), "0.0.5001@1");
  assert.deepEqual(
    scorer.observed.map((o) => [o.meeting.id, o.ref]),
    [[meeting.id, "0.0.5001@1"]],
  );
  assert.match(lines.join("\n"), new RegExp(`${meeting.id} move .* -> execute, handed-over, HCS 0\\.0\\.5001@1`));

  // No snapshot yet, or no position yet: no meeting, nothing scored.
  assert.equal(await run(job(s.request.snapshot.poolId), null), null);
  const noRange = meetingRunner({
    council,
    clients: { [CHAIN]: viewClient(world, { hasRange: false }) },
    scorer,
    log: (l) => lines.push(l),
  });
  assert.equal(await noRange(job(s.request.snapshot.poolId), s.request.snapshot), null);
  // Paused by the owner (agent 0): no meeting until resumed.
  const paused = meetingRunner({
    council,
    clients: { [CHAIN]: viewClient(world, { paused: true }) },
    scorer,
    log: (l) => lines.push(l),
  });
  assert.equal(await paused(job(s.request.snapshot.poolId), s.request.snapshot), null);
  // A vault on a chain the council is not on (no executor there) is passed over, not failed on every wake.
  const executed = world.executed.length;
  assert.equal(await run({ ...job(s.request.snapshot.poolId), chain: "hedera-testnet" }, s.request.snapshot), null);
  assert.equal(world.executed.length, executed);
  assert.equal(scorer.observed.length, 1);
  assert.match(lines.join("\n"), /no pool snapshot yet, not met/);
  assert.match(lines.join("\n"), /no position yet, not met/);
  assert.match(lines.join("\n"), /council paused \(no agent on the vault\), not met/);
  assert.match(lines.join("\n"), /hedera-testnet .*: the council is not on for hedera-testnet, not met/);
});

test("meeting runner: with the HCS log off the decision is scored with no ref; a scorer error does not fail the meeting", async () => {
  const s = trendMove();
  const { world } = s;
  const ports = world.ports();
  const act = liveActuators({ executor: ports.act, hcs: null, scorer: null, reply: async () => {} });
  const council = new Council({ ports: { ...ports, act }, model: demoModel(), now: () => world.now });
  const scorer = scorerFake();
  const meeting = await meetingRunner({ council, clients: { [CHAIN]: viewClient(world) }, scorer, log: () => {} })(
    job(s.request.snapshot.poolId),
    s.request.snapshot,
  );
  assert.ok(meeting);
  const call = meeting.toolCalls.find((c) => c.tool === "log_decision");
  assert.equal(call?.ok, false);
  assert.equal(call?.error, "the HCS log is off");
  assert.equal(decisionRef(meeting), null);
  assert.deepEqual(
    scorer.observed.map((o) => o.ref),
    [null],
  );

  const t = trendMove();
  const lines: string[] = [];
  const failing = meetingRunner({
    council: new Council({ ports: t.world.ports(), model: demoModel(), now: () => t.world.now }),
    clients: { [CHAIN]: viewClient(t.world) },
    scorer: scorerFake(true),
    log: (l) => lines.push(l),
  });
  const kept = await failing(job(t.request.snapshot.poolId), t.request.snapshot);
  assert.equal(kept?.decision.action, "move");
  assert.match(lines.join("\n"), /the scorer could not take it: rpc down/);
});

test("chat: 'lower my tier' goes from Kit's lower_tier through the live actuator to the scorer", async () => {
  const s = trendMove();
  const { world } = s;
  const ports = world.ports();
  const scorer = scorerFake();
  const replies: string[] = [];
  const act = liveActuators({
    executor: ports.act,
    hcs: { logDecision: ports.act.logDecision as (r: MeetingRecord) => Promise<{ ref: string }> },
    scorer,
    reply: async (_c, _v, text) => {
      replies.push(text);
    },
  });
  const council = new Council({ ports: { ...ports, act }, model: demoModel(), now: () => world.now });
  const context = { snapshot: s.request.snapshot, preset: s.request.preset, widthTicks: s.request.widthTicks };
  const result = await council.handleMessage({ chain: CHAIN, vault: VAULT, text: "Lower my tier to 1.", context });
  assert.equal(result.kind, "lower-tier");
  assert.deepEqual(scorer.lowered, [{ chain: CHAIN, vault: VAULT, toTier: 1, message: "Lower my tier to 1." }]);
  assert.deepEqual(world.lowered, [], "not the fake's own actuator");
  assert.match(replies.join("\n"), /Lowered from Tier 3 to Tier 1/);

  // With the scorer off, the chat cannot lower the tier and says nothing was done.
  const off = liveActuators({ executor: ports.act, hcs: null, scorer: null, reply: async () => {} });
  const offCouncil = new Council({ ports: { ...ports, act: off }, model: demoModel(), now: () => world.now });
  await assert.rejects(
    offCouncil.handleMessage({ chain: CHAIN, vault: VAULT, text: "Lower my tier to 1.", context }),
    /the scorer is off/,
  );
});

test("chat: a meeting the chat opens ('Move now.') is scored like a woken vault's; other messages hand nothing over", async () => {
  const s = trendMove();
  const { world } = s;
  const scorer = scorerFake();
  const lines: string[] = [];
  const ports = world.ports();
  const act = liveActuators({
    executor: ports.act,
    hcs: { logDecision: ports.act.logDecision as (r: MeetingRecord) => Promise<{ ref: string }> },
    scorer,
    reply: async () => {},
  });
  const council = new Council({ ports: { ...ports, act }, model: demoModel(), now: () => world.now });
  const chat = chatHandler({ council, scorer, log: (l) => lines.push(l) });
  const context = { snapshot: s.request.snapshot, preset: s.request.preset, widthTicks: s.request.widthTicks };

  const moved = await chat({ chain: CHAIN, vault: VAULT, text: "Move now.", context });
  assert.ok(moved.kind === "action", moved.kind);
  assert.equal(moved.meeting.wake, "user-request");
  const ref = decisionRef(moved.meeting);
  assert.ok(ref);
  assert.deepEqual(
    scorer.observed.map((o) => [o.meeting.id, o.ref]),
    [[moved.meeting.id, ref]],
  );
  assert.match(lines.join("\n"), new RegExp(`\\(user-request\\): ${moved.meeting.id} `));

  const lowered = await chat({ chain: CHAIN, vault: VAULT, text: "Lower my tier to 1.", context });
  assert.equal(lowered.kind, "lower-tier");
  assert.equal(scorer.observed.length, 1, "no meeting, nothing to score");
  assert.equal(scorer.lowered.length, 1);
});

test("one meeting per vault: one vault's calls run in order, a failure does not stop the next, other vaults do not wait", async () => {
  const turn = oneMeetingPerVault();
  const order: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = turn(CHAIN, VAULT, async () => {
    order.push("a start");
    await held;
    order.push("a end");
    throw new Error("a failed");
  });
  const second = turn(CHAIN, VAULT.toUpperCase().replace("0X", "0x") as Hex, async () => {
    order.push("b");
    return "b";
  });
  const other = turn(CHAIN, "0x00000000000000000000000000000000000000c3", async () => {
    order.push("other vault");
  });
  const sameVaultOtherChain = turn("hedera-testnet", VAULT, async () => {
    order.push("other chain");
  });
  await other;
  await sameVaultOtherChain;
  assert.deepEqual(order, ["a start", "other vault", "other chain"]);
  release();
  await assert.rejects(first, /a failed/);
  assert.equal(await second, "b");
  assert.deepEqual(order, ["a start", "other vault", "other chain", "a end", "b"]);
});

test("a woken vault's meeting reads the pool's snapshot when its turn comes, not while it waits", async () => {
  const turn = oneMeetingPerVault();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // A meeting the chat opened for the same vault holds the turn.
  const chatMeeting = turn(CHAIN, VAULT, () => held);
  let pool = { hash: "0xwoken" } as unknown as PoolSnapshot;
  let reads = 0;
  const latest = () => {
    reads++;
    return pool;
  };
  const met: (string | undefined)[] = [];
  const run = inVaultTurn(turn, async (_job, snapshot) => {
    met.push(snapshot?.hash);
    return null;
  });
  const job: MeetingJob = { chain: CHAIN, vault: VAULT, poolId: POOL_ID, reasons: ["near-edge"], enqueuedAt: 0 };
  const woken = run(job, latest);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(reads, 0, "nothing read while the chat's meeting runs");
  pool = { hash: "0xafter-the-chat-meeting" } as unknown as PoolSnapshot; // the pool moved meanwhile
  release();
  await chatMeeting;
  await woken;
  assert.deepEqual(met, ["0xafter-the-chat-meeting"]);
  assert.equal(reads, 1);
});
