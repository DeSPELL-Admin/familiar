import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClaudeModel, type MessagesClient } from "./model.ts";

function fakeClient(response: { stop_reason: string; content: { type: string; text?: string }[] }) {
  const calls: Record<string, unknown>[] = [];
  const client = {
    beta: {
      messages: {
        create: async (body: Record<string, unknown>) => {
          calls.push(body);
          return response;
        },
      },
    },
  } as unknown as MessagesClient;
  return { client, calls };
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

  it("throws on a refusal", async () => {
    const { client } = fakeClient({ stop_reason: "refusal", content: [] });
    await assert.rejects(new ClaudeModel({ client }).complete(request("kit", "claude-opus-5-5")), /refused/);
  });
});
