import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_NAMES, AGENT_TOOLS, type CouncilDecision, TOOL_KINDS, type ToolName } from "@familiar/shared";
import { decodeFunctionData, encodeErrorResult, encodeFunctionData, maxUint160 } from "viem";
import { vaultShareBps, vaultValuation } from "./fake.ts";
import type { EconomicsInput } from "./math.ts";
import type { CouncilPorts, MoveIntent, MovePreview, PoolInfo, PreparedMove, SwapPlan } from "./ports.ts";
import { FAMILIAR_ERRORS } from "./revert.ts";
import { buildWorld, VAULT } from "./scenarios.ts";
import { VAULT_MOVE_ABI } from "./simulate.ts";
import {
  type CandidateEconomics,
  executeMove,
  type Hand,
  HandoffRefused,
  HandoffUnknown,
  logDecision,
  MAX_PREVIEWS,
  previewMove,
  priceCandidate,
  requestSignature,
  simulateMove,
  ToolNotGranted,
  ToolSession,
} from "./tools.ts";

const NO_EXPIRY = { notAfter: null };

const ALL_TOOLS = Object.keys(TOOL_KINDS) as ToolName[];

test("each agent holds only its own tools: Lumen reads, Nyx reads and simulates, Kit acts", () => {
  for (const tool of AGENT_TOOLS.lumen) assert.equal(TOOL_KINDS[tool], "read", tool);
  for (const tool of AGENT_TOOLS.nyx) assert.notEqual(TOOL_KINDS[tool], "act", tool);
  assert.deepEqual(
    ALL_TOOLS.filter((t) => TOOL_KINDS[t] === "act").sort(),
    [...AGENT_TOOLS.kit].sort(),
    "execute, signature request, HCS log, tier lowering and reply belong to Kit alone",
  );
  assert.deepEqual(
    ALL_TOOLS.filter((t) => TOOL_KINDS[t] === "simulate").every((t) =>
      (AGENT_TOOLS.nyx as readonly string[]).includes(t),
    ),
    true,
  );
});

test("a hand refuses every tool outside its agent's set and records the refusal", async () => {
  for (const agent of AGENT_NAMES) {
    const session = new ToolSession("F", "c");
    const hand = session.hand(agent);
    for (const tool of ALL_TOOLS) {
      const granted = (AGENT_TOOLS[agent] as readonly string[]).includes(tool);
      const call = hand.use(tool, {}, () => "ran");
      if (granted) {
        assert.equal(await call, "ran", `${agent} should run ${tool}`);
      } else {
        await assert.rejects(call, ToolNotGranted, `${agent} must not run ${tool}`);
      }
    }
    const refused = session.calls.filter((c) => !c.ok);
    assert.equal(refused.length, ALL_TOOLS.length - AGENT_TOOLS[agent].length);
    assert.ok(refused.every((c) => c.error === "not granted" && c.output === null));
  }
});

test("Lumen and Nyx cannot execute, sign or log even when handed the typed Kit tools", async () => {
  const { world } = buildWorld();
  const ports = world.ports();
  const session = new ToolSession("F", "c");
  const decision = {
    meetingId: "m",
    action: "move",
    route: "execute",
    to: { tickLower: 0, tickUpper: 60 },
  } as CouncilDecision;
  const intent = {
    chain: "unichain-sepolia" as const,
    vault: VAULT,
    from: VAULT,
    to: { tickLower: 0, tickUpper: 60 },
    swap: { zeroForOne: true, amountIn: "0", amountUsd: 0 },
  };
  const move = world.prepare(intent);
  for (const agent of ["lumen", "nyx"] as const) {
    const hand = session.hand(agent) as unknown as Hand<"kit">;
    await assert.rejects(
      executeMove(hand, ports, decision, move, NO_EXPIRY, () => world.now),
      ToolNotGranted,
    );
    await assert.rejects(
      requestSignature(hand, ports, {
        kind: "move",
        meetingId: "m",
        chain: "unichain-sepolia",
        vault: VAULT,
        to: null,
        toTier: null,
        swap: null,
        reasons: [],
        revert: null,
      }),
      ToolNotGranted,
    );
    await assert.rejects(logDecision(hand, ports, { decision } as never), ToolNotGranted);
  }
  await assert.rejects(
    simulateMove(session.hand("kit") as unknown as Hand<"nyx">, ports, "spot", intent),
    ToolNotGranted,
    "Kit does not simulate; Nyx does",
  );
  assert.equal(world.executed.length + world.signatures.length + world.logged.length + world.simulated.length, 0);
});

