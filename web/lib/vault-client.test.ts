import assert from "node:assert/strict";
import { test } from "node:test";
import { POOLS } from "./pools.ts";
import { rangeAround } from "./range.ts";
import { createSimulatedVaultClient, signSteps, type VaultDraft, WalletRejectedError } from "./vault-client.ts";

function draft(id: "eth-usdc" | "hbar-usdc"): VaultDraft {
  const pool = POOLS.find((p) => p.id === id);
  if (!pool) throw new Error("pool");
  return {
    pool,
    range: rangeAround(pool.price, 0.05, pool.priceDecimals),
    amounts: [0.25, 500],
    preset: 2,
    slippage: 0.005,
    owner: "0x7a1c00000000000000000000000000000003e90",
  };
}

test("Unichain needs approve then deposit; Hedera links the share token first", () => {
  assert.deepEqual(
    signSteps(draft("eth-usdc")).map((s) => s.kind),
    ["approve", "deposit"],
  );
  assert.deepEqual(
    signSteps(draft("hbar-usdc")).map((s) => s.kind),
    ["associate", "approve", "deposit"],
  );
});

test("simulated client: a rejected step throws WalletRejectedError, a confirmed one returns a hash", async () => {
  const d = draft("eth-usdc");
  const [approve] = signSteps(d);
  assert.ok(approve);
  const no = createSimulatedVaultClient(async () => false);
  await assert.rejects(no.runStep(d, approve), WalletRejectedError);
  const yes = createSimulatedVaultClient(async () => true);
  assert.equal(yes.simulated, true);
  const r = await yes.runStep(d, approve);
  assert.match(r.txHash, /^0x[0-9a-f]{64}$/);
  const v = await yes.finish(d, [r]);
  assert.equal(v.chain, "unichain-sepolia");
  assert.deepEqual(
    v.agent.registrations.map((x) => x.chain),
    ["unichain-sepolia", "hedera-testnet"],
  );
});
