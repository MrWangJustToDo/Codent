/**
 * Unified model configuration — the single source of truth for LLM settings.
 *
 * A `models.json` file lives at `.agents/config/models.json` and has
 * two sections:
 * - `global`: runtime-wide settings. Chat loading consumes `toolConfig` (websearch secrets and the
 *   preferred provider); image endpoints are read independently from the raw document. Runtime knobs such as
 *   `maxIterations` / `mcpConfigPath` / `systemPrompt` are NOT read from this file — they belong to
 *   the CLI/env plane (`--max-iterations` / `--mcp-config` / `--system`, `MAX_ITERATIONS`, …).
 *   They used to be declared here and were silently ignored; they are gone from the schema so a
 *   user cannot write a setting that does nothing. Pure environment / server items (SERVER_PORT,
 *   ROOT_PATH, ...) stay in `.env`.
 * - `models[]`: a list of provider entries. Two kinds:
 *   - `direct`      — local keys + baseURL + optional `models[]` id list
 *   - `remote-provider` — a single server URL that holds keys / proxies traffic
 *
 * Local and remote hosts resolve this through ONE pipeline
 * ({@link resolveModelsConfig}): the only difference is where the raw config is
 * read from — a local file vs the server's `GET /api/provider/info`. The result
 * is loaded into memory ({@link loadModels}) and used to initialize the session.
 */

import { z } from "zod";

import { getEnv, resolveCoreEnv } from "../../env";
import { registerModelProvider } from "../../provider/model-provider-registry.js";
import { createDirectModelProvider } from "../../provider/model-provider.js";
import {
  fetchProviderInfo,
  REMOTE_PROVIDER_API_KEY,
  serverAdvertisedModels,
} from "../../provider/remote-model-provider.js";
import { writeFileAtomic, type AtomicWriteOptions } from "../../utils/atomic-write.js";
import { sha256Stable } from "../../utils/sha256.js";
import { AGENT_DATA_DIR } from "../../utils/workspace-paths.js";
import { MODEL_CAPABILITIES, MODEL_STYLES, REASONING_EFFORT_VALUES } from "../types.js";

import {
  resolveModelConfig,
  type ModelConnection,
  type ModelEnvOverrides,
  type ResolveModelConfigInput,
} from "./model-connection.js";
import { selectModel } from "./model-selection.js";
import { resolveDirectStartupModel } from "./model-startup.js";

import type { CoreEnv, ResolvedCoreEnv } from "../../env";
import type { ModelProvider } from "../../provider/model-provider.js";
import type { ProviderInfoResponse } from "../../provider/remote-model-provider.js";
import type { ModelInfo, ModelStyle } from "../types.js";

/** Metadata fields a local models.json entry may override on a per-model basis. */
export type ModelInfoOverride = NonNullable<ResolveModelConfigInput["modelInfoOverride"]>;

// ============================================================================
// Constants
// ============================================================================

export const MODELS_CONFIG_DIR = `${AGENT_DATA_DIR}/config`;
export const MODELS_CONFIG_FILE = "models.json";

// ============================================================================
// Zod schema
// ============================================================================

const modelStyleSchema = z.enum(MODEL_STYLES);

const globalSchema = z.object({
  toolConfig: z
    .object({
      braveApiKey: z.string().optional(),
      exaApiKey: z.string().optional(),
      parallelApiKey: z.string().optional(),
      tavilyApiKey: z.string().optional(),
      provider: z.string().optional(),
      /** Legacy name for `provider`; read for backward compatibility, rewritten as `provider`. */
      websearchProvider: z.string().optional(),
    })
    .optional(),
});

const modelInfoOverrideSchema = z.object({
  name: z.string().optional(),
  apiModel: z.string().trim().min(1).optional(),
  contextWindow: z.number().int().positive().optional(),
  defaultMaxTokens: z.number().int().positive().optional(),
  pricing: z
    .object({
      inputPerM: z.number().nonnegative().optional(),
      outputPerM: z.number().nonnegative().optional(),
      cacheWritePerM: z.number().nonnegative().optional(),
      cacheReadPerM: z.number().nonnegative().optional(),
    })
    .optional(),
  capabilities: z.array(z.enum(MODEL_CAPABILITIES)).optional(),
  reasoningConfig: z
    .object({
      tagName: z.string().optional(),
      defaultEffort: z.enum(REASONING_EFFORT_VALUES).optional(),
      effortValues: z.array(z.enum(REASONING_EFFORT_VALUES)).optional(),
      maxBudget: z.number().int().nonnegative().optional(),
    })
    .optional(),
  reasoningInterleaved: z.boolean().optional(),
  reasoningEchoField: z.enum(["reasoning_content", "reasoning_details"]).optional(),
  isDefault: z.boolean().optional(),
  supportsComputerUse: z.boolean().optional(),
});

