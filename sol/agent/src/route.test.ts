import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_GOAL, type GoalChoice, goalLoosens, proposeGoal, routeMessage } from "./route.ts";

test("questions stay questions", () => {
  for (const text of [
    "Why didn't you move?",
    "왜 안 옮겼어?",
    "지금 옮겨도 돼?",
    "should you move now?",
    "how much did we earn today",
    "what is my range",
    "Why did my LP tier go down?",
    "Should I lower my hedge tier?",
    "Can you raise my LP tier?",
    "What happens if I raise the tier",
    "헤지 티어를 낮추면 어떻게 돼",
    "단계 내려도 돼",
    "왜 옮겨",
    "lower my LP tier to 5",
    "LP 티어를 7로 내려",
    "Don't move now.",
    "do not rebalance now",
    "never lower my hedge tier",
    "Stop, don't move it",
    "옮기지 마",
    "지금 옮기지 말고 기다려",
    "LP 단계 내리지 마",
    "안 옮겨도 돼",
    'He said "move now" earlier',
    "「지금 옮겨」라고 하면 뭐가 돼",
    "I might move now.",
    "We should move now",
    "Don’t move now.",
    "maybe move it later",
    "지금 옮겨？",
    "나중에 옮겨",
    "lower my tier when the price calms down",
    "단계를 내릴지 고민 중",
    "1로 내려",
    // A job alone, with neither "tier" nor a target, could mean adding liquidity.
    "Raise LP.",
    "LP 올려",
    // Two jobs at once is no clear tier line.
    "raise the LP tier for hedge to 2",
    // A target the direction cannot reach.
    "lower my LP tier to 3",
    "Raise the hedge tier to 0",
    "LP 티어를 0으로 올려",
    // A lower without "tier" may mean closing the position: it is sent at once, so it must say "tier".
    "Reduce hedge to 0.",
    "reduce liquidity to 0",
    "lower the range to 1",
    "헤지 0으로 내려",
    // "level" may mean a size or an amount.
    "Reduce the hedge level",
    "reduce liquidity level to 1",
    "lower the range level",
  ]) {
    assert.deepEqual(routeMessage(text), { kind: "question" }, text);
  }
});

test("requests to act open a meeting", () => {
  for (const text of [
    "지금 옮겨",
    "지금 옮겨줘",
    "당장 재조정해",
    "옮겨 주세요",
    "move now",
    "Rebalance now please",
    "move it",
    "Move it now.",
    "please rebalance the range now!",
    "지금 구간 옮겨줘",
    "바로 이동해 주세요",
    "Move it, please",
  ]) {
    assert.deepEqual(routeMessage(text), { kind: "move" }, text);
  }
});

test("tier lines read the job and the target; a line without a job asks which", () => {
  const lower = (job: string | null, toTier: number | null) => ({ kind: "lower", job, toTier });
  const raise = (job: string | null, toTier: number | null) => ({ kind: "raise", job, toTier });
  assert.deepEqual(routeMessage("raise my LP tier to 3"), raise("lp", 3));
  assert.deepEqual(routeMessage("Raise the LP tier to tier 3 please"), raise("lp", 3));
  assert.deepEqual(routeMessage("raise hedge to 2"), raise("hedge", 2));
  assert.deepEqual(routeMessage("raise the tier for rebalancing to two"), raise("rebalance", 2));
  assert.deepEqual(routeMessage("bump the staking tier"), raise("lst", null));
  assert.deepEqual(routeMessage("lower the hedge tier"), lower("hedge", null));
  assert.deepEqual(routeMessage("drop my LST tier to zero"), lower("lst", 0));
  assert.deepEqual(routeMessage("Lower LP tier, please"), lower("lp", null));
  assert.deepEqual(routeMessage("Lower hedge to tier 1"), lower("hedge", 1));
  assert.deepEqual(routeMessage("lower the hedge to tier 0"), lower("hedge", 0));
  assert.deepEqual(routeMessage("Lower my tier."), lower(null, null));
  assert.deepEqual(routeMessage("raise the tier to Tier 3"), raise(null, 3));
  assert.deepEqual(routeMessage("LP 티어를 3으로 올려 줘"), raise("lp", 3));
  assert.deepEqual(routeMessage("헤지 단계 내려"), lower("hedge", null));
  assert.deepEqual(routeMessage("리밸런스를 1단계로 낮춰 주세요"), lower("rebalance", 1));
  assert.deepEqual(routeMessage("스테이킹 티어 올려"), raise("lst", null));
  assert.deepEqual(routeMessage("헤지 2로 올려"), raise("hedge", 2));
  assert.deepEqual(routeMessage("구간 단계 3으로 올려"), raise("lp", 3));
  assert.deepEqual(routeMessage("단계 내려"), lower(null, null));
  assert.deepEqual(routeMessage("티어를 0으로 내려"), lower(null, 0));
});

