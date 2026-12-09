/**
 * LP range moves without a swap (DES-965): the candidate is the range the LP's own tokens fill whole, priced as the
 * range that opens, held by the program's shift limit instead of the tier share, and sent as close -> open only.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type FlowBar,
  liquidityForAmounts,
  marketStats,
  moveEconomicsOf,
  overlap,
  poolShare,
  positionAmounts,
  positionValue,
  priceToTick,
  type ScoringContext,
  tickToPrice,
} from "@familiar/sol-data";
import { rangeTicks } from "@familiar/sol-program/vault-program";
import { demoModel, demoVault } from "./fake.ts";
import { checkLimits } from "./jobs.ts";
import { type ModelRequest, ScriptedModel } from "./model.ts";
import type { RangeCandidate, VaultState } from "./ports.ts";
import { scoreDecision } from "./results.ts";
import {
  moveEconomics,
  NO_SWAP_LABEL,
  NO_SWAP_REOPEN,
  nextToPrice,
  positionOf,
  ScoringContexts,
  shiftWidths,
} from "./scoring.ts";
import { setup } from "./test-helpers.ts";
import type { JobChoice, JobDecision, MeetingRecord } from "./types.ts";

const SPACING = 64;
const T0 = Date.parse("2026-12-08T12:00:00.000Z") / 1000;
const DAY = 86_400;

/** A vault whose range sits on our pool's aligned ticks (as the chain's does), 1,280 ticks wide (about ±6.6%). */
function aligned(price: number, lowerTick = Math.floor(priceToTick(140) / SPACING) * SPACING - 640): VaultState {
  const v = demoVault();
  return { ...v, price, range: { lower: tickToPrice(lowerTick), upper: tickToPrice(lowerTick + 1280) } };
}

/** 15-minute bars swinging ±2% around 140 for a month, then the price `end` for the last day. */
function context(end: number): ScoringContext {
  const bars: FlowBar[] = [];
  for (let t = T0 - 30 * DAY, i = 0; t < T0 + DAY; t += 900, i++) {
    const close = t < T0 - DAY ? 140 * (1 + 0.02 * Math.sin(i / 7)) : end;
    bars.push({ t, seconds: 900, low: close * 0.998, high: close * 1.002, close, volumeUsd: 400_000 });
  }
  const sourced = { source: "mainnet-data", provider: "coingecko", tool: "t", plan: "keyless", cached: false };
  return {
    market: { bars, stats: marketStats(bars), reference: end },
    ohlcv: { ...sourced, fetchedAt: "2026-12-08T12:00:00.000Z" },
    reference: { ...sourced, fetchedAt: "2026-12-08T12:00:00.000Z" },
    params: {
      feeRate: 0.0004,
      ourFeeRate: 0.002,
      tickSpacing: SPACING,
      activeLiquidity: 2_000_000,
      networkCostUsd: 0.0028,
      horizonHours: 24,
    },
  } as unknown as ScoringContext;
}

const contexts = (ctx: ScoringContext) => new ScoringContexts(async () => ctx, { ttlMs: 0 });

