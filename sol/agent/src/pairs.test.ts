/** DES-991: one agent, vaults on SOL/USDC and JUP/USDC, each read and judged by its own pool's pair. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { priceToTick, type ScoringContext } from "@familiar/sol-data";
import { enrolledVaults } from "./chain.ts";
import { CoinGeckoData } from "./coingecko.ts";
import { depositValueOf } from "./deposits.ts";
import { DEMO_VAULT, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import { JUP_USDC, PairedProgram, PoolProfiles, pairOf, SOL_USDC, tickDecimals } from "./pairs.ts";
import type { OutsideSignals, Sourced, VaultPair, VaultState } from "./ports.ts";
import { nextToPrice, ScoringContexts } from "./scoring.ts";
import { START, setup } from "./test-helpers.ts";

const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const NATIVE_MINT = "So11111111111111111111111111111111111111112";

/** A profile for a pool address, with a stand-in PoolRef (only the address and the pair are read here). */
function profile(pool: string, pair: typeof SOL_USDC) {
  const ref = { address: pool } as never;
  return { pair, pool: ref, scoringPool: ref };
}

/** The demo vault turned into a JUP/USDC vault at about $0.50. */
function jupVault(): VaultState {
  const v = demoVault();
  return {
    ...v,
    pool: "jup-pool",
    pair: JUP_USDC,
    mints: { sol: JUP_MINT, usdc: v.mints.usdc, jitoSol: null },
    price: 0.5,
    range: { lower: 0.48, upper: 0.52 },
    holdings: { lpSol: 400, usdc: 200, jitoSol: 0, jitoSolInSol: 0, idleSol: 30 },
  };
}

