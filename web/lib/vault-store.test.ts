import assert from "node:assert/strict";
import { test } from "node:test";
import { patchVault, type StoredVault, saveVault } from "./vault-store.ts";

const items = new Map<string, string>();
(globalThis as unknown as { window: unknown }).window = {
  localStorage: {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
  },
};

const vault = (id: string, tier: number): StoredVault => ({
  id,
  vault: "0x631f00000000000000000000000000000000e8e0",
  chain: "unichain-sepolia",
  depositTx: `0x${"11".repeat(32)}`,
  agent: { address: "0x0000000000000000000000000000000000000a11", agentId: null, registrations: [] },
  poolId: "eth-usdc",
  owner: "0xAA1Ad3E8D3529356aC58E28feD9080Ff530f07ee",
  range: { lo: 1600, hi: 1800 },
  amounts: [1, 1700],
  preset: 1,
  tier,
  simulated: false,
  createdAt: "2026-12-05T00:00:00.000Z",
});

const stored = () =>
  (JSON.parse(items.get("familiar.vaults.v1") ?? "[]") as StoredVault[]).map((v) => [v.id, v.tier, v.tierSeen]);

test("a tier change is kept for the vault without moving it in the list", () => {
  items.clear();
  saveVault(vault("b", 1));
  saveVault(vault("a", 3));
  assert.deepEqual(stored(), [
    ["a", 3, undefined],
    ["b", 1, undefined],
  ]);
  // Dropped to Tier 0 on the vault page: the list keeps its order, and the tier it was made with stays for "we start
  // at Tier 1".
  assert.equal(patchVault("b", { tierSeen: 0 }), true);
  assert.deepEqual(stored(), [
    ["a", 3, undefined],
    ["b", 1, 0],
  ]);
});

test("a vault this browser does not keep is left alone", () => {
  items.clear();
  saveVault(vault("a", 3));
  assert.equal(patchVault("zz", { tierSeen: 0 }), false);
  assert.deepEqual(stored(), [["a", 3, undefined]]);
});