test("a wish about the goal is read only in the careful direction; a remark, question or negation stays a question", () => {
  const goal = (careful: boolean, end: "base" | "usd" | null, named: "SOL" | "JUP" | null = null) => ({
    kind: "goal",
    careful,
    end,
    named,
  });
  assert.deepEqual(routeMessage("Be careful this week"), goal(true, null));
  assert.deepEqual(routeMessage("play it safe for a while."), goal(true, null));
  assert.deepEqual(routeMessage("이번 주는 조심해 줘"), goal(true, null));
  assert.deepEqual(routeMessage("Stack SOL"), goal(false, "base", "SOL"));
  assert.deepEqual(routeMessage("keep my jup"), goal(false, "base", "JUP"));
  assert.deepEqual(routeMessage("JUP 모으기"), goal(false, "base", "JUP"));
  assert.deepEqual(routeMessage("솔 모아 줘"), goal(false, "base", "SOL"));
  assert.deepEqual(routeMessage("I'd rather keep dollars"), goal(false, "usd"));
  assert.deepEqual(routeMessage("Be careful and keep USDC"), goal(true, "usd"));
  assert.deepEqual(routeMessage("USDC로 남겨 줘"), goal(false, "usd"));
  assert.deepEqual(routeMessage("be careful, stack SOL and keep USDC"), goal(true, null));
  for (const text of [
    "The market looks calm today.",
    "I hold SOL.",
    "Nice, more JUP for me",
    "You were careful last time",
    "JUP 많이 모았네",
    "Be less careful",
    "덜 조심해",
    "Be more aggressive, less calm",
    "Don't be so careful",
    "be bolder",
    "Can you stack SOL?",
    'She said "be careful"',
  ]) {
    assert.deepEqual(routeMessage(text), { kind: "question" }, text);
  }
});

test("a goal proposal tightens one step, never loosens, and reads the end token only for the vault's own base", () => {
  const route = (careful: boolean, end: "base" | "usd" | null, named: "SOL" | "JUP" | null = null) =>
    ({ kind: "goal", careful, end, named }) as const;
  const g = (
    maxBehindHold: -0.01 | -0.03 | -0.05,
    move: "normal" | "calm",
    end: "any" | "base" | "usd",
  ): GoalChoice => ({
    maxBehindHold,
    move,
    end,
  });

  // No saved goal reads as the agent's default (−3%, normal, any).
  assert.deepEqual(proposeGoal(null, route(true, null), "SOL"), { proposal: g(-0.01, "calm", "any"), previous: null });
  assert.deepEqual(proposeGoal(g(-0.05, "normal", "usd"), route(true, null), "SOL"), {
    proposal: g(-0.03, "calm", "usd"),
    previous: g(-0.05, "normal", "usd"),
  });
  // The tightest stays tightest; with nothing else to change there is no proposal.
  assert.ok("none" in proposeGoal(g(-0.01, "calm", "any"), route(true, null), "SOL"));
  // An end token alone changes only the end token.
  assert.deepEqual(proposeGoal(g(-0.05, "normal", "any"), route(false, "base", "JUP"), "JUP"), {
    proposal: g(-0.05, "normal", "base"),
    previous: g(-0.05, "normal", "any"),
  });
  assert.deepEqual(proposeGoal(null, route(false, "usd"), "JUP"), {
    proposal: g(-0.03, "normal", "usd"),
    previous: null,
  });
  // "Stack SOL" on a JUP vault names a token its pool does not hold.
  const foreign = proposeGoal(null, route(false, "base", "SOL"), "JUP");
  assert.deepEqual(foreign, { none: "SOL is not in this vault's pool, so nothing changed." });
  // Careful still applies; the foreign end token is left as it is.
  assert.deepEqual(proposeGoal(g(-0.03, "normal", "usd"), route(true, "base", "SOL"), "JUP"), {
    proposal: g(-0.01, "calm", "usd"),
    previous: g(-0.03, "normal", "usd"),
    note: "SOL is not in this vault's pool, so the end token stays as it is.",
  });
  assert.ok("none" in proposeGoal(g(-0.03, "normal", "base"), route(false, "base", "SOL"), "SOL"));
});

test("goalLoosens: a wider limit or a busier pace loosens; the end token never does", () => {
  assert.equal(goalLoosens(DEFAULT_GOAL, { ...DEFAULT_GOAL, maxBehindHold: -0.05 }), true);
  assert.equal(goalLoosens({ ...DEFAULT_GOAL, move: "calm" }, DEFAULT_GOAL), true);
  assert.equal(goalLoosens(DEFAULT_GOAL, { ...DEFAULT_GOAL, end: "usd" }), false);
  assert.equal(goalLoosens(DEFAULT_GOAL, { ...DEFAULT_GOAL, maxBehindHold: -0.01, move: "calm" }), false);
});
