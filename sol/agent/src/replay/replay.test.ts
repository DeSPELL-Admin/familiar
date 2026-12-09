import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  liquidityForAmounts,
  MOVE_NETWORK_FEE_SOL,
  ORCA_JUP_USDC,
  overlap,
  positionAmounts,
  positionValue,
} from "@familiar/sol-data";
import { UNSTAKE_COST } from "../coingecko.ts";
import type { ModelRequest } from "../model.ts";
import { canStake, pairOf } from "../pairs.ts";
import type { VaultState } from "../ports.ts";
import { kitSchema } from "../prompts.ts";
import { agentReopenLiquidity, OWNER_REOPEN, REENTER_SHARE_SLACK } from "../scoring.ts";
import { Book, BookError, HEDGE_TAKER_FEE, highLowLvr, shiftedRange } from "./book.ts";
import { type FineCandles, fineLvrOf, lvrOnCandles, realizedVariance } from "./fine.ts";
import { fundingCoin, readFunding, samplerFileCoin, weightedFunding } from "./funding.ts";
import { REPLAY_VAULT, ReplayClock, ReplayProgram } from "./ports.ts";
import { chartSvg, councilVsFixed, markdownReport, niceTicks, relabel } from "./report.ts";
import { rulesModel, runReplay, runWindows, START_SOL_SHARE, START_USD, TOP_TIER } from "./run.ts";
import { BAR_SEC, candleGaps, completeCandles, type ReplaySnapshot, readSnapshot, writeSnapshot } from "./snapshot.ts";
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

  it("earns the volume in range times the fee rate times our share, left uncollected in the position", () => {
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
    assert.ok(Math.abs(book.unclaimedUsdc - expected) < 1e-12);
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

  it("rolls the uncollected fees into a move, as the close does", () => {
    const book = new Book(0.0004, 1e6, start);
    book.open(95, 105);
    book.step({ t: 0, seconds: BAR_SEC, low: 99, high: 101, close: 100, volumeUsd: 1_000_000 }, 1.25);
    assert.ok(book.unclaimedUsdc > 0);
    const before = book.value();
    book.apply({ kind: "move_range", lower: 97, upper: 103 });
    assert.equal(book.unclaimedUsdc, 0);
    assert.ok(Math.abs(book.value() - (before - book.costsUsd)) < 1e-6);
  });

  it("swaps idle tokens only and leaves what it buys idle; with nothing idle the swap fails", () => {
    const book = new Book(0.0004, 1e9, start);
    book.open(95, 105);
    book.idleSol = 0;
    book.idleUsdc = 0;
    assert.throws(() => book.apply({ kind: "swap", side: "buy_sol", amountUsd: 10 }), BookError);
    assert.throws(() => book.apply({ kind: "stake", sol: 1 }), BookError);
    assert.equal(book.counts.swaps + book.totals.networkUsd, 0);
    const funded = new Book(0.0004, 1e9, { ...start, usdc: 600 });
    funded.open(95, 105);
    const L = funded.L;
    const idle = funded.idleUsdc;
    funded.apply({ kind: "swap", side: "buy_sol", amountUsd: 50 });
    assert.equal(funded.L, L);
    assert.ok(funded.idleSol > 0 && Math.abs(funded.idleUsdc - (idle - 50 - funded.totals.networkUsd)) < 1e-9);
  });

  it("③c slides the range onto the LP's own tokens: the same width, no swap, only the network fee", () => {
    const book = new Book(0.0004, 1e5, start, "shift");
    book.open(95, 105);
    // The price falls below the range: the LP is all SOL, so the slid range starts at the price.
    book.step({ t: 0, seconds: BAR_SEC, low: 90, high: 100, close: 90, volumeUsd: 0 }, 1.25);
    const slid = book.slidRange(105 / 95);
    assert.ok(Math.abs(slid.lower - 90) < 1e-6);
    assert.ok(Math.abs(slid.upper / slid.lower - 105 / 95) < 1e-9);
    const before = book.value();
    const idleSol = book.idleSol;
    book.apply({ kind: "move_range", ...slid });
    assert.equal(book.counts.moves, 1);
    assert.equal(book.lower, slid.lower);
    assert.equal(book.totals.swapFeeUsd + book.totals.slippageUsd, 0);
    assert.ok(Math.abs(book.value() - (before - book.totals.networkUsd)) < 1e-6);
    // The slid range takes all the tokens: nothing new is left idle (the network fee came out of idle SOL).
    assert.ok(book.idleSol <= idleSol + 1e-9);
  });

  it("moves the council's way without a swap (swap: false): 99.5% of the tokens' liquidity reopens, the rest idle", () => {
    const book = new Book(0.0004, 1e5, start);
    book.open(95, 105);
    book.step({ t: 0, seconds: BAR_SEC, low: 90, high: 100, close: 90, volumeUsd: 0 }, 1.25);
    // All SOL below the range: the same width just above the price.
    const next = { lower: 90.5, upper: 90.5 * (105 / 95) };
    const lpSol = book.lp().sol;
    const idleSol = book.idleSol;
    const before = book.value();
    book.apply({ kind: "move_range", ...next, swap: false });
    assert.equal(book.counts.moves, 1);
    assert.equal(book.totals.swapFeeUsd + book.totals.slippageUsd, 0);
    assert.ok(Math.abs(book.lp().sol - lpSol * 0.995) < 1e-9);
    const networkSol = book.totals.networkUsd / 90;
    assert.ok(Math.abs(book.idleSol - (idleSol + lpSol * 0.005 - networkSol)) < 1e-9);
    assert.ok(Math.abs(book.value() - (before - book.totals.networkUsd)) < 1e-6);
  });

  it("leaves the pool (DES-991): the position's tokens and fees go idle, only the network fee is paid", () => {
    const book = new Book(0.0004, 1e5, start);
    book.open(95, 105);
    book.step({ t: 0, seconds: BAR_SEC, low: 99, high: 101, close: 100, volumeUsd: 1e6 }, 1.25);
    const before = book.value();
    const lp = book.lp();
    const fees = book.unclaimedUsdc;
    assert.ok(fees > 0);
    book.apply({ kind: "close_range" });
    assert.equal(book.out, true);
    assert.equal(book.L, 0);
    assert.deepEqual([book.lower, book.upper], [95, 105], "the last range is kept");
    assert.equal(book.counts.exits, 1);
    assert.ok(Math.abs(book.moveBudgetUsd - (lp.sol * 100 + lp.usdc + fees)) < 1e-9);
    assert.ok(Math.abs(book.value() - (before - book.totals.networkUsd)) < 1e-6);
    // Out of the pool, a bar earns nothing and loses nothing to LVR.
    const lvr = book.totals.lvrUsd;
    book.step({ t: BAR_SEC, seconds: BAR_SEC, low: 98, high: 101, close: 98, volumeUsd: 1e6 }, 1.25);
    assert.equal(book.totals.lvrUsd, lvr);
    assert.throws(() => book.apply({ kind: "close_range" }), BookError);
  });

  it("comes back from idle as the program reopens: the agent's share at the price ±0.1%, ×0.999, the rest idle", () => {
    const book = new Book(0.0004, 1e5, start);
    book.open(95, 105);
    // The owner's close leaves no move budget (DES-961): the agent may put back only the LP tier's share.
    book.apply({ kind: "close_range" }, "owner");
    assert.equal(book.moveBudgetUsd, 0);
    const idle = { amountA: book.idleSol, amountB: book.idleUsdc };
    const before = book.value();
    const tiers = demoTiers(1);
    assert.throws(() => book.apply({ kind: "move_range", lower: 96, upper: 104, swap: false }), BookError);
    book.apply({ kind: "move_range", lower: 96, upper: 104, swap: false }, "agent", tiers);
    assert.equal(book.out, false);
    assert.equal(book.moveBudgetUsd, 0);
    assert.equal(book.counts.moves, 1);
    assert.equal(book.totals.swapFeeUsd + book.totals.slippageUsd, 0);
    // Tier 1: 10% of idle with 5% slack, at the smaller liquidity of the price ±0.1%, times 0.999.
    const part = 0.1 * REENTER_SHARE_SLACK;
    const put = { amountA: idle.amountA * part, amountB: idle.amountB * part };
    const want = agentReopenLiquidity(put, 100, 96, 104);
    assert.ok(Math.abs(book.L - want) / want < 1e-12);
    assert.ok(want < liquidityForAmounts(put, 100, 96, 104) * 0.999);
    const lp = book.lp();
    assert.ok(lp.sol <= put.amountA + 1e-9 && lp.usdc <= put.amountB + 1e-9);
    assert.ok(Math.abs(book.value() - (before - MOVE_NETWORK_FEE_SOL * 100)) < 1e-6);
  });

  it("the agent's close leaves its value as the budget, and the owner's reopening puts in all of idle at 97%", () => {
    const book = new Book(0.0004, 1e5, start);
    book.open(95, 105);
    book.apply({ kind: "close_range" }, "agent");
    assert.ok(book.moveBudgetUsd > 0);
    const idle = { amountA: book.idleSol, amountB: book.idleUsdc };
    book.apply({ kind: "move_range", lower: 96, upper: 104, swap: false }, "owner");
    const want = liquidityForAmounts(idle, 100, 96, 104) * OWNER_REOPEN;
    assert.ok(Math.abs(book.L - want) / want < 1e-12);
    assert.equal(book.moveBudgetUsd, 0);
  });

  it("prices LVR from the candle's high and low, and keeps each candle's larger LVR as the conservative one", () => {
    const book = new Book(0.0004, 1e9, start);
    book.open(95, 105);
    const L = book.L;
    const bar = { t: 0, seconds: BAR_SEC, low: 97, high: 104, close: 102, volumeUsd: 0 };
    book.step(bar, 1.25);
    // Wholly inside the range: L √P σ² / 4 at the candle's geometric middle, σ² = ln(H/L)² / (4 ln 2).
    const variance = Math.log(104 / 97) ** 2 / (4 * Math.LN2);
    const expected = (L * Math.sqrt(Math.sqrt(104 * 97)) * variance) / 4;
    assert.ok(Math.abs(highLowLvr(L, 95, 105, bar) - expected) < 1e-9);
    assert.ok(Math.abs(book.totals.lvrHighLowUsd - expected) < 1e-9);
    assert.equal(book.totals.lvrConservativeUsd, Math.max(book.totals.lvrUsd, expected));
    // A flat candle or one wholly outside the range loses nothing.
    assert.equal(highLowLvr(L, 95, 105, { ...bar, low: 100, high: 100 }), 0);
    assert.equal(highLowLvr(L, 95, 105, { ...bar, low: 110, high: 112 }), 0);
  });

  it("finds the slid range for a token mix", () => {
    const P = 100;
    for (const share of [0.2, 0.5, 0.8]) {
      const { lower, upper } = shiftedRange({ amountA: share * 10, amountB: (1 - share) * 1000 }, P, 1.1);
      assert.ok(lower < P && P < upper);
      assert.ok(Math.abs(upper / lower - 1.1) < 1e-12);
    }
    assert.deepEqual(shiftedRange({ amountA: 0, amountB: 500 }, P, 1.1), { lower: P / 1.1, upper: P });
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

  it("④ marks a real hedge to every close and pays the taker fee on each change of size", () => {
    const book = new Book(0.0004, 1e9, { ...start, sol: 1, usdc: 100 });
    const before = book.value();
    book.setHedge(2);
    assert.ok(Math.abs(book.totals.hedgeFeeUsd - 2 * 100 * HEDGE_TAKER_FEE) < 1e-12);
    book.step({ t: 0, seconds: BAR_SEC, low: 90, high: 100, close: 90, volumeUsd: 0 }, 1.25);
    // The short gains 2 SOL x $10; the idle SOL loses $10.
    assert.ok(Math.abs(book.totals.hedgePnlUsd - 20) < 1e-9);
    assert.ok(Math.abs(book.value() - (before - 10 + 20 - 2 * 100 * HEDGE_TAKER_FEE)) < 1e-9);
    // $100 then $90 for a quarter hour: 2 SOL × $95 × 0.25 h.
    assert.ok(Math.abs(book.totals.hedgeNotionalHours - 2 * 95 * (BAR_SEC / 3600)) < 1e-9);
    book.setHedge(2);
    assert.equal(book.counts.hedges, 1);
    book.setHedge(0);
    assert.ok(Math.abs(book.totals.hedgeFeeUsd - (200 + 180) * HEDGE_TAKER_FEE) < 1e-12);
  });
});

describe("replay funding", () => {
  it("weights each sample by open interest and averages the samples, skipping a cut line", async () => {
    assert.equal(
      weightedFunding({
        at: "x",
        markets: {
          a: { openInterestUsd: 300, fundingHourly: 0.00002 },
          b: { openInterestUsd: 100, fundingHourly: -0.00002 },
          c: { openInterestUsd: 50, fundingHourly: null },
          d: { openInterestUsd: 50 } as never,
        },
      }),
      0.00001,
    );
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "funding-"));
    const file = join(dir, "samples.jsonl");
    const line = (at: string, f: number) =>
      JSON.stringify({ at, markets: { a: { openInterestUsd: 1, fundingHourly: f } } });
    await writeFile(file, `${line("t1", 0.00001)}\n{"at":"t2","mar\n${line("t3", 0.00003)}\n`);
    const f = await readFunding(file);
    assert.ok(Math.abs(f.fundingHourly - 0.00002) < 1e-15);
    assert.match(f.label, /mean of 2 sampled/);
  });
});

