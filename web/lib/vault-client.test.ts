import assert from "node:assert/strict";
import { test } from "node:test";
import { POOLS } from "./pools.ts";
import { rangeAround } from "./range.ts";
import {
  createSimulatedVaultClient,
  hexFrom,
  signSteps,
  type VaultDraft,
  WalletRejectedError,
} from "./vault-client.ts";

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

test("both chains approve each token the range takes, then deposit (no share token to link on Hedera)", () => {
  for (const id of ["eth-usdc", "hbar-usdc"] as const) {
    const steps = signSteps(draft(id));
    assert.deepEqual(
      steps.map((s) => [s.kind, s.token ?? null]),
      [
        ["approve", 0],
        ["approve", 1],
        ["deposit", null],
      ],
    );
  }
});

test("simulated client: a rejected step throws WalletRejectedError, a confirmed one returns a hash", async () => {
  const d = draft("eth-usdc");
  const [approve] = signSteps(d);
  assert.ok(approve);
  const no = createSimulatedVaultClient({ confirm: async () => false });
  await assert.rejects(no.runStep(d, approve), WalletRejectedError);
  const yes = createSimulatedVaultClient({ confirm: async () => true });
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

test("two vaults from the same draft get different ids and receipts; the agent wallet stays per user", async () => {
  const d = draft("eth-usdc");
  const client = createSimulatedVaultClient({ confirm: async () => true });
  const [approve, deposit] = signSteps(d);
  assert.ok(approve && deposit);
  const a = [await client.runStep(d, approve), await client.runStep(d, deposit)];
  const b = [await client.runStep(d, approve), await client.runStep(d, deposit)];
  assert.equal(new Set([...a, ...b].map((r) => r.txHash)).size, 4);
  const va = await client.finish(d, a);
  const vb = await client.finish(d, b);
  assert.notEqual(va.id, vb.id);
  assert.notEqual(va.vault, vb.vault);
  assert.equal(va.agent.address, vb.agent.address);
  const other = await client.finish({ ...d, owner: "0xbbbb000000000000000000000000000000000002" }, a);
  assert.notEqual(other.agent.address, va.agent.address);
});

test("hexFrom uses the whole seed", () => {
  assert.notEqual(hexFrom("0x7a1c0000:approve:1", 32), hexFrom("0x7a1c0000:approve:2", 32));
  assert.equal(hexFrom("same", 20), hexFrom("same", 20));
  assert.match(hexFrom("x", 20), /^0x[0-9a-f]{40}$/);
});

test("ERC-8004 identity: a different user gets a different id, the same user's second vault reuses theirs", async () => {
  const client = createSimulatedVaultClient({ confirm: async () => true });
  const a = draft("eth-usdc");
  const b = { ...a, owner: "0xbbbb000000000000000000000000000000000002" as const };
  const va1 = await client.finish(a, []);
  const vb = await client.finish(b, []);
  const va2 = await client.finish(draft("hbar-usdc"), []);
  assert.notEqual(va1.agent.agentId, vb.agent.agentId);
  assert.notEqual(va1.agent.address, vb.agent.address);
  assert.deepEqual(va2.agent, va1.agent);
});