const directEntrySchema = z.object({
  type: z.literal("direct"),
  entryId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).optional(),
  style: modelStyleSchema.optional(),
  baseURL: z.string().trim().min(1).optional(),
  apiKey: z.string().optional(),
  models: z.array(z.string().min(1)).optional(),
  /** Explicit native hosted computer-tool capability for this entry's models (Responses style). */
  supportsComputerUse: z.boolean().optional(),
  /** Per-model partial metadata overrides applied over models.dev for these ids. */
  modelInfoOverrides: z.record(z.string().min(1), modelInfoOverrideSchema).optional(),
});

const remoteProviderEntrySchema = z.object({
  type: z.literal("remote-provider"),
  entryId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).optional(),
  url: z.string().min(1),
});

const modelsConfigSchema = z.object({
  global: globalSchema.optional(),
  models: z.array(z.union([directEntrySchema, remoteProviderEntrySchema])).min(1),
  active: z
    .object({
      entryIndex: z.number().int().nonnegative(),
      model: z.string().optional(),
    })
    .optional(),
});

// ============================================================================
// Types
// ============================================================================

export interface ModelsConfigGlobal {
  /**
   * Websearch secrets / preference, applied to the agent's `AgentToolConfig` at creation.
   * `provider` is the preferred provider name; `websearchProvider` is the legacy spelling
   * and is mapped onto `provider` on read (see {@link normalizeGlobalToolConfig}).
   *
   * Two hosts read it, and both merge it UNDER their own env-derived value with one shared helper
   * (`mergeModelsConfigToolConfig` over `websearchToolConfigFromEnv`, `agent/tools/tool-config.ts`):
   * the TUI config load (`packages/app/src/hooks/use-config.ts`) and `codent acp`
   * (`packages/acp/src/bootstrap.ts`). The env spelling is the same list in both hosts
   * (`BRAVE_API_KEY` / `EXA_API_KEY` / `PARALLEL_API_KEY` / `TAVILY_API_KEY` /
   * `WEBSEARCH_PROVIDER`); a per-host copy is how a key that worked in one stayed dead in the other.
   * The remote-session server deliberately does not read this block — its sessions are configured
   * by the create request body (or its own `.env`) — and it strips the block from
   * `/api/provider/info` because it holds secrets.
   */
  toolConfig?: {
    braveApiKey?: string;
    exaApiKey?: string;
    parallelApiKey?: string;
    tavilyApiKey?: string;
    provider?: string;
    /** @deprecated use `provider` */
    websearchProvider?: string;
  };
}

export interface DirectModelsConfigEntry {
  type: "direct";
  entryId?: string;
  /** Optional human-readable name used to distinguish entries in menus. */
  name?: string;
  style?: ModelStyle;
  baseURL?: string;
  apiKey?: string;
  models?: string[];
  /**
   * Explicit native hosted computer-tool capability for Responses models in this entry. Omitted
   * means auto: only official OpenAI/Azure GA computer-use models use the native tool, everything
   * else stays on the portable function schema.
   */
  supportsComputerUse?: boolean;
  /** Per-model metadata overrides applied after models.dev lookup. */
  modelInfoOverrides?: Record<string, ModelInfoOverride>;
}

export interface RemoteProviderConfigEntry {
  type: "remote-provider";
  entryId?: string;
  /** Optional human-readable name used to distinguish entries in menus. */
  name?: string;
  url: string;
}

export type ModelsConfigEntry = DirectModelsConfigEntry | RemoteProviderConfigEntry;

export interface ModelsConfigActive {
  /** Index into `models[]` of the last-used entry. */
  entryIndex: number;
  /**
   * Last-selected model id within that entry.
   *
   * Written by the config editor's save path only. `/models` updates the in-memory selection (and
   * the SESSION's persisted `model`) without rewriting this file, so after a restart a NEW session
   * starts from the file's last save rather than the last `/models` choice. That is the current
   * behaviour; persisting the selection would need a new writer.
   */
  model?: string;
}

export interface ModelsConfig {
  global?: ModelsConfigGlobal;
  models: ModelsConfigEntry[];
  active?: ModelsConfigActive;
}

