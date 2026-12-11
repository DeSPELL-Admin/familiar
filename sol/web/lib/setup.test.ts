import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { exceedsBalance, fitToBalance, gainBasis, gainOf, splitValue } from "./deposit.ts";
import { compactCount, compactUsd } from "./format.ts";
import { DEFAULT_GOAL, goalLine, requestLimitNote, requestReasonText, vsHoldView, wakeLabel } from "./goal.ts";
import {
  allowedPrograms,
  ceilingLine,
  ceilingShort,
  DEFAULT_CEILINGS,
  DEFAULT_SWITCHES,
  jobsFor,
  tierAmount,
} from "./jobs.ts";
import { priceAxis, scoredJobs } from "./ledger.ts";
import { LST_DEMO, lstLine } from "./lst.ts";
import {
  devnetPoolsLine,
  feeBasis,
  POOLS,
  pairOf,
  poolById,
  poolForVault,
  START_VALUE_USD,
  withStats,
} from "./pools.ts";
import { choiceWords, emptyVault, hasRange, outOfPool, segmentOut, tokenRows } from "./position.ts";
import { DEVNET_JUP_MINT, DEVNET_USDC_MINT, tokenCheckPassed, tokenCheckRows } from "./token-check.ts";
import { createSimulatedVaultClient, runSteps, signSteps, type VaultDraft } from "./vault-client.ts";
import { JUP_VAULT } from "./vault-demo.ts";
import { parseVaults } from "./vault-store.ts";

const sol = poolById("sol-usdc");
const jup = poolById("jup-usdc");

describe("pool numbers", () => {
  it("takes the agent's mainnet numbers for a pool it has read, and keeps the demo ones otherwise", () => {
    const read = {
      id: "sol-usdc",
      name: "SOL/USDC",
      dex: "orca",
      network: "solana",
      pool: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
      poolFee: 0.0004,
      volume24hUsd: 81_200_000,
      tvlUsd: null,
      tradesPerDay: 90_100,
      feeAprEstimate: 0.55,
      provider: "coingecko" as const,
      fetchedAt: "2026-12-09T01:00:00.000Z",
    };
    const [sol, jup] = withStats(POOLS, [read]);
    assert.deepEqual(sol?.mainnet, {
      pool: "Czfq…44zE",
      poolFee: 0.0004,
      feeAprEstimate: 0.55,
      volume24hUsd: 81_200_000,
      tvlUsd: null,
      tradesPerDay: 90_100,
      stamp: { provider: "coingecko", fetchedAt: "2026-12-09T01:00:00.000Z" },
    });
    assert.equal(jup, POOLS[1]);
    assert.equal(withStats(POOLS, [{ ...read, fetchedAt: null }])[0], POOLS[0]);
    assert.deepEqual(withStats(POOLS, null), POOLS);
  });

  it("shows mainnet stats the way the cards do", () => {
    assert.equal(compactUsd(sol.mainnet.volume24hUsd ?? 0), "$79.0M");
    assert.equal(compactUsd(sol.mainnet.tvlUsd ?? 0), "$21.4M");
    assert.equal(compactCount(sol.mainnet.tradesPerDay ?? 0), "85k");
    assert.equal(compactCount(jup.mainnet.tradesPerDay ?? 0), "8.9k");
  });

  it("estimates fees at the mainnet pool's own fee, not our devnet pool's", () => {
    assert.equal(feeBasis(sol), "Fees as if this position sat in Orca's main SOL/USDC pool (0.04%)");
    assert.equal(feeBasis(jup), "Fees as if this position sat in Orca's main JUP/USDC pool (0.04%)");
  });
});

