/** Shared setup for the tests: the demo vault on the fakes, a fixed clock and the scripted model. */
import { Agent } from "./app.ts";
import { cite, DEMO_VAULT, demoModel, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import { type AgentModel, type ModelRequest, ScriptedModel } from "./model.ts";
import type { MemoWriter } from "./ports.ts";
import type { ForceAction } from "./types.ts";

export const START = "2026-12-08T13:00:00.000Z";

export function setup(
  options: {
    model?: AgentModel;
    memoWriter?: MemoWriter | null;
    forceAction?: ForceAction | null;
    forceVault?: string;
    referenceWaitMs?: number;
    referenceReuseMs?: number;
  } = {},
) {
  const clock = fixedClock(START);
  const data = new FakeData(clock);
  const program = new FakeProgram(clock);
  const model = options.model ?? demoModel();
  const agent = new Agent({
    data,
    stakePool: data,
    program,
    model,
    memoWriter: options.memoWriter ?? null,
    cluster: "devnet",
    clock,
    vaults: [DEMO_VAULT],
    forceAction: options.forceAction ?? null,
    ...(options.forceVault ? { forceVault: options.forceVault } : {}),
    ...(options.referenceWaitMs === undefined ? {} : { referenceWaitMs: options.referenceWaitMs }),
    ...(options.referenceReuseMs === undefined ? {} : { referenceReuseMs: options.referenceReuseMs }),
  });
  // The SPEC's paper short before meeting #14.
  agent.store.hedge(DEMO_VAULT).shortSol = 0.78;
  const vault = () => {
    const v = program.vaults.get(DEMO_VAULT);
    if (!v) throw new Error("no demo vault");
    return v;
  };
  return {
    clock,
    data,
    program,
    agent,
    vault,
    model,
    meet: () => agent.council.meet(DEMO_VAULT, { reason: "outside", detail: "open interest +24% in 1h" }),
  };
}

/** The demo script, citing the LP option on the table: leaving (over holding) or coming back (over staying out). */
export function lpModel(label: string) {
  const demo = demoModel();
  const kitChoices = (request: ModelRequest) => {
    const properties = (request.schema as { properties: Record<string, unknown> }).properties;
    const choiceProps = (properties.choices as { properties: Record<string, { enum: string[] }> }).properties;
    return Object.fromEntries(Object.entries(choiceProps).map(([job, s]) => [job, s.enum[0] as string]));
  };
  return new ScriptedModel((request: ModelRequest) => {
    const p = request.prompt;
    if (request.agent === "lumen") {
      return { read: "range", proposed: [], statement: `It gains ${cite(p, label)}.` };
    }
    if (request.agent === "nyx") {
      const properties = (request.schema as { properties: Record<string, unknown> }).properties;
      return Object.fromEntries(
        Object.keys(properties).map((job) => [job, { verdict: "pass", statement: "Inside its tier." }]),
      );
    }
    if (request.agent === "kit") {
      return { choices: kitChoices(request), statement: `Taking it: it gains ${cite(p, label)}.` };
    }
    return demo.complete(request);
  });
}
