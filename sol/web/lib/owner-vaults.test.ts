import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentAnswer } from "./agent-api.ts";
import type { VaultView } from "./api-types.ts";
import {
  chainVaults,
  chainWithReads,
  keepKnown,
  listedVault,
  mergeVaults,
  storedWithReads,
  withLatestView,
} from "./owner-vaults.ts";
import { POOLS, poolById } from "./pools.ts";
import type { StoredVault } from "./vault-store.ts";

const OWNER = "bquQ7ca2kLmwxrqxHo26cVMx8CWcukoxFjKGAntzLzQ";
const SOL_VAULT = "FJMUJt1gBkhyqz53MrP57TGAu7xzFKXtkjzHts39vLuQ";
const JUP_VAULT = "47ntJE9pAaL5odabxfF747PZ5XCav2kFMqmJzokL86RA";

const tier = (job: string, t: number, cap: number) => ({ job, tier: t, cap, setBy: "owner", changedAt: "" });
const view = (over: Partial<VaultView> = {}): AgentAnswer<VaultView> => ({
  state: "ok",
  data: {
    name: "SOL/USDC",
    valueUsd: 187.6,
    pendingSignatures: 1,
    tiers: {
      lp: tier("lp", 2, 3),
      rebalance: tier("rebalance", 1, 2),
      hedge: tier("hedge", 0, 1),
      lst: tier("lst", 0, 0),
    },
    ...over,
  } as unknown as VaultView,
});

const stored = (id: string, over: Partial<StoredVault> = {}): StoredVault => ({
  id,
  name: "SOL/USDC",
  valueUsd: 10,
  tiers: { lp: 0, rebalance: 0, hedge: 0, lst: 0 },
  pendingSignatures: 0,
  lastMeetingAt: null,
  owner: OWNER,
  poolId: "sol-usdc",
  caps: { lp: 0, rebalance: 0, hedge: 0, lst: 0 },
  simulated: false,
  createdAt: "2026-12-10T00:00:00.000Z",
  ...over,
});