describe("devnet pools", () => {
  it("uses the pool DES-962 recorded for devnet", () => {
    const url = new URL("../../devnet/deployments/devnet.json", import.meta.url);
    const deployment = JSON.parse(readFileSync(url, "utf8")) as { pool: string; feeRate: number };
    assert.equal(sol.devnetPool, deployment.pool);
    // Whirlpool fee rates are in hundredths of a basis point: 2000 = 0.20%.
    assert.equal(sol.fee, deployment.feeRate / 1_000_000);
  });

  it("uses the JUP/USDC pool DES-991 recorded for devnet", () => {
    const url = new URL("../../devnet/deployments/jup-devnet.json", import.meta.url);
    const deployment = JSON.parse(readFileSync(url, "utf8")) as { pool: string; feeRate: number; jupMint: string };
    assert.equal(jup.devnetPool, deployment.pool);
    assert.equal(jup.fee, deployment.feeRate / 1_000_000);
    assert.equal(DEVNET_JUP_MINT, deployment.jupMint);
  });

  it("says which pairs are open on devnet", () => {
    assert.equal(devnetPoolsLine(), "Pools open on devnet: SOL / USDC and JUP / USDC.");
    assert.equal(
      devnetPoolsLine(POOLS.map((p) => (p.id === "jup-usdc" ? { ...p, devnetPool: null } : p))),
      "SOL / USDC is open on devnet; JUP / USDC comes next.",
    );
  });
});

describe("a vault's pair", () => {
  it("names the base token from the agent's pair, else the pool, else SOL", () => {
    const pair = {
      id: "jup-usdc",
      base: "JUP",
      quote: "USDC",
      coinId: "jupiter-exchange-solana",
      decimals: { base: 6, quote: 6 },
    };
    assert.deepEqual(pairOf({ pair }, sol), { base: "JUP", quote: "USDC" });
    assert.deepEqual(pairOf({}, jup), { base: "JUP", quote: "USDC" });
    assert.deepEqual(pairOf({}), { base: "SOL", quote: "USDC" });
  });

  it("finds a vault's pool by its Whirlpool, else by the pair, else SOL/USDC", () => {
    assert.equal(poolForVault({ pool: jup.devnetPool ?? "" }).id, "jup-usdc");
    const pair = {
      id: "jup-usdc",
      base: "JUP",
      quote: "USDC",
      coinId: "jupiter-exchange-solana",
      decimals: { base: 6, quote: 6 },
    };
    assert.equal(poolForVault({ pool: "SomeOtherWhirlpool", pair }).id, "jup-usdc");
    assert.equal(poolForVault({ pool: "SomeOtherWhirlpool" }).id, "sol-usdc");
  });

  it("checks the devnet test JUP, not mainnet JUP", () => {
    const rows = tokenCheckRows(jup, true);
    assert.deepEqual(
      rows.map((r) => r.symbol),
      ["JUP", "USDC"],
    );
    assert.match(rows[0]?.detail ?? "", /4Vko…uLCb/);
    // Both devnet test mints have a fixed supply: the team sends them, nobody can mint more.
    for (const r of rows) assert.equal(r.mint.state, "none");
    const url = new URL("../../devnet/deployments/devnet.json", import.meta.url);
    assert.equal(DEVNET_USDC_MINT, (JSON.parse(readFileSync(url, "utf8")) as { usdcMint: string }).usdcMint);
  });
});

describe("jobs", () => {
  it("has LST only where there is SOL to stake", () => {
    assert.deepEqual(
      jobsFor(sol).map((j) => j.key),
      ["lp", "hedge", "rebalance", "lst"],
    );
    assert.deepEqual(
      jobsFor(jup).map((j) => j.key),
      ["lp", "hedge", "rebalance"],
    );
  });

  it("writes the ceilings line the sign card and Phantom show", () => {
    assert.equal(
      ceilingLine(sol, DEFAULT_CEILINGS, DEFAULT_SWITCHES),
      "LP ≤ T2 · LP hedge (paper) ≤ T1 · Rebalance ≤ T1 · LST ≤ T2",
    );
    assert.equal(
      ceilingLine(sol, DEFAULT_CEILINGS, { hedge: false, lst: true }),
      "LP ≤ T2 · LP hedge off · Rebalance ≤ T1 · LST ≤ T2",
    );
    assert.equal(ceilingShort(sol, DEFAULT_CEILINGS, DEFAULT_SWITCHES), "LP T2 · Hedge T1 · Rebalance T1 · LST T2");
  });

  it("prices each tier from the deposit, the hedge as a share of LP delta", () => {
    const [lp, hedge, , lst] = jobsFor(sol);
    assert.ok(lp && hedge && lst);
    assert.equal(tierAmount(lp, 0, 1000), "$0");
    assert.equal(tierAmount(lp, 2, 1000), "$250");
    assert.equal(tierAmount(hedge, 3, 1000), "75%");
    assert.equal(tierAmount(lst, 3, 1000), "$200");
  });

  it("keeps a small vault's tiers apart: a $2.14 vault reads $0.21 / $0.54 / $1.07, not $0 / $1 / $1 (DES-1034)", () => {
    const [lp, , , lst] = jobsFor(sol);
    assert.ok(lp && lst);
    assert.deepEqual(
      [1, 2, 3].map((t) => tierAmount(lp, t as 1 | 2 | 3, 2.14)),
      ["$0.21", "$0.54", "$1.07"],
    );
    assert.equal(tierAmount(lst, 1, 2.14), "$0.11");
    assert.equal(tierAmount(lp, 3, 18), "$9.00");
    assert.equal(tierAmount(lp, 3, 40), "$20");
  });

  it("allows the stake pool program only when idle SOL is staked", () => {
    assert.equal(allowedPrograms(sol, DEFAULT_SWITCHES), "Orca Whirlpool · SPL Stake Pool");
    assert.equal(allowedPrograms(sol, { hedge: true, lst: false }), "Orca Whirlpool");
    assert.equal(allowedPrograms(jup, DEFAULT_SWITCHES), "Orca Whirlpool");
  });
});

