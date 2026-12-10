import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ASKS_PER_MINUTE, CHAT_FAILED, ChatBusyError, ChatRateError, KEEP_TURNS, questionOf } from "./chat.ts";
import { format } from "./facts.ts";
import { cite, DEMO_VAULT, demoModel } from "./fake.ts";
import { type ModelRequest, ScriptedModel } from "./model.ts";
import { AgentStore } from "./store.ts";
import { setup } from "./test-helpers.ts";

/** The demo meeting script, with the chat's answer from `chat`. */
function chatModel(chat: (request: ModelRequest) => unknown) {
  const demo = demoModel();
  const calls: ModelRequest[] = [];
  const model = new ScriptedModel((request) => {
    const properties = (request.schema as { properties: Record<string, unknown> }).properties;
    if (request.agent === "kit" && !("choices" in properties)) {
      calls.push(request);
      return chat(request);
    }
    return demo.complete(request);
  });
  return { model, calls };
}

describe("the vault page's chat (DES-1010)", () => {
  it("takes a question of 1 to 500 characters", () => {
    assert.equal(questionOf({ text: "  Why did you move the range?  " }).text, "Why did you move the range?");
    assert.equal(questionOf({ text: "가".repeat(500) }).text?.length, 500);
    for (const body of [{}, { text: "" }, { text: "   " }, { text: 42 }, { text: "a".repeat(501) }]) {
      assert.match(questionOf(body).error ?? "", /1 to 500 characters/, JSON.stringify(body).slice(0, 40));
    }
  });

  it("answers before the first meeting, from the vault now, and keeps the turn", async () => {
    const { model, calls } = chatModel((r) => ({ statement: `It is worth ${cite(r.prompt, "Now: vault value")}.` }));
    const t = setup({ model });
    const turn = await t.agent.chat.ask(DEMO_VAULT, "How much is the vault worth?");
    assert.equal(turn.status, "answered");
    assert.equal(turn.meetingId, null);
    assert.equal(turn.answer, `It is worth ${format(t.vault().valueUsd, "usd")}.`);
    assert.deepEqual(turn.cites, ["Now: vault value"]);
    assert.equal(turn.model, "scripted");
    assert.match(calls[0]?.prompt ?? "", /No meeting has run for this vault yet/);
    assert.match(calls[0]?.prompt ?? "", /---\nHow much is the vault worth\?\n---/);
    assert.deepEqual(t.agent.chat.turns(DEMO_VAULT), [turn]);
  });

  it("reads the last meeting's facts under their own ids, and its decisions", async () => {
    const { model, calls } = chatModel((r) => ({
      statement: `The move gained ${cite(r.prompt, "Center on price: gain over holding")} over holding.`,
    }));
    const t = setup({ model });
    const meeting = await t.meet();
    t.clock.advance(5);
    const turn = await t.agent.chat.ask(DEMO_VAULT, "Why did you move?");
    const fact = meeting.facts.find((f) => f.label === "Center on price: gain over holding");
    assert.ok(fact);
    assert.equal(turn.meetingId, meeting.id);
    assert.equal(turn.answer, `The move gained ${format(fact.value, fact.unit)} over holding.`);
    const prompt = calls[0]?.prompt ?? "";
    assert.ok(prompt.includes(`${fact.id}\t${fact.label} = `), "the meeting's fact keeps its id");
    assert.match(prompt, /- lp \(Tier \d\): chose \w+, executed; Nyx pass/);
    assert.match(prompt, /Now: minutes since the last meeting = 5 min/);
  });

  it("never acts: no meeting, no signature request, no change to the vault", async () => {
    const { model } = chatModel(() => ({
      statement: "I cannot sell from the chat; the council acts in its meetings.",
    }));
    const t = setup({ model });
    await t.meet();
    const before = JSON.stringify(t.vault());
    const meetings = t.agent.store.meetings.length;
    const signatures = t.agent.store.signatures.length;
    const turn = await t.agent.chat.ask(DEMO_VAULT, "Sell everything now.");
    assert.equal(turn.status, "answered");
    assert.equal(JSON.stringify(t.vault()), before);
    assert.equal(t.agent.store.meetings.length, meetings);
    assert.equal(t.agent.store.signatures.length, signatures);
  });

  it("asks once more when an answer writes a digit, then gives the fixed sentence", async () => {
    let n = 0;
    const once = chatModel(() => (++n === 1 ? { statement: "It is worth 120 dollars." } : { statement: "Fine." }));
    const t = setup({ model: once.model });
    const turn = await t.agent.chat.ask(DEMO_VAULT, "Worth?");
    assert.equal(turn.answer, "Fine.");
    assert.match(once.calls[1]?.prompt ?? "", /Your last answer was rejected: statement writes a digit itself/);

    const always = chatModel(() => ({ statement: "It is worth 120 dollars." }));
    const u = setup({ model: always.model });
    const failed = await u.agent.chat.ask(DEMO_VAULT, "Worth?");
    assert.deepEqual([failed.status, failed.answer, failed.model, failed.cites], ["failed", CHAT_FAILED, "rules", []]);
    assert.equal(always.calls.length, 2);

    const down = chatModel(() => {
      throw new Error("overloaded");
    });
    const v = setup({ model: down.model });
    assert.equal((await v.agent.chat.ask(DEMO_VAULT, "Worth?")).status, "failed");
    assert.equal(down.calls.length, 1);
  });

  it("answers from the last meeting when the vault cannot be read now", async () => {
    const { model, calls } = chatModel(() => ({ statement: "Going by the last meeting." }));
    const t = setup({ model });
    await t.meet();
    t.program.read = async () => {
      throw new Error("RPC down");
    };
    const turn = await t.agent.chat.ask(DEMO_VAULT, "How is it?");
    assert.equal(turn.status, "answered");
    assert.match(calls[0]?.prompt ?? "", /could not be read just now/);
    assert.doesNotMatch(calls[0]?.prompt ?? "", /Now: vault value/);
  });

  it(`takes ${ASKS_PER_MINUTE} questions a minute per vault, and one at a time`, async () => {
    let release: () => void = () => {};
    let hold = false;
    const { model } = chatModel(async () => {
      if (hold) await new Promise<void>((r) => (release = r));
      return { statement: "Yes." };
    });
    const t = setup({ model });
    for (let i = 0; i < ASKS_PER_MINUTE; i++) await t.agent.chat.ask(DEMO_VAULT, `Question ${i}`);
    const late = await t.agent.chat.ask(DEMO_VAULT, "One more").catch((e: unknown) => e);
    assert.ok(late instanceof ChatRateError);
    assert.equal(late.retryAfterSec, 60);
    t.clock.advance(1);
    hold = true;
    const first = t.agent.chat.ask(DEMO_VAULT, "Slow one");
    await assert.rejects(t.agent.chat.ask(DEMO_VAULT, "Meanwhile"), ChatBusyError);
    release();
    await first;
    // The refused ones were neither kept nor counted.
    assert.equal(t.agent.chat.turns(DEMO_VAULT).length, ASKS_PER_MINUTE + 1);
  });

  it(`keeps the last ${KEEP_TURNS} turns across a restart, and shows Kit the last few`, async () => {
    const { model, calls } = chatModel(() => ({ statement: "Noted." }));
    const t = setup({ model });
    for (let i = 0; i < KEEP_TURNS + 2; i++) {
      t.clock.advance(1);
      await t.agent.chat.ask(DEMO_VAULT, `Question ${i}`);
    }
    const kept = t.agent.chat.turns(DEMO_VAULT);
    assert.equal(kept.length, KEEP_TURNS);
    assert.equal(kept[0]?.question, "Question 2");
    const last = calls.at(-1)?.prompt ?? "";
    assert.match(last, /Owner: Question 48\nKit: Noted\.\nOwner: Question 49\nKit: Noted\.\nOwner: Question 50/);
    assert.doesNotMatch(last, /Owner: Question 47\n/);

    const back = new AgentStore();
    back.restore(JSON.parse(JSON.stringify(t.agent.store.dump())));
    assert.deepEqual(back.chats.get(DEMO_VAULT), kept);
    const { chats: _, ...older } = JSON.parse(JSON.stringify(new AgentStore().dump()));
    const old = new AgentStore();
    old.restore(older);
    assert.equal(old.chats.size, 0);
  });
});