test("execute_move refuses a decision that is not an in-limit move, or a transaction for another range", async () => {
  const { world } = buildWorld();
  const kit = new ToolSession("F", "c").hand("kit");
  const intent = {
    chain: "unichain-sepolia" as const,
    vault: VAULT,
    from: VAULT,
    to: { tickLower: 0, tickUpper: 60 },
    swap: { zeroForOne: true, amountIn: "0", amountUsd: 0 },
  };
  const move = world.prepare(intent);
  const base = { meetingId: "m", chain: intent.chain, vault: VAULT, action: "move" };
  const now = () => world.now;
  for (const route of ["signature", "none"] as const) {
    const decision = { ...base, route, to: intent.to } as CouncilDecision;
    await assert.rejects(executeMove(kit, world.ports(), decision, move, NO_EXPIRY, now), /routed to execute/);
  }
  const other = { ...base, route: "execute", to: { tickLower: 60, tickUpper: 120 } } as CouncilDecision;
  await assert.rejects(executeMove(kit, world.ports(), other, move, NO_EXPIRY, now), /different vault, recipient/);
  // Same vault and range in the intent, but the bytes go to another contract.
  const elsewhere = { ...move, to: "0x00000000000000000000000000000000000000e1" as const };
  const decision = { ...base, route: "execute", to: intent.to } as CouncilDecision;
  await assert.rejects(executeMove(kit, world.ports(), decision, elsewhere, NO_EXPIRY, now), /recipient/);
  assert.equal(world.executed.length, 0);
});

test("simulate_move never simulates a prepared transaction addressed to anything but the vault", async () => {
  const { world } = buildWorld();
  const nyx = new ToolSession("F", "c").hand("nyx");
  const ports = world.ports();
  const intent = {
    chain: "unichain-sepolia" as const,
    vault: VAULT,
    from: VAULT,
    to: { tickLower: 0, tickUpper: 60 },
    swap: { zeroForOne: true, amountIn: "0", amountUsd: 0 },
  };
  const elsewhere = {
    ...ports,
    simulator: {
      prepare: async () => ({ ...world.prepare(intent), to: "0x00000000000000000000000000000000000000e1" as const }),
      simulate: async () => ({ ok: true as const, gasUsed: 1 }),
      preview: ports.simulator.preview,
    },
  };
  const sim = await simulateMove(nyx, elsewhere, "spot", intent);
  assert.equal(sim.ok, false);
  assert.equal(sim.gate.effect, "signature");
  assert.match(sim.gate.reason, /addressed to 0x0{38}e1, not to the vault/);
});