describe("goal", () => {
  it("defaults to the plan's pick", () => {
    assert.equal(goalLine(DEFAULT_GOAL, sol), "−3% · Normal · Stack SOL");
    assert.equal(goalLine(DEFAULT_GOAL, jup), "−3% · Normal · Stack JUP");
  });
});

describe("LST line", () => {
  it("is written from the figures, not fixed text", () => {
    assert.equal(
      lstLine(LST_DEMO),
      "JitoSOL 7.2% a year · CoinGecko 30-day ratio · exit 0.1% · pays off after 5 days idle",
    );
    assert.equal(
      lstLine({ ...LST_DEMO, apy: 0.037, breakEvenDays: 10.2 }),
      "JitoSOL 3.7% a year · CoinGecko 30-day ratio · exit 0.1% · pays off after 10 days idle",
    );
  });
});

describe("demo numbers", () => {
  it("stamps every fixed number as demo, never as mainnet data", () => {
    assert.equal(sol.mainnet.stamp.provider, "demo");
    assert.equal(jup.mainnet.stamp.provider, "demo");
    for (const r of tokenCheckRows(sol, true)) assert.equal(r.stamp.provider, "demo");
  });
});

describe("token check", () => {
  it("checks JitoSOL too when idle SOL is staked", () => {
    assert.deepEqual(
      tokenCheckRows(sol, true).map((r) => r.symbol),
      ["SOL", "USDC", "JitoSOL"],
    );
    assert.deepEqual(
      tokenCheckRows(sol, false).map((r) => r.symbol),
      ["SOL", "USDC"],
    );
    assert.deepEqual(
      tokenCheckRows(jup, true).map((r) => r.symbol),
      ["JUP", "USDC"],
    );
  });

  it("passes known authorities and blocks any other", () => {
    const rows = tokenCheckRows(sol, true);
    assert.equal(tokenCheckPassed(rows), true);
    const [first, ...rest] = rows;
    assert.ok(first);
    const blocked = { ...first, freeze: { state: "blocked" as const, label: "Unknown key" } };
    assert.equal(tokenCheckPassed([blocked, ...rest]), false);
  });
});

describe("signing", () => {
  const draft: VaultDraft = {
    pool: sol,
    range: { lo: 135.26, hi: 149.5 },
    amounts: [3.5, 500],
    ceilings: DEFAULT_CEILINGS,
    switches: DEFAULT_SWITCHES,
    slippagePct: 0.5,
  };
  const steps = signSteps(draft);

  it("asks for two signatures: create the vault, then deposit", () => {
    assert.deepEqual(
      steps.map((s) => s.title),
      ["Create vault", "Deposit and open position"],
    );
    assert.deepEqual(steps[0]?.rows[0], ["Allowed programs", "Orca Whirlpool · SPL Stake Pool"]);
    assert.deepEqual(steps[1]?.rows.at(-1), ["Max slippage", "0.5%"]);
  });

  it("stops at a rejection and resumes from the first unsigned step", async () => {
    const answers = [true, false, true];
    const asked: string[] = [];
    const client = createSimulatedVaultClient(async (s) => {
      asked.push(s.kind);
      return answers.shift() ?? false;
    });
    const signed: number[] = [];
    const first = await runSteps(client, steps, draft, 0, (n) => signed.push(n));
    assert.equal(first, 1);
    const second = await runSteps(client, steps, draft, first, (n) => signed.push(n));
    assert.equal(second, 2);
    assert.deepEqual(asked, ["create", "deposit", "deposit"]);
    assert.deepEqual(signed, [1, 2]);
  });

  it("sends nothing while simulated", async () => {
    const client = createSimulatedVaultClient(async () => true);
    assert.equal(client.simulated, true);
    const step = steps[0];
    assert.ok(step);
    assert.deepEqual(await client.signStep(step, draft), { signature: null });
    assert.equal(client.created(draft).explorerUrl, null);
  });
});

