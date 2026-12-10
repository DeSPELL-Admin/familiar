/**
 * The language model behind each agent. It only interprets and chooses: every request carries the facts the tools
 * produced, and the answer is a small JSON object checked against a schema and against the facts. The council turns
 * a failed or invalid answer into its fixed rules for that agent (Nyx opposes, Kit holds), never into an action.
 *
 * Keys never reach the model: the Anthropic client reads ANTHROPIC_API_KEY from the environment.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { AgentName } from "./types.ts";

export interface ModelRequest {
  agent: AgentName;
  model: string;
  system: string;
  prompt: string;
  /** JSON schema of the answer (structured output). */
  schema: Record<string, unknown>;
  /** A bound on this call alone, ms: no retry after it (the vault page's chat answers inside the web's wait). */
  timeoutMs?: number;
  /** Instead of the client's max_tokens. */
  maxTokens?: number;
  /** Instead of the agent's effort (Kit medium, the others low). */
  effort?: "low" | "medium";
}

export interface AgentModel {
  /** Returns the parsed JSON answer. Throws when the model fails or refuses. */
  complete(request: ModelRequest): Promise<unknown>;
  /**
   * What a turn records as its model when `requested` is asked for: the model that actually answered. A model that
   * calls no API says so ("scripted"), so a record never names a Claude model that was not used.
   */
  answeredBy(requested: string): string;
}

/** The model name a scripted turn records: no API call was made. */
export const SCRIPTED_MODEL = "scripted";

/** A small, fast model reads and checks; the decision goes to the larger one. */
export const DEFAULT_MODELS: Record<AgentName, string> = {
  lumen: "claude-haiku-5-5",
  nyx: "claude-haiku-5-5",
  kit: "claude-opus-5-5",
};

/** Answers from a script instead of the API: tests, and running without a key. */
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

  answeredBy(): string {
    return SCRIPTED_MODEL;
  }
}

/** The part of the Anthropic client this file uses, so tests can pass a fake. */
export interface MessagesClient {
  beta: { messages: { create: Anthropic["beta"]["messages"]["create"] } };
}

export interface ClaudeModelOptions {
  client?: MessagesClient;
  maxTokens?: number;
}

/**
 * Claude through the Messages API with a JSON-schema output format. Opus 5.5 gets the server-side refusal fallback;
 * Haiku 5.5 has none, and a refusal there throws like any other failure.
 */
export class ClaudeModel implements AgentModel {
  readonly #client: MessagesClient;
  readonly #maxTokens: number;

  constructor(options: ClaudeModelOptions = {}) {
    this.#client = options.client ?? new Anthropic();
    this.#maxTokens = options.maxTokens ?? 16000;
  }

  answeredBy(requested: string): string {
    return requested;
  }

  async complete(request: ModelRequest): Promise<unknown> {
    const opus = request.model.startsWith("claude-opus");
    const response = await this.#client.beta.messages.create(
      {
        model: request.model,
        max_tokens: request.maxTokens ?? this.#maxTokens,
        system: request.system,
        messages: [{ role: "user", content: request.prompt }],
        output_config: {
          effort: request.effort ?? (request.agent === "kit" ? "medium" : "low"),
          format: { type: "json_schema", schema: request.schema },
        },
        ...(opus ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      },
      request.timeoutMs ? { timeout: request.timeoutMs, maxRetries: 0 } : undefined,
    );
    if (response.stop_reason === "refusal") throw new Error(`${request.model} refused the request`);
    if (response.stop_reason === "max_tokens") throw new Error(`${request.model} ran out of tokens`);
    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    return JSON.parse(text);
  }
}
