import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEMO_VAULT, demoModel } from "./fake.ts";
import { ScriptedModel } from "./model.ts";
import { START, setup } from "./test-helpers.ts";

/** The CoinGecko quote the meeting checked: at the pool price, fresh. */
const ref = { price: 142.38, at: START };
const move = { kind: "move_range" as const, candidate: "price", lower: 138.1, upper: 151.2, widthChange: false };
const swapAction = { kind: "swap" as const, side: "buy_sol" as const, amountUsd: 2 };

/** A Tier 0 rebalance swap the owner is asked to sign, from an earlier meeting. */
async function fileSwap(t: ReturnType<typeof setup>) {
  t.vault().tiers.rebalance.tier = 0;
  await t.agent.executor.act({
    vault: DEMO_VAULT,
    meeting: "m-old",
    job: "rebalance",
    choice: swapAction,
    size: 2,
    base: 1021.8,
    reference: ref,
  });
  const request = t.agent.store.signatures.at(-1);
  assert.equal(request?.status, "pending");
  if (!request) throw new Error("no request");
  return request;
}

describe("executor", () => {
  it("does not accept one owner transaction for two requests", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1;
    t.vault().tiers.rebalance.tier = 0;
    const swap = { kind: "swap" as const, side: "sell_sol" as const, amountUsd: 70 };
    await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp",
      choice: move,
      size: 500,
      base: 1021.8,
      reference: ref,
    });
    await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "rebalance",
      choice: swap,
      size: 70,
      base: 1021.8,
      reference: ref,
    });
    const [first, second] = t.agent.store.signatures;
    assert.ok(first && second && first.status === "pending" && second.status === "pending");
    const owner = t.vault().owner;
    t.program.ownerTxs.set("OwnerSig1", {
      vault: DEMO_VAULT,
      owner,
      action: { kind: "move_range", lower: 138.1, upper: 151.2 },
    });
    await t.agent.executor.resolve(first.id, { status: "signed", signature: "OwnerSig1" });
    await assert.rejects(
      t.agent.executor.resolve(second.id, { status: "signed", signature: "OwnerSig1" }),
      /already answers another request/,
    );
    // Padding does not make it a different transaction.
    await assert.rejects(
      t.agent.executor.resolve(second.id, { status: "signed", signature: " OwnerSig1 " }),
      /already answers another request/,
    );
  });

  it("expires a job's older request when a newer one is filed, so the owner signs only the latest need", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1;
    await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp",
      choice: move,
      size: 500,
      base: 1021.8,
      reference: ref,
    });
    await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-2",
      job: "lp",
      choice: move,
      size: 500,
      base: 1021.8,
      reference: ref,
    });
    const [first, second] = t.agent.store.signatures;
    assert.equal(first?.status, "expired");
    assert.equal(second?.status, "pending");
    await assert.rejects(t.agent.executor.resolve(first?.id ?? "", { status: "rejected" }), /already expired/);
  });

  it("expires a job's request when a later meeting holds that job, so the owner is not left a dropped move", async () => {
    const t = setup();
    const request = await fileSwap(t);
    // The next meeting finds no swap worth its cost: it holds the rebalance job.
    t.data.rebalance = { ...t.data.rebalance, swapUsd: 0, gainUsd: 0, costUsd: 0 };
    const m = await t.meet();
    const rebalance = m.decisions.find((d) => d.job === "rebalance");
    assert.equal(rebalance?.choice.kind, "hold");
    assert.equal(rebalance?.outcome.status, "held");
    assert.equal(request.status, "expired");
    await assert.rejects(t.agent.executor.resolve(request.id, { status: "rejected" }), /already expired/);
    // A transaction that did not land does not answer it either.
    await assert.rejects(t.agent.executor.resolve(request.id, { status: "signed", signature: "Late" }), /not-found/);
    assert.equal(request.status, "expired");
  });

  it("leaves other vaults', other jobs' and waiting jobs' requests, and a blocked meeting expires nothing", async () => {
    const t = setup();
    const request = await fileSwap(t);
    const otherVault = { ...request, id: "sig-other-vault", vault: "OtherVault1111111111111111111111111111111111" };
    // The LP's request, with the LP waiting out its clock this meeting (Tier 2 waits 15 minutes).
    const waiting = { ...request, id: "sig-lp-waiting", job: "lp" as const, choice: move };
    t.agent.store.signatures.push(otherVault, waiting);
    t.vault().lastActionAt.lp = new Date(Date.parse(t.clock.now()) - 5 * 60_000).toISOString();
    t.data.rebalance = { ...t.data.rebalance, swapUsd: 0, gainUsd: 0, costUsd: 0 };

    // Blocked: a token check fails, so nothing is decided and no request expires.
    const usdc = t.data.tokens[t.vault().mints.usdc];
    assert.ok(usdc);
    Object.assign(usdc, { ok: false, blocks: ["Someone can freeze it: freeze authority 9xQe…VFin."] });
    const blocked = await t.meet();
    assert.ok(blocked.decisions.every((d) => d.outcome.status === "blocked"));
    assert.deepEqual([request.status, otherVault.status, waiting.status], ["pending", "pending", "pending"]);

    Object.assign(usdc, { ok: true, blocks: [] });
    const m = await t.meet();
    assert.equal(m.decisions.find((d) => d.job === "lp")?.outcome.status, "waiting");
    assert.equal(m.decisions.find((d) => d.job === "rebalance")?.outcome.status, "held");
    assert.equal(request.status, "expired");
    assert.equal(otherVault.status, "pending");
    assert.equal(waiting.status, "pending");
  });

  it("leaves the request when the job held only because Kit did not answer", async () => {
    const t = setup({
      model: new ScriptedModel((r) => {
        if (r.agent === "kit") throw new Error("Kit timed out");
        return demoModel().complete(r);
      }),
    });
    const request = await fileSwap(t);
    // The swap still clears its bar (0.19 > 2 x 0.09), so Kit had it to choose; the range stays, so no re-centering.
    for (const c of t.data.candidates) if (c.id !== "hold") c.lvrUsd = 99;
    t.data.rebalance = { ...t.data.rebalance, side: "sell_sol", swapUsd: 71.5, gainUsd: 0.19, costUsd: 0.09 };
    const m = await t.meet();
    assert.ok(m.turns.some((x) => x.agent === "kit" && /did not answer/.test(x.text)));
    const kept = m.facts.find((f) => f.label === "Rebalance: bar to clear");
    assert.equal(kept?.value, 0.18);
    assert.equal(m.decisions.find((d) => d.job === "rebalance")?.outcome.status, "held");
    assert.equal(request.status, "pending");
    // Kit silent again, but now the formula holds the swap itself: that is a decision, so the request expires.
    t.data.rebalance = { ...t.data.rebalance, swapUsd: 0, gainUsd: 0, costUsd: 0 };
    await t.meet();
    assert.equal(request.status, "expired");
  });

  it("records the owner's transaction when it lands after the request expired: the move happened", async () => {
    const t = setup();
    const request = await fileSwap(t);
    t.data.rebalance = { ...t.data.rebalance, swapUsd: 0, gainUsd: 0, costUsd: 0 };
    await t.meet();
    assert.equal(request.status, "expired");
    t.program.ownerTxs.set("OwnerLate1", { vault: DEMO_VAULT, owner: t.vault().owner, action: swapAction });
    const signed = await t.agent.executor.resolve(request.id, { status: "signed", signature: "OwnerLate1" });
    assert.equal(signed.status, "signed");
    assert.equal(signed.signature, "OwnerLate1");
  });

  it("records the owner's transaction when the request expires while it is being confirmed", async () => {
    const t = setup();
    const request = await fileSwap(t);
    t.program.ownerTxs.set("OwnerSig2", { vault: DEMO_VAULT, owner: t.vault().owner, action: swapAction });
    const answer = t.agent.executor.resolve(request.id, { status: "signed", signature: "OwnerSig2" });
    request.status = "expired"; // a meeting that held the job, between the owner's answer and its confirmation
    const signed = await answer;
    assert.equal(signed.status, "signed");
    assert.equal(signed.signature, "OwnerSig2");
  });

  it("keeps vaults apart: the same meeting id on two vaults is two actions", async () => {
    const t = setup();
    const input = {
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp" as const,
      choice: move,
      size: 96.4,
      base: 1021.8,
      reference: ref,
    };
    await t.agent.executor.act(input);
    const other = await t.agent.executor.act({ ...input, vault: "OtherVault1111111111111111111111111111111111" });
    assert.notEqual(other.outcome.status, "executed", "the second vault is not answered from the first one's record");
  });

  it("passes the meeting's reference with every agent instruction; a pool off it is held, not sent to the owner", async () => {
    const t = setup();
    const input = { vault: DEMO_VAULT, meeting: "m-1", job: "lp" as const, choice: move, size: 96.4, base: 1021.8 };
    const none = await t.agent.executor.act(input);
    assert.ok(none.outcome.status === "needs-signature" && none.outcome.reason === "StaleReference");
    const off = await t.agent.executor.act({ ...input, meeting: "m-2", reference: { ...ref, price: 150 } });
    assert.ok(off.outcome.status === "blocked" && /ReferenceMismatch/.test(off.outcome.reason));
    assert.equal(t.program.sent.length, 0);
    assert.equal(t.agent.store.signatures.filter((s) => s.meeting === "m-2").length, 0);
  });

  it("sends an in-tier action once per meeting and job, even when called twice at the same time", async () => {
    const t = setup();
    const input = {
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp" as const,
      choice: move,
      size: 96.4,
      base: 1021.8,
      reference: ref,
    };
    const [a, b] = await Promise.all([t.agent.executor.act(input), t.agent.executor.act(input)]);
    assert.equal(t.program.sent.length, 1);
    const statuses = [a.outcome.status, b.outcome.status].sort();
    assert.deepEqual(statuses, ["executed", "failed"]);
    const again = await t.agent.executor.act(input);
    assert.equal(again.outcome.status, "executed");
    assert.equal(t.program.sent.length, 1);
  });

  it("reads the vault again before sending: an owner's pause turns the action into a signature request", async () => {
    const t = setup();
    t.vault().paused = true;
    const r = await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp",
      choice: move,
      size: 50,
      base: 1021.8,
      reference: ref,
    });
    assert.ok(r.outcome.status === "needs-signature" && r.outcome.reason === "AgentPaused");
    assert.equal(t.program.sent.length, 0);
  });

  it("Tier 0 never acts alone", async () => {
    const t = setup();
    t.vault().tiers.rebalance.tier = 0;
    const r = await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "rebalance",
      choice: { kind: "swap", side: "sell_sol", amountUsd: 1 },
      size: 1,
      base: 1021.8,
      reference: ref,
    });
    assert.ok(r.outcome.status === "needs-signature" && r.outcome.reason === "OverTierLimit");
  });

  it("a NaN size is never inside the limit", async () => {
    const t = setup();
    const r = await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp",
      choice: move,
      size: Number.NaN,
      base: 1021.8,
      reference: ref,
    });
    assert.equal(r.outcome.status, "needs-signature");
    assert.equal(t.program.sent.length, 0);
  });

  it("does not resend when the send's answer is lost", async () => {
    const t = setup();
    t.program.failNextSend = true;
    const input = {
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp" as const,
      choice: move,
      size: 50,
      base: 1021.8,
      reference: ref,
    };
    const first = await t.agent.executor.act(input);
    assert.ok(first.outcome.status === "failed" && /not retried/.test(first.outcome.reason));
    const second = await t.agent.executor.act(input);
    assert.equal(second.outcome.status, "failed");
    assert.equal(t.program.sent.length, 0);
  });

  it("a refused simulation the owner can sign becomes a signature request", async () => {
    const t = setup();
    t.program.simulate = async () => ({ ok: false, programError: "OverTierLimit", message: "over", logs: [] });
    const r = await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp",
      choice: move,
      size: 50,
      base: 1021.8,
      reference: ref,
    });
    assert.ok(r.outcome.status === "needs-signature" && r.outcome.reason === "OverTierLimit");
    assert.equal(t.program.sent.length, 0);
  });

  it("any other failed simulation sends nothing and asks nobody", async () => {
    const t = setup();
    t.program.simulate = async () => ({ ok: false, programError: "ProgramNotAllowed", message: "no", logs: [] });
    const r = await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp",
      choice: move,
      size: 50,
      base: 1021.8,
      reference: ref,
    });
    assert.equal(r.outcome.status, "failed");
    assert.equal(t.agent.store.signatures.length, 0);
  });

  it("marks a signature request signed only once the owner's transaction is confirmed", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1;
    await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp",
      choice: move,
      size: 500,
      base: 1021.8,
      reference: ref,
    });
    const request = t.agent.store.signatures[0];
    assert.ok(request);
    const owner = t.vault().owner;
    await assert.rejects(
      t.agent.executor.resolve(request.id, { status: "signed", signature: "OwnerSig1" }),
      /not-found/,
    );
    assert.equal(request.status, "pending");
    // A confirmed transaction that did something else does not answer the request.
    t.program.ownerTxs.set("OtherSig", { vault: DEMO_VAULT, owner, action: { kind: "stake", sol: 1 } });
    await assert.rejects(t.agent.executor.resolve(request.id, { status: "signed", signature: "OtherSig" }), /mismatch/);
    t.program.ownerTxs.set("NotOwner", {
      vault: DEMO_VAULT,
      owner: "someone-else",
      action: { kind: "move_range", lower: 138.1, upper: 151.2 },
    });
    await assert.rejects(t.agent.executor.resolve(request.id, { status: "signed", signature: "NotOwner" }), /mismatch/);
    t.program.ownerTxs.set("OwnerSig1", {
      vault: DEMO_VAULT,
      owner,
      action: { kind: "move_range", lower: 138.1, upper: 151.2 },
    });
    const signed = await t.agent.executor.resolve(request.id, { status: "signed", signature: "OwnerSig1" });
    assert.equal(signed.status, "signed");
    await assert.rejects(t.agent.executor.resolve(request.id, { status: "rejected" }), /already signed/);
  });
  it("an owner's transaction from before the request does not answer it", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1;
    await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp",
      choice: move,
      size: 500,
      base: 1021.8,
      reference: ref,
    });
    const request = t.agent.store.signatures[0];
    assert.ok(request);
    const action = { kind: "move_range" as const, lower: 138.1, upper: 151.2 };
    const owner = t.vault().owner;
    t.program.ownerTxs.set("Older", { vault: DEMO_VAULT, owner, action, at: "2026-12-08T12:00:00.000Z" });
    await assert.rejects(t.agent.executor.resolve(request.id, { status: "signed", signature: "Older" }), /mismatch/);
    t.program.ownerTxs.set("Newer", { vault: DEMO_VAULT, owner, action, at: request.createdAt });
    assert.equal(
      (await t.agent.executor.resolve(request.id, { status: "signed", signature: "Newer" })).status,
      "signed",
    );
  });

  it("holds the job when the owner's transaction cannot be built, and rebuilds one for the sign screen", async () => {
    const t = setup();
    t.vault().tiers.lp.tier = 1;
    const prepare = t.program.prepare.bind(t.program);
    t.program.prepare = async (vault, action, signer, reference) => {
      if (signer === "owner") throw new Error("this agent key does not run the vault");
      return prepare(vault, action, signer, reference);
    };
    const held = await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-1",
      job: "lp",
      choice: move,
      size: 500,
      base: 1021.8,
      reference: ref,
    });
    assert.equal(held.outcome.status, "blocked");
    assert.match(held.outcome.status === "blocked" ? held.outcome.reason : "", /could not be built: this agent key/);
    assert.equal(t.agent.store.signatures.length, 0);

    t.program.prepare = prepare;
    await t.agent.executor.act({
      vault: DEMO_VAULT,
      meeting: "m-2",
      job: "lp",
      choice: move,
      size: 500,
      base: 1021.8,
      reference: ref,
    });
    const request = t.agent.store.signatures[0];
    assert.ok(request?.transaction);
    let built = 0;
    t.program.prepare = async (vault, action, signer, reference) => {
      built += 1;
      return {
        ...(await prepare(vault, action, signer, reference)),
        base64: "RnJlc2g=",
        expiresAt: "2026-12-08T13:01:00.000Z",
      };
    };
    const fresh = await t.agent.executor.refreshTransaction(request.id);
    assert.equal(built, 1);
    assert.deepEqual([fresh.transaction, fresh.transactionExpiresAt], ["RnJlc2g=", "2026-12-08T13:01:00.000Z"]);
    await t.agent.executor.resolve(request.id, { status: "rejected" });
    await assert.rejects(t.agent.executor.refreshTransaction(request.id), /already rejected/);
  });

  describe("owner tier raise from the chat (DES-1014)", () => {
    it("files the owner's set_tier as a signature request and confirms it on chain like any other", async () => {
      const t = setup();
      t.vault().tiers.lp.tier = 0;
      const request = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 3 });
      assert.equal(request.status, "pending");
      assert.equal(request.reason, "OwnerRaise");
      assert.deepEqual(request.choice, { kind: "set_tier", job: "lp", from: 0, tier: 3 });
      assert.ok(request.transaction, "the sign screen gets the owner's transaction");
      assert.match(request.id, /^sig-.+-lp$/);
      // The sign screen rebuilds it when it opens.
      const fresh = await t.agent.executor.refreshTransaction(request.id);
      assert.ok(fresh.transaction);
      const owner = t.vault().owner;
      // A transaction that set another tier does not answer it.
      t.program.ownerTxs.set("Other", { vault: DEMO_VAULT, owner, action: { kind: "set_tier", job: "lp", tier: 2 } });
      await assert.rejects(t.agent.executor.resolve(request.id, { status: "signed", signature: "Other" }), /mismatch/);
      t.program.ownerTxs.set("Raise", { vault: DEMO_VAULT, owner, action: { kind: "set_tier", job: "lp", tier: 3 } });
      const signed = await t.agent.executor.resolve(request.id, { status: "signed", signature: "Raise" });
      assert.equal(signed.status, "signed");
      assert.equal(signed.signature, "Raise");
    });

    it("treats a hedge raise as a real set_tier, not a paper hedge", async () => {
      const t = setup();
      t.vault().tiers.hedge.tier = 1;
      const request = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "hedge", tier: 2 });
      assert.ok(request.transaction);
      await t.agent.executor.refreshTransaction(request.id);
      // Not applied as signed without a transaction: the chain has to show it.
      await assert.rejects(
        t.agent.executor.resolve(request.id, { status: "signed", signature: "Nothing" }),
        /not-found/,
      );
      const owner = t.vault().owner;
      t.program.ownerTxs.set("Hedge2", {
        vault: DEMO_VAULT,
        owner,
        action: { kind: "set_tier", job: "hedge", tier: 2 },
      });
      assert.equal(
        (await t.agent.executor.resolve(request.id, { status: "signed", signature: "Hedge2" })).status,
        "signed",
      );
    });

    it("refuses a raise to the current tier or below, and keeps nothing", async () => {
      const t = setup();
      t.vault().tiers.rebalance.tier = 2;
      for (const tier of [2, 1] as const) {
        await assert.rejects(
          t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "rebalance", tier }),
          (e: unknown) =>
            e instanceof Error &&
            "status" in e &&
            e.status === 409 &&
            /already at Tier 2; a raise must go above it/.test(e.message),
        );
      }
      assert.equal(t.agent.store.signatures.length, 0);
    });

    it("keeps nothing when the owner's transaction cannot be built", async () => {
      const t = setup();
      t.vault().tiers.lp.tier = 0;
      t.program.prepare = async () => {
        throw new Error("rpc down");
      };
      await assert.rejects(
        t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 1 }),
        (e: unknown) => e instanceof Error && "status" in e && e.status === 502,
      );
      assert.equal(t.agent.store.signatures.length, 0);
    });

    it("expires a raise the job has already reached, so signing it never lowers the tier", async () => {
      const t = setup();
      t.vault().tiers.lp.tier = 1;
      const request = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 2 });
      // The agent stepped LP up to 3 meanwhile: the sign screen asks for a fresh transaction.
      t.vault().tiers.lp.tier = 3;
      await assert.rejects(
        t.agent.executor.refreshTransaction(request.id),
        (e: unknown) =>
          e instanceof Error && "status" in e && e.status === 409 && /at Tier 3 now, not Tier 1/.test(e.message),
      );
      assert.equal(request.status, "expired");
    });

    it("expires a raise whose job dropped since it was asked, so signing never jumps further than the owner asked", async () => {
      const t = setup();
      t.vault().tiers.lp.tier = 1;
      const request = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 2 });
      // The scorer dropped LP to 0 on bad results: signing set_tier lp=2 now would jump 0 → 2.
      t.vault().tiers.lp.tier = 0;
      await assert.rejects(t.agent.executor.refreshTransaction(request.id), /at Tier 0 now, not Tier 1/);
      assert.equal(request.status, "expired");
    });

    it("answers 502 when the vault cannot be read for an owner raise", async () => {
      const t = setup();
      t.vault().tiers.lp.tier = 0;
      const request = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 1 });
      t.program.read = async () => {
        throw new Error("rpc down");
      };
      const is502 = (e: unknown) => e instanceof Error && "status" in e && e.status === 502;
      await assert.rejects(t.agent.executor.refreshTransaction(request.id), is502);
      assert.equal(request.status, "pending");
      await assert.rejects(t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 2 }), is502);
    });

    it("does not drop an earlier raise when a newer ask fails", async () => {
      const t = setup();
      t.vault().tiers.lp.tier = 1;
      const read = t.program.read.bind(t.program);
      let first = true;
      t.program.read = async (vault) => {
        if (first) {
          first = false;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return read(vault);
      };
      const slow = t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 2 });
      // The newer ask is refused (LP is already at 1): the earlier one still becomes a request.
      await assert.rejects(
        t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 1 }),
        /already at Tier 1/,
      );
      assert.equal((await slow).status, "pending");
    });

    it("keeps only the latest raise when an earlier one's reads finish after it", async () => {
      const t = setup();
      t.vault().tiers.lp.tier = 0;
      const read = t.program.read.bind(t.program);
      let first = true;
      t.program.read = async (vault) => {
        if (first) {
          first = false;
          // The first ask's read is slow: the second ask finishes before it.
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return read(vault);
      };
      const slow = t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 2 });
      const latest = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 3 });
      await assert.rejects(slow, /a newer raise for lp replaced this one/);
      assert.equal(latest.status, "pending");
      assert.deepEqual(
        t.agent.store.signatures.map((r) => r.choice),
        [{ kind: "set_tier", job: "lp", from: 0, tier: 3 }],
      );
    });

    it("stays pending when a later meeting holds that job: the council did not ask for it", async () => {
      const t = setup();
      t.vault().tiers.rebalance.tier = 0;
      const raise = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "rebalance", tier: 2 });
      t.data.rebalance = { ...t.data.rebalance, swapUsd: 0, gainUsd: 0, costUsd: 0 };
      const m = await t.meet();
      assert.equal(m.decisions.find((d) => d.job === "rebalance")?.outcome.status, "held");
      assert.equal(raise.status, "pending");
    });

    it("replaces a pending raise of the same job; a council request of that job leaves it pending", async () => {
      const t = setup();
      t.vault().tiers.lp.tier = 0;
      t.vault().tiers.rebalance.tier = 0;
      const first = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 2 });
      const other = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "rebalance", tier: 1 });
      const second = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 3 });
      assert.deepEqual([first.status, other.status, second.status], ["expired", "pending", "pending"]);
      // A Tier 0 rebalance swap files its own request and does not expire the owner's raise.
      const swap = await fileSwap(t);
      assert.notEqual(swap.id, other.id);
      assert.equal(other.status, "pending");
    });
  });

  describe("the owner's signed raise in the tier history (DES-1038)", () => {
    /** LP at Tier 0, known to the agent; the owner asks for Tier 3 and signs it, landing at 13:01. */
    async function signRaise(t: ReturnType<typeof setup>) {
      t.vault().tiers.lp.tier = 0;
      await t.agent.scorer.syncOwnerChanges(await t.program.read(DEMO_VAULT));
      const request = await t.agent.executor.requestOwnerTier({ vault: DEMO_VAULT, job: "lp", tier: 3 });
      const owner = t.vault().owner;
      const action = { kind: "set_tier" as const, job: "lp" as const, tier: 3 as const };
      t.program.ownerTxs.set("Raise", { vault: DEMO_VAULT, owner, action, at: "2026-12-08T13:01:00.000Z" });
      // The agent hears of it two minutes later.
      t.clock.set("2026-12-08T13:03:00.000Z");
      return request;
    }

    it("records it at its block's time, with its transaction and a Memo, as soon as it is confirmed", async () => {
      const t = setup();
      const request = await signRaise(t);
      t.vault().tiers.lp.tier = 3;
      await t.agent.answerSignature(request.id, { status: "signed", signature: "Raise" });
      const owner = t.agent.store.tierChanges.filter((c) => c.job === "lp" && c.by === "owner");
      assert.equal(owner.length, 1);
      const [change] = owner;
      assert.ok(change);
      assert.deepEqual([change.from, change.to, change.at], [0, 3, "2026-12-08T13:01:00.000Z"]);
      assert.equal(change.reason, "The owner raised it with their signature");
      assert.deepEqual(change.tx, {
        signature: "Raise",
        explorer: "https://explorer.solana.com/tx/Raise?cluster=devnet",
      });
      assert.ok(change.memo, "the agent's Memo for it, like every other tier change");
      assert.equal(request.landedAt, "2026-12-08T13:01:00.000Z");
      assert.equal(request.tierChange, change.id);
      assert.equal(t.agent.scorer.tiers(t.vault()).lp.changedAt, "2026-12-08T13:01:00.000Z");
      // The next meeting's read finds nothing new to record.
      t.clock.set("2026-12-08T13:10:00.000Z");
      await t.meet();
      assert.equal(t.agent.store.tierChanges.filter((c) => c.job === "lp" && c.by === "owner").length, 1);
    });

    it("leaves one the chain does not show yet to the next meeting, which records it the same way", async () => {
      const t = setup();
      const request = await signRaise(t);
      // Confirmed, but the vault read still has the old tier.
      await t.agent.answerSignature(request.id, { status: "signed", signature: "Raise" });
      assert.equal(t.agent.store.tierChanges.filter((c) => c.job === "lp").length, 0);
      t.vault().tiers.lp.tier = 3;
      t.clock.set("2026-12-08T13:10:00.000Z");
      await t.meet();
      const change = t.agent.store.tierChanges.find((c) => c.job === "lp" && c.by === "owner");
      assert.deepEqual([change?.at, change?.tx?.signature], ["2026-12-08T13:01:00.000Z", "Raise"]);
      assert.ok(change?.memo);
    });

    it("never pins a later wallet change on a raise already recorded", async () => {
      const t = setup();
      const request = await signRaise(t);
      t.vault().tiers.lp.tier = 3;
      await t.agent.answerSignature(request.id, { status: "signed", signature: "Raise" });
      // The owner sets LP 3 → 1 → 3 from their wallet, without the sign screen.
      for (const [tier, at] of [
        [1, "2026-12-08T13:20:00.000Z"],
        [3, "2026-12-08T13:30:00.000Z"],
      ] as const) {
        t.vault().tiers.lp.tier = tier;
        t.clock.set(at);
        await t.agent.scorer.syncOwnerChanges(await t.program.read(DEMO_VAULT));
      }
      const later = t.agent.store.tierChanges.filter((c) => c.job === "lp").slice(1);
      assert.deepEqual(
        later.map((c) => [c.to, c.reason, c.at, c.tx]),
        [
          [1, "Set by the owner", "2026-12-08T13:20:00.000Z", undefined],
          [3, "Set by the owner", "2026-12-08T13:30:00.000Z", undefined],
        ],
      );
    });

    it("keeps the agent's clock when the chain gives no block time", async () => {
      const t = setup();
      const request = await signRaise(t);
      t.program.blockTime = async () => null;
      t.vault().tiers.lp.tier = 3;
      await t.agent.answerSignature(request.id, { status: "signed", signature: "Raise" });
      const change = t.agent.store.tierChanges.find((c) => c.job === "lp" && c.by === "owner");
      // When the agent saw it confirmed: still before the next meeting, and with its transaction.
      assert.deepEqual([change?.at, change?.tx?.signature], ["2026-12-08T13:03:00.000Z", "Raise"]);
    });

    it("records a raise a meeting's end read took in while the answer waited", async () => {
      const t = setup();
      const request = await signRaise(t);
      t.vault().tiers.lp.tier = 3;
      // The answer came during a meeting (no record then); that meeting's end read took Tier 3 in.
      await t.agent.executor.resolve(request.id, { status: "signed", signature: "Raise" });
      await t.agent.scorer.apply(await t.program.read(DEMO_VAULT), [], { phase: "end" });
      t.clock.set("2026-12-08T13:10:00.000Z");
      await t.agent.scorer.syncOwnerChanges(await t.program.read(DEMO_VAULT));
      const change = t.agent.store.tierChanges.find((c) => c.job === "lp");
      assert.deepEqual(
        [change?.from, change?.to, change?.at, change?.tx?.signature],
        [0, 3, "2026-12-08T13:01:00.000Z", "Raise"],
      );
      assert.ok(change?.memo);
    });

    it("counts a raise landing in the same second as the job's last change", async () => {
      const t = setup();
      const request = await signRaise(t);
      // The owner lowered LP to 0 from the chat at 13:01:00.400; their raise's block says 13:01:00.
      t.clock.set("2026-12-08T13:01:00.400Z");
      t.vault().tiers.lp.tier = 1;
      await t.agent.scorer.syncOwnerChanges(await t.program.read(DEMO_VAULT));
      await t.agent.scorer.lowerForOwner(await t.program.read(DEMO_VAULT), "lp", 0);
      t.vault().tiers.lp.tier = 3;
      t.clock.set("2026-12-08T13:03:00.000Z");
      await t.agent.answerSignature(request.id, { status: "signed", signature: "Raise" });
      assert.equal(t.agent.store.tierChanges.filter((c) => c.job === "lp").at(-1)?.tx?.signature, "Raise");
    });

    it("never pins a later change on an answer without a block time when the job changed since the ask", async () => {
      const t = setup();
      const request = await signRaise(t);
      t.program.blockTime = async () => null;
      // A meeting at 13:02 sees Tier 3 before the answer; the owner's wallet sets 3 → 1 at 13:03.
      t.vault().tiers.lp.tier = 3;
      t.clock.set("2026-12-08T13:02:00.000Z");
      await t.agent.scorer.syncOwnerChanges(await t.program.read(DEMO_VAULT));
      t.vault().tiers.lp.tier = 1;
      t.clock.set("2026-12-08T13:03:00.000Z");
      await t.agent.scorer.syncOwnerChanges(await t.program.read(DEMO_VAULT));
      // The answer arrives late, and a later wallet change 1 → 3 is not this transaction.
      t.clock.set("2026-12-08T13:05:00.000Z");
      await t.agent.answerSignature(request.id, { status: "signed", signature: "Raise" });
      t.vault().tiers.lp.tier = 3;
      t.clock.set("2026-12-08T13:20:00.000Z");
      await t.agent.scorer.syncOwnerChanges(await t.program.read(DEMO_VAULT));
      const last = t.agent.store.tierChanges.filter((c) => c.job === "lp").at(-1);
      assert.deepEqual(
        [last?.to, last?.reason, last?.at, last?.tx],
        [3, "Set by the owner", "2026-12-08T13:20:00.000Z", undefined],
      );
    });
  });
});