describe("stored vaults", () => {
  it("keeps only entries the screens can read", () => {
    const good = {
      id: "sol-usdc-1",
      name: "SOL / USDC",
      valueUsd: 1000,
      tiers: { lp: 0, rebalance: 0, hedge: 0, lst: 0 },
      pendingSignatures: 0,
      lastMeetingAt: null,
      owner: "7xKp",
      poolId: "sol-usdc",
      caps: { lp: 2, rebalance: 1, hedge: 1, lst: 2 },
      simulated: true,
      createdAt: "2026-12-08T00:00:00.000Z",
    };
    assert.deepEqual(
      parseVaults(JSON.stringify([good, { ...good, poolId: "eth-usdc" }, { ...good, caps: { ...good.caps, lp: 9 } }])),
      [good],
    );
    assert.deepEqual(parseVaults("not json"), []);
    assert.deepEqual(parseVaults(null), []);
  });
});

describe("gainBasis", () => {
  it("labels the position card's gain line from depositSource", () => {
    assert.deepEqual(
      [gainBasis({ depositSource: "chain" }), gainBasis({ depositSource: "first-meeting" })].map((b) => [
        b?.label,
        b?.devnet,
      ]),
      [
        ["since deposit", true],
        ["since first meeting", false],
      ],
    );
    assert.equal(gainBasis({ depositSource: "current-value" }), null);
    assert.equal(gainBasis({})?.label, "since deposit");
    assert.equal(gainBasis({ depositSource: "demo" })?.devnet, false);
  });

  it("measures the gain at the agent's paired read, and hides it without one (DES-1031)", () => {
    // Just after an Add of 20: the value now holds it, the paired read and the deposit do not.
    const added = { depositSource: "chain", valueUsd: 31.7651, gainValueUsd: 11.7651, depositUsd: 11.5 } as const;
    const g = gainOf(added);
    assert.ok(g && Math.abs(g.usd - 0.2651) < 1e-9 && Math.abs(g.pct - 0.2651 / 11.5) < 1e-9);
    assert.equal(gainBasis({ ...added, gainValueUsd: null }), null);
    assert.equal(gainOf({ ...added, gainValueUsd: null }), null);
    // An older agent without the field: the value now, as before.
    assert.ok(Math.abs((gainOf({ depositSource: "chain", valueUsd: 12, depositUsd: 11.5 })?.usd ?? 0) - 0.5) < 1e-9);
    assert.equal(gainOf({ depositSource: "current-value", valueUsd: 12, depositUsd: 12 }), null);
  });
});

