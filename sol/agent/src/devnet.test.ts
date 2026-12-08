import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEVNET_TEST_JITOSOL_MINT, ORCA_SOL_USDC, type RpcFetch } from "@familiar/sol-data";
import { devnetMints, poolPriceReader, valueAt, vaultAtPrice } from "./devnet.ts";
import { DEMO_VAULT, demoVault, FakeProgram, fixedClock } from "./fake.ts";

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../data/src/fixtures");

describe("devnet pieces (read only)", () => {
  it("moves the demo vault to a price: SOL stays, the range keeps its distance, USDC and USD figures scale", () => {
    const vault = demoVault();
    const moved = vaultAtPrice(vault, vault.price / 2);
    assert.equal(moved.price, vault.price / 2);
    assert.deepEqual(moved.range, { lower: vault.range.lower / 2, upper: vault.range.upper / 2 });
    assert.equal(moved.holdings.lpSol, vault.holdings.lpSol);
    assert.equal(moved.holdings.idleSol, vault.holdings.idleSol);
    assert.equal(moved.holdings.usdc, vault.holdings.usdc / 2);
    assert.equal(moved.depositUsd, vault.depositUsd / 2);
    assert.equal(moved.valueUsd, valueAt(moved, moved.price));
    // The original is not touched.
    assert.equal(demoVault().price, vault.price);
  });

  it("reads the pool's price from its Whirlpool account", async () => {
    const recorded = JSON.parse(readFileSync(path.join(fixtures, "whirlpool-czfq3.json"), "utf8")) as { body: unknown };
    const urls: string[] = [];
    const fetch: RpcFetch = async (url) => {
      urls.push(url);
      return { status: 200, text: async () => JSON.stringify(recorded.body) };
    };
    const read = poolPriceReader({
      pool: ORCA_SOL_USDC,
      rpcUrl: "https://rpc.example",
      fetch,
      now: () => Date.parse("2026-12-08T11:00:00.000Z"),
    });
    const { price, readAt } = await read();
    assert.ok(price > 20 && price < 500, `price ${price}`);
    assert.equal(readAt, "2026-12-08T11:00:00.000Z");
    assert.deepEqual(urls, ["https://rpc.example"]);
  });

  it("the token check reads the pool's mints and our test JitoSOL", () => {
    assert.deepEqual(devnetMints(ORCA_SOL_USDC), {
      sol: ORCA_SOL_USDC.base.mint,
      usdc: ORCA_SOL_USDC.quote.mint,
      jitoSol: DEVNET_TEST_JITOSOL_MINT,
    });
  });

  it("the demo program takes the pool's price on every read, and refuses a price that is not positive", async () => {
    const clock = fixedClock("2026-12-08T11:00:00.000Z");
    let price = 60;
    const program = new FakeProgram(clock, [demoVault()], async () => ({ price, readAt: clock.now() }));
    const first = await program.read(DEMO_VAULT);
    assert.equal(first.price, 60);
    assert.equal(first.valueUsd, valueAt(first, 60));
    price = 61;
    assert.equal((await program.read(DEMO_VAULT)).price, 61);
    price = 0;
    await assert.rejects(program.read(DEMO_VAULT));
  });

  it("the demo vault is scaled to the pool's price at its first read, not at start, and only once", async () => {
    const clock = fixedClock("2026-12-08T11:00:00.000Z");
    let price = 60;
    let down = true;
    const demo = demoVault();
    const program = new FakeProgram(
      clock,
      [demo],
      async () => {
        if (down) throw new Error("429");
        return { price, readAt: clock.now() };
      },
      vaultAtPrice,
    );
    // The screens still get the vault while the pool cannot be read.
    assert.equal((await program.read(DEMO_VAULT, { view: true })).price, demo.price);
    down = false;
    const first = await program.read(DEMO_VAULT);
    assert.deepEqual(first.range, vaultAtPrice(demo, 60).range);
    assert.equal(first.holdings.usdc, vaultAtPrice(demo, 60).holdings.usdc);
    price = 61;
    const second = await program.read(DEMO_VAULT);
    assert.equal(second.price, 61);
    assert.equal(second.holdings.usdc, first.holdings.usdc);
  });

  it("a failed pool read fails the council's read, but the screens get the last state, dated when it was read", async () => {
    const clock = fixedClock("2026-12-08T11:00:00.000Z");
    let down = false;
    const program = new FakeProgram(clock, [demoVault()], async () => {
      if (down) throw new Error("fetch failed");
      return { price: 60, readAt: clock.now() };
    });
    const read = await program.read(DEMO_VAULT);
    clock.advance(5);
    down = true;
    await assert.rejects(program.read(DEMO_VAULT), /fetch failed/);
    const view = await program.read(DEMO_VAULT, { view: true });
    assert.equal(view.price, 60);
    assert.equal(view.readAt, read.readAt);
  });
});