describe("pairs (DES-991)", () => {
  it("aligns a JUP range on the 6/6 tick grid, not SOL's 9/6 (10³ apart)", () => {
    const vault = { price: 0.45, range: { lower: 0.48, upper: 0.52 }, pair: JUP_USDC };
    const next = nextToPrice(vault, 64);
    assert.ok(next, "the price is below the range: a move next to it");
    const d = tickDecimals(JUP_USDC);
    for (const p of [next.lower, next.upper]) {
      const tick = priceToTick(p, d);
      assert.ok(Math.abs(tick - Math.round(tick)) < 1e-6, `${p} sits on a tick`);
      assert.equal(Math.abs(Math.round(tick) % 64), 0, `${p} sits on a spacing`);
    }
    // Next to the price, above it, in JUP's units.
    assert.ok(next.lower > 0.45 && next.lower < 0.46, `lower ${next.lower}`);
    // Under SOL's decimals the same numbers land off the JUP pool's spacing (69,077.55 ticks apart is no multiple).
    const off = priceToTick(next.lower);
    assert.notEqual(Math.round(off) % 64, 0);
  });

  it("a SOL vault keeps the 9/6 grid it had", () => {
    const vault = { price: 130, range: { lower: 136.2, upper: 149.1 } };
    assert.deepEqual(nextToPrice({ ...vault, pair: SOL_USDC }, 64), nextToPrice(vault, 64));
  });

  it("fills each vault's pair from its pool, and remembers the pool", async () => {
    const clock = fixedClock(START);
    const sol = demoVault();
    const { pair: _read, ...unpaired } = jupVault();
    const jup: VaultState = { ...unpaired, address: "jup-vault" };
    const odd = { ...demoVault(), address: "odd-vault", pool: "someone-else" };
    const inner = new FakeProgram(clock, [sol, jup, odd]);
    const program = new PairedProgram(
      inner,
      new PoolProfiles([profile(sol.pool, SOL_USDC), profile("jup-pool", JUP_USDC)]),
    );
    assert.equal(program.pairOfVault("jup-vault"), null, "not read yet");
    assert.deepEqual((await program.read("jup-vault")).pair, JUP_USDC);
    assert.deepEqual((await program.read(DEMO_VAULT)).pair, SOL_USDC);
    assert.equal((await program.read("odd-vault")).pair, undefined, "no profile: left as read");
    assert.equal(program.poolOf("jup-vault"), "jup-pool");
    assert.deepEqual(program.pairOfVault("jup-vault"), JUP_USDC);
    assert.equal(program.pairOfVault("odd-vault"), null);
  });

  it("runs vaults on any of our pools, and no other", async () => {
    const pools: Record<string, string> = { a: "sol-pool", b: "jup-pool", c: "spam-pool" };
    const skipped: string[] = [];
    const list = enrolledVaults({
      list: async () => ["a", "b", "c"],
      poolOf: async (v) => pools[v] ?? "",
      pools: new Set(["sol-pool", "jup-pool"]),
      onSkip: (v, why) => skipped.push(`${v}: ${why}`),
    });
    assert.deepEqual(await list(), ["a", "b"]);
    assert.deepEqual(skipped, ["c: not on our pools"]);
  });

  it("keeps a scoring context per pool, loaded once each", async () => {
    const loads: string[] = [];
    const contexts = new ScoringContexts(async (pool) => {
      loads.push(pool);
      return { pool } as unknown as ScoringContext;
    });
    const [a, b, a2] = await Promise.all([
      contexts.get("sol-pool"),
      contexts.get("jup-pool"),
      contexts.get("sol-pool"),
    ]);
    assert.notEqual(a, b);
    assert.equal(a, a2);
    assert.deepEqual(loads, ["sol-pool", "jup-pool"]);
  });

  it("reads the outside signals of the vault's own coin", async () => {
    const clock = fixedClock(START);
    const demo = new FakeData(clock);
    const asked: string[] = [];
    const reading = (coin: string) => ({
      latest: async () => {
        asked.push(coin);
        return (await demo.outsideSignals()) as Sourced<OutsideSignals>;
      },
    });
    const data = new CoinGeckoData({
      client: {} as never,
      signals: (coin) => (coin === JUP_USDC.coinId ? reading("jup") : coin === SOL_USDC.coinId ? reading("sol") : null),
      rest: demo,
    });
    const jup: VaultPair = { pool: "jup-pool", pair: JUP_USDC };
    await data.outsideSignals(jup);
    await data.outsideSignals({ pool: "x" });
    assert.deepEqual(asked, ["jup", "sol"], "a vault read without a pair is SOL/USDC");
    assert.equal(pairOf({}), SOL_USDC);
  });

  it("a JUP vault's meeting checks JUP's reference, counts in JUP, and its LST job holds without reading the stake pool", async () => {
    const t = setup();
    t.program.vaults.set(DEMO_VAULT, { ...jupVault(), address: DEMO_VAULT });
    t.data.referencePrice = 0.5;
    const usdc = t.data.tokens[demoVault().mints.usdc];
    if (usdc) t.data.tokens[JUP_MINT] = { ...usdc, mint: JUP_MINT, symbol: "JUP" };
    const referenceFor: (string | undefined)[] = [];
    const reference = t.data.reference.bind(t.data);
    t.data.reference = async (vault?: VaultPair) => {
      referenceFor.push(vault ? pairOf(vault).coinId : undefined);
      return reference();
    };
    let poolReads = 0;
    let lstReads = 0;
    const poolRatio = t.data.poolRatio.bind(t.data);
    t.data.poolRatio = async () => {
      poolReads += 1;
      return poolRatio();
    };
    const lstEconomics = t.data.lstEconomics.bind(t.data);
    t.data.lstEconomics = async (v) => {
      lstReads += 1;
      return lstEconomics(v);
    };
    const m = await t.meet();
    assert.deepEqual(referenceFor, [JUP_USDC.coinId]);
    assert.ok(m.checks.some((c) => c.subject === "CoinGecko JUP/USD" && c.ok));
    assert.ok(m.checks.some((c) => c.subject === "Pool vs CoinGecko JUP/USD" && c.ok));
    const lst = m.decisions.find((d) => d.job === "lst");
    assert.equal(lst?.outcome.status, "held", JSON.stringify(lst?.outcome));
    assert.match(lst?.outcome.status === "held" ? lst.outcome.reason : "", /JUP has no liquid staking token/);
    assert.equal(poolReads, 0);
    assert.equal(lstReads, 0);
    // Amounts of the base token are JUP's.
    const base = m.facts.filter((f) => f.unit === "sol");
    assert.ok(base.length > 0);
    assert.ok(base.every((f) => f.token === "JUP"));
    assert.ok(m.facts.some((f) => f.label === "JUP share of the vault"));
  });

  it("a SOL vault's facts carry no token (SOL is the default)", async () => {
    const t = setup();
    const m = await t.meet();
    assert.ok(m.facts.filter((f) => f.unit === "sol").every((f) => f.token === undefined));
  });

  it("values a JUP vault's deposits at its own price; stray lamports take nothing off", () => {
    const vault = { ...jupVault(), provider: "solana" as const, valueUsd: 230, depositUsd: 0 };
    const flows = [
      { at: START, mint: JUP_MINT, amount: 400_000_000n },
      { at: START, mint: vault.mints.usdc, amount: 30_000_000n },
      { at: START, mint: NATIVE_MINT, amount: -2_000_000n },
    ];
    const decimals = (mint: string) => (mint === NATIVE_MINT ? 9 : 6);
    const value = depositValueOf(vault, flows, decimals, [], null);
    assert.deepEqual(value, { usd: 400 * 0.5 + 30, source: "chain" });
  });

  it("the vault list answers for the vaults it can read when one read fails", async () => {
    const t = setup();
    const broken = { ...demoVault(), address: "broken" };
    t.program.vaults.set("broken", broken);
    const read = t.program.read.bind(t.program);
    t.program.read = async (vault, options) => {
      if (vault === "broken") throw new Error("RPC 429");
      return read(vault, options);
    };
    (t.agent as unknown as { vaults: string[] }).vaults.push("broken");
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (line: string) => warned.push(line);
    try {
      const list = await t.agent.vaultSummaries();
      assert.deepEqual(
        list.map((v) => v.id),
        [DEMO_VAULT],
      );
    } finally {
      console.warn = warn;
    }
    assert.match(warned.join("\n"), /broken left out, its read failed: Error: RPC 429/);
  });

  it("a vault's signals view fails when the vault cannot be read, rather than show another coin's", async () => {
    const t = setup();
    let asked = 0;
    const outside = t.data.outsideSignals.bind(t.data);
    t.data.outsideSignals = async () => {
      asked += 1;
      return outside();
    };
    t.program.read = async () => {
      throw new Error("RPC 429");
    };
    await assert.rejects(t.agent.signals(DEMO_VAULT), /RPC 429/);
    assert.equal(asked, 0);
  });
});
