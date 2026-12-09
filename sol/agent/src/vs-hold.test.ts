import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent } from "./app.ts";
import { demoModel, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import type { VaultState } from "./ports.ts";

const VAULT = "FJMUJt1gBkhyqz53MrP57TGAu7xzFKXtkjzHts39vLuQ";

/** A chain vault as the adapter reads it: the chain keeps no goal, so vsHold comes back a fixed 0. */
function chainVault(over: Partial<VaultState> = {}): VaultState {
  return { ...demoVault(), address: VAULT, provider: "solana", goal: { maxBehindHold: -0.03, vsHold: 0 }, ...over };
}

function agentOver(vault: VaultState, clock = fixedClock("2026-12-09T03:00:00.000Z")) {
  const demo = new FakeData(clock);
  return new Agent({
    data: demo,
    stakePool: demo,
    program: new FakeProgram(clock, [vault]),
    model: demoModel(),
    memoWriter: null,
    cluster: "devnet",
    clock,
    vaults: [VAULT],
  });
}

describe("vs. just holding", () => {
  it("is the Track record's figure on the vault page, not the adapter's fixed 0", async () => {
    const start = chainVault();
    // The vault as read now: SOL down 4% since the first meeting, the vault down a little more than holding would be.
    const agent = agentOver({ ...start, price: start.price * 0.96, valueUsd: start.valueUsd * 0.975 });
    const mid = {
      ...start,
      price: start.price * 0.98,
      valueUsd: start.valueUsd * 0.99,
      readAt: "2026-12-09T02:00:00.000Z",
    };
    for (const state of [{ ...start, readAt: "2026-12-09T01:00:00.000Z" }, mid]) {
      const record = await agent.council.meet(VAULT, { reason: "owner", detail: "test" });
      const stored = agent.store.meeting(record.id);
      if (stored) stored.state = state;
    }
    const view = await agent.vaultView(VAULT);
    const series = (await agent.record(VAULT)).ledger?.series?.data;
    assert.ok(series);
    // The web's Track record tile: vault change − start SOL share × price change, at the series' end.
    const p0 = series.price[0] as number;
    const v0 = series.vaultUsd[0] as number;
    const gap =
      (series.vaultUsd.at(-1) as number) / v0 - 1 - series.startSolShare * ((series.price.at(-1) as number) / p0 - 1);
    assert.notEqual(view.goal.vsHold, 0);
    assert.ok(Math.abs((view.goal.vsHold ?? Number.NaN) - gap) < 1e-12, `${view.goal.vsHold} vs ${gap}`);
    assert.equal(view.goal.maxBehindHold, -0.03);
  });

  it("is null, not the adapter's figure, until there are two points to compare", async () => {
    const agent = agentOver(chainVault({ goal: { maxBehindHold: -0.03, vsHold: 0.004 } }));
    const view = await agent.vaultView(VAULT);
    assert.equal(view.goal.vsHold, null);
    assert.equal(view.goal.maxBehindHold, -0.03);
  });
});
