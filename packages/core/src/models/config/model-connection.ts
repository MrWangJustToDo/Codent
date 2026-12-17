/**
 * Model configuration — explicit connection + optional models.dev metadata.
 *
 * Hosts MUST pass model / style / baseURL / apiKey (and optional modelInfo).
 * Core does not read environment-variable bags for LLM credentials.
 */

import { lookupModelFromModelsDev } from "../../provider/models-dev/lookup.js";

import type { ModelInfo, ModelStyle } from "../types.js";

export type { ModelStyle } from "../types.js";

// ============================================================================
// Types & defaults
// ============================================================================

export const DEFAULT_BASE_URLS: Record<ModelStyle, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  // The Responses API is versioned exactly like Chat Completions: the SDK appends `/responses` to
  // the base, so the base keeps the `/v1`.
  responses: "https://api.openai.com/v1",
};

/** Default OpenAI-compatible URL for local endpoints (e.g. Ollama). */
export const DEFAULT_LOCAL_OPENAI_BASE_URL = "http://localhost:11434/v1";

export interface ModelConnection {
  style: ModelStyle;
  model: string;
  baseURL: string;
  apiKey: string;
  /**
   * Explicit native hosted computer-tool capability from `MODEL_SUPPORTS_COMPUTER_USE`, when set.
   * Omitted when the env does not declare one so callers keep auto inference.
   */
  supportsComputerUse?: boolean;
}

export interface ResolveModelConfigInput {
  model?: string;
  style?: ModelStyle;
  baseURL?: string;
  apiKey?: string;
  modelInfo?: ModelInfo;
  /** Explicit native hosted computer-tool capability (overrides model metadata). */
  supportsComputerUse?: boolean;
}

export interface ResolvedModelConfig {
  connection: ModelConnection;
  modelInfo?: ModelInfo;
}

// ============================================================================
// Parsing
// ============================================================================

/**
 * Parse a style string from a flag / `MODEL_STYLE`.
 *
 * Aliases exist because the API is called the "Responses API" while a config author is more likely
 * to write `openai-responses` (or `response`) than the bare noun. All of them resolve to one value
 * so the adapter selection, the token-cap spelling and the models.json schema cannot disagree.
 */
export function parseModelStyle(raw: string | undefined, fallback: ModelStyle = "openai"): ModelStyle {
  const value = raw?.trim().toLowerCase();
  if (value === "anthropic") return "anthropic";
  if (value === "openai") return "openai";
  if (value === "responses" || value === "response" || value === "openai-responses") return "responses";
  return fallback;
}

export function trimBaseURL(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * Resolve connection settings from explicit fields (no env bag, no network).
 */
export function resolveModelConnection(input: ResolveModelConfigInput = {}): ModelConnection {
  const style = input.style ?? "openai";
  const model = input.model?.trim() ?? "";
  const baseURL = trimBaseURL(input.baseURL?.trim() || input.modelInfo?.baseURL?.trim() || DEFAULT_BASE_URLS[style]);
  const apiKey = input.apiKey ?? "";

  return { style, model, baseURL, apiKey };
}

/** Explicit overrides for {@link resolveModelConnectionFromEnv} (flags win over the record). */
export interface ModelEnvOverrides {
  model?: string;
  style?: ModelStyle;
  baseURL?: string;
  apiKey?: string;
}

/**
 * Resolve the model connection from an EXPLICIT environment record.
 *
 * The one env→connection mapping. The CLI (flags override), the ACP bootstrap (`.env` fallback) and
 * the agent server all used to carry their own copy — they had already drifted on `||` vs `??` and
 * the ACP copy parsed the style case-sensitively, so `MODEL_STYLE=Anthropic` meant `anthropic` in
 * the TUI and the default `openai` over ACP.
 *
 * The caller supplies the record: core does not read the process environment here, so a runtime's
 * own env (remote workspace, embedder) can be passed instead of the ambient one.
 */
function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  const value = raw.trim().toLowerCase();
  if (value === "true" || value === "1" || value === "yes" || value === "on") return true;
  if (value === "false" || value === "0" || value === "no" || value === "off") return false;
  return undefined;
}