test("execute_move: an expired reference never reaches the executor; a lost answer is checked, not assumed", async () => {
  const { world } = buildWorld();
  const kit = new ToolSession("F", "c").hand("kit");
  const intent = {
    chain: "unichain-sepolia" as const,
    vault: VAULT,
    from: VAULT,
    to: { tickLower: 0, tickUpper: 60 },
    swap: { zeroForOne: true, amountIn: "0", amountUsd: 0 },
  };
  const move = world.prepare(intent);
  const decision = (meetingId: string) =>
    ({
      meetingId,
      chain: intent.chain,
      vault: VAULT,
      action: "move",
      route: "execute",
      to: intent.to,
    }) as CouncilDecision;
  const now = () => world.now;

  const expired = { notAfter: new Date(world.now - 1).toISOString() };
  const refused = await executeMove(kit, world.ports(), decision("m1"), move, expired, now).catch((e: unknown) => e);
  assert.ok(refused instanceof HandoffRefused && refused.expired);
  assert.equal(world.executed.length, 0);

  // Fresh here, expired by the time the executor could send: the executor refuses, and that is an expired refusal.
  const soon = { notAfter: new Date(world.now + 1000).toISOString() };
  world.onExecute = () => {
    world.now += 2000;
  };
  const late = await executeMove(kit, world.ports(), decision("m0"), move, soon, now).catch((e: unknown) => e);
  assert.ok(late instanceof HandoffRefused && late.expired, String(late));
  // The same refusal with the answer lost: the executor's status says it refused for expiry.
  world.executeFails = "after";
  const soonAgain = { notAfter: new Date(world.now + 1000).toISOString() };
  const lost = await executeMove(kit, world.ports(), decision("m0b"), move, soonAgain, now).catch((e: unknown) => e);
  assert.ok(lost instanceof HandoffRefused && lost.expired, String(lost));
  assert.deepEqual([...world.refused.keys()], ["m0", "m0b"]);
  assert.equal(world.executed.length, 0);
  world.onExecute = null;
  world.executeFails = null;

  // The executor took it but the answer was lost: asked, and it says it has the move.
  world.executeFails = "after";
  const taken = await executeMove(kit, world.ports(), decision("m2"), move, NO_EXPIRY, now);
  assert.equal(taken.status, "accepted");
  // It never got there: asked, and it does not know the meeting.
  world.executeFails = "before";
  await assert.rejects(executeMove(kit, world.ports(), decision("m3"), move, NO_EXPIRY, now), HandoffRefused);
  // Nobody can say: unknown, not "nothing was sent".
  world.executeFails = "after";
  world.statusFails = true;
  await assert.rejects(executeMove(kit, world.ports(), decision("m4"), move, NO_EXPIRY, now), HandoffUnknown);
  assert.deepEqual(
    world.executed.map((e) => e.decision.meetingId),
    ["m2", "m4"],
  );
});

/**
 * A vault preview with fixed holdings and sqrt price, computed like FamiliarVault: `_valuation`, `checkShare`,
 * `_inToken1`. Only the share check applies (the range checks are the fake world's). The swap is read from the
 * prepared calldata, as the vault reads it.
 */
function previewPort(holdings: { amount0: bigint; amount1: bigint }, sqrtPrice: bigint, limitBps: bigint) {
  const seen: bigint[] = [];
  const preview = async (move: PreparedMove): Promise<MovePreview> => {
    const call = decodeFunctionData({ abi: VAULT_MOVE_ABI, data: move.data });
    assert.equal(call.functionName, "rebalance");
    const [request] = call.args as readonly [{ swap: { zeroForOne: boolean; amountIn: bigint } }];
    const swap = { zeroForOne: request.swap.zeroForOne, amountIn: request.swap.amountIn };
    seen.push(swap.amountIn);
    const { swapX64, vaultX64 } = vaultValuation(holdings, sqrtPrice, swap);
    const share = vaultShareBps(holdings, sqrtPrice, swap);
    const Q64 = 2n ** 64n;
    return {
      violation:
        share > limitBps
          ? encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName: "TierShareExceeded", args: [share, limitBps] })
          : "0x",
      swapValue: (swapX64 / Q64 + (swapX64 % Q64 === 0n ? 0n : 1n)).toString(),
      vaultValue: (vaultX64 / Q64).toString(),
    };
  };
  return { seen, preview };
}

const INFO: PoolInfo = {
  decimals0: 18,
  decimals1: 18,
  symbol0: "tWETH",
  symbol1: "tUSD",
  feePips: 3000,
  tickSpacing: 60,
  base: "currency0",
};

/** A move candidate priced from a plain input, with the case's swap as its plan, and the hold it is compared with. */
async function priced(plan: SwapPlan): Promise<{ spot: CandidateEconomics; hold: CandidateEconomics }> {
  const input: EconomicsInput = {
    quote: "token1",
    price: 1,
    liquidity: 1e5,
    current: { Pa: 0.9, Pb: 1.0 },
    candidate: { Pa: 0.95, Pb: 1.05 },
    hold: false,
    inRangeRatio: 0.9,
    activeLiquidity: 1e7,
    volumePerHourUsd: 50_000,
    feeRate: 0.003,
    hourlyVol: 0.01,
    horizonHours: 24,
    gasUsd: 1,
  };
  const lumen = new ToolSession("F", "c").hand("lumen");
  return lumen.use("move_economics", {}, (fact) => {
    const hold = priceCandidate(
      fact,
      "hold",
      { ...input, hold: true, candidate: input.current, gasUsd: 0 },
      INFO,
      null,
    );
    const spot = priceCandidate(fact, "spot", input, INFO, hold);
    return { spot: { ...spot, plan }, hold };
  });
}