describe("goal on a live vault", () => {
  it("shows vs. just holding as a dash when the agent can't measure it, neutral at 0.0%", () => {
    assert.deepEqual(vsHoldView(null), { text: "—", tone: "neutral" });
    assert.deepEqual(vsHoldView(undefined), { text: "—", tone: "neutral" });
    assert.deepEqual(vsHoldView(0.0004), { text: "0.0%", tone: "neutral" });
    assert.deepEqual(vsHoldView(-0.0021), { text: "−0.2%", tone: "neg" });
    assert.deepEqual(vsHoldView(0.012), { text: "+1.2%", tone: "pos" });
  });

  it("names the goal check and the goal-limit signature", () => {
    assert.equal(wakeLabel({ reason: "goal", detail: "x" }), "Goal check");
    assert.equal(wakeLabel({ reason: "scheduled", detail: "x" }), null);
    assert.equal(requestReasonText("GoalLimit"), "At your goal limit — needs your signature");
    assert.equal(requestReasonText("OverTierLimit"), "OverTierLimit");
    const usd = (n: number) => `$${n}`;
    assert.equal(
      requestLimitNote({ reason: "GoalLimit", sizeUsd: 5, limitUsd: 9 }, usd),
      "Size $5 · at your goal limit every on-chain move waits for you, whatever the tier",
    );
    assert.equal(
      requestLimitNote({ reason: "OverTierLimit", sizeUsd: 5, limitUsd: 1 }, usd),
      "Size $5 · the tier allows $1 alone",
    );
    // A paper hedge at the limit is approved, not signed; a depeg also goes to the owner whatever the tier.
    assert.equal(requestReasonText("Depeg"), "JitoSOL is off its pool ratio — needs your signature");
    assert.equal(requestReasonText("GoalLimit", true), "At your goal limit — needs your approval");
    // The owner's own raise from the chat (DES-1014): it says what was asked, and that it moves no money.
    const raise = { kind: "set_tier" as const, job: "hedge" as const, from: 1 as const, tier: 3 as const };
    assert.equal(
      requestReasonText("OwnerRaise", false, raise),
      "You asked to raise Hedge from Tier 1 to Tier 3 — needs your signature",
    );
    assert.equal(
      requestLimitNote({ reason: "OwnerRaise", sizeUsd: 0, limitUsd: 0, choice: raise }, usd),
      "Gives the agent more room on Hedge · only the vault’s owner can raise a tier",
    );
    assert.equal(
      requestLimitNote({ reason: "GoalLimit", sizeUsd: 5, limitUsd: 9 }, usd, true),
      "Size $5 · at your goal limit every move waits for you, whatever the tier",
    );
    assert.equal(
      requestLimitNote({ reason: "Depeg", sizeUsd: 40, limitUsd: 200 }, usd),
      "Size $40 · while JitoSOL is off its pool ratio this waits for you, whatever the tier",
    );
    assert.equal(vsHoldView(-0.0004).text, "0.0%");
    // An LP move without a swap is $0: the note reads the shift instead of size and limit.
    const shift = { reason: "OverTierLimit" as const, sizeUsd: 0, limitUsd: 9, shift: { widths: 2.54, allowed: 2 } };
    assert.equal(requestLimitNote(shift, usd), "Shifts the range 2.5 widths · the tier allows 2 widths alone");
    assert.equal(
      requestLimitNote({ ...shift, shift: { widths: 1.04, allowed: 1 } }, usd),
      "Shifts the range 1 width · the tier allows 1 width alone",
    );
  });
});

describe("a JUP vault's screens", () => {
  const jup = poolById("jup-usdc");
  const sol = poolById("sol-usdc");

  it("names the position's tokens JUP and USDC, with no JitoSOL row", () => {
    const holdings = { ...JUP_VAULT.holdings, lpSol: 480, idleSol: 25, jitoSol: 3, jitoSolInSol: 3.1, usdc: 90 };
    const rows = tokenRows({ ...JUP_VAULT, holdings, price: 0.2057 }, jup);
    assert.deepEqual(
      rows.map((r) => r.sym),
      ["JUP", "JUP", "USDC"],
    );
    assert.equal(rows[0]?.amount, "480.00");
  });

  it("scores LST only in a SOL vault", () => {
    assert.deepEqual(scoredJobs("SOL"), ["lp", "hedge", "rebalance", "lst"]);
    assert.deepEqual(scoredJobs("JUP"), ["lp", "hedge", "rebalance"]);
  });

  it("draws the range chart's axis for a price near 0.20 as well as one near 60", () => {
    const j = priceAxis([0.1956, 0.218, 0.2057]);
    assert.equal(j.step, 0.01);
    assert.ok(j.lo <= 0.1956 && j.hi >= 0.218 && j.hi - j.lo < 0.06);
    assert.deepEqual(j.grid, [0.19, 0.2, 0.21, 0.22, 0.23]);
    const s = priceAxis([57.2, 63.1, 60.3]);
    assert.equal(s.step, 2);
    assert.deepEqual(s.grid, [56, 58, 60, 62, 64]);
    // One flat price still gets a band.
    const flat = priceAxis([0.2, 0.2]);
    assert.ok(flat.hi > flat.lo && flat.grid.length >= 2);
  });

  it("starts the deposit inside the wallet's balance, keeping the range's ratio", () => {
    const range = { lo: 0.18, hi: 0.23 };
    const start = splitValue(START_VALUE_USD, 0.2008, range);
    assert.ok(exceedsBalance(start, jup.sampleBalances), "the $1,000 start is more JUP than the sample balance");
    const fit = fitToBalance(start, jup.sampleBalances);
    assert.equal(exceedsBalance(fit, jup.sampleBalances), false);
    assert.ok(Math.abs(fit[0] / fit[1] - start[0] / start[1]) < 1e-9);
    const solStart = splitValue(START_VALUE_USD, 62.01, { lo: 55, hi: 70 });
    assert.equal(exceedsBalance(fitToBalance(solStart, sol.sampleBalances), sol.sampleBalances), false);
    const small: [number, number] = [1, 1];
    assert.deepEqual(fitToBalance(small, jup.sampleBalances), small);
  });
});

