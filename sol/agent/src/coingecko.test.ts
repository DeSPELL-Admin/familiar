import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CoinGeckoClient, type FetchLike, JITOSOL_MINT, keylessConfig } from "@familiar/sol-data";
import { Agent } from "./app.ts";
import { CoinGeckoData, mainnetMints } from "./coingecko.ts";
import { DEMO_VAULT, demoModel, demoVault, FakeData, FakeProgram, fixedClock } from "./fake.ts";

/** sol/data's recorded CoinGecko answers from 2026-12-08 10:39 UTC, served by a fake fetch (no network). */
const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../data/src/fixtures");
const recording = (file: string) =>
  JSON.parse(readFileSync(path.join(fixtures, file), "utf8")) as { url: string; body: unknown };

function routes(edit?: (pathname: string, body: unknown) => unknown): FetchLike {
  const recs = [
    "token-info-usdc.json",
    "token-info-sol.json",
    "simple-price.json",
    "derivatives-sol.json",
    "jitosol-sol-30d.json",
  ].map(recording);
  // No JitoSOL token-info recording: the USDC one with JitoSOL's address and flags.
  const usdc = recs[0] as { url: string; body: { data: { attributes: Record<string, unknown> } } };
  const jito = structuredClone(usdc);
  jito.url = usdc.url.replace(/tokens\/[^/]+\/info/, `tokens/${JITOSOL_MINT}/info`);
  Object.assign(jito.body.data.attributes, { address: JITOSOL_MINT, mint_authority: "yes", freeze_authority: "no" });
  recs.push(jito);
  return async (url) => {
    const u = new URL(url);
    const rec = recs.find((r) => new URL(r.url).pathname === u.pathname);
    if (!rec) throw new Error(`no recording for ${u.pathname}`);
    const body = edit ? edit(u.pathname, structuredClone(rec.body)) : rec.body;
    return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
  };
}

function setup(edit?: (pathname: string, body: unknown) => unknown) {
  const clock = fixedClock("2026-12-08T10:39:30.000Z");
  const client = new CoinGeckoClient({
    config: keylessConfig(),
    fetch: routes(edit),
    now: () => Date.parse(clock.now()),
    sleep: async () => {},
  });
  const demo = new FakeData(clock);
  // The demo vault's pool sits at the recorded CoinGecko price, so the pool-vs-reference check passes.
  const vault = {
    ...demoVault(),
    price: (recording("simple-price.json").body as { solana: { usd: number } }).solana.usd,
  };
  const data = new CoinGeckoData({ client, mainnetOf: mainnetMints(vault), rest: demo });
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
  return { agent, data, demo };
}

const meet = (agent: Agent) => agent.council.meet(DEMO_VAULT, { reason: "scheduled", detail: "hourly" });

describe("CoinGecko adapter (sol/data recordings)", () => {
  it("passes USDC and JitoSOL on their known issuer authorities, and tags facts as CoinGecko", async () => {
    const { agent } = setup();
    const m = await meet(agent);
    assert.deepEqual(
      m.checks.filter((c) => !c.ok).map((c) => `${c.subject} ${c.name}: ${c.detail}`),
      [],
    );
    assert.match(
      m.checks.find((c) => c.subject === "USDC" && c.name === "freeze-authority")?.detail ?? "",
      /as expected/,
    );
    const ref = m.facts.find((f) => f.label === "CoinGecko reference");
    assert.equal(ref?.provider, "coingecko");
    assert.equal(ref?.fetchedAt, "2026-12-08T10:39:30.000Z");
    // The chip ages from the price's own update time (10:39:14), not from our fetch.
    const view = await agent.vaultView(DEMO_VAULT);
    assert.equal(view.reference.label, "CoinGecko ref · 16s ago");
    assert.equal(view.reference.provider, "coingecko");
    // No open-interest history yet: no OI fact, no 7-day multiple.
    assert.ok(!m.facts.some((f) => f.label.startsWith("Open interest") || f.label.startsWith("Funding vs")));
    assert.equal(m.facts.find((f) => f.label === "Funding per hour")?.provider, "coingecko");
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

  it("blocks when a known token's authorities change from what is expected", async () => {
    const { agent } = setup((pathname, body) => {
      if (pathname.includes(JITOSOL_MINT)) {
        (body as { data: { attributes: Record<string, unknown> } }).data.attributes.freeze_authority = "yes";
      }
      return body;
    });
    const m = await meet(agent);
    assert.equal(m.checks.find((c) => c.subject === "JitoSOL" && c.name === "freeze-authority")?.ok, false);
    assert.ok(m.decisions.every((d) => d.outcome.status === "blocked"));
  });

  it("blocks when CoinGecko does not say (unknown) or the token cannot be read", async () => {
    const unknown = setup((pathname, body) => {
      if (pathname.includes("EPjFWdd5")) {
        (body as { data: { attributes: Record<string, unknown> } }).data.attributes.freeze_authority = null;
      }
      return body;
    });
    const m = await meet(unknown.agent);
    assert.match(
      m.checks.find((c) => c.subject === "USDC" && c.name === "freeze-authority")?.detail ?? "",
      /could not/,
    );
    assert.ok(m.decisions.every((d) => d.outcome.status === "blocked"));

    const broken = setup((pathname, body) => (pathname.includes("/tokens/So111") ? { nope: true } : body));
    const b = await meet(broken.agent);
    assert.equal(b.checks.find((c) => c.subject === "SOL")?.ok, false);
    assert.ok(b.decisions.every((d) => d.outcome.status === "blocked"));
  });
});
