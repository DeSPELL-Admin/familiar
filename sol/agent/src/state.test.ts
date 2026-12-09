import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEMO_VAULT, type FakeProgram } from "./fake.ts";
import { MeetingSchedule } from "./schedule.ts";
import { memoMismatches, STATE_FILE, StateFile } from "./state.ts";
import { setup } from "./test-helpers.ts";
import type { MeetingRecord, ScoredResult } from "./types.ts";

const dir = () => mkdtempSync(join(tmpdir(), "sol-agent-state-"));

function fileFor(t: ReturnType<typeof setup>, at: string, cluster = "devnet") {
  return new StateFile({ dir: at, cluster, parts: t.agent.stateParts(), now: () => t.clock.now() });
}

/** Two meetings: a tier raise with its own Memo, then a move over the tier that goes to the owner, who signs. */
async function history(t: ReturnType<typeof setup>) {
  t.vault().tiers.rebalance = { tier: 1, cap: 2 };
  t.data.scoredQueue = [0.001, 0.002, -0.0005, 0.0007, 0.0004].map(
    (v, i): ScoredResult => ({
      vault: DEMO_VAULT,
      meeting: `prev-${i}`,
      job: "rebalance",
      vsBaseline: v,
      source: "devnet",
      at: `2026-12-08T0${i}:30:00.000Z`,
    }),
  );
  const first = await t.meet();
  assert.equal(first.tierChanges.length, 1);
  t.clock.advance(60);
  t.vault().tiers.lp.tier = 1;
  for (const c of t.data.candidates) if (c.id !== "hold") c.swapUsd = 200;
  const second = await t.meet();
  const lp = second.decisions.find((d) => d.job === "lp");
  assert.ok(lp?.outcome.status === "needs-signature" && lp.choice.kind === "move_range");
  t.program.ownerTxs.set("OwnerSig1", {
    vault: DEMO_VAULT,
    owner: t.vault().owner,
    action: { kind: "move_range", lower: lp.choice.lower, upper: lp.choice.upper },
  });
  await t.agent.executor.resolve(lp.outcome.request, { status: "signed", signature: "OwnerSig1" });
  return { first, second };
}

