/** Shared setup for the tests: the demo vault on the fakes, a fixed clock and the scripted model. */
import { Agent } from "./app.ts";
import { DEMO_VAULT, demoModel, FakeData, FakeProgram, fixedClock } from "./fake.ts";
import type { AgentModel } from "./model.ts";
import type { MemoWriter } from "./ports.ts";
import type { ForceAction } from "./types.ts";

export const START = "2026-12-08T13:00:00.000Z";

export function setup(
  options: {
    model?: AgentModel;
    memoWriter?: MemoWriter | null;
    forceAction?: ForceAction | null;
    forceVault?: string;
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
