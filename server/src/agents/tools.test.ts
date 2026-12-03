import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_NAMES, AGENT_TOOLS, type CouncilDecision, TOOL_KINDS, type ToolName } from "@familiar/shared";
import { buildWorld, VAULT } from "./scenarios.ts";
import {
  executeMove,
  type Hand,
  logDecision,
  requestSignature,
  simulateMove,
  ToolNotGranted,
  ToolSession,
} from "./tools.ts";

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
    swap: { zeroForOne: true, amountUsd: 0 },
  };
  const move = world.prepare(intent);
  for (const agent of ["lumen", "nyx"] as const) {
    const hand = session.hand(agent) as unknown as Hand<"kit">;
    await assert.rejects(executeMove(hand, ports, decision, move), ToolNotGranted);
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
    swap: { zeroForOne: true, amountUsd: 0 },
  };
  const move = world.prepare(intent);
  const base = { meetingId: "m", chain: intent.chain, vault: VAULT, action: "move" };
  for (const route of ["signature", "none"] as const) {
    const decision = { ...base, route, to: intent.to } as CouncilDecision;
    await assert.rejects(executeMove(kit, world.ports(), decision, move), /routed to execute/);
  }
  const other = { ...base, route: "execute", to: { tickLower: 60, tickUpper: 120 } } as CouncilDecision;
  await assert.rejects(executeMove(kit, world.ports(), other, move), /different vault or range/);
  assert.equal(world.executed.length, 0);
});