describe("state file (SOL_AGENT_STATE_DIR)", () => {
  it("brings back meetings, requests, tier changes and the Memo log after a restart, and numbering goes on", async () => {
    const at = dir();
    const before = setup();
    const { second } = await history(before);
    assert.equal(fileFor(before, at).save(), true);

    // A new agent (the restart), same vault.
    const after = setup();
    after.clock.set(before.clock.now());
    const loaded = fileFor(after, at).load();
    assert.deepEqual(loaded, { loaded: true, meetings: 2, rejected: null });
    assert.deepEqual(after.agent.meetings(DEMO_VAULT), before.agent.meetings(DEMO_VAULT));
    assert.deepEqual(after.agent.meeting(DEMO_VAULT, second.id), second);
    assert.deepEqual(after.agent.store.signatures, before.agent.store.signatures);
    assert.equal(after.agent.store.signatures[0]?.status, "signed");
    assert.deepEqual(after.agent.store.tierChanges, before.agent.store.tierChanges);
    assert.deepEqual(after.agent.memo.entries, before.agent.memo.entries);
    // Every record read back still hashes to its Memo.
    assert.deepEqual(memoMismatches(after.agent.store.meetings, after.agent.store.tierChanges), []);
    const record = await after.agent.record(DEMO_VAULT);
    assert.ok(record.ledger?.series, "the Track record is worked out again from the meetings read back");

    // The next meeting is #3, its Memo the next number, and a new request id does not repeat the signed one's.
    after.clock.advance(60);
    for (const c of after.data.candidates) if (c.id !== "hold") c.swapUsd = 200;
    after.vault().tiers.lp.tier = 1;
    const third = await after.meet();
    assert.equal(third.number, 3);
    const seqs = after.agent.memo.entries.map((e) => e.seq);
    assert.equal(new Set(seqs).size, seqs.length, "no Memo number twice");
    assert.equal(third.memo?.seq, Math.max(...before.agent.memo.entries.map((e) => e.seq)) + 1);
    const ids = after.agent.store.signatures.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length, "no request id twice");
  });

  it("writes only when something changed", async () => {
    const at = dir();
    const t = setup();
    const file = fileFor(t, at);
    await t.meet();
    assert.equal(file.save(), true);
    assert.equal(file.save(), false);
    t.clock.advance(60);
    await t.meet();
    assert.equal(file.save(), true);
  });

  it("does not load a file whose records no longer match their Memo hashes: moved aside, starting empty", async () => {
    const at = dir();
    const t = setup();
    await t.meet();
    fileFor(t, at).save();
    const path = join(at, STATE_FILE);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    const m = saved.parts.store.meetings[0] as MeetingRecord;
    m.decisions[0] = { ...m.decisions[0], outcome: { status: "executed", signature: "edited" } } as never;
    writeFileSync(path, JSON.stringify(saved));

    const after = setup();
    const loaded = fileFor(after, at).load();
    assert.equal(loaded.loaded, false);
    assert.match(loaded.rejected ?? "", /Memo hashes/);
    assert.equal(after.agent.store.meetings.length, 0);
    assert.equal(after.agent.memo.entries.length, 0);
    // The numbers the rejected file used stay used: the next Memo does not repeat #1.
    const next = await after.meet();
    assert.equal(next.memo?.seq, saved.parts.memo.nextSeq as number);
    assert.ok(!existsSync(path));
    assert.ok(readdirSync(at).some((f) => f.startsWith(`${STATE_FILE}.rejected-`)));
  });

  it("keeps the owners' goals from a file whose records are rejected, on this chain only (DES-1000)", async () => {
    const goal = { maxBehindHold: -0.01, move: "normal", end: "base" } as const;
    for (const [cluster, kept] of [
      ["devnet", true],
      ["http://127.0.0.1:8899", false],
    ] as const) {
      const at = dir();
      const t = setup();
      await t.agent.setGoal(DEMO_VAULT, goal);
      await t.meet();
      fileFor(t, at, cluster).save();
      const path = join(at, STATE_FILE);
      const saved = JSON.parse(readFileSync(path, "utf8"));
      delete saved.parts.store.meetings[0].memo;
      writeFileSync(path, JSON.stringify(saved));
      const after = setup();
      const loaded = fileFor(after, at).load();
      assert.equal(loaded.loaded, false);
      assert.equal(after.agent.store.meetings.length, 0);
      assert.equal(after.agent.store.goals.get(DEMO_VAULT)?.maxBehindHold, kept ? -0.01 : undefined, cluster);
    }
  });

  it("a meeting without its memo does not pass the check", async () => {
    const at = dir();
    const t = setup();
    await t.meet();
    fileFor(t, at).save();
    const path = join(at, STATE_FILE);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    delete saved.parts.store.meetings[0].memo;
    writeFileSync(path, JSON.stringify(saved));
    const loaded = fileFor(setup(), at).load();
    assert.equal(loaded.loaded, false);
    assert.match(loaded.rejected ?? "", /Memo hashes/);
  });

  it("does not load another cluster's records", async () => {
    const at = dir();
    const t = setup();
    await t.meet();
    fileFor(t, at, "http://127.0.0.1:8899").save();
    const after = setup();
    const loaded = fileFor(after, at, "devnet").load();
    assert.equal(loaded.loaded, false);
    assert.match(loaded.rejected ?? "", /127\.0\.0\.1/);
  });

  it("a file a part cannot take is moved aside and the start fails once; the next start is empty", async () => {
    const at = dir();
    const t = setup();
    await t.meet();
    fileFor(t, at).save();
    const path = join(at, STATE_FILE);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    delete saved.parts.store.results;
    writeFileSync(path, JSON.stringify(saved));
    assert.throws(() => fileFor(setup(), at).load(), /moved aside/);
    assert.ok(!existsSync(path));
    assert.deepEqual(fileFor(setup(), at).load(), { loaded: false, meetings: 0, rejected: null });
  });

  it("a file that is not a state file (null, no parts) is rejected, not thrown", () => {
    const at = dir();
    writeFileSync(join(at, STATE_FILE), "null");
    const loaded = fileFor(setup(), at).load();
    assert.equal(loaded.loaded, false);
    assert.match(loaded.rejected ?? "", /not a state file/);
  });

  it("keeps the demo vault, so a tier raised by results is not read back as the owner's change", async () => {
    const at = dir();
    const before = setup();
    await history(before);
    assert.equal(before.vault().tiers.rebalance.tier, 2);
    const parts = { ...before.agent.stateParts(), program: before.program };
    new StateFile({ dir: at, cluster: "devnet", parts, now: () => before.clock.now() }).save();

    const after = setup();
    after.clock.set(before.clock.now());
    new StateFile({
      dir: at,
      cluster: "devnet",
      parts: { ...after.agent.stateParts(), program: after.program as FakeProgram },
      now: () => after.clock.now(),
    }).load();
    assert.equal(after.vault().tiers.rebalance.tier, 2);
    after.clock.advance(60);
    const next = await after.meet();
    assert.ok(!next.tierChanges.some((c) => c.by === "owner"), JSON.stringify(next.tierChanges));
  });

  it("a meeting cut off mid-action comes back with its limit as NaN, not null", () => {
    const at = dir();
    const t = setup();
    t.agent.store.handled.set("v:m:lp", { outcome: { status: "failed", reason: "in progress" }, limit: Number.NaN });
    fileFor(t, at).save();
    const after = setup();
    fileFor(after, at).load();
    assert.ok(Number.isNaN(after.agent.store.handled.get("v:m:lp")?.limit));
  });

  it("starts empty when there is no file yet", () => {
    const t = setup();
    assert.deepEqual(fileFor(t, dir()).load(), { loaded: false, meetings: 0, rejected: null });
  });

  it("saves through the agent's hook: before the Memo is sent and after the meeting", async () => {
    const at = dir();
    const t = setup();
    const file = fileFor(t, at);
    const seen: Array<{ meetings: number; nextSeq: number }> = [];
    // The hook main.ts gives the agent (onChange → state.trySave()).
    (t.agent as unknown as { changed(): void }).changed = () => {
      file.save();
      const saved = JSON.parse(readFileSync(join(at, STATE_FILE), "utf8"));
      seen.push({ meetings: saved.parts.store.meetings.length, nextSeq: saved.parts.memo.nextSeq });
    };
    await t.meet();
    // The Memo's number is on disk before its send, the meeting after it.
    assert.deepEqual(seen, [
      { meetings: 0, nextSeq: 2 },
      { meetings: 1, nextSeq: 2 },
    ]);
  });
});

