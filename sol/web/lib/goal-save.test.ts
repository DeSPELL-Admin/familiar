import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GOAL_ENDS, GOAL_LIMITS, GOAL_MOVES } from "@familiar/sol-agent/types";
import { agentWritePath } from "./agent-proxy.ts";
import { DEFAULT_GOAL, goalBody, goalSourceNote } from "./goal.ts";
import { goalSaveLine, KNOWN_TRIES, saveOwnerGoal } from "./goal-save.ts";
import { agentLookups } from "./owner-check.ts";
import { OWNER_HEADER, SIGNATURE_HEADER } from "./owner-message.ts";
import { parsePendingGoals, pendingGoal, setPendingGoal } from "./pending-goal.ts";

const VAULT = "Vau1t11111111111111111111111111111111111111";
const OWNER = "Owner1111111111111111111111111111111111111";
const GOAL = { loss: 2, move: 1, end: 2 };

/** A fake site: GET /api/agent/vaults/<v> answers 404 `unknownFor` times, then 200; the POST answers `post`. */
function site(unknownFor: number, post: { status: number; body: unknown }) {
  const calls: { url: string; method: string; headers: Headers; body: string | null }[] = [];
  let gets = 0;
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, headers: new Headers(init.headers), body: (init.body as string) ?? null });
    if (method === "GET") return new Response("{}", { status: gets++ < unknownFor ? 404 : 200 });
    return new Response(JSON.stringify(post.body), { status: post.status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
const noWait = async () => undefined;
const sign = async () => new Uint8Array(64).fill(7);

describe("saving the owner's goal (DES-1000)", () => {
  it("turns the picks into the agent's values", () => {
    assert.deepEqual(goalBody(GOAL), { maxBehindHold: -0.05, move: "calm", end: "usd" });
    assert.deepEqual(goalBody(DEFAULT_GOAL), { maxBehindHold: -0.03, move: "normal", end: "base" });
    assert.deepEqual(goalBody({ loss: 0, move: 0, end: 0 }), { maxBehindHold: -0.01, move: "normal", end: "any" });
  });

  it("waits until the agent knows the vault, then posts the goal signed by the owner", async () => {
    const saved = { maxBehindHold: -0.05, vsHold: null, source: "owner" };
    const s = site(2, { status: 200, body: saved });
    const r = await saveOwnerGoal({ vault: VAULT, goal: GOAL, owner: OWNER, signMessage: sign, ...s, wait: noWait });
    assert.deepEqual(r, { ok: true, goal: saved });
    assert.deepEqual(
      s.calls.map((c) => `${c.method} ${c.url}`),
      [
        `GET /api/agent/vaults/${VAULT}`,
        `GET /api/agent/vaults/${VAULT}`,
        `GET /api/agent/vaults/${VAULT}`,
        `POST /api/agent/vaults/${VAULT}/goal`,
      ],
    );
    const post = s.calls.at(-1);
    assert.equal(post?.headers.get(OWNER_HEADER), OWNER);
    assert.ok(post?.headers.get(SIGNATURE_HEADER));
    assert.deepEqual(JSON.parse(post?.body ?? ""), { maxBehindHold: -0.05, move: "calm", end: "usd" });
  });

  it("asks for no signature while the agent hasn't seen the vault", async () => {
    let asked = 0;
    const s = site(KNOWN_TRIES, { status: 200, body: {} });
    const r = await saveOwnerGoal({
      vault: VAULT,
      goal: GOAL,
      owner: OWNER,
      signMessage: async () => {
        asked++;
        return sign();
      },
      ...s,
      wait: noWait,
    });
    assert.deepEqual(r, { ok: false, why: "unknown" });
    assert.equal(asked, 0);
    assert.equal(s.calls.length, KNOWN_TRIES);
  });

  it("tells a closed Phantom from a refused write", async () => {
    const rejected = await saveOwnerGoal({
      vault: VAULT,
      goal: GOAL,
      owner: OWNER,
      signMessage: async () => {
        throw new Error("User rejected the request.");
      },
      ...site(0, { status: 200, body: {} }),
      wait: noWait,
    });
    assert.deepEqual(rejected, { ok: false, why: "rejected" });
    const refused = await saveOwnerGoal({
      vault: VAULT,
      goal: GOAL,
      owner: OWNER,
      signMessage: sign,
      ...site(0, { status: 403, body: { error: "Only the vault's owner can do this" } }),
      wait: noWait,
    });
    assert.deepEqual(refused, { ok: false, why: "refused", detail: "Only the vault's owner can do this" });
  });

  it("asks nothing once the page has gone, and calls a wallet failure a failure", async () => {
    const c = new AbortController();
    let asked = 0;
    const s = site(1, { status: 200, body: {} });
    const stopped = await saveOwnerGoal({
      vault: VAULT,
      goal: GOAL,
      owner: OWNER,
      signMessage: async () => {
        asked++;
        return sign();
      },
      ...s,
      wait: async () => c.abort(),
      signal: c.signal,
    });
    assert.deepEqual(stopped, { ok: false, why: "stopped" });
    assert.equal(asked, 0);
    let signing = 0;
    const broken = await saveOwnerGoal({
      vault: VAULT,
      goal: GOAL,
      owner: OWNER,
      signMessage: async () => {
        throw new Error("Wallet not connected");
      },
      ...site(0, { status: 200, body: {} }),
      wait: noWait,
      onSigning: () => signing++,
    });
    assert.deepEqual(broken, { ok: false, why: "failed", detail: "Wallet not connected" });
    assert.equal(signing, 1);
  });

  it("says what happened, and that −3% holds until it's saved", () => {
    assert.match(goalSaveLine({ ok: true, goal: { maxBehindHold: -0.05, vsHold: null } }, GOAL).text, /−5% behind/);
    assert.match(goalSaveLine({ ok: false, why: "rejected" }, GOAL).text, /No message signed.*−3%.*Save goal/);
    assert.match(goalSaveLine({ ok: false, why: "unknown" }, GOAL).text, /haven’t picked up your new vault/);
    const failed = goalSaveLine({ ok: false, why: "failed", detail: "HTTP 502" }, GOAL);
    assert.equal(failed.mood, "alert");
    assert.match(failed.text, /\(HTTP 502\)/);
  });

  it("lets the goal write through the proxy, checked against the vault's owner", async () => {
    assert.equal(agentWritePath(["vaults", VAULT, "goal"]), `/vaults/${VAULT}/goal`);
    assert.equal(agentWritePath(["vaults", VAULT, "goal", "x"]), null);
    const lookups = agentLookups((async () => {
      throw new Error("the goal path needs no lookup");
    }) as typeof fetch);
    assert.equal(await lookups.vaultOf(`/vaults/${VAULT}/goal`), VAULT);
  });

  it("marks the agent's own −3% as the default on the vault screen", () => {
    assert.equal(goalSourceNote({ source: "default" }), " (default)");
    assert.equal(goalSourceNote({ source: "owner" }), "");
    assert.equal(goalSourceNote({}), "");
  });
});

describe("the goal kept until the agent has it", () => {
  const memory = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
  };

  it("keeps a goal per vault and forgets it once saved", () => {
    const s = memory();
    assert.equal(pendingGoal(VAULT, s), null);
    setPendingGoal(VAULT, GOAL, s);
    setPendingGoal("Other", DEFAULT_GOAL, s);
    assert.deepEqual(pendingGoal(VAULT, s), GOAL);
    setPendingGoal(VAULT, null, s);
    assert.equal(pendingGoal(VAULT, s), null);
    assert.deepEqual(pendingGoal("Other", s), DEFAULT_GOAL);
  });

  it("drops what isn't a goal", () => {
    assert.deepEqual(parsePendingGoals("not json"), {});
    assert.deepEqual(parsePendingGoals(JSON.stringify({ a: { loss: 3, move: 0, end: 0 }, b: GOAL, c: null })), {
      b: GOAL,
    });
  });
});

describe("the web's goal values are the agent's", () => {
  it("sends only values the agent's list takes", () => {
    for (let loss = 0; loss < 3; loss++)
      for (let move = 0; move < 2; move++)
        for (let end = 0; end < 3; end++) {
          const b = goalBody({ loss, move, end });
          assert.ok((GOAL_LIMITS as readonly number[]).includes(b.maxBehindHold));
          assert.ok((GOAL_MOVES as readonly string[]).includes(b.move));
          assert.ok((GOAL_ENDS as readonly string[]).includes(b.end));
        }
    assert.deepEqual(
      [0, 1, 2].map((loss) => goalBody({ loss, move: 0, end: 0 }).maxBehindHold),
      [...GOAL_LIMITS],
    );
  });

  it("explains a refused write as an old, reused or other-account signature", () => {
    const line = goalSaveLine({ ok: false, why: "refused", detail: "not_owner" }, GOAL);
    assert.match(line.text, /too old.*already used.*account that owns the vault/);
  });
});
