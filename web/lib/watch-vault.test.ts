import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CHAINS } from "@familiar/shared";
import { LIVE_VAULTS, parseWatchId, watchedTier, watchedVault, watchId, watchPath } from "./watch-vault.ts";

const demoVault = (chainId: number) =>
  (
    JSON.parse(readFileSync(new URL(`../../contracts/deployments/${chainId}.json`, import.meta.url), "utf8")) as {
      demoVault: string;
    }
  ).demoVault;

test("the live vaults are the demo vaults in contracts/deployments, one per chain", () => {
  assert.deepEqual(LIVE_VAULTS.map((v) => v.chain).sort(), ["hedera-testnet", "unichain-sepolia"]);
  for (const v of LIVE_VAULTS) {
    assert.equal(v.vault, demoVault(CHAINS[v.chain].chainId), v.chain);
  }
});

test("a watched vault's address is shareable and its page id resolves to the chain's pool", () => {
  const hbar = LIVE_VAULTS.find((v) => v.chain === "hedera-testnet");
  assert.ok(hbar);
  assert.equal(watchPath(hbar.chain, hbar.vault), "/vault/hedera-testnet/0x92c82EFEEbf7819b6dA5ab44b59b7D49aCC5B0BC");
  const parsed = parseWatchId(watchId(hbar.chain, hbar.vault));
  assert.equal(parsed?.chain, "hedera-testnet");
  assert.equal(parsed?.vault, hbar.vault);
  assert.equal(parsed?.pool.id, "hbar-usdc");
  assert.equal(watchedVault("unichain-sepolia", "0x631f853F5D758CC80DAA8dDEb94Da02bcD132E8E")?.pool.id, "eth-usdc");
});

test("only a known chain and a whole address are watched; stored and demo ids are not watch ids", () => {
  assert.equal(watchedVault("ethereum", "0x92c82EFEEbf7819b6dA5ab44b59b7D49aCC5B0BC"), null);
  assert.equal(watchedVault("hedera-testnet", "0x92c8"), null);
  assert.equal(watchedVault("hedera-testnet", "92c82EFEEbf7819b6dA5ab44b59b7D49aCC5B0BC00"), null);
  assert.equal(parseWatchId("demo-hbar"), null);
  assert.equal(parseWatchId("v-1733300000000"), null);
  assert.equal(parseWatchId("watch:hedera-testnet:0x92c82EFEEbf7819b6dA5ab44b59b7D49aCC5B0BC:x"), null);
});

test("the tier comes from the scorer; a vault it does not know starts at Tier 0", () => {
  assert.deepEqual(watchedTier({ tier: 3, ceiling: 3 }), { tier: 3, cap: 3 });
  assert.deepEqual(watchedTier({ tier: null, ceiling: null }), { tier: 0, cap: null });
  assert.deepEqual(watchedTier({ tier: 7 }), { tier: 0, cap: null });
  assert.deepEqual(watchedTier(null), { tier: 0, cap: null });
});