const PLANNED_BASE = {
  chain: "unichain-sepolia" as const,
  vault: VAULT,
  from: VAULT,
  to: { tickLower: 0, tickUpper: 60 },
};

async function sizeWith(
  port: Pick<ReturnType<typeof previewPort>, "preview">,
  swap: SwapPlan,
  stateLimitBps = 1000,
  prepared: MoveIntent[] = [],
) {
  const { world } = buildWorld();
  const base = world.ports().simulator;
  const prepare = async (intent: MoveIntent) => {
    prepared.push(intent);
    return base.prepare(intent);
  };
  const ports: CouncilPorts = { ...world.ports(), simulator: { ...base, prepare, preview: port.preview } };
  const { spot, hold } = await priced(swap);
  const nyx = new ToolSession("F", "c").hand("nyx");
  return previewMove(nyx, ports, INFO, spot, hold, { ...PLANNED_BASE, swap }, stateLimitBps);
}

test("a swap the vault refuses right at the tier share is trimmed by the vault's own numbers until it passes", async () => {
  const cases = [
    {
      name: "large raw amounts: the float plan for 10% of 1e24 wei lands 8,388,608 wei over, past any fixed 1 wei trim",
      holdings: { amount0: 0n, amount1: 10n ** 24n + 7n },
      sqrtPrice: 2n ** 96n,
      swap: { zeroForOne: false, amountIn: BigInt(Math.floor(1e24 * 0.1)).toString(), amountUsd: 1e5 },
    },
    {
      name: "a sqrt price above 2^128: the vault rounds the token0 value twice, against the swap",
      holdings: { amount0: 10n ** 12n, amount1: 0n },
      sqrtPrice: 2n ** 130n + 12_345n,
      swap: { zeroForOne: true, amountIn: (10n ** 11n).toString(), amountUsd: 1e5 },
    },
  ];
  for (const k of cases) {
    const port = previewPort(k.holdings, k.sqrtPrice, 1000n);
    const planned = BigInt(k.swap.amountIn);
    const asPlanned = { zeroForOne: k.swap.zeroForOne, amountIn: planned };
    assert.ok(vaultShareBps(k.holdings, k.sqrtPrice, asPlanned) > 1000n, `${k.name}: refused as planned`);
    const prepared: MoveIntent[] = [];
    const sized = await sizeWith(port, k.swap, 1000, prepared);
    const sent = BigInt(sized.move.intent.swap.amountIn);
    assert.equal(sized.violation, null, k.name);
    assert.ok(vaultShareBps(k.holdings, k.sqrtPrice, { ...asPlanned, amountIn: sent }) <= 1000n, k.name);
    assert.ok(sent < planned && planned - sent <= planned / 10_000n, `${k.name}: trimmed by ${planned - sent}`);
    assert.equal(sized.trimmedFrom, k.swap.amountIn);
    assert.ok(port.seen.length <= MAX_PREVIEWS, k.name);
    assert.deepEqual(sized.tried, port.seen.map(String));
    // The bytes that passed are the ones handed on, and the candidate is priced again with that exact swap.
    const [request] = decodeFunctionData({ abi: VAULT_MOVE_ABI, data: sized.move.data }).args as readonly [
      { swap: { amountIn: bigint } },
    ];
    assert.equal(request.swap.amountIn, sent);
    assert.equal(sized.economics?.plan.amountIn, sent.toString(), k.name);
    assert.deepEqual(sized.move.intent.swap, sized.economics?.plan);
    // Every try is encoded with its own raw amount and USD value: the bytes sent were prepared with the final plan.
    assert.deepEqual(prepared.at(-1)?.swap, sized.economics?.plan, k.name);
    for (const intent of prepared.slice(1)) {
      assert.notEqual(intent.swap.amountUsd, k.swap.amountUsd, `${k.name}: a trimmed try keeps the planned USD value`);
    }
    assert.equal(sized.economics?.swapAmount.value, sized.economics?.plan.amountUsd);
  }
  const k = cases[0];
  assert.ok(k);
  assert.ok(
    vaultShareBps(k.holdings, k.sqrtPrice, { zeroForOne: false, amountIn: BigInt(k.swap.amountIn) - 1n }) > 1000n,
    "one wei less is still refused",
  );
});

