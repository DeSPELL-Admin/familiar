import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkLimits, defaultReadyAt } from "./jobs.ts";
import { ladderStep } from "./ladder.ts";
import type { JobTier, ScoredResult } from "./types.ts";

const tier = (t: 0 | 1 | 2 | 3, cap: 0 | 1 | 2 | 3 = 3): JobTier => ({
  job: "lp",
  tier: t,
  cap,
  setBy: "results",
  changedAt: "",
});
const r = (v: number, i = 0): ScoredResult => ({
  vault: "v",
  meeting: `m${i}`,
  job: "lp",
  vsBaseline: v,
  source: "devnet",
  at: "",
});

describe("ladder", () => {
  it("rises on 4 of the last 5", () => {
    const window = [0.001, 0.002, -0.001, 0.003, 0.001].map(r);
    const step = ladderStep(tier(1), window[4] as ScoredResult, window);
    assert.equal(step.kind, "up");
    assert.ok(step.kind === "up" && step.to === 2);
  });
  it("stays on 3 of 5 and with fewer than 5", () => {
    const three = [0.001, -0.002, -0.001, 0.003, 0.001].map(r);
    assert.equal(ladderStep(tier(1), three[4] as ScoredResult, three).kind, "stay");
    const four = [0.001, 0.002, 0.003, 0.001].map(r);
    assert.equal(ladderStep(tier(1), four[3] as ScoredResult, four).kind, "stay");
  });
  it("drops at once on a loss over 1%, and not at exactly 1%", () => {
    assert.equal(ladderStep(tier(2), r(-0.0101), [r(-0.0101)]).kind, "down");
    assert.equal(ladderStep(tier(2), r(-0.01), [r(-0.01)]).kind, "stay");
    assert.equal(ladderStep(tier(0), r(-0.05), [r(-0.05)]).kind, "stay");
  });
  it("stops at the cap", () => {
    const window = [0.001, 0.001, 0.001, 0.001, 0.001].map(r);
    assert.equal(ladderStep(tier(2, 2), window[4] as ScoredResult, window).kind, "stay");
  });
});

describe("tier limits", () => {
  const base = { paused: false, base: 1000, readyAt: null, now: "2026-12-08T13:00:00.000Z" };
  it("uses each job's own table", () => {
    assert.equal(checkLimits({ ...base, job: "lp", tier: 2, size: 250 }).ok, true);
    assert.equal(checkLimits({ ...base, job: "lp", tier: 2, size: 251 }).ok, false);
    assert.equal(checkLimits({ ...base, job: "lst", tier: 2, size: 100 }).ok, true);
    assert.equal(checkLimits({ ...base, job: "lst", tier: 2, size: 101 }).ok, false);
    assert.equal(checkLimits({ ...base, job: "hedge", tier: 1, base: 3.52, size: 0.88 }).ok, true);
    assert.equal(checkLimits({ ...base, job: "hedge", tier: 1, base: 3.52, size: 0.89 }).ok, false);
  });
  it("lets risk-reducing actions through at any tier, but not while paused", () => {
    assert.equal(checkLimits({ ...base, job: "lst", tier: 0, size: 500, reducesOnly: true }).ok, true);
    assert.equal(checkLimits({ ...base, job: "lst", tier: 0, size: 500, reducesOnly: true, paused: true }).ok, false);
  });
  it("LP cooldown follows the tier", () => {
    const last = "2026-12-08T12:50:00.000Z";
    const at = { ...base, job: "lp" as const, size: 10 };
    const t1 = checkLimits({ ...at, tier: 1, readyAt: defaultReadyAt("lp", 1, last) });
    assert.ok(!t1.ok && t1.error === "CooldownActive" && t1.waitUntil === "2026-12-08T13:20:00.000Z");
    assert.equal(checkLimits({ ...at, tier: 3, readyAt: defaultReadyAt("lp", 3, last) }).ok, true);
  });
  it("the wait is the vault's readyAt, so a wait the owner changed on-chain counts", () => {
    const at = { ...base, job: "lp" as const, size: 10, tier: 3 as const };
    const longer = checkLimits({ ...at, readyAt: "2026-12-08T14:00:00.000Z" });
    assert.ok(!longer.ok && longer.error === "CooldownActive" && longer.waitUntil === "2026-12-08T14:00:00.000Z");
  });
});
