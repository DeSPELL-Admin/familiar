import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, LIST_MIN_GAP_MS } from "./app.ts";
import { ERROR_NAMES_MATCH, enrolledVaults, FeeTotals } from "./chain.ts";
import { DEMO_VAULT, demoModel, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import type { VaultProgram } from "./ports.ts";

describe("vault program on chain", () => {
  it("the agent's error names are the program's", () => {
    assert.equal(ERROR_NAMES_MATCH, true);
  });

  it("adds up fees across moves: a new range means the last fees were collected, a price dip does not", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    const fake = new FakeProgram(clock, [demoVault()]);
    const vault = fake.vaults.get(DEMO_VAULT);
    assert.ok(vault);
    const program = new FeeTotals(fake);
    vault.feesUsd = 2;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 2);
    vault.feesUsd = 3.5;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 3.5);
    // SOL dips: the same fees are worth less. Nothing was collected.
    vault.feesUsd = 3.4;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 3.4);
    // A move closed the position (3.4 collected) and opened a new range at 0.
    vault.range = { lower: vault.range.lower * 1.03, upper: vault.range.upper * 1.03 };
    vault.feesUsd = 0;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 3.4);
    vault.feesUsd = 1.25;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 4.65);
    vault.feesUsd = 1.2;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 4.6);
  });

  it("a close collects the position's fees too, though it keeps the last range (DES-991)", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    const fake = new FakeProgram(clock, [demoVault()]);
    const vault = fake.vaults.get(DEMO_VAULT);
    assert.ok(vault);
    const program = new FeeTotals(fake);
    vault.feesUsd = 12;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 12);
    // close_range: the same range, the position gone, its 12 collected into idle.
    vault.positionOpen = false;
    vault.feesUsd = 0;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 12);
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 12, "staying out collects nothing more");
    // Back in on a new range: nothing left to collect from the closed one.
    vault.positionOpen = true;
    vault.range = { lower: vault.range.lower * 1.03, upper: vault.range.upper * 1.03 };
    vault.feesUsd = 0.5;
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 12.5);
  });

  it("an older state (a view's last good read) is no move back: the fee total stays", async () => {
    const clock = fixedClock("2026-12-08T13:00:00.000Z");
    const fake = new FakeProgram(clock, [demoVault()]);
    const base = await fake.read(DEMO_VAULT);
    const states = [
      { ...base, range: { lower: 100, upper: 120 }, feesUsd: 2, readAt: "2026-12-08T13:00:00.000Z" },
      { ...base, range: { lower: 103, upper: 124 }, feesUsd: 0.5, readAt: "2026-12-08T13:05:00.000Z" },
      // The old range again, from an older read.
      { ...base, range: { lower: 100, upper: 120 }, feesUsd: 2, readAt: "2026-12-08T13:00:00.000Z" },
      { ...base, range: { lower: 103, upper: 124 }, feesUsd: 0.75, readAt: "2026-12-08T13:10:00.000Z" },
    ];
    const inner: VaultProgram = {
      read: async () => {
        const next = states.shift();
        assert.ok(next);
        return next;
      },
      list: () => fake.list(),
      prepare: (...a) => fake.prepare(...a),
      simulate: (t) => fake.simulate(t),
      send: (t) => fake.send(t),
      confirmOwnerTx: (...a) => fake.confirmOwnerTx(...a),
      blockTime: (sig) => fake.blockTime(sig),
    };
    const program = new FeeTotals(inner);
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 2);
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 2.5);
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 2.5);
    assert.equal((await program.read(DEMO_VAULT)).feesUsd, 2.75);
  });

  it("runs only the listed vaults on our pool, at most the limit, first come, reading each vault's pool once", async () => {
    const pools: Record<string, string> = { a: "ours", b: "other", c: "ours", d: "ours" };
    let reads = 0;
    let failC = true;
    let listed = ["a", "b", "c", "d"];
    const skipped: string[] = [];
    const list = enrolledVaults({
      list: async () => listed,
      poolOf: async (vault) => {
        reads += 1;
        if (vault === "c" && failC) throw new Error("429");
        return pools[vault] ?? "";
      },
      pools: new Set(["ours"]),
      max: 2,
      onSkip: (vault, why) => skipped.push(`${vault}: ${why}`),
    });
    // c's read fails: left out this time, so d takes the second place.
    assert.deepEqual(await list(), ["a", "d"]);
    assert.deepEqual(skipped, ["b: not on our pools"]);
    assert.equal(reads, 4);
    failC = false;
    // d keeps its place: c waits over the limit instead of pushing d out, and is not read while there is no place.
    assert.deepEqual(await list(), ["a", "d"]);
    assert.equal(reads, 4);
    assert.equal(skipped.at(-1), "c: over the 2-vault limit");
    // a is closed (no longer listed): c takes the free place.
    listed = ["b", "c", "d"];
    assert.deepEqual(await list(), ["d", "c"]);
    assert.equal(reads, 5);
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
