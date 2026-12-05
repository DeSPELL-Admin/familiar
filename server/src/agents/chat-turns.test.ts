import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChainKey, GoalRecord, Hex, MeetingRecord, PoolSnapshot, Tier, VaultGoal } from "@familiar/shared";
import type { VaultView } from "../collector/chain.ts";
import { ChatRefused, type ChatTurn, ChatTurns, type ChatTurnsOptions, goalFor } from "./chat-turns.ts";
import { type ChatRequest, Council } from "./council.ts";
import { demoModel } from "./fake.ts";
import { chatHandler, decisionRef, liveActuators, oneMeetingPerVault } from "./live.ts";
import { trendMove, VAULT } from "./scenarios.ts";

const CHAIN = "unichain-sepolia" as const;
const HEDERA = "hedera-testnet" as const;
const OTHER_VAULT: Hex = "0x00000000000000000000000000000000000000c3";

/** A live-like chat on the trend scenario's fake world: the real council (demo model) and the live actuators. */
function setup(
  over: Partial<ChatTurnsOptions> & { tier?: Tier; hasRange?: boolean; noSnapshot?: boolean; paused?: boolean } = {},
) {
  const { tier, hasRange, noSnapshot, paused, ...options } = over;
  const s = trendMove();
  const { world } = s;
  const observed: { meeting: MeetingRecord; ref: string | null }[] = [];
  const lowered: { vault: Hex; toTier: Tier; message: string | undefined }[] = [];
  const scorer = {
    async observe(meeting: MeetingRecord, ref: string | null) {
      observed.push({ meeting, ref });
    },
    async lowerTier(_chain: ChainKey, vault: Hex, toTier: Tier, message?: string) {
      lowered.push({ vault, toTier, message });
    },
  };
  const ports = world.ports();
  const act = liveActuators({
    executor: ports.act,
    hcs: { logDecision: ports.act.logDecision as (r: MeetingRecord) => Promise<{ ref: string }> },
    scorer,
    reply: async () => {},
  });
  const council = new Council({ ports: { ...ports, act }, model: demoModel(), now: () => world.now });
  const handler = chatHandler({ council, scorer, log: () => {} });
  const requests: ChatRequest[] = [];
  const fv = world.vault(CHAIN, VAULT);
  const view: VaultView = {
    vault: VAULT,
    poolId: s.request.snapshot.poolId,
    hasRange: hasRange ?? true,
    tickLower: fv.range.tickLower,
    tickUpper: fv.range.tickUpper,
    tier: tier ?? fv.tier,
    tierCeiling: s.request.preset,
    lastMoveAt: 0,
    cooldownSec: 0,
    agent: paused ? "0x0000000000000000000000000000000000000000" : "0x00000000000000000000000000000000000a9e17",
  };
  const lines: string[] = [];
  let ids = 0;
  const turns = new ChatTurns({
    chat: async (request) => {
      requests.push(request);
      return handler(request);
    },
    exclusive: oneMeetingPerVault(),
    vault: async () => view,
    chains: [CHAIN],
    watches: (chain, vault) => chain === CHAIN && vault.toLowerCase() === VAULT.toLowerCase(),
    snapshot: (_chain, poolId): PoolSnapshot | null =>
      noSnapshot || poolId !== view.poolId ? null : s.request.snapshot,
    newId: () => `chat_00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
    log: (line) => lines.push(line),
    ...options,
  });
  return { s, world, turns, requests, observed, lowered, lines, view };
}

async function until(turns: ChatTurns, id: string): Promise<ChatTurn> {
  for (let i = 0; i < 200; i++) {
    const turn = turns.turn(id);
    if (turn && turn.status !== "running") return turn;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`turn ${id} still running`);
}

test("chat turns: a question gets Kit's answer, with no meeting context; the owner's words are not logged or kept", async () => {
  const { turns, requests, lines } = setup();
  const said = "Why this range, my secret plan?";
  const turn = await turns.send({ chain: CHAIN, vault: VAULT, text: said });
  assert.equal(turn.kind, "question");
  assert.equal(turn.status, "done");
  assert.equal(turn.reply?.agent, "kit");
  assert.match(
    turn.reply?.text ?? "",
    /No meeting has run for this vault yet, so there is nothing to answer from\. Say "Move now" to have the council meet now\./,
  );
  assert.deepEqual([turn.tier, turn.raise, turn.meeting, turn.error], [null, null, null, null]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.context, undefined);
  assert.ok(!JSON.stringify(turn).includes("secret"), "the turn does not keep the owner's words");
  assert.ok(!lines.join("\n").includes("secret"), "the log does not carry them either");
  assert.deepEqual(turns.turn(turn.id), turn);
});

test("chat turns: a question addressed with @ goes to that agent and the turn shows who answered; other kinds stay Kit's", async () => {
  const { s, turns, requests, lines, lowered } = setup();
  await new Council({ ports: s.world.ports(), model: demoModel(), now: () => s.world.now }).meet(s.request);
  const asked = await turns.send({ chain: CHAIN, vault: VAULT, text: "Why did you oppose?", to: "nyx" });
  assert.equal(asked.status, "done", asked.error ?? "");
  assert.deepEqual([asked.kind, asked.to, asked.reply?.agent], ["question", "nyx", "nyx"]);
  assert.equal(requests.at(-1)?.to, "nyx");
  assert.ok(lines.some((l) => l.endsWith(`${asked.id} question @nyx`)));

  // Lowering the tier is Kit's whoever the line names: the council is not told the addressee.
  const lower = await turns.send({ chain: CHAIN, vault: VAULT, text: "Lower my tier.", to: "lumen" });
  assert.equal(lower.status, "done", lower.error ?? "");
  assert.deepEqual([lower.kind, lower.to, lower.reply?.agent], ["lower-tier", "lumen", "kit"]);
  assert.equal(requests.at(-1)?.to, undefined);
  assert.equal(lowered.length, 1);
});

test("chat turns: while paused, an addressed question gets the paused reply from that agent", async () => {
  const { turns, requests } = setup({ paused: true });
  const turn = await turns.send({ chain: CHAIN, vault: VAULT, text: "Why?", to: "lumen" });
  assert.equal(turn.reply?.agent, "lumen");
  assert.equal(requests.length, 0);
});

const goalRecord = (goal: VaultGoal): GoalRecord => ({
  chain: CHAIN,
  vault: VAULT,
  goal,
  previous: null,
  baseline: { amount0: "1", amount1: "1", price: 1, at: "2026-12-06T00:00:00.000Z" },
  at: "2026-12-06T00:00:00.000Z",
});

test("chat turns: a goal line proposes a goal one step more careful for the card; nothing reaches the council", async () => {
  let current: GoalRecord | null = null;
  // Unichain: ETH sorts first, so it is token0 and USDC token1.
  const { turns, requests, lines } = setup({ goal: () => current, stackToken: () => "token0" });
  const first = await turns.send({ chain: CHAIN, vault: VAULT, text: "Be careful this week" });
  assert.equal(first.status, "done", first.error ?? "");
  assert.equal(first.kind, "goal");
  assert.deepEqual(first.goal, { proposal: { lossLimit: 0.03, pace: "calm", endToken: "any" }, previous: null });
  assert.equal(first.reply?.agent, "kit");
  assert.match(first.reply?.text ?? "", /Apply it from the card.*no end date/);
  assert.equal(requests.length, 0, "no model, no council");
  assert.ok(!lines.join("\n").includes("week"), "the owner's words are not logged");

  current = goalRecord({ lossLimit: 0.03, pace: "calm", endToken: "token0" });
  const tighter = await turns.send({ chain: CHAIN, vault: VAULT, text: "be careful", to: "nyx" });
  assert.deepEqual(tighter.goal, {
    proposal: { lossLimit: 0.01, pace: "calm", endToken: "token0" },
    previous: { lossLimit: 0.03, pace: "calm", endToken: "token0" },
  });
  assert.equal(tighter.reply?.agent, "kit", "a goal line is Kit's whoever it names");

  const dollars = await turns.send({ chain: CHAIN, vault: VAULT, text: "Keep dollars" });
  assert.deepEqual(dollars.goal?.proposal, { lossLimit: 0.03, pace: "calm", endToken: "token1" });

  current = goalRecord({ lossLimit: 0.03, pace: "calm", endToken: "token1" });
  const eth = await turns.send({ chain: CHAIN, vault: VAULT, text: "Stack ETH" });
  assert.deepEqual(eth.goal?.proposal, { lossLimit: 0.03, pace: "calm", endToken: "token0" });

  // Already as careful as it gets: no card.
  current = goalRecord({ lossLimit: 0.01, pace: "calm", endToken: "any" });
  const same = await turns.send({ chain: CHAIN, vault: VAULT, text: "Play it safe" });
  assert.equal(same.goal, null);
  assert.match(same.reply?.text ?? "", /already that careful/);
});

test("chat turns: 'stack' ends in the chain's own token and 'keep dollars' in the other, wherever each sits in the pool", async () => {
  // Hedera: USDC's address sorts first, so HBAR is token1.
  const { turns } = setup({
    goal: () => null,
    stackToken: () => "token1",
    chains: [HEDERA],
    watches: (chain) => chain === HEDERA,
  });
  const at = { chain: HEDERA, vault: VAULT };
  const hbar = await turns.send({ ...at, text: "Stack HBAR" });
  assert.deepEqual(hbar.goal?.proposal, { lossLimit: 0.03, pace: "normal", endToken: "token1" });
  const usdc = await turns.send({ ...at, text: "Keep my dollars" });
  assert.deepEqual(usdc.goal?.proposal, { lossLimit: 0.03, pace: "normal", endToken: "token0" });
  const both = await turns.send({ ...at, text: "Be careful and keep USDC" });
  assert.deepEqual(both.goal?.proposal, { lossLimit: 0.03, pace: "calm", endToken: "token0" });

  // ETH is not in a Hedera pool: the end token is not read, and alone the line changes nothing.
  const eth = await turns.send({ ...at, text: "Stack ETH" });
  assert.deepEqual([eth.kind, eth.goal], ["goal", null]);
  assert.match(eth.reply?.text ?? "", /not one this vault's pool holds/);
  const carefulEth = await turns.send({ ...at, text: "Be careful and stack ETH" });
  assert.deepEqual(carefulEth.goal?.proposal, { lossLimit: 0.03, pace: "calm", endToken: "any" });
  assert.match(carefulEth.reply?.text ?? "", /not one this vault's pool holds, so the end token stays/);

  // A chain whose token sides are unknown reads only "careful".
  const blind = setup({ goal: () => null });
  const careful = await blind.turns.send({ chain: CHAIN, vault: VAULT, text: "Be careful and stack ETH" });
  assert.deepEqual(careful.goal?.proposal, { lossLimit: 0.03, pace: "calm", endToken: "any" });
  const alone = await blind.turns.send({ chain: CHAIN, vault: VAULT, text: "Stack ETH" });
  assert.equal(alone.goal, null);
});

test("chat turns: without the goal book a goal line says goals are not on yet and changes nothing", async () => {
  const { turns, requests } = setup({ stackToken: () => "token0" });
  const turn = await turns.send({ chain: CHAIN, vault: VAULT, text: "Be careful this week" });
  assert.deepEqual([turn.kind, turn.status, turn.goal], ["goal", "done", null]);
  assert.equal(turn.reply?.text, "Goals are not on for this vault yet, so nothing changed.");
  assert.equal(requests.length, 0, "no model, no council");
});

test("goalFor only tightens: careful steps the limit down and calms the pace; an end token replaces the old one", () => {
  for (const limit of [0.01, 0.03, 0.05] as const) {
    for (const pace of ["normal", "calm"] as const) {
      const previous: VaultGoal = { lossLimit: limit, pace, endToken: "token1" };
      const careful = goalFor(previous, { careful: true, endToken: null });
      assert.ok(careful.lossLimit <= limit && careful.pace === "calm" && careful.endToken === "token1");
      const token = goalFor(previous, { careful: false, endToken: "token0" });
      assert.deepEqual(token, { ...previous, endToken: "token0" });
    }
  }
  assert.deepEqual(goalFor(null, { careful: false, endToken: "token0" }), {
    lossLimit: 0.03,
    pace: "normal",
    endToken: "token0",
  });
});

test("chat turns: the tier sheet's lowerTo goes to the council as 'Lower my tier to N.'; the turn carries the scorer's change", async () => {
  const { turns, requests, lowered } = setup();
  const turn = await turns.send({ chain: CHAIN, vault: VAULT, lowerTo: 1 });
  assert.equal(turn.kind, "lower-tier");
  assert.equal(turn.status, "done");
  assert.deepEqual(turn.tier, { from: 3, to: 1 });
  assert.equal(requests[0]?.text, "Lower my tier to 1.");
  assert.deepEqual(lowered, [{ vault: VAULT, toTier: 1, message: "Lower my tier to 1." }]);
  assert.match(turn.reply?.text ?? "", /Lowered from Tier 3 to Tier 1/);

  // Not below the vault's tier (the fake scorer did not change it): Kit says so, nothing is sent.
  const same = await turns.send({ chain: CHAIN, vault: VAULT, text: "Lower my tier to 3." });
  assert.equal(same.kind, "lower-tier");
  assert.equal(same.tier, null);
  assert.match(same.reply?.text ?? "", /Tier 3 is not below the current Tier 3/);
  assert.equal(lowered.length, 1);
});

test("chat turns: a raise names the tier the owner signs for on the card; nothing goes to the council or the executor", async () => {
  const low = setup({ tier: 1 });
  const turn = await low.turns.send({ chain: CHAIN, vault: VAULT, text: "Raise my tier to 3." });
  assert.equal(turn.kind, "raise-tier");
  assert.equal(turn.status, "done");
  assert.deepEqual(turn.raise, { from: 1, to: 3 });
  assert.match(turn.reply?.text ?? "", /Raising to Tier 3 .* needs your signature/);
  const next = await low.turns.send({ chain: CHAIN, vault: VAULT, text: "raise my tier" });
  assert.deepEqual(next.raise, { from: 1, to: 2 }, "no number: one step up");
  assert.equal(low.requests.length, 0);
  assert.equal(low.world.signatures.length, 0, "no executor signature request");

  const top = setup({ tier: 3 });
  const atTop = await top.turns.send({ chain: CHAIN, vault: VAULT, text: "Raise my tier." });
  assert.equal(atTop.raise, null);
  assert.equal(atTop.reply?.text, "The vault is already at Tier 3.");
});

test("chat turns: 'Move now.' meets on the pool's latest snapshot at the vault's ceiling and width, and is scored", async () => {
  const { s, turns, requests, observed } = setup();
  const turn = await turns.send({ chain: CHAIN, vault: VAULT, text: "Move now." });
  assert.equal(turn.kind, "action");
  assert.equal(turn.status, "done");
  const context = requests[0]?.context;
  assert.equal(context?.snapshot, s.request.snapshot);
  assert.equal(context?.preset, s.request.preset, "the tier ceiling");
  assert.equal(context?.widthTicks, s.request.widthTicks);
  const meeting = observed[0]?.meeting;
  assert.ok(meeting);
  assert.equal(meeting.wake, "user-request");
  assert.deepEqual(turn.meeting, {
    id: meeting.id,
    action: meeting.decision.action,
    candidate: meeting.decision.candidate,
    route: meeting.decision.route,
    outcome: meeting.outcome,
    hcsRef: decisionRef(meeting),
  });
  assert.ok(turn.meeting?.hcsRef);
  const replied = meeting.toolCalls.findLast((c) => c.tool === "reply")?.input as { text: string };
  assert.equal(turn.reply?.text, replied.text, "Kit's reply after the meeting");
  assert.match(turn.reply?.text ?? "", /handed the move to the executor/);
});

test("chat turns: a meeting waits for the vault's turn and is answered running; GET reads it once it is done", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const exclusive = oneMeetingPerVault();
  // The wake check is told when the chat's meeting starts (its 30-minute gap counts the owner's meetings).
  const started: string[] = [];
  const meetingStarted = (chain: ChainKey, vault: Hex) => {
    started.push(`${chain}:${vault}`);
    return () => started.push("failed");
  };
  const { turns, requests } = setup({ exclusive, waitMs: 20, meetingStarted });
  // A woken meeting for the same vault holds its turn.
  const woken = exclusive(CHAIN, VAULT, () => held);
  const turn = await turns.send({ chain: CHAIN, vault: VAULT, text: "Move now." });
  assert.equal(turn.status, "running");
  assert.equal(turn.kind, "action");
  assert.equal(turn.reply, null);
  assert.equal(requests.length, 0, "the chat's meeting has not started");
  assert.deepEqual(started, [], "not told while the meeting waits for the vault's turn");
  await assert.rejects(
    turns.send({ chain: CHAIN, vault: VAULT, text: "Why?" }),
    (e: unknown) => e instanceof ChatRefused && e.status === 409 && e.turn === turn.id,
  );
  release();
  await woken;
  const done = await until(turns, turn.id);
  assert.equal(done.status, "done");
  assert.ok(done.meeting);
  assert.equal(requests.length, 1);
  assert.deepEqual(started, [`${CHAIN}:${VAULT}`], "told once, as the meeting started in the vault's turn");
  // The vault is free again. A question opens no meeting, so the wake check is not told.
  assert.equal((await turns.send({ chain: CHAIN, vault: VAULT, text: "Why?" })).status, "done");
  assert.equal(started.length, 1);
});

test("chat turns: no position or no pool snapshot yet: Kit says so and no meeting opens", async () => {
  let told = 0;
  const meetingStarted = () => {
    told++;
    return undefined;
  };
  const empty = setup({ hasRange: false, meetingStarted });
  const a = await empty.turns.send({ chain: CHAIN, vault: VAULT, text: "Move now." });
  assert.equal(a.status, "done");
  assert.equal(a.meeting, null);
  assert.match(a.reply?.text ?? "", /no position yet/);
  assert.equal(empty.requests.length, 0);

  const early = setup({ noSnapshot: true, meetingStarted });
  const b = await early.turns.send({ chain: CHAIN, vault: VAULT, text: "Move now." });
  assert.equal(b.meeting, null);
  assert.match(b.reply?.text ?? "", /has not read this vault's pool yet/);
  assert.equal(early.requests.length, 0);
  assert.equal(told, 0, "no meeting, so the wake check's gap does not start");
});

test("chat turns: refused for a chain the council is off on, an unwatched vault, and too many at once", async () => {
  const { turns } = setup();
  await assert.rejects(
    turns.send({ chain: "hedera-testnet", vault: VAULT, text: "Why?" }),
    (e: unknown) => e instanceof ChatRefused && e.status === 409 && /not on for hedera-testnet/.test(e.message),
  );
  await assert.rejects(
    turns.send({ chain: CHAIN, vault: OTHER_VAULT, text: "Why?" }),
    (e: unknown) => e instanceof ChatRefused && e.status === 404,
  );

  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const busy = setup({
    maxRunning: 1,
    waitMs: 5,
    watches: () => true,
    chat: async () => {
      await held;
      throw new Error("not reached in this test");
    },
  });
  const first = await busy.turns.send({ chain: CHAIN, vault: VAULT, text: "Why?" });
  assert.equal(first.status, "running");
  await assert.rejects(
    busy.turns.send({ chain: CHAIN, vault: OTHER_VAULT, text: "Why?" }),
    (e: unknown) => e instanceof ChatRefused && e.status === 429,
  );
  release();
  await busy.turns.idle();
});

test("chat turns: a chat meeting that fails tells the wake check, so it does not hold back automatic wakes", async () => {
  const told: string[] = [];
  const { turns } = setup({
    meetingStarted: () => {
      told.push("started");
      return () => told.push("failed");
    },
    chat: async () => {
      throw new Error("Requested resource not found. Details: block not found");
    },
  });
  const turn = await turns.send({ chain: CHAIN, vault: VAULT, text: "Move now." });
  const done = turn.status === "running" ? await until(turns, turn.id) : turn;
  assert.equal(done.status, "failed");
  assert.deepEqual(told, ["started", "failed"]);
});

test("chat turns: a failed turn keeps the error's first line with URLs cut to their origin", async () => {
  const { turns, lines } = setup({
    chat: async () => {
      throw new Error("the scorer could not send at https://rpc.example/v2/secret-key\nstack line");
    },
  });
  const turn = await turns.send({ chain: CHAIN, vault: VAULT, text: "Lower my tier to 0." });
  assert.equal(turn.status, "failed");
  assert.equal(turn.reply, null);
  assert.equal(turn.error, "the scorer could not send at https://rpc.example/…");
  assert.ok(turn.finishedAt);
  assert.ok(!lines.join("\n").includes("secret-key"));
});

test("chat turns: only the latest `keep` ended turns are kept", async () => {
  const { turns } = setup({ keep: 2 });
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) ids.push((await turns.send({ chain: CHAIN, vault: VAULT, text: "Why?" })).id);
  await turns.idle();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(
    ids.map((id) => turns.turn(id) !== null),
    [false, false, true, true],
  );
});

test("chat turns: close refuses new turns with 503 and settles once the running one has ended", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const exclusive = oneMeetingPerVault();
  const { turns, observed } = setup({ exclusive, waitMs: 5, watches: () => true });
  const woken = exclusive(CHAIN, VAULT, () => held);
  const running = await turns.send({ chain: CHAIN, vault: VAULT, text: "Move now." });
  assert.equal(running.status, "running");
  let closed = false;
  const closing = turns.close().then(() => {
    closed = true;
  });
  await assert.rejects(
    turns.send({ chain: CHAIN, vault: OTHER_VAULT, text: "Why?" }),
    (e: unknown) => e instanceof ChatRefused && e.status === 503 && /shutting down/.test(e.message),
  );
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(closed, false, "the running turn's meeting has not ended");
  release();
  await woken;
  await closing;
  assert.equal(turns.turn(running.id)?.status, "done");
  assert.equal(observed.length, 1, "its meeting was scored before close settled");
});

test('chat turns: while the owner has paused the council (agent 0), a question and "move now" get the paused reply', async () => {
  const { turns, requests, world, lowered } = setup({ paused: true });
  const before = world.vault(CHAIN, VAULT).range;
  for (const text of ["Why this range?", "Move now."]) {
    const turn = await turns.send({ chain: CHAIN, vault: VAULT, text });
    const done = turn.status === "running" ? await until(turns, turn.id) : turn;
    assert.equal(done.status, "done", text);
    assert.equal(done.reply?.text, "The council is paused. Resume it to let it meet.", text);
    assert.equal(done.meeting, null, text);
  }
  assert.equal(requests.length, 0, "no answer from the last meeting, no meeting");
  assert.deepEqual(world.vault(CHAIN, VAULT).range, before);
  // Lowering the tier needs no agent: it still goes to the scorer while paused.
  const lower = await turns.send({ chain: CHAIN, vault: VAULT, lowerTo: 1 });
  assert.equal(lower.kind, "lower-tier");
  assert.deepEqual(lowered, [{ vault: VAULT, toTier: 1, message: "Lower my tier to 1." }]);
});
