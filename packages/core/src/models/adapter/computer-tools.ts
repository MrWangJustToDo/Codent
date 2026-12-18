import { ANTHROPIC_MODELS } from "@tanstack/ai-anthropic";
import { z } from "zod";

import { COMPUTER_USE_TOOL_MARKER } from "../types.js";

import type { ModelInfo, ModelStyle } from "../types.js";
import type { AnyTool } from "@tanstack/ai";
import type { AnthropicChatModelToolCapabilitiesByName } from "@tanstack/ai-anthropic";

/** Provider error prose word (not a built-in tool-identity comparison). */
const COMPUTER_TOOL_TYPE_WORD = "computer";

type NativeAnthropicModel = {
  [Model in keyof AnthropicChatModelToolCapabilitiesByName]: Extract<
    AnthropicChatModelToolCapabilitiesByName[Model][number],
    "computer_use" | "computer_use_20251124" | "computer_toolset"
  > extends never
    ? never
    : Model;
}[keyof AnthropicChatModelToolCapabilitiesByName];

// Every model exported by the installed adapter currently supports native computer use. The
// assignment fails on an SDK update that adds a model without that capability; the adapter's own
// resolveComputerUseTool still performs the runtime per-model mapping (ANTHROPIC_MODEL_TOOLS).
const nativeAnthropicModels: readonly NativeAnthropicModel[] = ANTHROPIC_MODELS;
const nativeAnthropicModelIds = new Set<string>(nativeAnthropicModels);

/**
 * Whether a provider rejected a hosted tool type on this request. OpenAI-compatible Responses
 * endpoints that only support function tools answer the native `computer` tool with
 * `400 unsupported_tool_type` (or prose naming "tool type" + "computer"), so the caller can retry
 * with the portable function schema instead of failing the turn.
 */
function matchesUnsupportedToolTypeMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  if (normalized.includes("unsupported_tool_type")) return true;
  if (!normalized.includes(COMPUTER_TOOL_TYPE_WORD)) return false;
  // Argument/validation errors also mention "computer" and "tool"; they must not permanently flip
  // the wire format for the model. Only a rejected tool TYPE is the deterministic fallback signal.
  if (/(argument|parameter|schema|tool[ _-]?call)/.test(normalized)) return false;
  if (
    normalized.includes("unsupported tool") ||
    normalized.includes("unsupported_tool") ||
    normalized.includes("not supported tool")
  ) {
    return true;
  }
  const namesToolType = /(?:tool[ _-]?type|hosted tool|computer tool)/.test(normalized);
  if (!namesToolType) return false;
  return (
    normalized.includes("unsupported") ||
    normalized.includes("not support") ||
    normalized.includes("invalid") ||
    normalized.includes("unknown")
  );
}

function hasUnsupportedToolTypeSignal(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (!value || typeof value !== "object" || depth > 4 || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => hasUnsupportedToolTypeSignal(item, depth + 1, seen));
  }
  const record = value as Record<string, unknown>;
  if (record.code === "unsupported_tool_type") return true;
  if (typeof record.message === "string" && matchesUnsupportedToolTypeMessage(record.message)) return true;
  for (const key of ["error", "rawEvent", "cause", "response", "body", "details", "metadata", "data"]) {
    if (key in record && hasUnsupportedToolTypeSignal(record[key], depth + 1, seen)) return true;
  }
  return false;
}

export function isUnsupportedNativeToolTypeError(error: unknown): boolean {
  return hasUnsupportedToolTypeSignal(error);
}

/** Whether the live tool record carries the portable computer-use marker. */
export function hasPortableComputerUseTool(tools: Iterable<unknown>): boolean {
  for (const tool of tools) {
    if (
      tool &&
      typeof tool === "object" &&
      (tool as { metadata?: Record<string, unknown> }).metadata?.["__kind"] === COMPUTER_USE_TOOL_MARKER
    ) {
      return true;
    }
  }
  return false;
}

function isOfficialOpenAIResponsesEndpoint(baseURL: string | undefined): boolean {
  // No explicit URL means the adapter default, which is `https://api.openai.com/v1` for responses.
  if (!baseURL?.trim()) return true;
  try {
    const host = new URL(baseURL).hostname.toLowerCase();
    return (
      host === "api.openai.com" || host.endsWith(".openai.azure.com") || host.endsWith(".cognitiveservices.azure.com")
    );
  } catch {
    return false;
  }
}

/**
 * GA OpenAI computer-use models, per the official migration (`gpt-5.4` / `gpt-5.4-mini` and later
 * GPT-5.5/6 families). Legacy `computer-use-preview` is deliberately excluded: it needs the old
 * `computer_use_preview` payload, not the GA `{ type: "computer" }` this adapter sends; `nano`
 * variants also do not advertise computer use.
 */
export function isKnownOpenAIGaComputerUseModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  if (!normalized) return false;
  const base = normalized.includes("/") ? normalized.slice(normalized.lastIndexOf("/") + 1) : normalized;
  if (base.startsWith("computer-use-preview")) return false;
  if (/(?:^|[-.])nano(?:$|[-.])/.test(base)) return false;
  const match = /^gpt-(\d+)(?:\.(\d+))?/.exec(base);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = match[2] === undefined ? 0 : Number(match[2]);
  return major > 5 || (major === 5 && minor >= 4);
}

/**
 * Whether an OpenAI Responses model should receive the native hosted `computer` tool.
 *
 * Safe default: only when explicitly known (`modelInfo.supportsComputerUse`) or for the official
 * OpenAI/Azure Responses endpoint with a known GA computer-use model; every other model/proxy gets
 * the portable function schema. The runtime still keeps the `unsupported_tool_type` fallback as a
 * second safety net.
 */
export function supportsNativeResponsesComputerUse(input: {
  style: ModelStyle | undefined;
  model: string;
  baseURL?: string;
  modelInfo?: Pick<ModelInfo, "supportsComputerUse"> | null;
}): boolean {
  if (input.style !== "responses") return false;
  if (input.modelInfo?.supportsComputerUse !== undefined) return input.modelInfo.supportsComputerUse;
  return isOfficialOpenAIResponsesEndpoint(input.baseURL) && isKnownOpenAIGaComputerUseModel(input.model);
}

export function prepareComputerTools(
  tools: AnyTool[],
  style: ModelStyle | undefined,
  model: string,
  options: { nativeResponses?: boolean } = {}
): AnyTool[] {
  // Responses only gets the hosted `computer` tool when the caller explicitly knows the model/endpoint
  // accepts it (`nativeResponses === true`). The safe default is the portable function schema; a
  // rejection can still flip the caller via the recovery fallback.
  const native =
    (style === "responses" && options.nativeResponses === true) ||
    (style === "anthropic" && nativeAnthropicModelIds.has(model));
  return tools.map((tool) => {
    // Only the computer-use tool carries the portable marker; a shadowing user tool does not.
    if (tool.metadata?.["__kind"] !== COMPUTER_USE_TOOL_MARKER) return tool;
    if (native) return { ...tool, inputSchema: z.looseObject({}) };
    const { __kind: _kind, ...metadata } = tool.metadata;
    return { ...tool, metadata };
  });
}