/** Loaded, validated config — the in-memory source for model resolution. */
export interface ModelsConfigSource {
  kind: "file" | "provider" | "session";
  /** File mode: `.agents/config/models.json` under this root (default: CoreEnv rootPath). */
  rootPath?: string;
  /**
   * File mode: the owning runtime's env. Ambient only when omitted (the single-runtime host
   * compatibility seam); a server hosting several workspaces must pass it.
   */
  env?: CoreEnv;
  /** Provider mode: provider-proxy base URL exposing `GET /api/provider/info`.
   *  Session mode: agent-server base URL exposing `GET /api/agent/models`. */
  serverUrl?: string;
  /** Explicit local overrides; skip contacting the displaced file proxy at startup. */
  modelFlags?: ModelEnvOverrides;
  /** Host-supplied direct connection defaults for each local file entry. */
  modelEnv?: ModelEnvOverrides;
}

/** A single resolved, selectable provider entry in memory. */
export interface LoadedModelEntry {
  /**
   * - `direct`  — client-side connection (style + baseURL + apiKey in the host process).
   * - `remote`  — routes through a remote-provider proxy (`/api/provider/*`).
   * - `session` — resolved by the hosting Agent-Session server (remote-session
   *   plane): the list is served by `GET /api/agent/models` and `model.set`
   *   carries no baseURL/apiKey — the server resolves the connection itself.
   */
  type: "direct" | "remote" | "session";
  /** Server catalog identity, when public rows omit entries. */
  sourceEntryIndex?: number;
  entryId?: string;
  /**
   * Auto-derived IDs written by older versions (display name included, credential excluded).
   * Restore matching accepts them so upgrading does not orphan a persisted selection; the next
   * save writes the current {@link entryId}.
   */
  legacyEntryIds?: readonly string[];
  style: ModelStyle;
  baseURL: string;
  apiKey?: string;
  /** Selectable model ids (direct: `entry.models`; remote: server's list). */
  models: string[];
  /** Explicit native computer-tool capability carried from the direct config entry. */
  supportsComputerUse?: boolean;
  /** Per-model partial metadata overrides; omitted fields inherit models.dev results. */
  modelInfoOverrides?: Record<string, ModelInfoOverride>;
  /**
   * Remote entries only: the model the provider server serves (its `/api/provider/info`
   * `model`). It is the FALLBACK for a selection the entry does not offer — the client picks
   * from {@link LoadedModelEntry.models} and `selectModel` drops a pick outside it — so
   * {@link loadModels} reports `active.model` as the selection when it is selectable and as
   * this model otherwise. Absent when the server declares none.
   */
  servedModel?: string;
}

/** Fully-loaded models config: schema + per-entry connection + active selection. */
export interface LoadedModelsState {
  config: ModelsConfig;
  entries: LoadedModelEntry[];
  active: ModelsConfigActive;
}

// ============================================================================
// Parse / validate
// ============================================================================

export function parseModelsConfig(raw: string): ModelsConfig {
  return normalizeGlobalToolConfig(validateModelsConfig(JSON.parse(raw)));
}

/**
 * Map the legacy `global.toolConfig.websearchProvider` spelling onto `provider`.
 *
 * The key was renamed to match the runtime `WebsearchToolConfig.provider`, but existing
 * `models.json` files still carry the old name; reading it here means a file written
 * before the rename keeps working, and the next save emits `provider` only. Returns a new
 * object — the input is not mutated.
 */
export function normalizeGlobalToolConfig(config: ModelsConfig): ModelsConfig {
  const toolConfig = config.global?.toolConfig;
  if (!toolConfig?.websearchProvider) return config;
  const { websearchProvider, ...rest } = toolConfig;
  return {
    ...config,
    global: { ...config.global, toolConfig: { ...rest, provider: rest.provider ?? websearchProvider } },
  };
}

/**
 * Same rename as {@link normalizeGlobalToolConfig}, for a **raw** (unvalidated) `global`
 * block. The write path carries `global` across by reference to preserve unknown keys, so it
 * must normalize explicitly or a legacy `websearchProvider` survives every save. Returns a
 * new object when it renames; the input is not mutated.
 */
export function normalizeRawGlobalToolConfig(global: unknown): unknown {
  if (!global || typeof global !== "object" || Array.isArray(global)) return global;
  const block = global as Record<string, unknown>;
  const toolConfig = block.toolConfig;
  if (!toolConfig || typeof toolConfig !== "object" || Array.isArray(toolConfig)) return global;
  const tc = toolConfig as Record<string, unknown>;
  if (tc.websearchProvider === undefined) return global;
  const { websearchProvider, ...rest } = tc;
  const provider = rest.provider ?? websearchProvider;
  return { ...block, toolConfig: { ...rest, ...(provider !== undefined ? { provider } : {}) } };
}