export function resolveModelConnectionFromEnv(
  env: Record<string, string | undefined>,
  overrides: ModelEnvOverrides = {}
): ModelConnection {
  const connection = resolveModelConnection({
    model: overrides.model?.trim() || env.MODEL || env.model || "",
    style: overrides.style ?? parseModelStyle(env.MODEL_STYLE ?? env.STYLE, "openai"),
    baseURL: overrides.baseURL?.trim() || env.BASE_URL || env.MODEL_BASE_URL || undefined,
    apiKey: overrides.apiKey || env.API_KEY || "",
  });
  const supportsComputerUse = parseEnvBoolean(env.MODEL_SUPPORTS_COMPUTER_USE);
  return supportsComputerUse !== undefined ? { ...connection, supportsComputerUse } : connection;
}

/**
 * Overlay an explicit native computer-tool capability onto model metadata.
 *
 * `undefined` leaves the metadata untouched. When metadata is absent but the flag is explicit,
 * synthesize the minimal ModelInfo needed for the runtime to honor the flag (the other fields stay
 * absent/undefined, preserving the "unknown" semantics for capabilities/context window).
 */
export function withSupportsComputerUse(
  modelInfo: ModelInfo | undefined,
  input: { model: string; style?: ModelStyle; supportsComputerUse?: boolean }
): ModelInfo | undefined {
  if (input.supportsComputerUse === undefined) return modelInfo;
  if (modelInfo) return { ...modelInfo, supportsComputerUse: input.supportsComputerUse };
  return {
    id: input.model,
    name: input.model,
    style: input.style ?? "openai",
    apiModel: input.model,
    supportsComputerUse: input.supportsComputerUse,
  };
}

function mergeModelInfo(base: ModelInfo | undefined, override: ModelInfo | undefined): ModelInfo | undefined {
  if (!base && !override) return undefined;
  if (!base) return override;
  if (!override) return base;
  return {
    ...base,
    ...override,
    // `undefined` on the override means "this side has no capability data", so the base wins.
    // It does NOT mean "no capabilities": an explicit `[]` is a real declaration (resolved, none
    // apply) and must be kept, or a caller deliberately describing a text-only model would be
    // silently upgraded to whatever models.dev says about the same id. The old `length > 0` test
    // could not tell those two apart.
    capabilities: override.capabilities !== undefined ? override.capabilities : base.capabilities,
    pricing: override.pricing ?? base.pricing,
    reasoningConfig: override.reasoningConfig ?? base.reasoningConfig,
    supportsComputerUse: override.supportsComputerUse ?? base.supportsComputerUse,
    baseURL: override.baseURL ?? base.baseURL,
  };
}

/**
 * Resolve connection + model metadata (models.dev lookup + caller modelInfo).
 */
export async function resolveModelConfig(input: ResolveModelConfigInput = {}): Promise<ResolvedModelConfig> {
  const connection = resolveModelConnection(input);

  let lookedUp: ModelInfo | undefined;
  if (connection.model) {
    try {
      lookedUp = await lookupModelFromModelsDev(connection.model);
    } catch {
      lookedUp = undefined;
    }
  }

  const mergedInfo = mergeModelInfo(lookedUp, input.modelInfo);
  // A host/config entry can explicitly enable or disable the native hosted computer tool even
  // when models.dev has no such field. Apply it after the metadata merge (highest precedence).
  const modelInfo = withSupportsComputerUse(mergedInfo, {
    model: connection.model,
    style: connection.style,
    supportsComputerUse: input.supportsComputerUse,
  });

  // `resolveModelConnection` already applied the documented precedence
  // (`input.baseURL || modelInfo.baseURL || default`). Re-deriving it here with
  // `modelInfo.baseURL ?? …` silently overruled an explicit `--base-url` / provider override
  // whenever metadata carried a URL, which is why the remote path had to re-force it afterwards.
  return { connection, modelInfo };
}