describe("the range a move opens without a swap", () => {
  it("is none while the price is inside the range: the LP's tokens fill it as it is", () => {
    const v = aligned(140);
    assert.equal(nextToPrice(v, SPACING), null);
    assert.equal(nextToPrice({ ...v, range: { lower: 0, upper: 0 } }, SPACING), null);
  });

  it("is none less than a tick spacing outside the range: the range next to the price is the range itself", () => {
    const v = aligned(140);
    const lo = Math.round(priceToTick(v.range.lower));
    const hi = Math.round(priceToTick(v.range.upper));
    assert.equal(nextToPrice({ ...v, price: tickToPrice(lo - 1) }, SPACING), null);
    assert.equal(nextToPrice({ ...v, price: tickToPrice(lo - SPACING + 1) }, SPACING), null);
    assert.equal(nextToPrice({ ...v, price: tickToPrice(hi + 1) }, SPACING), null);
    assert.equal(nextToPrice({ ...v, price: tickToPrice(hi + SPACING - 1) }, SPACING), null);
    assert.ok(nextToPrice({ ...v, price: tickToPrice(lo - SPACING - 1) }, SPACING));
    assert.ok(nextToPrice({ ...v, price: tickToPrice(hi + SPACING + 1) }, SPACING));
  });

  it("never moves away from the price when it sits on the range's own boundary", () => {
    const v = aligned(140);
    const lo = Math.round(priceToTick(v.range.lower));
    const hi = Math.round(priceToTick(v.range.upper));
    // On the boundary, or a float hair outside it, the range is already next to the price: no move.
    for (const price of [tickToPrice(hi), tickToPrice(hi) * (1 + 1e-12), tickToPrice(lo) * (1 - 1e-12)]) {
      assert.equal(nextToPrice({ ...v, price }, SPACING), null, `price ${price}`);
    }
    for (const nudge of [1 - 1e-12, 1, 1 + 1e-12]) {
      for (const tick of [lo, hi]) {
        const next = nextToPrice({ ...v, price: tickToPrice(tick) * nudge }, SPACING);
        if (!next) continue;
        // Only a move toward the price: below the range the range goes down, above it up.
        const newLo = Math.round(priceToTick(next.lower));
        const p = priceToTick(tickToPrice(tick) * nudge);
        assert.ok(p < lo ? newLo < lo : newLo > lo, `tick ${tick} nudge ${nudge}: lower ${lo} -> ${newLo}`);
      }
    }
  });

  it("keeps the new range off a price on a tick boundary, however the float price lands around it", () => {
    const v = aligned(140);
    const lo = Math.round(priceToTick(v.range.lower));
    const hi = Math.round(priceToTick(v.range.upper));
    // Below the range: the pool's tick may be the boundary itself, so the range opens a spacing above it.
    const below = lo - 3 * SPACING;
    for (const nudge of [1 - 1e-12, 1, 1 + 1e-12]) {
      const next = nextToPrice({ ...v, price: tickToPrice(below) * nudge }, SPACING);
      assert.ok(next);
      assert.equal(Math.round(priceToTick(next.lower)), below + SPACING, `nudge ${nudge}`);
    }
    // Above it: the pool's tick may be one under the boundary, so the range closes a spacing below it.
    const above = hi + 3 * SPACING;
    for (const nudge of [1 - 1e-12, 1, 1 + 1e-12]) {
      const next = nextToPrice({ ...v, price: tickToPrice(above) * nudge }, SPACING);
      assert.ok(next);
      assert.equal(Math.round(priceToTick(next.upper)), above - SPACING, `nudge ${nudge}`);
    }
  });

  it("below the range (all SOL) opens just above the price; above it (all USDC) just below, same width", () => {
    const v = aligned(140);
    const width = Math.round(priceToTick(v.range.upper) - priceToTick(v.range.lower));
    for (const price of [118.3, 125, 129]) {
      const next = nextToPrice({ ...v, price }, SPACING);
      assert.ok(next, `${price}`);
      const lo = Math.round(priceToTick(next.lower));
      const hi = Math.round(priceToTick(next.upper));
      assert.equal(Math.abs(lo % SPACING), 0);
      assert.equal(hi - lo, width);
      // The first aligned tick above the price's: Orca holds the position all in SOL there, and one step lower would not.
      const current = Math.floor(priceToTick(price));
      assert.ok(lo > current && lo - SPACING <= current, `${price}: ${lo} vs ${current}`);
      const per = positionAmounts(1, price, next.lower, next.upper);
      assert.equal(per.amountB, 0);
    }
    for (const price of [150.9, 160, 171.2]) {
      const next = nextToPrice({ ...v, price }, SPACING);
      assert.ok(next, `${price}`);
      const hi = Math.round(priceToTick(next.upper));
      const current = Math.floor(priceToTick(price));
      assert.ok(hi <= current && hi + SPACING > current, `${price}: ${hi} vs ${current}`);
      assert.equal(positionAmounts(1, price, next.lower, next.upper).amountA, 0);
    }
  });

  it("is kept tick for tick by the adapter (DES-961 rangeTicks), so the range scored is the range opened", () => {
    const v = aligned(125);
    const next = nextToPrice(v, SPACING);
    assert.ok(next);
    const s = {
      vault: {
        decimalsA: 9,
        decimalsB: 6,
        hasRange: true,
        tickLower: Math.round(priceToTick(v.range.lower)),
        tickUpper: Math.round(priceToTick(v.range.upper)),
      },
      pool: { tickSpacing: SPACING },
      solIsA: true,
    };
    const ticks = rangeTicks(s, next.lower, next.upper, "agent");
    assert.deepEqual(ticks, {
      tickLower: Math.round(priceToTick(next.lower)),
      tickUpper: Math.round(priceToTick(next.upper)),
    });
  });

  it("counts its shift in range widths, the program's LP limit", () => {
    const v = aligned(125);
    const next = nextToPrice(v, SPACING);
    assert.ok(next);
    const ticks = Math.round(priceToTick(v.range.lower)) - Math.round(priceToTick(next.lower));
    assert.ok(Math.abs(shiftWidths(v.range, next) - ticks / 1280) < 1e-9);
    assert.equal(shiftWidths(v.range, v.range), 0);
  });
});