/**
 * Validate an already-parsed document. Unknown keys are stripped — see
 * {@link RawModelsConfig} for why that matters to writers.
 */
function validateModelsConfig(data: unknown): ModelsConfig {
  const parsed = modelsConfigSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error(`Invalid models.json: ${z.prettifyError(parsed.error)}`);
  }
  const explicitIds = new Set<string>();
  for (const entry of parsed.data.models) {
    if (!entry.entryId) continue;
    if (explicitIds.has(entry.entryId)) {
      throw new Error(`Invalid models.json: duplicate explicit entryId "${entry.entryId}".`);
    }
    explicitIds.add(entry.entryId);
  }
  return parsed.data as ModelsConfig;
}

// ============================================================================
// Raw file access (round-trip preserving)
// ============================================================================

/**
 * The on-disk document before validation: the known shape plus **every key the
 * schema does not know about** (`$schema`, a hand-written `headers` on an entry,
 * a `global` setting a newer build reads, …).
 *
 * `parseModelsConfig` strips unknown keys — zod objects drop what they do not
 * declare — which is right for *reading* a config (nothing downstream can use an
 * undeclared field) and destructive for *writing* one: a writer that validated
 * first would silently delete everything it cannot represent. Cast to
 * {@link ModelsConfig} to read the known fields typed; never hand a raw document
 * to `saveModelsConfig` by accident — a round trip is what preserves the rest.
 */
export type RawModelsConfig = ModelsConfig & Record<string, unknown>;

function modelsConfigPaths(
  rootPath?: string,
  env?: CoreEnv
): { env: ResolvedCoreEnv; dir: string; configPath: string } {
  // Injected env wins; the ambient registry is the compatibility seam for hosts that call this
  // without a runtime in scope (single-runtime CLI). Under a server hosting several workspaces the
  // ambient read/write would target whichever root was registered last — a credentials-bearing
  // file, so the runtime must pass its own env.
  const resolved = env ? resolveCoreEnv(env) : getEnv();
  const base = rootPath ?? resolved.rootPath;
  const dir = resolved.path.join(base, MODELS_CONFIG_DIR);
  return { env: resolved, dir, configPath: resolved.path.join(dir, MODELS_CONFIG_FILE) };
}

/**
 * Read `.agents/config/models.json` without validating or stripping it.
 *
 * Returns the parsed JSON as-is (unknown keys included), or `null` when the file
 * does not exist. Throws on malformed JSON: callers deciding whether a config
 * exists want {@link loadModelsConfigFromFile}; callers about to rewrite the file
 * want this one, so what they did not touch survives.
 */
