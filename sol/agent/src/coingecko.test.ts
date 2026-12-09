import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CoinGeckoClient,
  DEVNET_TEST_JITOSOL_MINT,
  DEVNET_TEST_USDC_MINT,
  type DerivativeSample,
  type FetchLike,
  getDerivatives,
  JITOSOL_MINT,
  keylessConfig,
  MemorySampleStore,
  type RpcFetch,
  SignalWatcher,
  sampleFrom,
  USDC_MINT,
  WSOL_MINT,
} from "@familiar/sol-data";
import { Agent } from "./app.ts";
import { CoinGeckoData } from "./coingecko.ts";
import { DEMO_VAULT, demoModel, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import { SignalWatch, WatcherSignals } from "./signals.ts";

/** sol/data's recorded CoinGecko answers and mint accounts from 2026-12-08, served by fake fetches (no network). */
const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../data/src/fixtures");
const recording = (file: string) =>
  JSON.parse(readFileSync(path.join(fixtures, file), "utf8")) as { url: string; body: unknown };

const DEVNET_RPC = "https://api.devnet.solana.com";
/** Mint accounts by "<cluster> <mint>": our devnet test tokens and the mainnet tokens they stand for. */
const MINTS: Record<string, string> = {
  [`devnet ${WSOL_MINT}`]: "mint-sol.json",
  [`devnet ${DEVNET_TEST_USDC_MINT}`]: "mint-devnet-usdc.json",
  [`devnet ${DEVNET_TEST_JITOSOL_MINT}`]: "mint-devnet-jitosol.json",
  [`mainnet ${WSOL_MINT}`]: "mint-sol.json",
  [`mainnet ${USDC_MINT}`]: "mint-usdc.json",
  [`mainnet ${JITOSOL_MINT}`]: "mint-jitosol.json",
};

type Edit = (key: string, body: unknown) => unknown;

function rpc(edit?: Edit): RpcFetch {
  return async (url, init) => {
    const mint = (JSON.parse(init.body) as { params: [string] }).params[0];
    const key = `${url === DEVNET_RPC ? "devnet" : "mainnet"} ${mint}`;
    const file = MINTS[key];
    if (!file) throw new Error(`no mint recording for ${key}`);
    const body = recording(file).body;
    return { status: 200, text: async () => JSON.stringify(edit ? edit(key, structuredClone(body)) : body) };
  };
}

function routes(edit?: Edit): FetchLike {
  const recs = [
    "token-info-usdc.json",
    "token-info-sol.json",
    "token-info-jitosol.json",
    "simple-price.json",
    "derivatives-sol.json",
    "jitosol-sol-30d.json",
  ].map(recording);
  return async (url) => {
    const u = new URL(url);
    const rec = recs.find((r) => new URL(r.url).pathname === u.pathname);
    if (!rec) throw new Error(`no recording for ${u.pathname}`);
    const body = edit ? edit(u.pathname, structuredClone(rec.body)) : rec.body;
    return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
  };
}

function setup(edit?: Edit, editMint?: Edit, samples: DerivativeSample[] = []) {
  const clock = fixedClock("2026-12-08T10:39:30.000Z");
  const client = new CoinGeckoClient({
    config: keylessConfig(),
    fetch: routes(edit),
    now: () => Date.parse(clock.now()),
    sleep: async () => {},
  });
  const demo = new FakeData(clock);
  // The demo vault's pool sits at the recorded CoinGecko price, so the pool-vs-reference check passes.
  // The vault holds our devnet test tokens, as the devnet pool and stake pool do.
  const vault = {
    ...demoVault(),
    price: (recording("simple-price.json").body as { solana: { usd: number } }).solana.usd,
    mints: { sol: WSOL_MINT, usdc: DEVNET_TEST_USDC_MINT, jitoSol: DEVNET_TEST_JITOSOL_MINT },
  };
  // sol/data's watcher over the recorded derivatives; no minute candles are recorded, so volatility waits.
  const signals = new WatcherSignals({ watcher: new SignalWatcher(client, new MemorySampleStore(samples)), clock });
  const data = new CoinGeckoData({
    client,
    tokenSafety: { rpcFetch: rpc(editMint), retryDelayMs: 0 },
    signals: () => signals,
    rest: demo,
  });
  const program = new FakeProgram(clock, [vault]);
  const agent = new Agent({
    data,
    stakePool: demo,
    program,
    model: demoModel(),
    memoWriter: null,
    cluster: "devnet",
    clock,
    vaults: [DEMO_VAULT],
  });
  return { agent, data, demo, client, clock, signals };
}

/** The recorded derivatives an hour earlier, with open interest `1 / (1 + change)` of now's. */
async function hourAgo(change: number): Promise<DerivativeSample> {
  const { client } = setup();
  const now = await getDerivatives(client);
  const sample = sampleFrom("2026-12-08T09:39:30.000Z", now.data);
  for (const m of Object.values(sample.markets)) {
    if (m.openInterestUsd !== null) m.openInterestUsd /= 1 + change;
  }
  return sample;
}

const meet = (agent: Agent) => agent.council.meet(DEMO_VAULT, { reason: "scheduled", detail: "hourly" });

describe("CoinGecko adapter (sol/data recordings)", () => {
  it("passes the devnet test tokens and the mainnet tokens they stand for, and tags facts as CoinGecko", async () => {
    const { agent } = setup();
    const m = await meet(agent);
    assert.deepEqual(
      m.checks.filter((c) => !c.ok).map((c) => `${c.subject} ${c.name}: ${c.detail}`),
      [],
    );
    const tokens = m.checks.filter((c) => c.name === "token-safety").map((c) => c.subject);
    assert.deepEqual(tokens, [
      "SOL",
      "SOL",
      "USDC (devnet test token)",
      "USDC",
      "JitoSOL (devnet test token)",
      "JitoSOL",
    ]);
    // Circle's authorities on mainnet USDC are expected, and said so.
    assert.match(m.checks.find((c) => c.subject === "USDC")?.detail ?? "", /Circle/);
    const ref = m.facts.find((f) => f.label === "CoinGecko reference");
    assert.equal(ref?.provider, "coingecko");
    assert.equal(ref?.fetchedAt, "2026-12-08T10:39:30.000Z");
    // The chip ages from the price's own update time (10:39:14), not from our fetch.
    const view = await agent.vaultView(DEMO_VAULT);
    assert.equal(view.reference.label, "CoinGecko ref · 16s ago");
    assert.equal(view.reference.provider, "coingecko");
    // No open-interest history yet: no OI fact, no funding multiple, no risk.
    assert.ok(!m.facts.some((f) => f.label.startsWith("Open interest") || f.label.startsWith("Funding vs")));
    assert.equal(m.facts.find((f) => f.label === "Funding per hour")?.provider, "coingecko");
    assert.equal(m.facts.find((f) => f.label === "Funding per hour")?.tool, "outside_signals");
    const signals = await agent.signals(DEMO_VAULT);
    assert.equal(signals.risk, false);
    assert.match(signals.signals?.find((x) => x.kind === "open-interest")?.waiting ?? "", /needs an hour of samples/);
  });

  it("an hour of samples with open interest down 25% is a risk signal sol/data judged; the watch loop wakes the council", async () => {
    // A drop counts as much as a rise (sol/data's ±20%); the agent's own +20%-only rule is gone.
    const { agent, signals } = setup(undefined, undefined, [await hourAgo(-0.25)]);
    const watch = new SignalWatch({
      feed: signals,
      vaults: () => agent.vaults,
      meet: (vault, wake) => agent.council.meet(vault, wake),
      everyMinutes: 5,
    });
    const tick = await watch.tick();
    assert.deepEqual([tick.woke, tick.met, tick.error], [true, [DEMO_VAULT], null]);
    const m = agent.store.meetingsOf(DEMO_VAULT)[0];
    assert.equal(m?.wake.reason, "outside");
    assert.match(m?.wake.detail ?? "", /^open interest −2[45](\.\d)?% in 1h$/);
    const oi = m?.facts.find((f) => f.label === "Open interest change, 1 h");
    assert.ok(oi && Math.abs(oi.value + 0.25) < 1e-9);
    // The same signal does not wake again within the hour.
    assert.equal((await watch.tick()).woke, false);
    const view = await agent.signals(DEMO_VAULT);
    assert.equal(view.risk, true);
    assert.equal(view.wakeOn, m?.wake.detail);
  });

  it("uses CoinGecko's JitoSOL yield: about 3.7% a year, so idle SOL must sit about 10 days to beat the unstake cost", async () => {
    const { agent } = setup();
    const m = await meet(agent);
    const apy = m.facts.find((f) => f.label === "Staking yield, per year");
    const breakeven = m.facts.find((f) => f.label === "Break-even idle days");
    assert.ok(apy && apy.value > 0.03 && apy.value < 0.045, `apy ${apy?.value}`);
    assert.ok(breakeven && breakeven.value > 8 && breakeven.value < 12, `break-even ${breakeven?.value}`);
    assert.equal(apy.provider, "coingecko");
    // The demo expects 7 idle days, under the break-even: the idle SOL stays SOL.
    assert.equal(m.decisions.find((d) => d.job === "lst")?.choice.kind, "hold");
  });

  it("blocks when the chain shows a known token's authority changed", async () => {
    const { agent } = setup(undefined, (key, body) => {
      if (key === `mainnet ${JITOSOL_MINT}`) {
        // A freeze authority appears on mainnet JitoSOL (it has none): bytes 46..50 = option tag 1, then the key.
        const b = body as { result: { value: { data: [string, string] } } };
        const raw = Buffer.from(b.result.value.data[0], "base64");
        raw.writeUInt32LE(1, 46);
        raw.fill(7, 50, 82);
        b.result.value.data[0] = raw.toString("base64");
      }
      return body;
    });
    const m = await meet(agent);
    const jito = m.checks.find((c) => c.subject === "JitoSOL");
    assert.equal(jito?.ok, false);
    assert.match(jito?.detail ?? "", /freeze/i);
    assert.ok(m.decisions.every((d) => d.outcome.status === "blocked"));
  });

  it("blocks when CoinGecko disagrees with the chain, or a mint cannot be read", async () => {
    const disagree = setup((pathname, body) => {
      if (pathname.includes(USDC_MINT)) {
        // CoinGecko says USDC has no freeze authority; the chain says Circle holds one.
        (body as { data: { attributes: Record<string, unknown> } }).data.attributes.freeze_authority = "no";
      }
      return body;
    });
    const m = await meet(disagree.agent);
    assert.equal(m.checks.find((c) => c.subject === "USDC")?.ok, false);
    assert.ok(m.decisions.every((d) => d.outcome.status === "blocked"));

    const unreadable = setup(undefined, (key, body) =>
      key === `devnet ${DEVNET_TEST_USDC_MINT}` ? { jsonrpc: "2.0", error: { code: -32000, message: "down" } } : body,
    );
    const b = await meet(unreadable.agent);
    assert.equal(b.checks.find((c) => c.subject === "USDC (devnet test token)")?.ok, false);
    assert.ok(b.decisions.every((d) => d.outcome.status === "blocked"));
  });
});