describe("move_economics without a swap", () => {
  it("offers no move while the price is inside the range, only a rehearsal's re-centered one", async () => {
    const answer = await moveEconomics(contexts(context(140)), aligned(140));
    assert.deepEqual(
      answer.data.map((c) => c.id),
      ["hold", "exit", "recenter"],
    );
    const recenter = answer.data.find((c) => c.id === "recenter");
    assert.equal(recenter?.rehearsal, true);
    assert.equal(recenter?.swap, undefined);
    assert.ok((recenter?.swapUsd ?? 0) >= 0);
  });

  it("counts the position's own USDC above the range when the reader knows it, not the idle USDC too", () => {
    const v = aligned(170);
    const above = { ...v, holdings: { ...v.holdings, lpSol: 0, usdc: 800, lpUsdc: 300 } };
    assert.deepEqual(positionOf(above).lp, { amountA: 0, amountB: 300 });
    assert.equal(positionOf(above).idle.amountB, 500);
    const { lpUsdc: _, ...unknown } = above.holdings;
    assert.equal(positionOf({ ...above, holdings: unknown }).lp.amountB, 800);
  });

  it("prices the range that opens, with the liquidity the LP's tokens make there, and only the network fee", async () => {
    const ctx = context(125);
    const v = aligned(125);
    const answer = await moveEconomics(contexts(ctx), v);
    const move = answer.data.find((c) => c.id !== "hold");
    assert.ok(move);
    const next = nextToPrice(v, SPACING);
    assert.ok(next);
    assert.deepEqual({ lower: move.lower, upper: move.upper }, next);
    assert.equal(move.label, NO_SWAP_LABEL);
    assert.equal(move.swap, false);
    assert.equal(move.swapUsd, 0);
    assert.equal(move.costUsd, 0.0028);
    const position = positionOf(v);
    assert.equal(move.movedUsd, position.lp.amountA * v.price + position.lp.amountB);
    assert.equal(move.shiftWidths, shiftWidths(v.range, next));
    // The same scorer, on that exact range at the liquidity that reopens: not a centered range it will not open.
    const lp = { amountA: position.lp.amountA * NO_SWAP_REOPEN, amountB: position.lp.amountB * NO_SWAP_REOPEN };
    const row = moveEconomicsOf(ctx, { ...position, lp, range: next }).data.rows.find((r) => r.id === "hold");
    assert.equal(move.feeUsd, row?.feeUsd);
    assert.equal(move.lvrUsd, row?.lvrUsd);
    // All SOL below the range: it reopens with that SOL alone, nothing to buy.
    assert.equal(position.lp.amountB, 0);
    assert.ok(liquidityForAmounts(position.lp, v.price, next.lower, next.upper) > 0);
  });
});