export async function readModelsConfigFile(rootPath?: string, env?: CoreEnv): Promise<RawModelsConfig | null> {
  const { env: resolved, configPath } = modelsConfigPaths(rootPath, env);
  let content: string;
  try {
    content = await resolved.fs.readFile(configPath);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "not_found" || code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse(content) as RawModelsConfig;
}

/**
 * Write a document to `.agents/config/models.json`.
 *
 * Takes `unknown` deliberately: the round-trip case must be allowed to write back
 * keys this package's types do not declare. Validation belongs to the producer
 * (`parseModelsConfig` for a draft), not to the writer.
 */
export async function writeModelsConfigFile(
  config: unknown,
  rootPath?: string,
  env?: CoreEnv,
  options?: AtomicWriteOptions
): Promise<void> {
  const { env: resolved, dir, configPath } = modelsConfigPaths(rootPath, env);
  const dirExists = await resolved.fs.exists(dir);
  if (!dirExists) await resolved.fs.mkdir(dir);
  // Crash-safe: a torn write would leave invalid JSON, and the next launch would discard the
  // whole config (including every provider entry and the websearch toolConfig).
  await writeFileAtomic(resolved.fs, configPath, JSON.stringify(config, null, 2), {
    ...(!resolved.remote ? { mode: 0o600 } : {}),
    ...options,
  });
}

// ============================================================================
// File I/O (local mode)
// ============================================================================

export async function loadModelsConfigFromFile(rootPath?: string, env?: CoreEnv): Promise<ModelsConfig | null> {
  const raw = await readModelsConfigFile(rootPath, env);
  if (raw === null) return null;
  return normalizeGlobalToolConfig(validateModelsConfig(raw));
}

/**
 * Persist a **validated** config.
 *
 * Writes exactly what it is given, so a caller that took a validated document
 * through a round trip must have used {@link readModelsConfigFile} rather than
 * {@link loadModelsConfigFromFile} — otherwise unknown keys were already stripped
 * before this saw them. Rewriting callers should prefer
 * {@link writeModelsConfigFile} with a round-tripped raw document.
 */
export async function saveModelsConfig(config: ModelsConfig, rootPath?: string, env?: CoreEnv): Promise<void> {
  await writeModelsConfigFile(config, rootPath, env);
}

// ============================================================================
// Remote provider info (server mode)
// ============================================================================

export async function resolveModelsConfigFromProvider(
  serverUrl: string,
  fetcher: typeof fetch = fetch
): Promise<ModelsConfig> {
  return providerConfig(serverUrl, await fetchProviderInfo(serverUrl, fetcher));
}

function providerConfig(serverUrl: string, info: ProviderInfoResponse): ModelsConfig {
  return {
    models: [{ type: "remote-provider", url: serverUrl.replace(/\/+$/, "") }],
    active: { entryIndex: 0, model: info.model?.trim() || info.config?.active?.model },
  };
}

// ============================================================================
// Remote session models (agent-session plane)
// ============================================================================

/** `GET /api/agent/models` shape served by the Agent-Session plane (sanitized). */
interface AgentModelsResponse {
  entries: { style: ModelStyle; models: string[]; sourceEntryIndex?: number; entryId?: string }[];
  active?: ModelsConfigActive;
}

async function fetchAgentModels(serverUrl: string, fetcher: typeof fetch = fetch): Promise<AgentModelsResponse> {
  const baseUrl = serverUrl.replace(/\/+$/, "");
  const res = await fetcher(`${baseUrl}/api/agent/models`);
  if (!res.ok) {
    throw new Error(`Agent-session server unavailable at ${baseUrl}/api/agent/models (HTTP ${res.status}).`);
  }
  return (await res.json()) as AgentModelsResponse;
}

// ============================================================================
// Unified resolve
// ============================================================================

/**
 * Resolve the models config through one pipeline. Local and remote only differ
 * in where the raw config comes from — both produce the same {@link ModelsConfig}.
 *
 * @returns the config, or `null` when a local file mode config does not exist.
 */
export async function resolveModelsConfig(source: ModelsConfigSource): Promise<ModelsConfig | null> {
  // The owning runtime's env, resolved once: its `fetch` is the only HTTP seam a remote workspace
  // can proxy. Falling back to global `fetch` keeps legacy callers (no env) working.
  const fetcher = source.env ? resolveCoreEnv(source.env).fetch : undefined;
  if (source.kind === "provider" && source.serverUrl) {
    return resolveModelsConfigFromProvider(source.serverUrl, fetcher);
  }
  if (source.kind === "session") return (await loadModels(source))?.config ?? null;
  return loadModelsConfigFromFile(source.rootPath, source.env);
}

// ============================================================================
// Load into memory
// ============================================================================

export async function loadModelEntries(
  config: ModelsConfig,
  fetcher: typeof fetch = fetch,
  modelEnv?: ModelEnvOverrides,
  options?: { providerInfo?: ProviderInfoResponse; requiredRemoteIndex?: number }
): Promise<LoadedModelEntry[]> {
  const entries: LoadedModelEntry[] = [];
  const remoteReads = new Map<string, Promise<ProviderInfoResponse>>();
  for (const [index, entry] of config.models.entries()) {
    if (entry.type === "direct") {
      const models = entry.models ?? [];
      const entryId = await resolveModelEntryId(entry);
      const legacyEntryId = await resolveLegacyModelEntryId(entry);
      entries.push({
        type: "direct",
        entryId,
        ...(legacyEntryId ? { legacyEntryIds: [legacyEntryId] } : {}),
        ...resolveDirectStartupModel({}, { ...entry, models }, undefined, modelEnv),
        models,
        ...(entry.supportsComputerUse !== undefined ? { supportsComputerUse: entry.supportsComputerUse } : {}),
        ...(entry.modelInfoOverrides ? { modelInfoOverrides: entry.modelInfoOverrides } : {}),
      });
      continue;
    }
    // remote-provider: ask the server for its connection + selectable list. The allowlist is the
    // shared `serverAdvertisedModels` — its ids ∪ its recorded `active.model` ∪ the served model —
    // so this list and bootstrap's `selectModel` cannot disagree about what the proxy accepts.
    const baseUrl = entry.url.replace(/\/+$/, "");
    const read =
      remoteReads.get(baseUrl) ??
      (options?.providerInfo ? Promise.resolve(options.providerInfo) : fetchProviderInfo(baseUrl, fetcher));
    remoteReads.set(baseUrl, read);
    const info = await read.catch((error: unknown) => {
      if (!options || index === options.requiredRemoteIndex) throw error;
      return undefined;
    });
    const entryId = await resolveModelEntryId(entry);
    const legacyEntryId = await resolveLegacyModelEntryId(entry);
    const legacyEntry = legacyEntryId ? { legacyEntryIds: [legacyEntryId] } : {};
    if (!info) {
      entries.push({ type: "remote", entryId, ...legacyEntry, style: "openai", baseURL: "", models: [] });
      continue;
    }
    const remoteModels = [...serverAdvertisedModels(info)];
    entries.push({
      type: "remote",
      entryId,
      ...legacyEntry,
      style: info.style,
      baseURL: `${baseUrl}${info.basePath}`,
      apiKey: REMOTE_PROVIDER_API_KEY,
      models: remoteModels,
      ...(info.model ? { servedModel: info.model } : {}),
      modelInfoOverrides: info.modelInfoOverrides,
      ...(info.supportsComputerUse !== undefined ? { supportsComputerUse: info.supportsComputerUse } : {}),
    });
  }
  return entries;
}

/**
 * Resolve + validate + load into memory, picking the active entry/model.
 *
 * One pipeline for all hosts — only the source differs:
 * - `file`     — local `.agents/config/models.json`.
 * - `provider` — remote-provider proxy (`GET /api/provider/info`); entries carry
 *   the proxy baseURL + sentinel key because the CLIENT builds the adapter.
 * - `session`  — remote agent-session server (`GET /api/agent/models`, sanitized).
 *   Entries carry NO connection: the agent runs server-side and `model.set`
 *   resolves credentials there. Callers must not register a ModelProvider for
 *   session entries and must not write them into `config.model` mid-session.
 */
export async function loadModels(source: ModelsConfigSource): Promise<LoadedModelsState | null> {
  const fetcher = source.env ? resolveCoreEnv(source.env).fetch : undefined;
  if (source.kind === "session" && source.serverUrl) {
    const data = await fetchAgentModels(source.serverUrl, fetcher);
    const entries: LoadedModelEntry[] = data.entries.map((e) => ({
      type: "session" as const,
      sourceEntryIndex: e.sourceEntryIndex,
      entryId: e.entryId,
      style: e.style,
      baseURL: "",
      models: e.models,
    }));
    if (entries.length === 0) return null;
    const active: ModelsConfigActive =
      data.active && data.active.entryIndex < entries.length ? data.active : { entryIndex: 0 };
    return { config: { models: [], active }, entries, active };
  }
  const provider = source.kind === "provider" ? source.serverUrl : undefined;
  const info = provider ? await fetchProviderInfo(provider, fetcher) : undefined;
  const config =
    provider && info ? providerConfig(provider, info) : await loadModelsConfigFromFile(source.rootPath, source.env);
  if (!config) return null;
  const activeIndex = config.active?.entryIndex ?? 0;
  const entries = await loadModelEntries(config, fetcher, source.modelEnv, {
    providerInfo: info,
    requiredRemoteIndex: !hasLocalModelFlags(source.modelFlags)
      ? activeIndex < config.models.length
        ? activeIndex
        : 0
      : undefined,
  });
  let active: ModelsConfigActive = config.active ?? { entryIndex: 0 };
  // A hand-edited / stale file can point past the entry list (a deleted entry). The schema has no
  // upper bound, and `registerModelProviderForEntry` throws `No model entry at index N` — which a
  // host's single `catch {}` then turned into "discard the whole config". Heal to the first entry.
  if (!Number.isInteger(active.entryIndex) || active.entryIndex < 0 || active.entryIndex >= entries.length) {
    active = { ...active, entryIndex: 0 };
  }
  // The recorded selection is the client's choice, so it stands — unless the entry does not offer
  // it. Then the entry's served model is what a request will carry (`selectModel` applies the same
  // rule on the wire), and reporting the un-offered id would make the host display (footer / help)
  // and the `/models` "(current)" marker name a model this client never sends.
  const activeEntry = entries[active.entryIndex];
  if (activeEntry) {
    const selection = selectModel({
      requested: active.model,
      fallback: activeEntry.servedModel ?? activeEntry.models[0],
      allowed: activeEntry.models,
    });
    if (selection.model && selection.model !== active.model) active = { ...active, model: selection.model };
  }
  const loaded = { config, entries, active };
  return source.kind === "file" ? await applyLocalModelFlags(loaded, source.modelFlags, source.modelEnv ?? {}) : loaded;
}

/**
 * Every model id the runtime's catalog advertises, or `undefined` when it advertises none.
 *
 * This is the allowlist a *session* checks a model against when it adopts a selection it did not
 * make itself (a resumed session's persisted model — see `ManagedAgent.applyPersistedModel`).
 * The union across entries is deliberate: the catalog says which ids this runtime can run, and
 * which entry serves the running one is the session's separate decision.
 */
export function selectableModelIds(
  catalog: { entries: readonly Pick<LoadedModelEntry, "models">[] } | null | undefined
): readonly string[] | undefined {
  if (!catalog) return undefined;
  const ids = new Set<string>();
  for (const entry of catalog.entries) for (const id of entry.models) if (id) ids.add(id);
  return ids.size > 0 ? [...ids] : undefined;
}

// ============================================================================
// Provider registration for an entry
// ============================================================================

/** Build the provider from the same resolved entry used by the session catalog. */
export function createModelProviderForEntry(entry: LoadedModelEntry, model = entry.models[0] ?? ""): ModelProvider {
  if (entry.type === "session") throw new Error("A server session owns its provider");
  if (entry.type === "remote") {
    return {
      getConnection: async () => ({
        mode: "remote",
        style: entry.style,
        model: entry.servedModel || model,
        baseURL: entry.baseURL,
        apiKey: REMOTE_PROVIDER_API_KEY,
        models: entry.models,
        modelInfoOverrides: entry.modelInfoOverrides,
        supportsComputerUse: entry.supportsComputerUse,
      }),
    };
  }
  return createDirectModelProvider({ ...entry, model });
}

/** Register the active entry for ambient consumers without re-reading the provider. */
export async function registerModelProviderForEntry(state: LoadedModelsState): Promise<ModelStyle> {
  const entry = state.entries[state.active.entryIndex];
  if (!entry) throw new Error(`No model entry at index ${state.active.entryIndex}`);
  registerModelProvider(createModelProviderForEntry(entry, state.active.model));
  return entry.style;
}

function hasLocalModelFlags(flags?: ModelEnvOverrides): boolean {
  return Boolean(flags?.model || flags?.style || flags?.baseURL || flags?.apiKey !== undefined);
}

/** Project an env/flags-only connection onto the same catalog used by file-backed hosts. */
export function singleModelCatalog(connection: ModelConnection): LoadedModelsState {
  const active = { entryIndex: 0, model: connection.model };
  return {
    config: { models: [], active },
    entries: [{ type: "direct", ...connection, models: [connection.model] }],
    active,
  };
}

/**
 * Stable, non-secret identity. Display `name` is intentionally excluded so renaming an entry does
 * not orphan every session that recorded it; connection fields (including the credential) distinguish
 * entries that share an endpoint, while editing the advertised model list keeps the connection's id.
 * Give exact duplicates distinct explicit IDs.
 */
export async function resolveModelEntryId(entry: ModelsConfigEntry): Promise<string> {
  if (entry.entryId) return `named:${entry.entryId}`;
  const identity =
    entry.type === "direct"
      ? {
          type: entry.type,
          style: entry.style ?? "openai",
          baseURL: entry.baseURL?.replace(/\/+$/, "") ?? "",
          apiKey: entry.apiKey ?? "",
        }
      : { type: entry.type, url: entry.url.replace(/\/+$/, "") };
  return `config:${await sha256Stable(JSON.stringify(identity))}`;
}

/**
 * The auto-derived ID an earlier version produced for this entry. Kept for restore matching only;
 * new selections always use {@link resolveModelEntryId}. Explicit IDs never had a legacy shape.
 */
export async function resolveLegacyModelEntryId(entry: ModelsConfigEntry): Promise<string | undefined> {
  if (entry.entryId) return undefined;
  const identity =
    entry.type === "direct"
      ? [entry.type, entry.name, entry.style, entry.baseURL]
      : [entry.type, entry.name, entry.url.replace(/\/+$/, "")];
  return `config:${await sha256Stable(JSON.stringify(identity))}`;
}

/** Whether a loaded entry answers to a persisted catalog id (current or legacy auto-derived). */
export function modelEntryMatchesId(
  entry: Pick<LoadedModelEntry, "entryId" | "legacyEntryIds"> | undefined,
  id: string | undefined
): boolean {
  return id !== undefined && (entry?.entryId === id || entry?.legacyEntryIds?.includes(id) === true);
}

/** Apply local flags to a loaded file without mutating its saved entries or default. */
async function applyLocalModelFlags(
  state: LoadedModelsState,
  flags: ModelEnvOverrides | undefined,
  env: ModelEnvOverrides
): Promise<LoadedModelsState> {
  const { active, entries } = state;
  const entry = entries[active.entryIndex];
  const raw = state.config.models[active.entryIndex];
  if (!entry || !raw) return state;
  // An explicit local connection choice outranks a file's proxy entry. Never use the proxy's
  // model, metadata, or sentinel credential as a fallback for the new direct connection.
  if (raw.type === "remote-provider" && !hasLocalModelFlags(flags)) return state;
  const direct = raw.type === "direct";
  const connection = resolveDirectStartupModel(
    flags,
    direct ? { ...raw, models: entry.models } : undefined,
    direct ? active.model : undefined,
    env
  );
  const index = direct ? active.entryIndex : entries.length;
  const connectionChanged =
    connection.baseURL !== entry.baseURL || connection.style !== entry.style || connection.apiKey !== entry.apiKey;
  const updated = [...entries];
  let baseEntry: LoadedModelEntry;
  if (direct && !connectionChanged) {
    baseEntry = entry;
  } else if (direct) {
    // Connection-bound metadata belongs to the file's endpoint, not the flag-overridden one, and a
    // different credential/endpoint must not reuse the file entry's session identity. The derived
    // id is deterministic so the same flags resolve the same identity across process restarts.
    const { modelInfoOverrides: _overrides, supportsComputerUse: _computer, ...rest } = entry;
    const entryId = `flags:${await sha256Stable(
      JSON.stringify({
        source: entry.entryId,
        style: connection.style,
        baseURL: connection.baseURL,
        apiKey: connection.apiKey,
      })
    )}`;
    baseEntry = { ...rest, entryId };
  } else {
    // A flag-overridden proxy becomes a direct entry with a deterministic id.
    const entryId = `flags:${await sha256Stable(
      JSON.stringify({
        source: raw.entryId ?? raw.url.replace(/\/+$/, ""),
        style: connection.style,
        baseURL: connection.baseURL,
        apiKey: connection.apiKey,
      })
    )}`;
    baseEntry = { type: "direct" as const, entryId, style: connection.style, baseURL: connection.baseURL, models: [] };
  }
  updated[index] = {
    ...baseEntry,
    ...connection,
    models: [...new Set([...(direct ? entry.models : []), connection.model].filter(Boolean))],
  };
  return { ...state, entries: updated, active: { entryIndex: index, model: connection.model } };
}

/** Resolve only a model's own override from the selected entry. */
export function modelInfoOverrideFor(
  entry: Pick<LoadedModelEntry, "type" | "modelInfoOverrides"> | undefined,
  model: string
): ModelInfoOverride | undefined {
  const overrides = entry?.type !== "session" ? entry?.modelInfoOverrides : undefined;
  return overrides && Object.hasOwn(overrides, model) ? overrides[model] : undefined;
}

/**
 * The explicit native computer-tool capability a catalog entry contributes to `model`.
 *
 * Direct entries own their `models` list, so their flag applies to every id they advertise. A
 * remote-provider entry's flag belongs to the server's SERVED model only — selecting another id
 * from the same proxy catalog must not inherit it.
 */
export function supportsComputerUseForModel(
  entry: Pick<LoadedModelEntry, "type" | "supportsComputerUse" | "servedModel" | "modelInfoOverrides">,
  model?: string
): boolean | undefined {
  if (model) {
    const flag = modelInfoOverrideFor(entry, model)?.supportsComputerUse;
    if (flag !== undefined) return flag;
  }
  if (entry.type === "remote" && entry.servedModel && model && entry.servedModel !== model) return undefined;
  return entry.supportsComputerUse;
}

/**
 * Resolve modelInfo for a model id (via models.dev) — used by `/models` switching.
 *
 * `supportsComputerUse` overlays a models.json entry's explicit capability; when metadata lookup
 * has no entry (or fails) the minimal ModelInfo still carries the explicit flag to the runtime.
 */
export async function resolveModelInfoFromModelsDev(
  modelId: string,
  style?: ModelStyle,
  supportsComputerUse?: boolean,
  modelInfoOverride?: ModelInfoOverride,
  modelInfo?: ResolveModelConfigInput["modelInfo"]
): Promise<ModelInfo | undefined> {
  const resolved = await resolveModelConfig({
    model: modelId,
    style,
    supportsComputerUse,
    modelInfoOverride,
    modelInfo,
  });
  return resolved.modelInfo;
}
