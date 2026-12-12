import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MOVE_NETWORK_FEE_SOL } from "@familiar/sol-data";
import { Agent, summary } from "./app.ts";
import { loadConfig } from "./config.ts";
import { demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import { MarketReplay, REPLAY_STEP_SEC, ReplayMarketData, scaleContext } from "./market-replay.ts";
import { type ModelRequest, ScriptedModel } from "./model.ts";
import type { VaultState } from "./ports.ts";
import { readSnapshot } from "./replay/snapshot.ts";
import { iso, ReplayWorld } from "./replay/world.ts";
import type { MeetingRecord } from "./types.ts";

const FIXTURE = fileURLToPath(new URL("./replay/fixtures/snapshot-4d.json", import.meta.url));
const WINDOW = fileURLToPath(new URL("../replay-windows/sol-usdc.json", import.meta.url));
const PARAMS = { ourFeeRate: 0.002, tickSpacing: 64 };

async function fixtureWorld(): Promise<ReplayWorld> {
  return new ReplayWorld(await readSnapshot(FIXTURE), { lookbackDays: 2 });
}

/** A replay over `world` for the demo vault, counting the meetings in `records`. */
function replayFor(world: ReplayWorld, records: MeetingRecord[] = [], vaults = [demoVault().address]) {
  return new MarketReplay({
    world,
    vaults: new Set(vaults),
    meetingsOf: () => records,
    poolParams: () => PARAMS,
  });
}

function replayed(n: number): MeetingRecord[] {
  return Array.from({ length: n }, () => ({ marketReplay: {} }) as unknown as MeetingRecord);
}

describe("scaleContext", () => {
  it("moves every price to the vault's level and keeps the USD flow, the fee rate and LVR", async () => {
    const world = await fixtureWorld();
    const sec = Math.ceil(world.firstMeetingSec / 3600) * 3600;
    const ctx = world.contextAt(sec, { id: "mainnet", rate: world.snapshot.pool.feeRate, label: "mainnet" });
    const k = 58 / world.priceAt(sec);
    const scaled = scaleContext(ctx, k, PARAMS, true);
    const [b0, s0] = [ctx.market.bars.at(-1), scaled.market.bars.at(-1)];
    assert.ok(b0 && s0);
    assert.ok(Math.abs(s0.close - b0.close * k) < 1e-9);
    assert.ok(Math.abs(s0.low - b0.low * k) < 1e-9);
    assert.equal(s0.volumeUsd, b0.volumeUsd);
    assert.ok(Math.abs(scaled.market.stats.twap1h - ctx.market.stats.twap1h * k) < 1e-9);
    assert.equal(scaled.market.stats.hourlyVol, ctx.market.stats.hourlyVol);
    assert.ok(Math.abs(scaled.reference.data.price - ctx.reference.data.price * k) < 1e-9);
    assert.ok(Math.abs(scaled.whirlpool.price - ctx.whirlpool.price * k) < 1e-9);
    assert.ok(Math.abs(scaled.params.activeLiquidity - ctx.params.activeLiquidity / Math.sqrt(k)) < 1e-6);
    // LVR ∝ L·σ²·√P: the same before and after.
    const lvr = (c: typeof ctx) => c.params.activeLiquidity * Math.sqrt(c.whirlpool.price);
    assert.ok(Math.abs(lvr(scaled) / lvr(ctx) - 1) < 1e-9);
    assert.ok(Math.abs(scaled.solPriceUsd - ctx.solPriceUsd * k) < 1e-9);
    assert.ok(Math.abs(scaled.params.networkCostUsd - MOVE_NETWORK_FEE_SOL * scaled.solPriceUsd) < 1e-12);
    assert.equal(scaled.params.feeRate, ctx.params.feeRate);
    assert.equal(scaled.params.ourFeeRate, PARAMS.ourFeeRate);
    assert.equal(scaled.params.tickSpacing, PARAMS.tickSpacing);
  });

  it("leaves SOL's price alone for another coin's pool", async () => {
    const world = await fixtureWorld();
    const sec = Math.ceil(world.firstMeetingSec / 3600) * 3600;
    const ctx = world.contextAt(sec, { id: "mainnet", rate: world.snapshot.pool.feeRate, label: "mainnet" });
    assert.equal(scaleContext(ctx, 2, PARAMS, false).solPriceUsd, ctx.solPriceUsd);
    assert.throws(() => scaleContext(ctx, 0, PARAMS, true), RangeError);
  });
});

describe("MarketReplay", () => {
  it("covers only the named vaults of the replayed coin", async () => {
    const replay = replayFor(await fixtureWorld());
    const v = demoVault();
    assert.equal(replay.covers(v), true);
    assert.equal(replay.covers({ ...v, address: "Other1111111111111111111111111111111111111" }), false);
    assert.equal(replay.covers({ ...v, pair: { base: "JUP" } } as VaultState), false);
  });

  it("reads one hour on per meeting that read it, and holds the window's last hour at the end", async () => {
    const world = await fixtureWorld();
    const records: MeetingRecord[] = [];
    const replay = replayFor(world, records);
    const v = { ...demoVault(), price: 58 };
    const first = replay.stamp(v);
    assert.ok(first);
    assert.equal(first.at, iso(replay.fromSec));
    assert.equal(first.hour, 1);
    assert.equal(first.ended, false);
    assert.equal(first.scaledTo, 58);
    assert.ok(Math.abs(first.replayPrice - world.priceAt(replay.fromSec)) < 1e-12);
    // A meeting that read today's market (before the replay was on) does not count.
    records.push({} as MeetingRecord, ...replayed(2));
    const third = replay.stamp(v);
    assert.equal(third?.at, iso(replay.fromSec + 2 * REPLAY_STEP_SEC));
    assert.equal(third?.hour, 3);
    records.push(...replayed(500));
    const late = replay.stamp(v);
    assert.equal(late?.ended, true);
    assert.equal(late?.at, iso(replay.lastSec));
    assert.equal(replay.stamp({ ...v, address: "Other1111111111111111111111111111111111111" }), null);
  });

  it("refuses a start off the hour, before the lookback or past the window", async () => {
    const world = await fixtureWorld();
    const base = { world, vaults: new Set<string>(), meetingsOf: () => [], poolParams: () => PARAMS };
    const first = Math.ceil(world.firstMeetingSec / 3600) * 3600;
    assert.throws(() => new MarketReplay({ ...base, fromSec: first + 60 }), /on the hour/);
    assert.throws(() => new MarketReplay({ ...base, fromSec: first - 3600 }), /lookback/);
    assert.throws(() => new MarketReplay({ ...base, fromSec: first + 30 * 86_400 }), /ends/);
  });
});

describe("ReplayMarketData", () => {
  it("scores a named vault on the replay, keeps JitoSOL's ratio and yield live, and leaves other vaults live", async () => {
    const world = await fixtureWorld();
    const clock = fixedClock("2026-12-11T06:00:00.000Z");
    const live = new FakeData(clock);
    const replay = replayFor(world);
    const data = new ReplayMarketData(live, replay);
    const v = { ...demoVault(), price: 58, range: { lower: 55, upper: 61 } };
    const other = { ...v, address: "Other1111111111111111111111111111111111111" };

    const [mine, theirs, liveTheirs] = await Promise.all([
      data.moveEconomics(v),
      data.moveEconomics(other),
      live.moveEconomics(),
    ]);
    assert.deepEqual(theirs, liveTheirs);
    assert.notDeepEqual(mine.data, liveTheirs.data);
    // The candidates sit around the vault's price, not the replayed mainnet price.
    for (const c of mine.data) assert.ok(c.lower < 70 && c.upper > 50, JSON.stringify(c));

    const [lst, liveLst] = await Promise.all([data.lstEconomics(v), live.lstEconomics(v)]);
    assert.deepEqual(lst.data.marketRatios, liveLst.data.marketRatios);
    assert.equal(lst.data.apy, liveLst.data.apy);
    assert.notEqual(lst.data.expectedIdleDays, liveLst.data.expectedIdleDays);

    assert.deepEqual(await data.reference(v), await live.reference());
    assert.deepEqual(await data.rebalanceEconomics(other), await live.rebalanceEconomics());
  });
});

/** The demo vault as 7VF8 stands: our devnet pool's price, a ±5% range, $2.33, every job at tier 3. */
function smallVault(extraIdleSol: number): VaultState {
  const v = demoVault();
  v.price = 57.967;
  v.range = { lower: 55.075, upper: 61.013 };
  v.holdings = { lpSol: 0.018526, usdc: 1.2095, jitoSol: 0, jitoSolInSol: 0, idleSol: 0.00078 + extraIdleSol };
  v.valueUsd = 2.33 + extraIdleSol * v.price;
  v.depositUsd = v.valueUsd;
  v.feesUsd = 0;
  v.tiers = {
    lp: { tier: 3, cap: 3 },
    rebalance: { tier: 3, cap: 3 },
    hedge: { tier: 3, cap: 3 },
    lst: { tier: 3, cap: 3 },
  };
  v.goal = { maxBehindHold: -0.03, vsHold: 0 };
  return v;
}

/** An agent on the committed window for `vault`, with the rules model (Kit takes each formula's choice). */
async function windowAgent(vault: VaultState, replayOn = true) {
  const world = new ReplayWorld(await readSnapshot(WINDOW));
  const clock = fixedClock("2026-12-11T06:00:00.000Z");
  const live = new FakeData(clock);
  live.referencePrice = vault.price;
  const program = new FakeProgram(clock, [vault]);
  const prompts: string[] = [];
  // replay/run.ts rulesModel's answers (Kit takes each formula's first option, Lumen and Nyx do not answer), recorded.
  const recording = new ScriptedModel((request: ModelRequest) => {
    prompts.push(request.prompt);
    if (request.agent !== "kit") throw new Error("rules: no model");
    const props = (request.schema as { properties: { choices: { properties: Record<string, { enum: string[] }> } } })
      .properties.choices.properties;
    return {
      choices: Object.fromEntries(Object.entries(props).map(([job, e]) => [job, e.enum[0]])),
      statement: "Rules: Kit takes the first option each formula leaves.",
    };
  });
  const holder: { agent?: Agent } = {};
  const replay = new MarketReplay({
    world,
    vaults: new Set([vault.address]),
    meetingsOf: (a) => holder.agent?.store.meetingsOf(a) ?? [],
    poolParams: () => PARAMS,
  });
  const agent = new Agent({
    data: replayOn ? new ReplayMarketData(live, replay) : live,
    stakePool: live,
    program,
    model: recording,
    memoWriter: null,
    cluster: "devnet",
    clock,
    vaults: [vault.address],
    ...(replayOn ? { marketReplay: replay } : {}),
  });
  holder.agent = agent;
  const meet = async () => {
    const m = await agent.council.meet(vault.address, { reason: "scheduled", detail: "hourly" });
    clock.advance(60);
    return m;
  };
  return { agent, live, replay, meet, prompts };
}

describe("the council on the market replay", () => {
  it("records each meeting's replayed hour, tells the agents, and shows it in the summary", async () => {
    const { agent, replay, meet, prompts } = await windowAgent(smallVault(0));
    const m1 = await meet();
    const m2 = await meet();
    assert.equal(m1?.marketReplay?.at, iso(replay.fromSec));
    assert.equal(m1?.marketReplay?.hour, 1);
    assert.equal(m2?.marketReplay?.at, iso(replay.fromSec + REPLAY_STEP_SEC));
    assert.equal(m1?.marketReplay?.pool, "SOL / USDC (mainnet)");
    const lines = prompts.filter((p) => p.includes("Market replay:"));
    assert.ok(lines.length > 0);
    // The meeting weighs the replayed figures as its market, not as a risk of acting.
    assert.ok(lines.some((p) => p.includes("not count their being replayed as a risk")));
    // No date or hour for a statement to copy: the card shows it.
    for (const p of lines) assert.ok(!p.includes(iso(replay.fromSec).slice(0, 10)));
    const summary = agent.meetings(m1?.vault ?? "").find((s) => s.id === m1?.id);
    assert.equal(summary?.marketReplay?.at, iso(replay.fromSec));
  });

  it("does not count a meeting the checks stopped before the tools: the next one reads that hour", async () => {
    const vault = smallVault(0);
    const { live, replay, meet } = await windowAgent(vault);
    const usdc = vault.mints.usdc;
    const token = live.tokens[usdc];
    assert.ok(token);
    live.tokens[usdc] = { ...token, blocks: ["freeze authority set"] };
    const stopped = await meet();
    assert.ok(stopped?.decisions.every((d) => d.outcome.status === "blocked"));
    assert.equal(stopped?.marketReplay, undefined);
    live.tokens[usdc] = token;
    const next = await meet();
    assert.equal(next?.marketReplay?.at, iso(replay.fromSec));
  });

  it("tells the chat that the last meeting's market figures were a replay", async () => {
    const { agent, meet, prompts } = await windowAgent(smallVault(0));
    const m = await meet();
    assert.ok(m?.marketReplay);
    prompts.length = 0;
    await agent.chat.ask(m.vault, "Why did you hold?").catch(() => null);
    assert.ok(prompts.some((p) => p.includes("Market replay: in the last meeting")));
    // The chat decides nothing, so it is not told how to weigh an action.
    assert.ok(!prompts.some((p) => p.includes("risk of an action")));
  });

  it("does not record a replay for a vault on today's market", async () => {
    const { meet, prompts } = await windowAgent(smallVault(0), false);
    const m = await meet();
    assert.equal(m?.marketReplay, undefined);
    assert.ok(!prompts.some((p) => p.includes("Market replay:")));
  });

  // The window committed for the demo (DES-1042): October 2026 in hourly candles, when the pool's fees beat its LVR by
  // the most of the last half year. The small vault as it stands holds; with 0.1 SOL more sitting idle, the first
  // meeting swaps part of it to USDC on its own, its gain over twice its bar (mid-November's was under 1.5 times, which
  // a council weighing Nyx's objection held on).
  it("the committed window: holds the vault as it is, and rebalances it once 0.1 SOL more sits idle", async () => {
    const asIs = await windowAgent(smallVault(0));
    for (let h = 0; h < 3; h++) {
      const m = await asIs.meet();
      assert.ok(m);
      for (const d of m.decisions)
        if (d.job !== "hedge") assert.equal(d.choice.kind, "hold", `${d.job} at hour ${h + 1}`);
    }
    const topped = await windowAgent(smallVault(0.1));
    const m = await topped.meet();
    const rebalance = m?.decisions.find((d) => d.job === "rebalance");
    assert.equal(rebalance?.choice.kind, "swap");
    assert.equal(rebalance?.outcome.status, "executed");
    assert.equal(rebalance?.choice.kind === "swap" ? rebalance.choice.side : null, "sell_sol");
    const fact = (label: string) => m?.facts.find((f) => f.label === label)?.value ?? Number.NaN;
    assert.ok(fact("Rebalance: gain over not swapping") > 2 * fact("Rebalance: bar to clear"));
  });
});

const V7 = "7VF8LWo6AnybCaceSZZLJpVQmv6ErgUDZk7nb7FjYghP";
const VF = "FJMUJt1gBkhyqz53MrP57TGAu7xzFKXtkjzHts39vLuQ";

describe("loadConfig: the market replay", () => {
  const base = { SOL_AGENT_DATA: "coingecko" };
  it("is off by default", () => {
    assert.equal(loadConfig(base).replay, null);
  });
  it("reads the vaults, the window file and the first hour", () => {
    const c = loadConfig({
      ...base,
      SOL_AGENT_REPLAY_VAULTS: ` ${V7} , ${VF},${V7},`,
      SOL_AGENT_REPLAY_FROM: "2026-11-12T03:00:00Z",
    });
    assert.deepEqual(c.replay, {
      vaults: [V7, VF],
      file: "replay-windows/sol-usdc.json",
      fromSec: Date.parse("2026-11-12T03:00:00Z") / 1000,
    });
  });
  it("needs CoinGecko data, vault addresses and a start on the hour with its zone", () => {
    assert.throws(() => loadConfig({ SOL_AGENT_REPLAY_VAULTS: V7 }), /SOL_AGENT_DATA=coingecko/);
    assert.throws(() => loadConfig({ ...base, SOL_AGENT_REPLAY_VAULTS: "7VF8-typo" }), /not a vault address/);
    for (const from of ["2026-11-12T03:30:00Z", "2026-11-12T03:00:00"]) {
      assert.throws(
        () => loadConfig({ ...base, SOL_AGENT_REPLAY_VAULTS: V7, SOL_AGENT_REPLAY_FROM: from }),
        /on the hour with its zone/,
      );
    }
    assert.equal(
      loadConfig({ ...base, SOL_AGENT_REPLAY_VAULTS: V7, SOL_AGENT_REPLAY_FROM: "2026-11-12T09:00:00+09:00" }).replay
        ?.fromSec,
      Date.parse("2026-11-12T00:00:00Z") / 1000,
    );
  });
});

describe("summary: the meeting card's links", () => {
  it("carries the agent's own transaction on an executed line, and the replayed hour", () => {
    const stamp = {
      pool: "SOL / USDC (mainnet)",
      poolAddress: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
      at: "2026-11-12T00:00:00.000Z",
      from: "2026-11-12T00:00:00.000Z",
      to: "2026-11-25T23:00:00.000Z",
      hour: 1,
      replayPrice: 83.2,
      scaledTo: 57.97,
      ended: false,
    };
    const decision = (job: string, outcome: object) => ({ job, choice: { kind: "swap" }, outcome }) as never;
    const s = summary({
      id: "v-m1",
      vault: "v",
      number: 1,
      wake: { reason: "scheduled", detail: "hourly" },
      endedAt: "2026-12-11T06:00:00.000Z",
      decisions: [
        decision("rebalance", { status: "executed", source: "devnet", signature: "5ig", explorer: "https://x/tx/5ig" }),
        decision("lst", { status: "executed", source: "paper", signature: null, explorer: null }),
      ],
      memo: null,
      marketReplay: stamp,
    } as unknown as MeetingRecord);
    assert.equal(s.lines[0]?.explorer, "https://x/tx/5ig");
    assert.equal("explorer" in (s.lines[1] ?? {}), false);
    assert.deepEqual(s.marketReplay, stamp);
  });
});