describe("the agent's limit on a move without a swap", () => {
  const base = { job: "lp" as const, paused: false, base: 1000, size: 0, readyAt: null, now: "2026-12-08T12:00:00Z" };

  it("is the shift: 1/2/4 range widths at Tier 1/2/3, whatever LP value moves", () => {
    assert.equal(checkLimits({ ...base, tier: 1, shiftWidths: 0.9 }).ok, true);
    const over = checkLimits({ ...base, tier: 1, shiftWidths: 1.5 });
    assert.ok(!over.ok && over.error === "OverTierLimit" && /shifts the range 1 width/.test(over.detail));
    assert.equal(checkLimits({ ...base, tier: 2, shiftWidths: 1.5 }).ok, true);
    assert.equal(checkLimits({ ...base, tier: 3, shiftWidths: 3.99 }).ok, true);
    assert.equal(checkLimits({ ...base, tier: 3, shiftWidths: 4.2 }).ok, false);
    assert.equal(checkLimits({ ...base, tier: 0, shiftWidths: 0.1 }).ok, false);
  });
});

/**
 * The demo vault's LP choices: keep, or a move without a swap of most of the vault, `shift` range widths up (label kept
 * for the scripted model).
 */
function noSwapCandidates(shift: number): RangeCandidate[] {
  const hold = { lower: 136.2, upper: 149.1 };
  const k = (hold.upper / hold.lower) ** shift;
  const moved = { lower: hold.lower * k, upper: hold.upper * k };
  return [
    {
      id: "hold",
      label: "Hold",
      lower: 136.2,
      upper: 149.1,
      feeUsd: 0,
      lvrUsd: 0.6,
      costUsd: 0,
      swapUsd: 0,
      narrower: false,
    },
    {
      id: "price",
      label: "Center on price",
      ...moved,
      feeUsd: 2.6,
      lvrUsd: 0.7,
      costUsd: 0.0028,
      swapUsd: 0,
      narrower: false,
      swap: false,
      movedUsd: 900,
      shiftWidths: shiftWidths(hold, moved),
    },
  ];
}

const lpDecision = (m: MeetingRecord) => m.decisions.find((d) => d.job === "lp") as JobDecision;