describe("regular meetings (SOL_AGENT_MEETING_EVERY_MINUTES)", () => {
  function schedule(t: ReturnType<typeof setup>, everyMinutes = 60, vaults = [DEMO_VAULT]) {
    const wakes: string[] = [];
    const s = new MeetingSchedule({
      everyMinutes,
      vaults: () => vaults,
      lastMeetingAt: (v) => t.agent.store.lastMeeting(v)?.endedAt ?? null,
      meet: async (v, wake) => {
        wakes.push(wake.reason);
        return t.agent.council.meet(v, wake);
      },
      now: () => t.clock.now(),
    });
    return { s, wakes };
  }

  it("meets a vault with no meeting at once, then again only once the interval has passed", async () => {
    const t = setup();
    const { s, wakes } = schedule(t);
    assert.deepEqual((await s.check()).met, [DEMO_VAULT]);
    assert.deepEqual(wakes, ["new-vault"]);
    t.clock.advance(59);
    assert.deepEqual((await s.check()).met, []);
    t.clock.advance(1);
    assert.deepEqual((await s.check()).met, [DEMO_VAULT]);
    assert.deepEqual(wakes, ["new-vault", "scheduled"]);
    assert.equal(t.agent.store.lastMeeting(DEMO_VAULT)?.wake.reason, "scheduled");
  });

  it("counts from the last meeting of any kind: a signal meeting puts the next regular one off", async () => {
    const t = setup();
    const { s } = schedule(t);
    await s.check();
    t.clock.advance(50);
    await t.meet(); // an outside signal
    t.clock.advance(20); // 70 min after the regular one, 20 after the signal
    assert.deepEqual((await s.check()).met, []);
    t.clock.advance(40);
    assert.deepEqual((await s.check()).met, [DEMO_VAULT]);
  });

  it("after a restart with the state file, a vault that met recently is not met again at once", async () => {
    const at = dir();
    const before = setup();
    await before.meet();
    fileFor(before, at).save();
    const after = setup();
    after.clock.set(before.clock.now());
    fileFor(after, at).load();
    after.clock.advance(10);
    const { s } = schedule(after);
    assert.deepEqual((await s.check()).met, []);
  });

  it("a vault whose meeting fails is tried again after the interval, not at every check", async () => {
    const t = setup(); // the clock (minutes)
    let calls = 0;
    const s = new MeetingSchedule({
      everyMinutes: 60,
      vaults: () => ["Broken"],
      lastMeetingAt: () => null,
      meet: async () => {
        calls++;
        throw new Error("vault read failed");
      },
      now: () => t.clock.now(),
    });
    assert.deepEqual((await s.check()).failed, ["Broken"]);
    t.clock.advance(1);
    await s.check();
    assert.equal(calls, 1);
    t.clock.advance(60);
    await s.check();
    assert.equal(calls, 2);
  });

  it("is off at 0", async () => {
    const t = setup();
    const { s } = schedule(t, 0);
    assert.deepEqual((await s.check()).met, []);
    assert.equal(t.agent.store.meetings.length, 0);
  });
});

describe("the rehearsal's forced choice across a restart", () => {
  it("once spent, stays spent for the same setting; a new vault arms it again", async () => {
    const { ForceOnce } = await import("./council.ts");
    const spent = new ForceOnce("range_move", "V1");
    spent.claim();
    const saved = spent.dump();
    const same = new ForceOnce("range_move", "V1");
    same.restore(saved);
    assert.equal(same.pending, null);
    const other = new ForceOnce("range_move", "V2");
    other.restore(saved);
    assert.equal(other.pending, "range_move");
    const unspent = new ForceOnce("range_move", "V1");
    const fresh = new ForceOnce("range_move", "V1");
    fresh.restore(unspent.dump());
    assert.equal(fresh.pending, "range_move");
  });
});
