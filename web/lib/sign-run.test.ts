import assert from "node:assert/strict";
import { test } from "node:test";
import { POOLS } from "./pools.ts";
import { rangeAround } from "./range.ts";
import { runSigning, type SessionCheck } from "./sign-run.ts";
import { createSimulatedVaultClient, type SignStepKind, type StepResult, type VaultDraft } from "./vault-client.ts";

const pool = POOLS.find((p) => p.id === "eth-usdc");
if (!pool) throw new Error("pool");
const owner = "0x7a1c00000000000000000000000000000003e90" as const;
const draft: VaultDraft = {
  pool,
  range: rangeAround(pool.price, 0.05, pool.priceDecimals),
  // One-sided, so the steps are one approve and the deposit.
  amounts: [0.25, 0],
  preset: 2,
  slippage: 0.005,
  owner,
};

function harness(opts: { account?: () => string; confirm?: (k: SignStepKind) => boolean; finishFails?: number } = {}) {
  const asked: SignStepKind[] = [];
  let finishFails = opts.finishFails ?? 0;
  const base = createSimulatedVaultClient({
    confirm: async (s) => {
      asked.push(s.kind);
      return opts.confirm ? opts.confirm(s.kind) : true;
    },
    session: async () => ({ account: opts.account ? opts.account() : owner, chainId: 1301 }),
    chainIdOf: () => 1301,
  });
  const client = {
    ...base,
    async finish(d: VaultDraft, r: StepResult[]) {
      if (finishFails-- > 0) throw new Error("rpc timeout");
      return base.finish(d, r);
    },
  };
  return { client, asked };
}

test("a wallet read that fails right after the deposit doesn't ask for the deposit again on retry", async () => {
  const { client, asked } = harness();
  const results: (StepResult | undefined)[] = [];
  let reads = 0;
  const check = async (): Promise<SessionCheck> => {
    reads++;
    if (reads === 2) throw new Error("wallet read failed"); // before step 2
    return "ok";
  };
  const first = await runSigning({ client, draft, steps: client.steps(draft), results, check, onProgress() {} });
  assert.equal(first.kind, "failed");
  assert.deepEqual(asked, ["approve"]);
  const second = await runSigning({
    client,
    draft,
    steps: client.steps(draft),
    results,
    check: async () => "ok",
    onProgress() {},
  });
  assert.equal(second.kind, "created");
  assert.deepEqual(asked, ["approve", "deposit"]);
});

test("if opening the vault fails after the deposit, the retry goes straight to finish", async () => {
  const { client, asked } = harness({ finishFails: 1 });
  const results: (StepResult | undefined)[] = [];
  const ok = async (): Promise<SessionCheck> => "ok";
  const first = await runSigning({ client, draft, steps: client.steps(draft), results, check: ok, onProgress() {} });
  assert.deepEqual(first.kind === "failed" && first.done, 2);
  const second = await runSigning({ client, draft, steps: client.steps(draft), results, check: ok, onProgress() {} });
  assert.equal(second.kind, "created");
  assert.deepEqual(asked, ["approve", "deposit"]);
  assert.equal(second.kind === "created" && second.vault.depositTx, results[1]?.txHash);
});

test("switching account while a confirmation is open stops before that step counts", async () => {
  let account: string = owner;
  const { client } = harness({
    account: () => account,
    confirm: (k) => {
      if (k === "deposit") account = "0xbbbb000000000000000000000000000000000002";
      return true;
    },
  });
  const results: (StepResult | undefined)[] = [];
  const out = await runSigning({
    client,
    draft,
    steps: client.steps(draft),
    results,
    check: async () => "ok",
    onProgress() {},
  });
  assert.deepEqual(out, { kind: "changed", what: "account", done: 1 });
  assert.equal(results.filter(Boolean).length, 1);
});

test("a rejection keeps the receipts so far and reports how many", async () => {
  const { client, asked } = harness({ confirm: (k) => k !== "deposit" });
  const results: (StepResult | undefined)[] = [];
  const out = await runSigning({
    client,
    draft,
    steps: client.steps(draft),
    results,
    check: async () => "ok",
    onProgress() {},
  });
  assert.deepEqual(out, { kind: "rejected", done: 1 });
  assert.deepEqual(asked, ["approve", "deposit"]);
});