describe("a council move without a swap", () => {
  it("goes alone at LP Tier 1 though it moves most of the vault: the program's share measures the swap, 0", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1; // 10% of $1,021.80 alone
    t.data.candidates = noSwapCandidates(0.8);
    const m = await t.meet();
    const lp = lpDecision(m);
    assert.equal(lp.outcome.status, "executed");
    assert.equal(lp.sizeUsd, 0);
    assert.equal(lp.movedUsd, 900);
    assert.ok(Math.abs((lp.shiftWidths ?? 0) - 0.8) < 1e-9);
    assert.ok(lp.choice.kind === "move_range" && lp.choice.swap === false);
    const sent = t.program.sent.find((s) => s.tx.action.kind === "move_range");
    const c = t.data.candidates[1] as RangeCandidate;
    assert.deepEqual(sent?.tx.action, { kind: "move_range", lower: c.lower, upper: c.upper, swap: false });
    assert.equal(sent?.tx.signer, "agent");
    assert.equal(m.facts.find((f) => f.label === "Center on price: LP value moved")?.value, 900);
    assert.ok(
      Math.abs((m.facts.find((f) => f.label === "Center on price: shift, range widths")?.value ?? 0) - 0.8) < 1e-9,
    );
  });

  it("asks the owner when it shifts further than the tier allows, still without a swap", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1;
    t.data.candidates = noSwapCandidates(1.6);
    const lp = lpDecision(await t.meet());
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "OverTierLimit");
    const request = t.agent.store.signatures[0];
    assert.ok(request?.transaction);
    const tx = JSON.parse(Buffer.from(request.transaction, "base64").toString());
    const c = t.data.candidates[1] as RangeCandidate;
    assert.deepEqual(tx.action, { kind: "move_range", lower: c.lower, upper: c.upper, swap: false });
    assert.ok(!t.program.sent.some((s) => s.tx.action.kind === "move_range"));
  });

  it("says why it holds while the price is inside the range, and not when it is outside", async () => {
    const t = setup();
    t.data.candidates = noSwapCandidates(0.8).filter((c) => c.id === "hold");
    const lp = lpDecision(await t.meet());
    assert.ok(lp.outcome.status === "held" && /inside the range/.test(lp.outcome.reason));
    const out = setup();
    out.data.candidates = noSwapCandidates(0.8).filter((c) => c.id === "hold");
    out.vault().range = { lower: 150, upper: 160 };
    const held = lpDecision(await out.meet());
    assert.ok(held.outcome.status === "held" && !/inside the range/.test(held.outcome.reason));
  });

  it("holds when the adapter cannot build it (nothing to put into the new range), and sends nothing", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1;
    t.data.candidates = noSwapCandidates(0.8);
    const prepare = t.program.prepare.bind(t.program);
    t.program.prepare = async (vault, action, signer, reference) => {
      if (action.kind === "move_range") throw new Error("nothing to put into ticks 4800..5440");
      return prepare(vault, action, signer, reference);
    };
    const lp = lpDecision(await t.meet());
    assert.ok(lp.outcome.status === "blocked" && /could not be built: nothing to put/.test(lp.outcome.reason));
    assert.ok(!t.program.sent.some((s) => s.tx.action.kind === "move_range"));
    assert.equal(t.agent.store.signatures.length, 0);
  });

  it("leaves the rebalancing swap to go ahead: a move without a swap does not re-center the ratio", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1;
    t.data.candidates = noSwapCandidates(0.8);
    t.data.rebalance = { ...t.data.rebalance, gainUsd: 3 };
    const m = await t.meet();
    assert.equal(lpDecision(m).outcome.status, "executed");
    const rb = m.decisions.find((d) => d.job === "rebalance") as JobDecision;
    assert.deepEqual(rb.choice, { kind: "swap", side: "sell_sol", amountUsd: 71.5 });
    assert.equal(rb.outcome.status, "executed");
  });

  it("is not dropped when Lumen proposes only re-centered ranges: it is the one range the tokens fill", async () => {
    const demo = demoModel();
    const model = new ScriptedModel((request: ModelRequest) =>
      request.agent === "lumen"
        ? { read: "trend-down", proposed: ["twap"], statement: "The price is trending down." }
        : demo.complete(request),
    );
    const t = setup({ model });
    t.vault().tiers.lp.tier = 1;
    t.data.candidates = noSwapCandidates(0.8);
    const lp = lpDecision(await t.meet());
    assert.equal(lp.outcome.status, "executed");
    assert.ok(lp.choice.kind === "move_range" && lp.choice.swap === false);
  });

  it("files a request over the shift limit with the shift and what the tier allows, from the vault read just now", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1;
    // The candidate says 0.8 widths, but the vault's range has moved since: from it the move is about 1.8 widths.
    t.data.candidates = noSwapCandidates(0.8);
    const read = t.program.read.bind(t.program);
    let reads = 0;
    t.program.read = async (address: string) => {
      const v = await read(address);
      // The executor's read (after the meeting's own) sees a range one width lower.
      if (++reads > 1) {
        const k = 136.2 / 149.1;
        v.range = { lower: v.range.lower * k, upper: v.range.upper * k };
      }
      return v;
    };
    const lp = lpDecision(await t.meet());
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "OverTierLimit");
    const request = t.agent.store.signatures[0];
    assert.ok(request?.shift);
    assert.ok(Math.abs(request.shift.widths - 1.8) < 1e-6, `${request.shift.widths}`);
    assert.equal(request.shift.allowed, 1);
    assert.equal(request.sizeUsd, 0);
  });
});

describe("a rehearsal's forced move (SOL_AGENT_FORCE_ACTION)", () => {
  it("re-centers with a swap while the price is in range, so it still reaches the owner over the tier", async () => {
    const t = setup({ forceAction: "range_move" });
    t.vault().tiers.lp.tier = 1;
    t.data.candidates = [
      ...noSwapCandidates(0.8).filter((c) => c.id === "hold"),
      {
        id: "recenter",
        label: "Re-centered on price, with a swap (rehearsal only)",
        lower: 138.1,
        upper: 151.2,
        feeUsd: 2.6,
        lvrUsd: 0.7,
        costUsd: 0.2,
        swapUsd: 400,
        narrower: false,
        rehearsal: true,
      },
    ];
    const m = await t.meet();
    const lp = lpDecision(m);
    assert.equal(lp.forced, true);
    assert.ok(lp.choice.kind === "move_range" && lp.choice.candidate === "recenter" && lp.choice.swap === undefined);
    assert.equal(lp.sizeUsd, 400);
    assert.ok(lp.outcome.status === "needs-signature" && lp.outcome.reason === "OverTierLimit");
    // Not one of the council's own options: no facts of its own beyond the forced ones.
    assert.ok(!m.facts.some((f) => f.label.startsWith("Re-centered") && !f.forced));
  });
});

