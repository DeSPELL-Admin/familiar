import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_NAMES, AGENT_TOOLS, type CouncilDecision, TOOL_KINDS, type ToolName } from "@familiar/shared";
import { encodeErrorResult } from "viem";
import { vaultShareBps, vaultValuation } from "./fake.ts";
import type { CouncilPorts, MoveIntent, MovePreview } from "./ports.ts";
import { FAMILIAR_ERRORS } from "./revert.ts";
import { buildWorld, VAULT } from "./scenarios.ts";
import {
  executeMove,
  type Hand,
  HandoffRefused,
  HandoffUnknown,
  logDecision,
  MAX_PREVIEWS,
  previewMove,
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
 * `_inToken1`. Only the share check applies (the range checks are the fake world's).
 */
function previewPort(holdings: { amount0: bigint; amount1: bigint }, sqrtPrice: bigint, limitBps: bigint) {
  const seen: bigint[] = [];
  const preview = async (intent: MoveIntent): Promise<MovePreview> => {
    const swap = { zeroForOne: intent.swap.zeroForOne, amountIn: BigInt(intent.swap.amountIn) };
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

test("a swap the vault refuses right at the tier share is trimmed by the vault's own numbers until it passes", async () => {
  const { world } = buildWorld();
  const base = {
    chain: "unichain-sepolia" as const,
    vault: VAULT,
    from: VAULT,
    to: { tickLower: 0, tickUpper: 60 },
  };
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
    const ports: CouncilPorts = { ...world.ports(), simulator: { ...world.ports().simulator, preview: port.preview } };
    const planned = BigInt(k.swap.amountIn);
    const asPlanned = { zeroForOne: k.swap.zeroForOne, amountIn: planned };
    assert.ok(vaultShareBps(k.holdings, k.sqrtPrice, asPlanned) > 1000n, `${k.name}: refused as planned`);
    const nyx = new ToolSession("F", "c").hand("nyx");
    const sized = await previewMove(nyx, ports, "spot", { ...base, swap: k.swap }, 1000);
    const sent = BigInt(sized.plan.amountIn);
    assert.equal(sized.violation, null, k.name);
    assert.ok(vaultShareBps(k.holdings, k.sqrtPrice, { ...asPlanned, amountIn: sent }) <= 1000n, k.name);
    assert.ok(sent < planned && planned - sent <= planned / 10_000n, `${k.name}: trimmed by ${planned - sent}`);
    assert.equal(sized.trimmedFrom, k.swap.amountIn);
    assert.ok(port.seen.length <= MAX_PREVIEWS, k.name);
    assert.ok(Math.abs((sized.amount?.value ?? 0) - k.swap.amountUsd * (Number(sent) / Number(planned))) < 1e-6);
  }
  const k = cases[0];
  assert.ok(k);
  assert.ok(
    vaultShareBps(k.holdings, k.sqrtPrice, { zeroForOne: false, amountIn: BigInt(k.swap.amountIn) - 1n }) > 1000n,
    "one wei less is still refused",
  );
});

test("a swap clearly over the share, or blocked by another limit, is never shrunk to fit", async () => {
  const { world } = buildWorld();
  const intent = {
    chain: "unichain-sepolia" as const,
    vault: VAULT,
    from: VAULT,
    to: { tickLower: 0, tickUpper: 60 },
    swap: { zeroForOne: false, amountIn: (105n * 10n ** 21n).toString(), amountUsd: 105_000 },
  };
  // 10.5% of the vault against a 10% limit: more than the 1% the vault's rounding could explain.
  const over = previewPort({ amount0: 0n, amount1: 10n ** 24n }, 2n ** 96n, 1000n);
  const ports = { ...world.ports(), simulator: { ...world.ports().simulator, preview: over.preview } };
  const nyx = new ToolSession("F", "c").hand("nyx");
  const sized = await previewMove(nyx, ports, "spot", intent, 1000);
  assert.equal(sized.plan, intent.swap);
  assert.equal(sized.trimmedFrom, null);
  assert.equal(sized.violation?.error, "TierShareExceeded");
  assert.equal(over.seen.length, 1);
  // Cooling down: the vault reports the cooldown first, so nothing says the share is the problem.
  const cooling = {
    ...ports,
    simulator: {
      ...ports.simulator,
      preview: async () => ({
        violation: encodeErrorResult({ abi: FAMILIAR_ERRORS, errorName: "CooldownActive", args: [1n] }),
        swapValue: "1",
        vaultValue: "10",
      }),
    },
  };
  const held = await previewMove(nyx, cooling, "spot", intent, 1000);
  assert.equal(held.plan, intent.swap);
  assert.equal(held.violation?.error, "CooldownActive");
});
