import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { demoModel } from "./fake.ts";
import { type AgentModel, ClaudeModel, DEFAULT_MODELS, type MessagesClient, SCRIPTED_MODEL } from "./model.ts";
import { setup } from "./test-helpers.ts";

function fakeClient(response: { stop_reason: string; content: { type: string; text?: string }[] }) {
  const calls: Record<string, unknown>[] = [];
  const callOptions: (Record<string, unknown> | undefined)[] = [];
  const client = {
    beta: {
      messages: {
        create: async (body: Record<string, unknown>, options?: Record<string, unknown>) => {
          calls.push(body);
          callOptions.push(options);
          return response;
        },
      },
    },
  } as unknown as MessagesClient;
  return { client, calls, callOptions };
}

const request = (agent: "kit" | "nyx", model: string) => ({
  agent,
  model,
  system: "s",
  prompt: "p",
  schema: { type: "object" },
});

describe("Claude model", () => {
  it("asks for JSON-schema output, with the refusal fallback on Opus only", async () => {
    const { client, calls } = fakeClient({ stop_reason: "end_turn", content: [{ type: "text", text: '{"a":1}' }] });
    const model = new ClaudeModel({ client });
    assert.deepEqual(await model.complete(request("kit", "claude-opus-5-5")), { a: 1 });
    await model.complete(request("nyx", "claude-haiku-5-5"));
    const [opus, haiku] = calls;
    assert.deepEqual(opus?.output_config, {
      effort: "medium",
      format: { type: "json_schema", schema: { type: "object" } },
    });
    assert.equal(opus?.fallbacks, "default");
    assert.deepEqual(opus?.betas, ["server-side-fallback-2026-07-01"]);
    assert.equal(haiku?.fallbacks, undefined);
    assert.equal((haiku?.output_config as { effort: string } | undefined)?.effort, "low");
  });

  it("bounds a call that asks for it, with no retry, and takes its own max_tokens and effort (the chat)", async () => {
    const { client, calls, callOptions } = fakeClient({
      stop_reason: "end_turn",
      content: [{ type: "text", text: '{"statement":"x"}' }],
    });
    const model = new ClaudeModel({ client });
    await model.complete({ ...request("kit", "claude-opus-5-5"), timeoutMs: 30_000, maxTokens: 2_000, effort: "low" });
    await model.complete(request("kit", "claude-opus-5-5"));
    assert.deepEqual(callOptions, [{ timeout: 30_000, maxRetries: 0 }, undefined]);
    assert.deepEqual(
      calls.map((c) => [c.max_tokens, (c.output_config as { effort: string }).effort]),
      [
        [2_000, "low"],
        [16_000, "medium"],
      ],
    );
  });

  it("throws on a refusal", async () => {
    const { client } = fakeClient({ stop_reason: "refusal", content: [] });
    await assert.rejects(new ClaudeModel({ client }).complete(request("kit", "claude-opus-5-5")), /refused/);
  });
});

describe("the model a turn records", () => {
  it("is 'scripted' when no API is called, and the Claude id that answered otherwise", async () => {
    const scripted = setup();
    const m = await scripted.meet();
    const models = new Set(m.turns.map((t) => t.model));
    assert.ok(models.has(SCRIPTED_MODEL));
    assert.ok(![...models].some((name) => name.startsWith("claude-")), [...models].join(","));

    const { client } = fakeClient({ stop_reason: "end_turn", content: [{ type: "text", text: "{}" }] });
    const claude = new ClaudeModel({ client });
    assert.equal(claude.answeredBy("claude-haiku-5-5"), "claude-haiku-5-5");
  });

  it("a meeting on Claude records each agent's Claude model id", async () => {
    const script = demoModel();
    const asClaude: AgentModel = {
      complete: (r) => script.complete(r),
      answeredBy: (requested) => requested,
    };
    const t = setup({ model: asClaude });
    const m = await t.meet();
    const byAgent = Object.fromEntries(m.turns.filter((x) => x.model !== "rules").map((x) => [x.agent, x.model]));
    assert.deepEqual(byAgent, DEFAULT_MODELS);
  });
});