describe("scoring a move without a swap", () => {
  it("reopens the LP's own tokens: what does not fit stays idle, and only the network fee is paid", () => {
    // The mainnet path rises 10% after the meeting; the vault is all SOL below its range and moves just above the price.
    const bars: FlowBar[] = [];
    for (let t = T0 - DAY; t < T0 + DAY; t += 900) {
      const close = t + 900 <= T0 ? 100 : 110;
      bars.push({ t, seconds: 900, low: close - 0.5, high: close + 0.5, close, volumeUsd: 1_000_000 });
    }
    const ctx = {
      market: { bars, stats: {}, reference: 110 },
      lst: { data: { points: [], last: null } },
      params: { feeRate: 0.0004, ourFeeRate: 0.002, activeLiquidity: 1_000_000, tickSpacing: SPACING },
    } as unknown as ScoringContext;
    const v = aligned(125);
    const next = nextToPrice(v, SPACING);
    assert.ok(next);
    const choice: JobChoice = { kind: "move_range", candidate: "price", ...next, widthChange: false, swap: false };
    const decision = {
      job: "lp",
      choice,
      outcome: { status: "executed", source: "devnet", signature: "s", explorer: null },
    } as unknown as JobDecision;
    const meeting = (cost: number) =>
      ({
        id: "m",
        vault: "V",
        endedAt: new Date(T0 * 1000).toISOString(),
        state: {
          price: v.price,
          valueUsd: v.valueUsd,
          range: v.range,
          holdings: v.holdings,
          targetSolShare: v.targetSolShare,
          readAt: new Date(T0 * 1000).toISOString(),
        },
        facts: [{ label: `${NO_SWAP_LABEL}: cost`, value: cost }],
        decisions: [decision],
      }) as unknown as MeetingRecord;
    const free = scoreDecision(ctx, meeting(0), decision, DAY * 1000);
    const paid = scoreDecision(ctx, meeting(5), decision, DAY * 1000);
    assert.ok(free && paid);
    // The network fee is the only difference between the two: nothing is swapped.
    assert.ok(Math.abs((free.vsBaseline - paid.vsBaseline) * v.valueUsd - 5) < 1e-6);
    // By hand: the SOL reopens at 99.5% of the liquidity it makes in the new range, the other 0.5% stays idle; both
    // ranges are read on the mainnet path at its distance (k) and earn the pool's fee on its volume at our share.
    const P0 = v.price;
    const P1 = P0 * 1.1;
    const k = 100 / P0;
    const position = positionOf(v);
    const L0 = liquidityForAmounts(position.lp, P0, v.range.lower, v.range.upper);
    const L1 = liquidityForAmounts(position.lp, P0, next.lower, next.upper) * NO_SWAP_REOPEN;
    const used = positionAmounts(L1, P0, next.lower, next.upper);
    const fees = (L: number, lo: number, hi: number) =>
      bars
        .filter((b) => b.t >= T0 && b.t + b.seconds <= T0 + DAY)
        .reduce((sum, b) => sum + b.volumeUsd * overlap(b, lo * k, hi * k), 0) *
      0.0004 *
      poolShare(L, 1_000_000);
    const hold = positionValue(L0, P1, v.range.lower, v.range.upper) + fees(L0, v.range.lower, v.range.upper);
    const moved =
      positionValue(L1, P1, next.lower, next.upper) +
      fees(L1, next.lower, next.upper) +
      (position.lp.amountA - used.amountA) * P1 +
      (position.lp.amountB - used.amountB);
    assert.ok(Math.abs(free.vsBaseline * v.valueUsd - (moved - hold)) < 1e-6, `${free.vsBaseline * v.valueUsd}`);
  });
});