describe("a vault before its first deposit (DES-1023)", () => {
  // What the agent sends for a JUP vault made but not funded (devnet 2FFRBoJE…, 12-10).
  const holdings = { lpSol: 0, usdc: 0, lpUsdc: 0, jitoSol: 0, jitoSolInSol: 0, idleSol: 0 };
  const empty = {
    ...JUP_VAULT,
    holdings,
    valueUsd: 0,
    depositUsd: 0,
    range: { lower: 0, upper: 0 },
    positionOpen: false,
    price: 0.1989,
  };

  it("lists the pair's tokens at zero, never NaN", () => {
    assert.equal(emptyVault(empty), true);
    const rows = tokenRows(empty, poolById("jup-usdc"));
    assert.deepEqual(
      rows.map((r) => `${r.sym} ${r.amount} ${r.usd}`),
      ["JUP 0.00 0", "USDC 0.00 0"],
    );
  });

  it("still splits a vault with a value by its range, and reads holdings as funded", () => {
    assert.equal(emptyVault(JUP_VAULT), false);
    assert.equal(emptyVault({ ...empty, holdings: { ...holdings, idleSol: 5 } }), false);
    for (const r of tokenRows(JUP_VAULT, poolById("jup-usdc"))) assert.ok(Number.isFinite(r.usd) && r.usd > 0);
  });

  it("has no range to show before one is placed, and keeps the last one once emptied", () => {
    assert.equal(hasRange(empty), false);
    // Funded, not in the pool yet: the agent still sends 0–0.
    const funded = { ...empty, holdings: { ...holdings, idleSol: 480, usdc: 95 }, valueUsd: 190 };
    assert.equal(emptyVault(funded), false);
    assert.equal(hasRange(funded), false);
    // Everything withdrawn after a position: empty again, but the last range stays.
    const emptied = { ...empty, range: { lower: 0.18, upper: 0.23 } };
    assert.equal(emptyVault(emptied), true);
    assert.equal(hasRange(emptied), true);
    assert.equal(hasRange(JUP_VAULT), true);
  });
});

describe("a vault out of the pool", () => {
  it("reads positionOpen: false as out, and a view without it as in", () => {
    assert.equal(outOfPool({ ...JUP_VAULT, positionOpen: false }), true);
    assert.equal(outOfPool({ ...JUP_VAULT, positionOpen: true }), false);
    assert.equal(outOfPool(JUP_VAULT), false);
  });

  it("lists every token as idle out of the pool, with no in-LP row", () => {
    const holdings = { ...JUP_VAULT.holdings, lpSol: 0, idleSol: 467, jitoSol: 0, jitoSolInSol: 0, usdc: 103 };
    const view = { ...JUP_VAULT, holdings, price: 0.2071, positionOpen: false };
    const rows = tokenRows(view, poolById("jup-usdc"));
    assert.deepEqual(
      rows.map((r) => `${r.sym} ${r.note}`),
      ["JUP idle", "USDC idle"],
    );
    assert.ok(Math.abs((rows[0]?.usd ?? 0) - 467 * 0.2071) < 1e-9);
  });

  it("marks the range history's hours out of the pool", () => {
    assert.equal(segmentOut({ h: 4, out: true }), true);
    assert.equal(segmentOut({ h: 0 }), false);
  });

  it("says the exit in words", () => {
    assert.equal(choiceWords("close_range"), "leave the pool");
    assert.equal(choiceWords("move_range"), "move range");
  });
});
