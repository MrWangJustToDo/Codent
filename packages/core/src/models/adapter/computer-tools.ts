import { ANTHROPIC_MODELS } from "@tanstack/ai-anthropic";
import { z } from "zod";

import type { ModelStyle } from "../types.js";
import type { AnyTool } from "@tanstack/ai";
import type { AnthropicChatModelToolCapabilitiesByName } from "@tanstack/ai-anthropic";

type NativeAnthropicModel = {
  [Model in keyof AnthropicChatModelToolCapabilitiesByName]: Extract<
    AnthropicChatModelToolCapabilitiesByName[Model][number],
    "computer_use" | "computer_use_20251124" | "computer_toolset"
  > extends never
    ? never
    : Model;
}[keyof AnthropicChatModelToolCapabilitiesByName];

// Every model exported by the installed adapter currently supports native computer use.
// The assignment fails on an SDK update that adds a model without that capability.
const nativeAnthropicModels: readonly NativeAnthropicModel[] = ANTHROPIC_MODELS;
const nativeAnthropicModelIds = new Set<string>(nativeAnthropicModels);

export function prepareComputerTools(tools: AnyTool[], style: ModelStyle | undefined, model: string): AnyTool[] {
  const native = style === "responses" || (style === "anthropic" && nativeAnthropicModelIds.has(model));
  return tools.map((tool) => {
    // Only the computer-use tool carries the portable marker; a shadowing user tool does not.
    if (tool.metadata?.["__kind"] !== "computer_use") return tool;
    if (native) return { ...tool, inputSchema: z.looseObject({}) };
    const { __kind: _kind, ...metadata } = tool.metadata;
    return { ...tool, metadata };
  });
}
