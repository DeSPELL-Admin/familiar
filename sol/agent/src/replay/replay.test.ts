import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { overlap, positionValue } from "@familiar/sol-data";
import { UNSTAKE_COST } from "../coingecko.ts";
import type { ModelRequest } from "../model.ts";
import { kitSchema } from "../prompts.ts";
import { Book } from "./book.ts";
import { chartSvg, markdownReport, niceTicks } from "./report.ts";
import { rulesModel, runReplay, START_SOL_SHARE, START_USD } from "./run.ts";
import { BAR_SEC, readSnapshot } from "./snapshot.ts";
import { ReplayWorld } from "./world.ts";

// Four days of the mainnet pool's candles and JitoSOL ratio, cut from a real snapshot (2026-12-09).
const FIXTURE = fileURLToPath(new URL("./fixtures/snapshot-4d.json", import.meta.url));

async function world(): Promise<ReplayWorld> {
  return new ReplayWorld(await readSnapshot(FIXTURE), { lookbackDays: 2 });
}

describe("replay book", () => {
  const start = { price: 100, ratio: 1.25, sol: 5, usdc: 500 };

  it("opens the position from the idle tokens without a swap, keeping the value", () => {
    const book = new Book(0.0004, 1e9, start);
    book.open(95, 105);
    assert.ok(book.L > 0);
    assert.ok(Math.abs(book.value() - 1000) < 1e-9);
  });

  it("earns the volume in range times the fee rate times our share, as USDC", () => {
    const book = new Book(0.0004, 1e6, start);
    book.open(95, 105);
    const L = book.L;
    const bar = { t: 0, seconds: BAR_SEC, low: 99, high: 110, close: 100, volumeUsd: 1_000_000 };
    book.step(bar, 1.25);
    const expected = overlap(bar, 95, 105) * 1_000_000 * 0.0004 * (L / (1e6 + L));
    assert.ok(Math.abs(book.totals.feesUsd - expected) < 1e-9);
    // The price did not move: no LVR, and the value grew by the fee.
    assert.equal(book.totals.lvrUsd, 0);
    assert.ok(Math.abs(book.value() - 1000 - expected) < 1e-9);
  });

  it("counts LVR as what the position lost against holding its own tokens bar by bar", () => {
    const book = new Book(0.0004, 1e9, start);
    book.open(95, 105);
    const sol = book.lp().sol;
    const before = positionValue(book.L, 100, 95, 105);
    book.step({ t: 0, seconds: BAR_SEC, low: 100, high: 102, close: 102, volumeUsd: 0 }, 1.25);
    const after = positionValue(book.L, 102, 95, 105);
    assert.ok(Math.abs(book.totals.lvrUsd - (sol * 2 - (after - before))) < 1e-9);
    assert.ok(book.totals.lvrUsd > 0);
  });

  it("moves the range by paying the swap fee, the price impact and the network fee", () => {
    const book = new Book(0.0004, 1e5, start);
    book.open(95, 105);
    const before = book.value();
    book.apply({ kind: "move_range", lower: 80, upper: 90 });
    assert.equal(book.counts.moves, 1);
    assert.equal(book.lower, 80);
    assert.ok(book.totals.swapFeeUsd > 0 && book.totals.slippageUsd > 0 && book.totals.networkUsd > 0);
    assert.ok(Math.abs(book.value() - (before - book.costsUsd)) < 1e-6);
  });

  it("stakes at the market ratio and unstakes less the instant unstake cost", () => {
    const book = new Book(0.0004, 1e9, { ...start, sol: 2, usdc: 0 });
    book.apply({ kind: "stake", sol: 1 });
    assert.ok(Math.abs(book.jitoSol - 1 / 1.25) < 1e-12);
    book.apply({ kind: "unstake", sol: 1 });
    // With no idle USDC, the two network fees come out of idle SOL.
    const networkSol = book.totals.networkUsd / 100;
    assert.ok(Math.abs(book.idleSol - (1 + (1 - UNSTAKE_COST) - networkSol)) < 1e-9);
    assert.ok(Math.abs(book.totals.unstakeCostUsd - UNSTAKE_COST * 100) < 1e-9);
  });
});

describe("replay world", () => {
  it("gives a meeting only the candles that closed before it", async () => {
    const w = await world();
    const t = w.firstMeetingSec + 7 * BAR_SEC;
    const bars = w.barsBefore(t);
    const last = bars.at(-1);
    assert.ok(last);
    assert.equal(last.t + last.seconds, t);
    const ctx = w.contextAt(t, { id: "0.04", rate: 0.0004, label: "" });
    assert.equal(ctx.market.stats.lastPrice, w.priceAt(t));
    assert.equal(ctx.market.reference, w.priceAt(t));
    assert.equal(ctx.lst.data.last.t <= t, true);
    assert.equal(ctx.params.feeRate, 0.0004);
    assert.equal(ctx.params.ourFeeRate, 0.0004);
  });
});