function here(clock: ReplayClock) {
  return { price: 100, at: clock.now() };
}

function demoTiers(lp: number): VaultState["tiers"] {
  const at = (tier: number) => ({ tier, cap: 3 }) as VaultState["tiers"]["lp"];
  return { lp: at(lp), rebalance: at(1), hedge: at(1), lst: at(1) };
}

describe("replay program", () => {
  it("reads the vault out of the pool after a close, and does not start the LP wait (DES-991)", async () => {
    const clock = new ReplayClock(1_800_000_000);
    const book = new Book(0.0004, 1e9, { price: 100, ratio: 1.25, sol: 5, usdc: 500 });
    book.open(95, 105);
    const program = new ReplayProgram(clock, book, TOP_TIER);
    const open = await program.read(REPLAY_VAULT);
    assert.equal(open.positionOpen, true);
    const lastLp = open.lastActionAt.lp;
    await program.send(await program.prepare(REPLAY_VAULT, { kind: "close_range" }, "agent", here(clock)));
    const out = await program.read(REPLAY_VAULT);
    assert.equal(out.positionOpen, false);
    assert.equal(out.holdings.lpSol, 0);
    assert.ok((out.moveBudgetUsd ?? 0) > 900, "the agent's close leaves its value as the move budget");
    assert.deepEqual(out.range, { lower: 95, upper: 105 });
    assert.equal(out.lastActionAt.lp, lastLp);
    // The agent comes back with its budget plus the top tier's half of idle: all of it here.
    await program.send(
      await program.prepare(
        REPLAY_VAULT,
        { kind: "move_range", lower: 96, upper: 104, swap: false },
        "agent",
        here(clock),
      ),
    );
    const back = await program.read(REPLAY_VAULT);
    assert.equal(back.positionOpen, true);
    assert.equal(back.moveBudgetUsd, 0);
    assert.ok(back.holdings.lpSol > 0);
    assert.equal(back.lastActionAt.lp, clock.now());
  });

  it("the owner's tier change clears the agent's move budget, and the owner's swap does not (DES-961)", async () => {
    const clock = new ReplayClock(1_800_000_000);
    const book = new Book(0.0004, 1e9, { price: 100, ratio: 1.25, sol: 5, usdc: 500 });
    book.open(95, 105);
    const program = new ReplayProgram(clock, book, TOP_TIER);
    await program.send(await program.prepare(REPLAY_VAULT, { kind: "close_range" }, "agent", here(clock)));
    assert.ok(book.moveBudgetUsd > 900);
    program.ownerSigns(REPLAY_VAULT, { kind: "swap", side: "sell_sol", amountUsd: 10 });
    assert.ok(((await program.read(REPLAY_VAULT)).moveBudgetUsd ?? 0) > 900, "a swap leaves it");
    program.ownerSigns(REPLAY_VAULT, { kind: "set_tier", job: "lp", tier: 2 });
    assert.equal((await program.read(REPLAY_VAULT)).moveBudgetUsd, 0);
  });

  it("④ starts every job at the top tier", async () => {
    const clock = new ReplayClock(1_800_000_000);
    const book = new Book(0.0004, 1e9, { price: 100, ratio: 1.25, sol: 1, usdc: 100 });
    const top = await new ReplayProgram(clock, book, TOP_TIER).read(REPLAY_VAULT);
    for (const job of ["lp", "rebalance", "hedge", "lst"] as const)
      assert.deepEqual(top.tiers[job], { tier: 3, cap: 3 });
    const demo = await new ReplayProgram(clock, book).read(REPLAY_VAULT);
    assert.equal(demo.tiers.lp.tier, 2);
  });
});