describe("the owner's vaults from the chain (DES-1026)", () => {
  it("lists a vault the chain shows with the agent's value, tiers, caps and requests to sign", () => {
    const { vault: v, known } = listedVault(OWNER, poolById("sol-usdc"), SOL_VAULT, view());
    assert.equal(known, true);
    assert.equal(v.id, SOL_VAULT);
    assert.equal(v.owner, OWNER);
    assert.equal(v.poolId, "sol-usdc");
    assert.equal(v.valueUsd, 187.6);
    assert.equal(v.pendingSignatures, 1);
    assert.deepEqual(v.tiers, { lp: 2, rebalance: 1, hedge: 0, lst: 0 });
    assert.deepEqual(v.caps, { lp: 3, rebalance: 2, hedge: 1, lst: 0 });
    assert.equal(v.simulated, false, "opens its own screen");
  });

  it("still lists it when the agent can't say anything about it", () => {
    for (const answer of [{ state: "offline" }, { state: "missing" }] as const) {
      const { vault: v, known } = listedVault(OWNER, poolById("jup-usdc"), JUP_VAULT, answer);
      assert.equal(known, false);
      assert.equal(v.id, JUP_VAULT);
      assert.equal(v.name, "JUP/USDC");
      assert.deepEqual(v.tiers, { lp: 0, rebalance: 0, hedge: 0, lst: 0 });
    }
  });

  it("reads each vault found on a pool, in the pools' order, and nothing for a pool without one", async () => {
    const asked: string[] = [];
    const got = await chainVaults(
      OWNER,
      { "jup-usdc": { address: JUP_VAULT, open: false }, "sol-usdc": { address: SOL_VAULT, open: true } },
      POOLS,
      async (address) => {
        asked.push(address);
        return view({ name: address === JUP_VAULT ? "JUP/USDC" : "SOL/USDC" });
      },
    );
    assert.deepEqual(
      got.map(({ vault: v }) => [v.poolId, v.id]),
      [
        ["sol-usdc", SOL_VAULT],
        ["jup-usdc", JUP_VAULT],
      ],
    );
    assert.deepEqual(asked.sort(), [JUP_VAULT, SOL_VAULT].sort());
    assert.deepEqual(await chainVaults(OWNER, {}, POOLS, async () => view()), []);
  });

  it("puts the chain's first and keeps only this browser's vaults the chain didn't show", () => {
    const chain = [listedVault(OWNER, poolById("sol-usdc"), SOL_VAULT, view())];
    const simulated = stored("sim-1", { simulated: true });
    const merged = mergeVaults(chain, [stored(SOL_VAULT, { valueUsd: 1 }), simulated]);
    assert.deepEqual(
      merged.map((v) => v.id),
      [SOL_VAULT, "sim-1"],
    );
    assert.equal(merged[0]?.valueUsd, 187.6, "the chain's entry, not the stale one this browser saved");
    assert.deepEqual(mergeVaults([], [simulated]), [simulated], "a failed chain read keeps this browser's list");
  });

  it("keeps what this browser saved for a vault the agent said nothing about", () => {
    const saved = stored(SOL_VAULT, {
      valueUsd: 42,
      tiers: { lp: 1, rebalance: 0, hedge: 0, lst: 0 },
      caps: { lp: 2, rebalance: 1, hedge: 0, lst: 0 },
    });
    const unknown = listedVault(OWNER, poolById("sol-usdc"), SOL_VAULT, { state: "offline" });
    assert.deepEqual(mergeVaults([unknown], [saved]), [saved]);
    assert.deepEqual(mergeVaults([unknown], []), [unknown.vault], "listed with placeholders when nothing was saved");
  });

  it("lists a vault whose agent answer has no tiers instead of failing the whole read", () => {
    const { vault, known } = listedVault(
      OWNER,
      poolById("sol-usdc"),
      SOL_VAULT,
      view({ tiers: undefined } as unknown as Partial<VaultView>),
    );
    assert.equal(known, true);
    assert.deepEqual(vault.tiers, { lp: 0, rebalance: 0, hedge: 0, lst: 0 });
  });

  it("keeps the agent's values already shown when it says nothing on a later read", () => {
    const before = [listedVault(OWNER, poolById("sol-usdc"), SOL_VAULT, view())];
    const later = [listedVault(OWNER, poolById("sol-usdc"), SOL_VAULT, { state: "offline" })];
    assert.deepEqual(keepKnown(later, before), before);
    const changed = [listedVault(OWNER, poolById("sol-usdc"), SOL_VAULT, view({ valueUsd: 9 }))];
    assert.equal(keepKnown(changed, before)[0]?.vault.valueUsd, 9, "a new answer wins");
    assert.deepEqual(keepKnown(later, undefined), later);
  });

  it("shows a tier only when it is 0 to 3", () => {
    const odd = view({
      tiers: { lp: { tier: 5, cap: "x" }, rebalance: { tier: 2, cap: 3 } },
    } as unknown as Partial<VaultView>);
    const { vault } = listedVault(OWNER, poolById("sol-usdc"), SOL_VAULT, odd);
    assert.deepEqual(vault.tiers, { lp: 0, rebalance: 2, hedge: 0, lst: 0 });
    assert.deepEqual(vault.caps, { lp: 0, rebalance: 3, hedge: 0, lst: 0 });
  });
});

