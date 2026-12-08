import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkMove, fitMove, LP_LIMITS, lpLimits, shrinkToFit, token0Share } from "./limits.ts";
import { JUP_REQUEST, JUP_VAULT, SOL_VAULT } from "./vault-demo.ts";

const near = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} ≉ ${b}`);

describe("token0Share", () => {
  it("is all token0 below the range and none above it", () => {
    assert.equal(token0Share(90, { lo: 100, hi: 110 }), 1);
    assert.equal(token0Share(120, { lo: 100, hi: 110 }), 0);
  });
});

describe("checkMove", () => {
  it("lets Council #14's SOL/USDC move through alone at LP Tier 2 (SPEC: $155 of $255, same width)", () => {
    const c = checkMove(
      SOL_VAULT.price,
      SOL_VAULT.valueUsd,
      { lo: 136.2, hi: 149.1 },
      { lo: 138.1, hi: 151.2 },
      lpLimits(2),
    );
    near(c.size, 155, 1);
    near(c.sizeMax, 255.45, 0.01);
    assert.ok(c.shift < 2);
    assert.equal(c.alone, true);
    assert.deepEqual(c.errors, []);
  });

  it("names both program errors for the JUP/USDC request at Tier 1 (bigger swap and narrower)", () => {
    const choice = JUP_REQUEST.choice;
    assert.equal(choice.kind, "move_range");
    if (choice.kind !== "move_range") return;
    const old = { lo: JUP_VAULT.range.lower, hi: JUP_VAULT.range.upper };
    const c = checkMove(JUP_VAULT.price, JUP_VAULT.valueUsd, old, { lo: choice.lower, hi: choice.upper }, lpLimits(1));
    near(c.size, JUP_REQUEST.sizeUsd, 2);
    near(c.sizeMax, 124, 0.01);
    assert.equal(c.narrower, true);
    assert.equal(c.alone, false);
    assert.deepEqual(c.errors, ["OverTierLimit", "WidthNeedsOwner"]);
  });

  it("sends nothing alone at Tier 0", () => {
    const c = checkMove(100, 1000, { lo: 90, hi: 110 }, { lo: 91, hi: 111 }, lpLimits(0));
    assert.equal(c.moved, true);
    assert.deepEqual(c.errors, ["OverTierLimit"]);
  });

  it("treats an unchanged range as no move", () => {
    const r = { lo: 90, hi: 110 };
    const c = checkMove(100, 1000, r, r, lpLimits(1));
    assert.equal(c.moved, false);
    assert.equal(c.alone, true);
  });
});

describe("fitMove and shrinkToFit", () => {
  it("shrinks the JUP request to the same width inside Tier 1, so it goes through alone", () => {
    const choice = JUP_REQUEST.choice;
    if (choice.kind !== "move_range") throw new Error("expected a range move");
    const old = { lo: JUP_VAULT.range.lower, hi: JUP_VAULT.range.upper };
    const r = shrinkToFit(
      JUP_VAULT.price,
      JUP_VAULT.valueUsd,
      old,
      { lo: choice.lower, hi: choice.upper },
      lpLimits(1),
      4,
    );
    const c = checkMove(JUP_VAULT.price, JUP_VAULT.valueUsd, old, r, lpLimits(1));
    assert.equal(c.alone, true);
    assert.equal(c.moved, true);
    assert.ok(r.lo > old.lo, "moves toward the proposal");
  });

  it("goes no further than the target and keeps the old range when nothing fits", () => {
    const old = { lo: 90, hi: 110 };
    const small = { lo: 90.5, hi: 110.5 };
    assert.deepEqual(fitMove(100, 1000, old, small, lpLimits(3), 2), small);
    assert.deepEqual(fitMove(100, 1000, old, { lo: 120, hi: 140 }, lpLimits(0), 2), old);
  });

  it("knows four LP tiers and allows nothing for an unknown one", () => {
    assert.equal(LP_LIMITS.length, 4);
    assert.deepEqual(lpLimits(9), { maxShare: 0, maxShift: 0 });
  });
});
