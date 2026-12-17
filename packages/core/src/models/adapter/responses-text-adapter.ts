import {
  OpenAIBaseResponsesTextAdapter,
  convertComputerUseToolToAdapterFormat,
  resolveComputerUseTool,
} from "@tanstack/openai-base";
import OpenAI from "openai";

import { repairComputerHistory } from "./responses-computer-history.js";

import type { AnyTool, ModelMessage, ModelReasoning } from "@tanstack/ai";
import type { ResponseInput, Tool as ResponsesTool } from "openai/resources/responses/responses";

// ============================================================================
// Responses API adapter
// ============================================================================

export interface ResponsesTextAdapterConfig {
  apiKey: string;
  baseURL?: string;
  maxRetries?: number;
  dangerouslyAllowBrowser?: boolean;
  fetch?: typeof fetch;
}

/**
 * OpenAI **Responses API** adapter (`/responses`).
 *
 * The wire format differs from Chat Completions in ways this project cares about, and all of them
 * are handled by the base adapter rather than here:
 *
 * - messages become `input` items and system prompts become `instructions`, so core's frozen /
 *   dynamic system-prompt split still travels (as one joined `instructions` string);
 * - tool results are `function_call_output` items that carry **content parts**, so a screenshot or
 *   a PDF returned by a tool needs no `liftToolMediaForChatCompletions`-style rewrite — that hop
 *   exists only because Chat Completions JSON.stringifies multimodal tool content;
 * - `reasoning` is a first-class request field, so a thinking model streams REASONING_* events
 *   without the DeepSeek-style `reasoning_content` echo (`reasoning-chat-completions-adapter`);
 * - the output-token cap is `max_output_tokens` (see `maxTokensOption`), not `max_completion_tokens`.
 * The subclass declares native computer tools and supplies the provider's reasoning mapping,
 * including an explicit `off` mapping so TanStack does not clamp it to the minimum effort.
 * The base adapter handles native computer calls and screenshot result replay. */
export class ResponsesTextAdapter extends OpenAIBaseResponsesTextAdapter<
  string,
  Record<string, unknown>,
  // `image` / `audio` / `document` are declared because the base converts all of them
  // (`input_image` / `input_file`). A message part the adapter does not declare would be stripped
  // before it ever reached `convertContentPartToInput`.
  ReadonlyArray<"text" | "image" | "audio" | "document">
> {
  constructor(config: ResponsesTextAdapterConfig, model: string) {
    super(
      model,
      "responses",
      new OpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        maxRetries: config.maxRetries,
        dangerouslyAllowBrowser: config.dangerouslyAllowBrowser ?? true,
        fetch: config.fetch,
      }),
      { fetch: config.fetch }
    );
  }

  protected override convertMessagesToInput(
    messages: ModelMessage[],
    targetModel?: string,
    insertBefore?: ReadonlyMap<number, ResponseInput>
  ): ResponseInput {
    const projected = repairComputerHistory(messages, insertBefore);
    return super.convertMessagesToInput(projected.messages, targetModel, projected.insertBefore);
  }

  protected override convertTools(tools: Array<AnyTool>): Array<ResponsesTool> {
    return tools.flatMap((tool) => {
      const resolved = resolveComputerUseTool(tool);
      return resolved.metadata?.["__kind"] === "openai.computer_use"
        ? [convertComputerUseToolToAdapterFormat(resolved)]
        : super.convertTools([tool]);
    });
  }

  /**
   * Map core's thinking depth onto the Responses API's `reasoning.effort`.
   *
   * `off` leaves the provider default in effect: not all endpoints accept `effort: "none"`.
   * `xhigh` and `max` are capped at `high` for compatibility.
   */
  protected override modelReasoning(_model: string): ModelReasoning | undefined {
    return {
      levels: {
        // TanStack checks key presence before clamping, then skips undefined values.
        // Omitting this key would promote `off` to `minimal` and request a summary.
        off: undefined,
        minimal: "minimal",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "high",
        max: "high",
      },
      budget: false,
    };
  }
}

export function createResponses(
  model: string,
  apiKey: string,
  config?: Omit<ResponsesTextAdapterConfig, "apiKey">
): ResponsesTextAdapter {
  return new ResponsesTextAdapter({ apiKey, ...config }, model);
}