describe("the open vault's latest read in the left column (DES-1036)", () => {
  const raised = (over: Partial<VaultView> = {}) =>
    ({
      ...(view() as { data: VaultView }).data,
      id: SOL_VAULT,
      pendingSignatures: 0,
      tiers: {
        lp: tier("lp", 3, 3),
        rebalance: tier("rebalance", 3, 3),
        hedge: tier("hedge", 3, 3),
        lst: tier("lst", 3, 3),
      },
      ...over,
    }) as unknown as VaultView;

  it("shows the open vault as its screen last read it, the moment a tier change lands there", () => {
    const list = [stored(SOL_VAULT, { pendingSignatures: 1 }), stored(JUP_VAULT, { poolId: "jup-usdc" })];
    const shown = withLatestView(list, raised());
    assert.deepEqual(shown[0]?.tiers, { lp: 3, rebalance: 3, hedge: 3, lst: 3 });
    assert.deepEqual(shown[0]?.caps, { lp: 3, rebalance: 3, hedge: 3, lst: 3 });
    assert.equal(shown[0]?.pendingSignatures, 0, "the signed request no longer waits");
    assert.equal(shown[0]?.valueUsd, 187.6);
    assert.equal(shown[0]?.poolId, "sol-usdc", "where it lives and how it opens stay as listed");
    assert.equal(shown[0]?.simulated, false);
    assert.equal(shown[1], list[1], "another vault is left as it was");
  });

  it("leaves the list as it is without a read, or for a vault the list doesn't hold", () => {
    const list = [stored(SOL_VAULT)];
    assert.equal(withLatestView(list, null)[0], list[0]);
    assert.equal(withLatestView(list, undefined)[0], list[0]);
    assert.equal(withLatestView(list, raised({ id: JUP_VAULT }))[0], list[0]);
  });

  it("keeps a screen read for the next page over an agent answer to a read begun before it, not to one begun after", () => {
    const answered = (address: string, at: number, answer = view()) => ({
      ...listedVault(OWNER, poolById(address === SOL_VAULT ? "sol-usdc" : "jup-usdc"), address, answer),
      at,
    });
    const chain = [answered(SOL_VAULT, 100), listedVault(OWNER, poolById("jup-usdc"), JUP_VAULT, { state: "offline" })];
    const reads = new Map([[SOL_VAULT, { view: raised(), at: 200 }]]);
    const kept = chainWithReads(chain, reads);
    assert.equal(kept[0]?.known, true);
    assert.deepEqual(kept[0]?.vault.tiers, { lp: 3, rebalance: 3, hedge: 3, lst: 3 });
    assert.equal(kept[1], chain[1], "another vault is left as it was");
    const later = answered(
      SOL_VAULT,
      300,
      view({ tiers: { ...raised().tiers, lp: tier("lp", 1, 3) } } as unknown as Partial<VaultView>),
    );
    assert.equal(chainWithReads([later], reads)[0], later, "the agent's answer to a read begun later is newer");
    const unknown = chainWithReads([listedVault(OWNER, poolById("sol-usdc"), SOL_VAULT, { state: "offline" })], reads);
    assert.equal(unknown[0]?.known, true, "the screen's read counts as the agent's answer");
  });

  it("doesn't let an entry kept from an earlier read bring the old tier back (Codex review)", () => {
    // The cached read (begun at 100) had Tier 0; the vault screen read Tier 3 at 200; the next chain read begins at
    // 300 and its agent answer doesn't come (or isn't in yet), so keepKnown keeps the cached entry.
    const cached = [{ ...listedVault(OWNER, poolById("sol-usdc"), SOL_VAULT, view()), at: 100 }];
    const reads = new Map([[SOL_VAULT, { view: raised(), at: 200 }]]);
    const pending = [listedVault(OWNER, poolById("sol-usdc"), SOL_VAULT, { state: "offline" })];
    const shown = mergeVaults(chainWithReads(keepKnown(pending, cached), reads), []);
    assert.deepEqual(shown[0]?.tiers, { lp: 3, rebalance: 3, hedge: 3, lst: 3 });
  });

  it("shows a screen read over what this browser saved when it made the vault (a vault the chain doesn't list yet)", () => {
    const saved = [stored(SOL_VAULT, { pendingSignatures: 1 }), stored("sim-1", { simulated: true })];
    const shown = storedWithReads(saved, new Map([[SOL_VAULT, { view: raised(), at: 0 }]]));
    assert.deepEqual(shown[0]?.tiers, { lp: 3, rebalance: 3, hedge: 3, lst: 3 });
    assert.equal(shown[0]?.pendingSignatures, 0);
    assert.equal(shown[1], saved[1]);
    assert.deepEqual(mergeVaults([], shown)[0]?.tiers, shown[0]?.tiers, "listed so when the chain read shows nothing");
  });
});
