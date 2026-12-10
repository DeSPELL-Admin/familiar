import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { type AgentAnswer, getAgent } from "./agent-api.ts";
import { keepShown, LATER_MS, pollAgent, SOON_MS, type Visibility, vaultRefreshMs } from "./agent-refresh.ts";

const ok = <T>(data: T) => ({ state: "ok" as const, data });

describe("how often the vault screen reads again", () => {
  it("is 5 s until the agent knows the vault and has met, then 30 s", () => {
    assert.equal(vaultRefreshMs({ state: "loading" }, { state: "loading" }), SOON_MS);
    assert.equal(vaultRefreshMs({ state: "missing" }, { state: "missing" }), SOON_MS);
    assert.equal(vaultRefreshMs({ state: "offline" }, { state: "loading" }), LATER_MS); // agent down: no hurry
    assert.equal(vaultRefreshMs(ok({}), ok([])), SOON_MS);
    assert.equal(vaultRefreshMs(ok({}), { state: "offline" }), SOON_MS);
    assert.equal(vaultRefreshMs(ok({}), ok([{ id: "m1" }])), LATER_MS);
  });

  it("keeps what is shown when a read again can't reach the agent", () => {
    const shown = ok([1]) as AgentAnswer<number[]>;
    assert.equal(keepShown(shown, { state: "offline" }), shown);
    assert.deepEqual(keepShown(shown, ok([1, 2])), ok([1, 2]));
    assert.equal(keepShown(shown, { state: "missing" }), shown); // an agent that just restarted
    assert.deepEqual(keepShown({ state: "missing" } as AgentAnswer<number[]>, ok([3])), ok([3]));
    const loading = { state: "loading" } as AgentAnswer<number[]>;
    assert.deepEqual(keepShown(loading, { state: "offline" }), { state: "offline" });
  });
});

class Page extends EventTarget implements Visibility {
  hidden = false;
  set(hidden: boolean) {
    this.hidden = hidden;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("reading the agent again", () => {
  it("shows a meeting that appears while the screen is open, without a reload", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let meetings: { id: string }[] = [];
    const fetchImpl = mock.fn(async () => Response.json(meetings));
    const answers: unknown[] = [];
    const stop = pollAgent({
      read: () => getAgent<{ id: string }[]>("/vaults/V/meetings", fetchImpl as unknown as typeof fetch),
      onAnswer: (a) => answers.push(a),
      every: () => SOON_MS,
      page: new Page() as unknown as Visibility,
    });
    await settle();
    assert.deepEqual(answers.at(-1), ok([]));
    meetings = [{ id: "m1" }]; // the agent opens the new-vault meeting
    t.mock.timers.tick(SOON_MS - 1);
    await settle();
    assert.equal(fetchImpl.mock.callCount(), 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(fetchImpl.mock.callCount(), 2);
    assert.deepEqual(answers.at(-1), ok([{ id: "m1" }]));
    stop();
    t.mock.timers.tick(SOON_MS * 3);
    await settle();
    assert.equal(fetchImpl.mock.callCount(), 2);
  });

  it("stops while the tab is hidden and reads at once when it shows again", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const page = new Page();
    const read = mock.fn(async () => 1);
    const stop = pollAgent({ read, onAnswer: () => {}, every: () => SOON_MS, page: page as unknown as Visibility });
    await settle();
    assert.equal(read.mock.callCount(), 1);
    page.set(true);
    t.mock.timers.tick(SOON_MS * 10);
    await settle();
    assert.equal(read.mock.callCount(), 1);
    page.set(false);
    await settle();
    assert.equal(read.mock.callCount(), 2);
    t.mock.timers.tick(SOON_MS);
    await settle();
    assert.equal(read.mock.callCount(), 3);
    stop();
  });

  it("reads one at a time, and once when it isn't asked to keep reading", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const page = new Page();
    let finish = () => {};
    const read = mock.fn(
      () =>
        new Promise<number>((r) => {
          finish = () => r(1);
        }),
    );
    const stop = pollAgent({ read, onAnswer: () => {}, every: () => SOON_MS, page: page as unknown as Visibility });
    page.set(true);
    page.set(false); // shows again while the first read is out
    assert.equal(read.mock.callCount(), 1);
    finish();
    await settle();
    stop();

    const once = mock.fn(async () => 1);
    const stopOnce = pollAgent({ read: once, onAnswer: () => {}, every: () => null, page: null });
    await settle();
    t.mock.timers.tick(LATER_MS * 4);
    page.set(false);
    await settle();
    assert.equal(once.mock.callCount(), 1);
    stopOnce();
  });

  it("keeps going after a read that throws", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let n = 0;
    const read = mock.fn(async () => {
      n++;
      if (n === 1) throw new Error("boom");
      return n;
    });
    const got: number[] = [];
    const stop = pollAgent({ read, onAnswer: (a) => got.push(a), every: () => SOON_MS, page: null });
    await settle();
    t.mock.timers.tick(SOON_MS);
    await settle();
    assert.deepEqual(got, [2]);
    stop();
  });
});

describe("the pace and the first read", () => {
  it("changes pace without reading again at once, and marks reads after the first", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let pace = SOON_MS;
    const read = mock.fn(async () => 1);
    const again: boolean[] = [];
    const stop = pollAgent({ read, onAnswer: (_, a) => again.push(a), every: () => pace, page: null });
    await settle();
    pace = LATER_MS; // the first meeting came in
    assert.equal(read.mock.callCount(), 1);
    t.mock.timers.tick(SOON_MS); // the turn already set at 5 s
    await settle();
    t.mock.timers.tick(LATER_MS - 1);
    await settle();
    assert.equal(read.mock.callCount(), 2);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(read.mock.callCount(), 3);
    assert.deepEqual(again, [false, true, true]);
    stop();
  });
});