describe("rules model", () => {
  it("does not answer for Lumen or Nyx, and Kit takes each job's first option", async () => {
    const model = rulesModel();
    const ask = (agent: ModelRequest["agent"], schema: Record<string, unknown>) =>
      model.complete({ agent, model: "x", system: "", prompt: "", schema });
    await assert.rejects(ask("lumen", {}));
    await assert.rejects(ask("nyx", {}));
    const answer = (await ask("kit", kitSchema({ lp: ["price", "twap", "hold"], rebalance: ["swap", "hold"] }))) as {
      choices: Record<string, string>;
      statement: string;
    };
    assert.deepEqual(answer.choices, { lp: "price", rebalance: "swap" });
    assert.doesNotMatch(answer.statement, /\d/);
  });
});

describe("runReplay", () => {
  it("runs the four strategies at both fee tiers, the same on every run", async () => {
    const w = await world();
    const a = await runReplay(w, { days: 2 });
    const b = await runReplay(await world(), { days: 2 });
    assert.deepEqual(a, b);
    assert.equal(a.tiers.length, 2);
    const hours = a.hours.length;
    for (const tier of a.tiers) {
      const [hold, fixed, council, signed] = tier.strategies;
      assert.deepEqual(
        tier.strategies.map((s) => s.id),
        ["hold", "fixed", "council", "signed"],
      );
      assert.ok(hold && fixed && council && signed);
      // Hold is the start mix at the end price.
      const sol = (START_USD * START_SOL_SHARE) / a.startPrice;
      assert.ok(Math.abs(hold.finalUsd - (sol * a.endPrice + START_USD * (1 - START_SOL_SHARE))) < 1e-9);
      // The fixed LP never acts; the council met every hour.
      assert.equal(fixed.counts.moves + fixed.counts.swaps, 0);
      assert.equal(council.council?.meetings, hours - 1);
      assert.equal(signed.council?.meetings, hours - 1);
      for (const s of tier.strategies) {
        assert.equal(s.series.length, hours);
        // vs hold splits into fees, LVR, costs, staking and SOL exposure.
        const t = s.totals;
        assert.ok(
          Math.abs(s.vsHoldUsd - (t.feesUsd - t.lvrUsd - s.costsUsd + t.stakingYieldUsd + s.exposureUsd)) < 1e-6,
        );
        assert.ok(Math.abs(s.halves[0] + s.halves[1] - s.vsHoldUsd) < 1e-6);
      }
    }
    // The same fixed position earns five times the fees at 0.20%: only the rate differs.
    const fixed04 = a.tiers[0]?.strategies[1];
    const fixed20 = a.tiers[1]?.strategies[1];
    assert.ok(fixed04 && fixed20 && fixed04.totals.feesUsd > 0);
    assert.ok(Math.abs(fixed20.totals.feesUsd / fixed04.totals.feesUsd - 5) < 1e-9);
    // The owner signed everything that was asked.
    const signed = a.tiers[0]?.strategies[3]?.council;
    assert.ok(signed);
    assert.equal(
      signed.signed,
      Object.values(signed.requests).reduce((x, y) => x + y, 0),
    );
  });

  it("writes a table with the headline tier first and the upper bound labelled, and one chart", async () => {
    const r = await runReplay(await world(), { days: 2 });
    const md = markdownReport(r);
    const first = md.indexOf("Fee tier 0.04%");
    const second = md.indexOf("Fee tier 0.20% — income upper bound (mainnet volume counted at 0.20%)");
    assert.ok(first > 0 && second > first);
    assert.match(md, /active liquidity is held at one value/);
    assert.match(md, /No outside signals/);
    assert.match(md, /paper hedge is not in the value/);
    const svg = chartSvg(r);
    assert.match(svg, /^<svg /);
    assert.equal((svg.match(/<path /g) ?? []).length, 4);
  });
});

describe("niceTicks", () => {
  it("covers the range with round steps", () => {
    assert.deepEqual(niceTicks(-164, 105, 8), [-200, -150, -100, -50, 0, 50, 100, 150]);
    assert.deepEqual(niceTicks(0, 1, 5), [0, 0.2, 0.4, 0.6, 0.8, 1]);
  });
});