test("the 1% floor is previewed too: 100 refused at 10% of 990, 99 passes", async () => {
  // The vault's numbers allow 99 (one unit less is 98, below the floor), so the floor itself is tried.
  const port = previewPort({ amount0: 0n, amount1: 990n }, 2n ** 96n, 1000n);
  const sized = await sizeWith(port, { zeroForOne: false, amountIn: "100", amountUsd: 100 });
  assert.deepEqual(port.seen, [100n, 99n]);
  assert.equal(sized.violation, null);
  assert.equal(sized.move.intent.swap.amountIn, "99");
  assert.equal(sized.trimmedFrom, "100");
});

test("a trimmed swap prices the move again: fees, LVR, cost and score all follow the smaller swap", async () => {
  const { spot } = await priced({ zeroForOne: false, amountIn: "0", amountUsd: 0 });
  const raw = BigInt(Math.floor(spot.raw.swap.amountIn * 1e18));
  // The vault's holdings put this swap at 10.01% of it.
  const port = previewPort({ amount0: 0n, amount1: raw * 10n - raw / 1000n }, 2n ** 96n, 1000n);
  const sized = await sizeWith(port, { ...spot.plan, amountIn: raw.toString() });
  const e = sized.economics;
  assert.ok(e, "trimmed, so priced again");
  assert.ok(BigInt(e.plan.amountIn) < raw);
  assert.ok(e.swapAmount.value < spot.swapAmount.value);
  assert.ok(Math.abs(e.score.value - (e.expectedFees.value - e.expectedLvr.value - e.moveCost.value)) < 1e-9);
  assert.match(e.score.label, /swap trimmed to the vault's check/);
  assert.equal(e.score.tool, "preview_move");
});

test("a swap clearly over the share, or blocked by another limit, is never shrunk to fit", async () => {
  const swap = { zeroForOne: false, amountIn: (105n * 10n ** 21n).toString(), amountUsd: 105_000 };
  // 10.5% of the vault against a 10% limit: more than the 1% the vault's rounding could explain. The 1% floor is
  // tried once, then the swap stays as planned and the vault's refusal stands.
  const over = previewPort({ amount0: 0n, amount1: 10n ** 24n }, 2n ** 96n, 1000n);
  const sized = await sizeWith(over, swap);
  assert.equal(sized.move.intent.swap.amountIn, swap.amountIn);
  assert.equal(sized.trimmedFrom, null);
  assert.equal(sized.economics, null);
  assert.equal(sized.violation?.error, "TierShareExceeded");
  assert.deepEqual(over.seen, [105n * 10n ** 21n, 105n * 10n ** 21n - (105n * 10n ** 21n) / 100n]);
  // Cooling down: the vault reports the cooldown first, so nothing says the share is the problem.
  const cooling = {
    seen: [] as bigint[],
    preview: async () => ({
      violation: encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName: "CooldownActive", args: [1n] }),
      swapValue: "1",
      vaultValue: "10",
    }),
  };
  const held = await sizeWith(cooling, swap);
  assert.equal(held.move.intent.swap.amountIn, swap.amountIn);
  assert.equal(held.violation?.error, "CooldownActive");
  assert.deepEqual(held.tried, [swap.amountIn]);
});

