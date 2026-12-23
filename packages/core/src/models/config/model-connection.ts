/**
 * Model configuration — explicit connection + optional models.dev metadata.
 *
 * Hosts MUST pass model / style / baseURL / apiKey (and optional modelInfo).
 * Core does not read environment-variable bags for LLM credentials.
 */

import { lookupModelFromModelsDev } from "../../provider/models-dev/lookup.js";

import type { ModelInfo, ModelPricing, ModelStyle } from "../types.js";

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
  modelInfo?: Pick<ModelInfo, "id"> & Partial<Omit<ModelInfo, "id" | "pricing">> & { pricing?: Partial<ModelPricing> };
  /** Partial config-file metadata merged after matching caller metadata and models.dev. */
  modelInfoOverride?: Partial<Omit<ModelInfo, "id" | "style" | "baseURL" | "pricing">> & {
    pricing?: Partial<ModelPricing>;
  };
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
  const connection = resolveModelConnection(readModelEnvFields(env, overrides));
  const supportsComputerUse = parseEnvBoolean(env.MODEL_SUPPORTS_COMPUTER_USE);
  return supportsComputerUse !== undefined ? { ...connection, supportsComputerUse } : connection;
}

/** Read only declared connection fields; defaults belong after the startup merge. */
export function readModelEnvFields(
  env: Record<string, string | undefined>,
  overrides: ModelEnvOverrides = {}
): ModelEnvOverrides {
  const rawStyle = env.MODEL_STYLE || env.STYLE;
  return {
    model: overrides.model?.trim() || env.MODEL?.trim() || env.model?.trim(),
    style: overrides.style ?? (rawStyle ? parseModelStyle(rawStyle) : undefined),
    baseURL: overrides.baseURL?.trim() || env.BASE_URL?.trim() || env.MODEL_BASE_URL?.trim(),
    apiKey: overrides.apiKey ?? env.API_KEY,
  };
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

/** Ignore undefined fields while preserving false, zero and empty arrays. */
function definedFields<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, field]) => field !== undefined)) as Partial<T>;
}

/** Resolve connection first, then enrich metadata without changing routing. */
export async function resolveModelConfig(input: ResolveModelConfigInput = {}): Promise<ResolvedModelConfig> {
  const callerInfo = input.modelInfo?.id === input.model?.trim() ? input.modelInfo : undefined;
  const connection = resolveModelConnection({ ...input, modelInfo: callerInfo });
  const { model, style } = connection;
  const catalog = model ? await lookupModelFromModelsDev(model, style).catch(() => undefined) : undefined;
  // Public metadata describes the chosen ID; a catalog alias must not change the request ID.
  const base = catalog && { ...catalog, id: model, style, apiModel: model };
  const override = input.modelInfoOverride;
  const pricing = { ...base?.pricing, ...definedFields(callerInfo?.pricing), ...definedFields(override?.pricing) };
  const reasoning = {
    ...base?.reasoningConfig,
    ...definedFields(callerInfo?.reasoningConfig),
    ...definedFields(override?.reasoningConfig),
  };
  const modelInfo: ModelInfo | undefined =
    model && (base || callerInfo || override)
      ? {
          ...base,
          ...definedFields(callerInfo),
          ...definedFields(override),
          id: model,
          style,
          name: override?.name ?? callerInfo?.name ?? base?.name ?? model,
          apiModel: override?.apiModel ?? callerInfo?.apiModel ?? model,
          baseURL: callerInfo?.baseURL ?? base?.baseURL,
          pricing:
            pricing.inputPerM === undefined || pricing.outputPerM === undefined
              ? undefined
              : { ...pricing, inputPerM: pricing.inputPerM, outputPerM: pricing.outputPerM },
          reasoningConfig: Object.keys(reasoning).length ? reasoning : undefined,
        }
      : undefined;
  return {
    connection,
    modelInfo: withSupportsComputerUse(modelInfo, {
      model,
      style,
      supportsComputerUse: override?.supportsComputerUse ?? input.supportsComputerUse,
    }),
  };
}
