import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, LIST_MIN_GAP_MS } from "./app.ts";
import { ERROR_NAMES_MATCH, FeeTotals } from "./chain.ts";
import { DEMO_VAULT, demoModel, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";

describe("vault program on chain", () => {
  it("the agent's error names are the program's", () => {
    assert.equal(ERROR_NAMES_MATCH, true);
  });

  it("adds up fees across moves: a fall in uncollected fees means they were collected", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    const fake = new FakeProgram(clock, [demoVault()]);
    const vault = fake.vaults.get(DEMO_VAULT);
    assert.ok(vault);
    const program = new FeeTotals(fake);
    vault.feesUsd = 2;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 2);
    vault.feesUsd = 3.5;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 3.5);
    // A move closed the position: 3.5 collected, a new position starts at 0.
    vault.feesUsd = 0;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 3.5);
    vault.feesUsd = 1.25;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 4.75);
    // Rounding is not a collection.
    vault.feesUsd = 1.248;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 4.748);
  });

  it("finds a vault created after start, without reading the list on every unknown address", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    const data = new FakeData(clock);
    let chain: string[] = [];
    let lists = 0;
    const agent = new Agent({
      data,
      stakePool: data,
      program: new FakeProgram(clock, [demoVault()]),
      model: demoModel(),
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [],
      listVaults: async () => {
        lists += 1;
        return chain;
      },
    });
    assert.equal(await agent.knows(DEMO_VAULT), false);
    assert.equal(lists, 1);
    chain = [DEMO_VAULT];
    // Inside the gap the list is not read again.
    assert.equal(await agent.knows(DEMO_VAULT), false);
    assert.equal(lists, 1);
    clock.advance(LIST_MIN_GAP_MS / 60_000);
    assert.equal(await agent.knows(DEMO_VAULT), true);
    assert.equal(lists, 2);
    // A known vault needs no read.
    assert.equal(await agent.knows(DEMO_VAULT), true);
    assert.equal(lists, 2);
    // A failed read keeps the last list.
    clock.advance(1);
    const failing = new Agent({
      data,
      stakePool: data,
      program: new FakeProgram(clock, [demoVault()]),
      model: demoModel(),
      memoWriter: null,
      cluster: "devnet",
      clock,
      vaults: [DEMO_VAULT],
      listVaults: async () => {
        throw new Error("429");
      },
    });
    await assert.rejects(failing.refreshVaults({ force: true }), /429/);
    assert.deepEqual(failing.vaults, [DEMO_VAULT]);
  });
});
