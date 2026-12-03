/**
 * The language model behind each agent. The council only asks it to interpret and choose: every request carries the
 * facts the tools produced, and the answer is a small JSON object checked against a schema and against the facts.
 * Keys never reach the model; the Anthropic client reads its key from the environment.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { AgentName, Fact } from "@familiar/shared";

export type ModelTask = "analysis" | "risk" | "decision" | "answer";

export interface ModelRequest {
  agent: AgentName;
  task: ModelTask;
  model: string;
  system: string;
  prompt: string;
  /** JSON schema of the answer (structured output). */
  schema: Record<string, unknown>;
  /** Facts the agent may cite as `{ID}`. Also listed in the prompt. */
  facts: readonly Fact[];
  /** Answer choices for a decision (Kit). */
  options?: readonly string[];
}

export interface AgentModel {
  /** Returns the parsed JSON answer. Throws when the model fails or refuses. */
  complete(request: ModelRequest): Promise<unknown>;
}

/** A small model for analysis and risk, the large one only for the decision. */
export const DEFAULT_MODELS: Record<AgentName, string> = {
  lumen: "claude-haiku-5-5",
  nyx: "claude-haiku-5-5",
  kit: "claude-opus-5-5",
};

/** Answers from a script instead of an API. Used by tests and the demo, and until API credits are in place. */
export class ScriptedModel implements AgentModel {
  readonly calls: ModelRequest[] = [];
  readonly #script: (request: ModelRequest) => unknown;

  constructor(script: (request: ModelRequest) => unknown) {
    this.#script = script;
  }

  async complete(request: ModelRequest): Promise<unknown> {
    this.calls.push(request);
    return this.#script(request);
  }
}

export interface ClaudeModelOptions {
  /** Defaults to a client that reads ANTHROPIC_API_KEY from the environment. */
  client?: Anthropic;
  maxTokens?: number;
}

/** Claude through the Messages API with a JSON-schema output format. */
export class ClaudeModel implements AgentModel {
  readonly #client: Anthropic;
  readonly #maxTokens: number;

  constructor(options: ClaudeModelOptions = {}) {
    this.#client = options.client ?? new Anthropic();
    this.#maxTokens = options.maxTokens ?? 8192;
  }

  async complete(request: ModelRequest): Promise<unknown> {
    const response = await this.#client.messages.create({
      model: request.model,
      max_tokens: this.#maxTokens,
      system: request.system,
      messages: [{ role: "user", content: request.prompt }],
      output_config: { format: { type: "json_schema", schema: request.schema } },
    });
    if (response.stop_reason === "refusal") throw new Error(`${request.model} refused the request`);
    if (response.stop_reason === "max_tokens") throw new Error(`${request.model} ran out of tokens`);
    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    return JSON.parse(text);
  }
}