describe("LVR on finer candles", () => {
  it("matches the replay's own close LVR when measured on the replay's candles", async () => {
    const w = await world();
    const r = await runReplay(w, { days: 2, tiers: [{ id: "0.04", rate: 0.0004, label: "" }] });
    const fine: FineCandles = {
      version: 1,
      fetchedAt: w.snapshot.fetchedAt,
      barSec: w.snapshot.barSec,
      pool: w.snapshot.pool.address,
      candles: w.snapshot.candles,
      source: "the fixture",
    };
    const f = fineLvrOf("fixture", [r], fine, w.snapshot.candles);
    assert.equal(f.rows.length, 6);
    // The same candles: the same variance, no correction.
    assert.equal(f.noiseFactor, 1);
    for (const row of f.rows) {
      assert.ok(Math.abs(row.fine - row.close) < 1e-6, `${row.id}: ${row.fine} vs ${row.close}`);
      assert.equal(row.corrected, row.fine);
    }
  });

  it("measures a bounce as a negative lag-1 autocorrelation", () => {
    const c = (t: number, close: number) => ({ t, open: close, high: close, low: close, close, volumeUsd: 0 });
    const bounce = [100, 101, 100, 101, 100, 101].map((p, i) => c(i * 60, p));
    const v = realizedVariance(bounce, 0, 360);
    assert.equal(v.returns, 5);
    assert.ok(v.lag1 < -0.7, String(v.lag1));
    assert.ok(Math.abs(v.variance - 5 * Math.log(1.01) ** 2) < 1e-12);
  });

  it("uses the position in effect when each candle opened", () => {
    const path = [
      { t: 0, L: 0, lower: 0, upper: 0 },
      { t: 120, L: 1000, lower: 95, upper: 105 },
    ];
    const c = (t: number, close: number) => ({ t, open: close, high: close, low: close, close, volumeUsd: 0 });
    // Before t = 120 there is no position, so the first move costs nothing.
    const lvr = lvrOnCandles(path, [c(0, 100), c(60, 101), c(120, 102), c(180, 100)], 0, 240, 60);
    const V = (P: number) => positionValue(1000, P, 95, 105);
    const one = (P: number, Q: number) => positionAmounts(1000, P, 95, 105).amountA * (Q - P) - (V(Q) - V(P));
    assert.ok(lvr > 0);
    assert.ok(Math.abs(lvr - (one(101, 102) + one(102, 100))) < 1e-9);
  });
});