test("bytes that are not the vault's rebalance for the intent are never previewed, simulated or handed over", async () => {
  const { world } = buildWorld();
  const swap = { zeroForOne: true, amountIn: "5000", amountUsd: 5 };
  const intent: MoveIntent = { ...PLANNED_BASE, swap };
  const request = {
    tickLower: 0,
    tickUpper: 60,
    swap: { zeroForOne: true, amountIn: 5000n, minAmountOut: 0n },
    minSqrtPriceX96: 0n,
    maxSqrtPriceX96: maxUint160,
  };
  const good = world.prepare(intent);
  const cases: [string, PreparedMove, RegExp][] = [
    [
      "the view instead of the move",
      { ...good, data: encodeFunctionData({ abi: VAULT_MOVE_ABI, functionName: "previewRebalance", args: [request] }) },
      /calls previewRebalance, not rebalance/,
    ],
    [
      "another swap amount",
      {
        ...good,
        data: encodeFunctionData({
          abi: VAULT_MOVE_ABI,
          functionName: "rebalance",
          args: [{ ...request, swap: { ...request.swap, amountIn: 50_000n } }],
        }),
      },
      /swaps 50000 token0, not 5000 token0/,
    ],
    [
      "another range",
      {
        ...good,
        data: encodeFunctionData({
          abi: VAULT_MOVE_ABI,
          functionName: "rebalance",
          args: [{ ...request, tickLower: 60, tickUpper: 120 }],
        }),
      },
      /moves to ticks 60\.\.120, not 0\.\.60/,
    ],
    ["value attached", { ...good, value: "1" }, /sends 1 wei with the call/],
    ["not ABI calldata", { ...good, data: "0xdeadbeef" }, /is not a FamiliarVault\.rebalance\(MoveRequest\) call/],
  ];
  const nyx = new ToolSession("F", "c").hand("nyx");
  const kit = new ToolSession("F", "c").hand("kit");
  const decision = {
    meetingId: "m",
    chain: intent.chain,
    vault: VAULT,
    action: "move",
    route: "execute",
    to: intent.to,
  } as CouncilDecision;
  const { spot, hold } = await priced(swap);
  for (const [name, bad, reason] of cases) {
    const ports: CouncilPorts = {
      ...world.ports(),
      simulator: { ...world.ports().simulator, prepare: async () => bad },
    };
    await assert.rejects(previewMove(nyx, ports, INFO, spot, hold, intent, 1000), reason, name);
    const sim = await simulateMove(nyx, ports, "spot", intent, bad);
    assert.equal(sim.ok, false, name);
    assert.match(sim.gate.reason, reason, name);
    await assert.rejects(
      executeMove(kit, ports, decision, bad, NO_EXPIRY, () => world.now),
      (e: unknown) => e instanceof HandoffRefused && reason.test(e.message),
      name,
    );
  }
  assert.equal(world.previewed.length + world.simulated.length + world.executed.length, 0);
  // The real thing passes all three, with the same bytes.
  const sized = await previewMove(nyx, world.ports(), INFO, spot, hold, intent, 1000);
  assert.equal(sized.move.data, good.data);
});

test("the vault's own limit sizes the trim, when the tier was lowered since the vault state was read", async () => {
  // Read at Tier 3 (50%); the vault is at Tier 2 (25%) by the time it previews. A swap of 25.08% of the vault.
  const vault = 10n ** 22n;
  const planned = (vault * 2508n) / 10_000n;
  const port = previewPort({ amount0: 0n, amount1: vault }, 2n ** 96n, 2500n);
  const sized = await sizeWith(port, { zeroForOne: false, amountIn: planned.toString(), amountUsd: 2508 }, 5000);
  assert.equal(sized.violation, null);
  assert.equal(port.seen.length, 2, "one trim, from the limit in the vault's error");
  assert.ok(
    vaultShareBps({ amount0: 0n, amount1: vault }, 2n ** 96n, { zeroForOne: false, amountIn: port.seen[1] ?? 0n }) <=
      2500n,
  );
  assert.equal(sized.limit?.bps, 2500);
  assert.equal(sized.limit?.fact.value, 0.25);
  assert.equal(sized.limit?.fact.tool, "preview_move");
});

test("the last preview left tries the 1% floor", async () => {
  // A vault whose numbers only ever allow one unit less, but which accepts anything at the floor or below.
  const planned = 1_000_000n;
  const floor = planned - planned / 100n;
  const seen: bigint[] = [];
  const preview = async (move: PreparedMove): Promise<MovePreview> => {
    const amount = BigInt(move.intent.swap.amountIn);
    seen.push(amount);
    if (amount <= floor) return { violation: "0x", swapValue: "9900", vaultValue: "100000" };
    return {
      violation: encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName: "TierShareExceeded", args: [1001n, 1000n] }),
      swapValue: "10000",
      vaultValue: "100000",
    };
  };
  const sized = await sizeWith({ preview }, { zeroForOne: false, amountIn: planned.toString(), amountUsd: 1 });
  assert.deepEqual(seen, [planned, planned - 1n, planned - 2n, floor]);
  assert.equal(seen.length, MAX_PREVIEWS);
  assert.equal(sized.violation, null);
  assert.equal(sized.move.intent.swap.amountIn, floor.toString());
});
