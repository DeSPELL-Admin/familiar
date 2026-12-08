import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { positionAmounts, type ScoringContext } from "@familiar/sol-data";
import { demoVault } from "./fake.ts";
import { positionOf, ScoringContexts } from "./scoring.ts";

describe("scoring tools over sol/data", () => {
  it("splits the vault's USDC into the LP's (what its SOL implies) and idle", () => {
    const vault = { ...demoVault(), holdings: { ...demoVault().holdings, usdc: 600 } };
    const per = positionAmounts(1, vault.price, vault.range.lower, vault.range.upper);
    const lpUsdc = (vault.holdings.lpSol / per.amountA) * per.amountB;
    const p = positionOf(vault);
    assert.equal(p.lp.amountA, vault.holdings.lpSol);
    assert.ok(Math.abs(p.lp.amountB - lpUsdc) < 1e-9);
    assert.ok(Math.abs(p.lp.amountB + p.idle.amountB - vault.holdings.usdc) < 1e-9);
    assert.equal(p.idle.amountA, vault.holdings.idleSol);
    assert.equal(p.targetSolShare, vault.targetSolShare);
    assert.ok(p.idle.amountB > 100);
    // Less USDC than the LP's SOL implies: all of it is the LP's.
    assert.equal(positionOf(demoVault()).lp.amountB, demoVault().holdings.usdc);
  });

  it("a new vault with no range yet has no LP: all its tokens are idle", () => {
    const vault = demoVault();
    const p = positionOf({
      ...vault,
      range: { lower: 0, upper: 0 },
      holdings: { ...vault.holdings, lpSol: 0, idleSol: 4, usdc: 600 },
    });
    assert.deepEqual(p.lp, { amountA: 0, amountB: 0 });
    assert.deepEqual(p.idle, { amountA: 4, amountB: 600 });
  });

  it("above the range the LP is all USDC; below it the LP has none", () => {
    const vault = demoVault();
    const above = positionOf({ ...vault, price: vault.range.upper + 1, holdings: { ...vault.holdings, lpSol: 0 } });
    assert.equal(above.lp.amountB, vault.holdings.usdc);
    assert.equal(above.idle.amountB, 0);
    const below = positionOf({ ...vault, price: vault.range.lower - 1 });
    assert.equal(below.lp.amountB, 0);
    assert.equal(below.idle.amountB, vault.holdings.usdc);
  });

  it("loads the context once for calls that overlap, again after its time to live, and again after a failure", async () => {
    let now = 0;
    let loads = 0;
    let fail = false;
    const ctx = {} as ScoringContext;
    const contexts = new ScoringContexts(
      async () => {
        loads++;
        if (fail) throw new Error("CoinGecko down");
        return ctx;
      },
      { now: () => now, ttlMs: 1000 },
    );
    const [a, b] = await Promise.all([contexts.get(), contexts.get()]);
    assert.equal(a, ctx);
    assert.equal(b, ctx);
    assert.equal(loads, 1);
    now = 999;
    await contexts.get();
    assert.equal(loads, 1);
    now = 1000;
    fail = true;
    await assert.rejects(contexts.get(), /CoinGecko down/);
    fail = false;
    assert.equal(await contexts.get(), ctx);
    assert.equal(loads, 3);
  });
});