describe("replay snapshot", () => {
  it("drops the candle still forming when the data was read", () => {
    const c = (t: number) => ({ t, open: 1, high: 1, low: 1, close: 1, volumeUsd: 1 });
    assert.deepEqual(
      completeCandles([c(0), c(900), c(1800)], 900, 2_400_000).map((x) => x.t),
      [0, 900],
    );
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
  it("runs the seven strategies at both fee tiers, the same on every run", async () => {
    const w = await world();
    const a = await runReplay(w, { days: 2 });
    const b = await runReplay(await world(), { days: 2 });
    assert.deepEqual(a, b);
    assert.equal(a.tiers.length, 2);
    const hours = a.hours.length;
    for (const tier of a.tiers) {
      const [hold, fixed, council, signed, shift, max, maxShift] = tier.strategies;
      assert.deepEqual(
        tier.strategies.map((s) => s.id),
        ["hold", "fixed", "council", "signed", "shift", "max", "maxShift"],
      );
      assert.ok(hold && fixed && council && signed && shift && max && maxShift);
      assert.equal(max.council?.meetings, hours - 1);
      assert.equal(maxShift.council?.meetings, hours - 1);
      // Only ④ counts a real hedge.
      for (const s of [hold, fixed, council, signed, shift]) assert.equal(s.hedgeUsd, 0);
      // Hold is the start mix at the end price.
      const sol = (START_USD * START_SOL_SHARE) / a.startPrice;
      assert.ok(Math.abs(hold.finalUsd - (sol * a.endPrice + START_USD * (1 - START_SOL_SHARE))) < 1e-9);
      // The fixed LP never acts; the council met every hour.
      assert.equal(fixed.counts.moves + fixed.counts.swaps, 0);
      assert.equal(council.council?.meetings, hours - 1);
      assert.equal(signed.council?.meetings, hours - 1);
      assert.equal(shift.council?.meetings, hours - 1);
      // ③c's moves swap nothing, so its LP job never needs the owner.
      assert.equal(shift.council?.requests.lp, 0);
      for (const s of tier.strategies) {
        assert.equal(s.series.length, hours);
        // vs hold splits into fees, LVR, costs, staking, the real hedge and SOL exposure.
        const t = s.totals;
        assert.ok(
          Math.abs(s.vsHoldUsd - (t.feesUsd - t.lvrUsd - s.costsUsd + t.stakingYieldUsd + s.hedgeUsd + s.exposureUsd)) <
            1e-6,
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
      signed.signed + signed.ownerFailed,
      Object.values(signed.requests).reduce((x, y) => x + y, 0),
    );
  });

  it("runs back-to-back windows that each start afresh", async () => {
    const w = await world();
    const r = await runWindows(w, { windowDays: 0.75 });
    assert.equal(r.windows.length, 2);
    const [a, b] = r.windows;
    assert.ok(a && b);
    assert.equal(a.to, b.from);
    assert.equal(b.hours.length, 19);
    // Each window is the same as a replay started at its own hour.
    assert.deepEqual(b, await runReplay(await world(), { startSec: Date.parse(b.from) / 1000, days: 0.75 }));
  });

  it("writes the headline tier in the body and the upper bound only in the appendix, and one chart", async () => {
    const r = await runReplay(await world(), { days: 2 });
    const windows = await runWindows(await world(), { windowDays: 0.75 });
    const md = markdownReport(r, windows);
    const appendix = md.indexOf("## Appendix: fee tier 0.20% — income upper bound (mainnet volume counted at 0.20%)");
    assert.ok(appendix > 0);
    assert.ok(md.indexOf("Fee tier 0.04%") < appendix);
    assert.ok(md.indexOf("0.20%") >= appendix);
    assert.ok(md.indexOf("2 back-to-back 0.75-day windows") < appendix);
    assert.match(md, /Each council variant against ② the fixed-range LP/);
    assert.match(md, /③a and ③b move the range without a swap/);
    assert.match(md, /③c is DES-985's earlier test variant/);
    // Every table row has as many cells as its header.
    for (const table of md.split("\n\n").filter((b) => b.startsWith("|"))) {
      const [head, ...rest] = table.split("\n").filter((l) => l.startsWith("|"));
      const cells = (l: string) => l.split("|").length;
      for (const l of rest) assert.equal(cells(l), cells(head ?? ""), l);
    }
    assert.match(md, /With the conservative LVR, ③c (beats|trails) hold by/);
    assert.match(md, /active liquidity is held at one value/);
    assert.match(md, /No outside signals/);
    assert.match(md, /③'s hedge is paper and not in the value/);
    assert.match(md, /## ④ The top tier: does it gain\?/);
    assert.match(md, /The replay's Lumen is not Claude/);
    assert.match(md, /Total vs \$1,000/);
    // ④a by source, with a funding sensitivity line; its rows add up as the identity says.
    const withFunding = markdownReport(r, windows, null, [], [{ fundingHourly: 0.00001, label: "a test rate" }]);
    assert.match(withFunding, /## ④a by source/);
    assert.match(withFunding, /- At 0\.00100% an hour \(a test rate\): ④a /);
    assert.match(withFunding, /The largest moves ④a's 2 windows by \$/);
    // Without finer candles the table says it is the close LVR.
    assert.match(withFunding, /\| LVR \(close\) \|/);
    assert.match(markdownReport(r, windows), /## ④a by source/);
    for (const table of withFunding.split("\n\n").filter((b) => b.startsWith("|"))) {
      const [head, ...rest] = table.split("\n").filter((l) => l.startsWith("|"));
      for (const l of rest) assert.equal(l.split("|").length, (head ?? "").split("|").length, l);
    }
    const svg = chartSvg(r);
    assert.match(svg, /^<svg /);
    // The price and one line per strategy but hold.
    assert.equal((svg.match(/<path /g) ?? []).length, 7);
  });
});

describe("councilVsFixed", () => {
  it("averages buys and sells apart, and says when there were no swaps", async () => {
    const r = await runReplay(await world(), { days: 2, tiers: [{ id: "0.04", rate: 0.0004, label: "" }] });
    const [, fixed, council] = r.tiers[0]?.strategies ?? [];
    assert.ok(fixed && council);
    const swap = (idleSolChange: number, price: number) => ({
      at: r.from,
      by: "agent" as const,
      action: {
        kind: "swap" as const,
        side: idleSolChange > 0 ? ("buy_sol" as const) : ("sell_sol" as const),
        amountUsd: 1,
      },
      price,
      idleSolChange,
    });
    const mixed = councilVsFixed({ ...council, actions: [swap(1, 100), swap(-0.5, 80)] }, fixed, 90);
    assert.match(mixed, /bought 1\.000 SOL at \$100\.00 on average and sold 0\.500 SOL at \$80\.00 on average/);
    assert.match(mixed, /which is −\$15\.00/);
    assert.match(councilVsFixed({ ...council, actions: [] }, fixed, 90), /It made no rebalance swaps\./);
  });
});

describe("niceTicks", () => {
  it("covers the range with round steps", () => {
    assert.deepEqual(niceTicks(-164, 105, 8), [-200, -150, -100, -50, 0, 50, 100, 150]);
    assert.deepEqual(niceTicks(0, 1, 5), [0, 0.2, 0.4, 0.6, 0.8, 1]);
  });
});

describe("candle gaps (DES-991)", () => {
  const c = (t: number) => ({ t, open: 1, high: 1, low: 1, close: 1, volumeUsd: 1 });

  it("counts the slots with no candle between the first and the last, and the longest run", () => {
    // 15-minute slots 0..9; 3 and 4 missing (one run of two), 7 missing.
    const candles = [0, 1, 2, 5, 6, 8, 9].map((i) => c(i * 900));
    const g = candleGaps(candles, 900);
    assert.equal(g.slots, 10);
    assert.equal(g.present, 7);
    assert.equal(g.missing, 3);
    assert.equal(g.missingShare, 0.3);
    assert.deepEqual(g.longestGap, { candles: 2, from: new Date(3 * 900 * 1000).toISOString() });
  });

  it("with the window given, quiet edges before the first candle and after the last count too", () => {
    const candles = [2, 3, 4].map((i) => c(i * 900));
    const g = candleGaps(candles, 900, { fromSec: 0, toSec: 9 * 900 });
    assert.equal(g.slots, 10);
    assert.equal(g.missing, 7);
    assert.deepEqual(g.longestGap, { candles: 5, from: new Date(5 * 900 * 1000).toISOString() });
  });

  it("a full run has no gap, and no candles none either", () => {
    assert.deepEqual(
      candleGaps(
        [0, 1, 2].map((i) => c(i * 3600)),
        3600,
      ).missing,
      0,
    );
    assert.equal(candleGaps([], 900).slots, 0);
  });
});

describe("a replay on another pool (DES-991)", () => {
  // The SOL fixture's path scaled to JUP's price (about $0.20) and moved onto the JUP/USDC pool's address.
  async function jupSnapshot(solPriceUsd: number | null = 62): Promise<ReplaySnapshot> {
    const s = await readSnapshot(FIXTURE);
    const k = 1 / 700;
    return {
      ...s,
      pool: { ...s.pool, address: ORCA_JUP_USDC.address },
      candles: s.candles.map((c) => ({ ...c, open: c.open * k, high: c.high * k, low: c.low * k, close: c.close * k })),
      ...(solPriceUsd === null ? {} : { solPriceUsd }),
    };
  }

  it("scores with the pool's coin, its decimals, and SOL's fixed price for the network fees", async () => {
    const w = new ReplayWorld(await jupSnapshot(), { lookbackDays: 2 });
    assert.equal(w.pool, ORCA_JUP_USDC);
    assert.equal(w.baseIsSol, false);
    const t = Math.ceil(w.firstMeetingSec / 3600) * 3600;
    const ctx = w.contextAt(t, { id: "0.04", rate: 0.0004, label: "" });
    assert.equal(ctx.pool, ORCA_JUP_USDC);
    assert.equal(ctx.reference.data.coinId, ORCA_JUP_USDC.base.coinId);
    assert.deepEqual(ctx.params.decimals, { decimalsA: 6, decimalsB: 6 });
    assert.equal(ctx.params.pair, "JUP/USDC");
    assert.ok((ctx.market.reference ?? 1) < 1, "the reference is JUP's price");
    assert.equal(ctx.solPriceUsd, 62);
    assert.ok(Math.abs(ctx.params.networkCostUsd - MOVE_NETWORK_FEE_SOL * 62) < 1e-12);
  });

  it("refuses a JUP snapshot without SOL's price, and a pool it does not know", async () => {
    await assert.rejects(async () => new ReplayWorld(await jupSnapshot(null)), /no SOL price/);
    const s = await readSnapshot(FIXTURE);
    assert.throws(() => new ReplayWorld({ ...s, pool: { ...s.pool, address: "x" } }), /not a pool the replay knows/);
  });

  it("the replay vault on JUP/USDC carries the pair, JUP's mints and no JitoSOL, so the council cannot stake", async () => {
    const book = new Book(0.0004, 1e5, { price: 0.2, ratio: 1, sol: 2500, usdc: 500, solPriceUsd: 62 });
    book.open(0.19, 0.21);
    const vault = await new ReplayProgram(new ReplayClock(0), book, TOP_TIER, ORCA_JUP_USDC).read(REPLAY_VAULT);
    assert.equal(vault.pair?.id, "jup-usdc");
    assert.equal(vault.pair?.coinId, ORCA_JUP_USDC.base.coinId);
    assert.deepEqual(vault.decimals, { base: 6, quote: 6 });
    assert.equal(vault.mints.sol, ORCA_JUP_USDC.base.mint);
    assert.equal(vault.mints.jitoSol, null);
    assert.equal(canStake(pairOf(vault)), false);
    const sol = await new ReplayProgram(new ReplayClock(0), book).read(REPLAY_VAULT);
    assert.equal(sol.pair, undefined);
    assert.equal(canStake(pairOf(sol)), true);
  });

  it("reading a saved JUP snapshot without SOL's price names the problem before any replay runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "replay-"));
    const path = join(dir, "snapshot.json");
    await writeSnapshot(path, await jupSnapshot(null));
    await assert.rejects(readSnapshot(path), /without SOL's price for the network fees; fetch it again/);
    await writeSnapshot(path, await jupSnapshot(62));
    assert.equal((await readSnapshot(path)).solPriceUsd, 62);
  });

  it("funding is tied to its coin: a sampler file by its name, a saved one without a coin is SOL's", async () => {
    assert.deepEqual(samplerFileCoin("/x/derivatives-samples.jsonl"), { coinId: "solana", symbol: "SOL" });
    assert.deepEqual(samplerFileCoin("/x/derivatives-samples-jupiter-exchange-solana.jsonl"), {
      coinId: "jupiter-exchange-solana",
      symbol: "JUP",
    });
    assert.equal(fundingCoin({ fundingHourly: 0, label: "" }), "solana");
    const dir = await mkdtemp(join(tmpdir(), "funding-"));
    const path = join(dir, "derivatives-samples-jupiter-exchange-solana.jsonl");
    const market = { openInterestUsd: 1, fundingHourly: 0.00001 };
    await writeFile(
      path,
      `${JSON.stringify({ at: "2026-12-09T00:00:00Z", markets: { "hyperliquid:JUP-USD": market } })}\n`,
    );
    const f = await readFunding(path);
    assert.equal(fundingCoin(f), "jupiter-exchange-solana");
    assert.match(f.label, /sampled JUP perp funding/);
    // A SOL sampler file renamed to JUP's is refused by its markets, and the other way round.
    await writeFile(
      path,
      `${JSON.stringify({ at: "2026-12-09T00:00:00Z", markets: { "hyperliquid:SOL-USD": market } })}\n`,
    );
    await assert.rejects(readFunding(path), /the file name says JUP, its markets are SOL's/);
    const solPath = join(dir, "derivatives-samples.jsonl");
    await writeFile(
      solPath,
      `${JSON.stringify({ at: "2026-12-09T00:00:00Z", markets: { "lighter:JUP_USDC": market } })}\n`,
    );
    await assert.rejects(readFunding(solPath), /the file name says SOL, its markets are JUP's/);
  });

  it("the book pays a move's network fee at SOL's price, not the base token's", () => {
    const book = new Book(0.0004, 1e5, { price: 0.2, ratio: 1, sol: 2500, usdc: 500, solPriceUsd: 62 });
    book.open(0.19, 0.21);
    book.apply({ kind: "move_range", lower: 0.17, upper: 0.19 });
    assert.ok(Math.abs(book.totals.networkUsd - MOVE_NETWORK_FEE_SOL * 62) < 1e-12);
  });

  it("a JUP replay runs the council without staking and reports JUP, its price to four places, at its pool's rate", async () => {
    const w = new ReplayWorld(await jupSnapshot(), { lookbackDays: 2 });
    const r = await runReplay(w, { days: 1 });
    assert.equal(r.pool.base, "JUP");
    assert.equal(r.pool.stakeable, false);
    for (const t of r.tiers)
      for (const s of t.strategies) {
        assert.equal(s.counts.stakes, 0, s.id);
        assert.equal(s.totals.stakingYieldUsd, 0, s.id);
        assert.equal(s.council?.agent.lst ?? 0, 0, s.id);
      }
    const md = markdownReport(r);
    assert.match(md, /^# Mainnet replay: Orca JUP\/USDC/);
    assert.match(md, /JUP 0\.\d{4} → 0\.\d{4}/);
    assert.match(md, /Fee tier 0\.04%: the mainnet pool's own rate/);
    assert.doesNotMatch(md.split("Notes:")[0] ?? "", /\bSOL\b(?!\/)/);
    assert.match(md, /JUP has no liquid staking token/);
    assert.match(chartSvg(r), /Orca JUP\/USDC/);
  });

  it("the report names the base token where it said SOL, keeps JitoSOL/SOL and quotes of the SOL/USDC pool", () => {
    assert.equal(
      relabel("50% SOL · JitoSOL yield · JitoSOL/SOL chart · SOL exposure", "JUP"),
      "50% JUP · JitoSOL yield · JitoSOL/SOL chart · JUP exposure",
    );
    assert.equal(relabel("50% SOL", "SOL"), "50% SOL");
    assert.equal(relabel("SOL on SOL/USDC's days", "JUP"), "JUP on SOL/USDC's days");
  });
});
