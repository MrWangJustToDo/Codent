import {
  DEFAULT_AGENT_MAX_ITERATIONS,
  DEFAULT_LOCAL_OPENAI_BASE_URL,
  buildDefaultSystemPrompt,
  loadModels,
  mergeModelsConfigToolConfig,
  modelEntryMatchesId,
  modelInfoOverrideFor,
  registerModelProviderForEntry,
  resolveDirectStartupModel,
  singleModelCatalog,
  supportsComputerUseForModel,
  type CoreEnv,
  type LoadedModelEntry,
  type LoadedModelsState,
  type ModelStyle,
} from "@codent/core";
import { createState } from "reactivity-store";

import { applyOptionalAppConfig, clearOptionalAppConfig } from "../utils/apply-app-config.js";
import { searchConfigOverrides } from "../utils/search-config-overrides.js";

import type { AppConfig } from "../adapter/types.js";

// ============================================================================
// Default Values
// ============================================================================

const DEFAULT_STYLE: ModelStyle = "openai";

// ============================================================================
// State Hook
// ============================================================================

export const useConfig = createState(
  () => ({
    config: {
      model: "",
      style: DEFAULT_STYLE,
      baseURL: DEFAULT_LOCAL_OPENAI_BASE_URL,
      systemPrompt: "",
      initialPrompt: "",
      maxIterations: DEFAULT_AGENT_MAX_ITERATIONS,
      apiKey: "",
      mcpConfigPath: "",
      extensionDirs: [],
      continueSession: false,
      resumeSession: "",
    } as AppConfig,
    searchOverrides: {} as Record<string, boolean>,
    initialized: false,
    helpRequested: false,
    key: "",
    /** Loaded model config (entries + active) after the unified pipeline runs. */
    modelsConfig: null as LoadedModelsState | null,
  }),
  {
    withActions: (state) => ({
      init: async (config: Partial<AppConfig>, env?: CoreEnv) => {
        state.searchOverrides = searchConfigOverrides(config.toolConfig);
        state.config.model = config.model || "";
        state.config.style = config.style || DEFAULT_STYLE;
        state.config.baseURL = config.baseURL || (config.remoteSession ? "" : DEFAULT_LOCAL_OPENAI_BASE_URL);
        state.config.systemPrompt =
          config.systemPrompt || (config.remoteSession ? "" : await buildDefaultSystemPrompt(undefined, env));
        state.config.initialPrompt = config.initialPrompt || "";
        state.config.maxIterations = config.maxIterations ?? DEFAULT_AGENT_MAX_ITERATIONS;
        state.config.maxConcurrentTasks = config.maxConcurrentTasks;
        state.config.apiKey = config.apiKey || "";
        state.config.mcpConfigPath = config.mcpConfigPath || "";
        state.config.extensionDirs = config.extensionDirs ?? [];
        state.config.continueSession = config.continueSession ?? false;
        state.config.resumeSession = config.resumeSession || "";
        state.config.serverModel = "";
        applyOptionalAppConfig(state.config, config);
        // Keep the host-level fallback even for hosts that did not supply `modelEnvFallback`:
        // mid-session `/settings config` reloads must use the same merge context as init.
        const modelEnvFallback = config.modelEnvFallback ?? {
          ...(config.model ? { model: config.model } : {}),
          ...(config.style ? { style: config.style } : {}),
          ...(config.baseURL ? { baseURL: config.baseURL } : {}),
          ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
        };
        state.config.modelEnvFallback = modelEnvFallback;

        // Unified model-config pipeline: resolve the config source — the agent
        // server for remote-session hosts (GET /api/agent/models, sanitized);
        // the provider server for remote-provider hosts; the local
        // `.agents/config/models.json` for direct hosts — load it into memory
        // and register the matching ModelProvider so agent creation resolves
        // models through it. Session sources resolve server-side: no client
        // provider registration, and the config.* connection fields stay
        // display-only (the agent runs server-side). Non-fatal — a missing/
        // invalid config just keeps the host-provided defaults.
        const source = config.remoteSession
          ? { kind: "session" as const, serverUrl: config.remoteSession }
          : config.remoteProvider
            ? { kind: "provider" as const, serverUrl: config.remoteProvider }
            : { kind: "file" as const, modelEnv: modelEnvFallback, modelFlags: config.modelOverrides };
        state.modelsConfig = null;
        let loaded = await loadModels(env ? { ...source, env } : source).catch((error: unknown) => {
          if (source.kind === "provider") throw error;
          return null;
        });
        if (!loaded && source.kind === "file" && config.model?.trim()) {
          loaded = singleModelCatalog({
            ...resolveDirectStartupModel(config.modelOverrides, undefined, undefined, source.modelEnv),
            supportsComputerUse: config.supportsComputerUse,
          });
        }
        state.modelsConfig = loaded;
        const entry = loaded?.entries[loaded.active.entryIndex];
        if (loaded && entry && entry.type !== "session") {
          const mergedTools = mergeModelsConfigToolConfig(state.config.toolConfig, loaded.config.global);
          if (mergedTools) state.config.toolConfig = mergedTools;
          const model = loaded.active.model ?? "";
          Object.assign(state.config, {
            model,
            style: entry.style,
            baseURL: entry.baseURL,
            apiKey: entry.apiKey ?? "",
            providerMode: entry.type === "remote" ? "remote" : "direct",
            modelInfo:
              entry.type === "direct"
                ? (config.resolveEnvModelInfo?.(model, entry.style) ??
                  (config.modelInfo?.id === model ? config.modelInfo : undefined))
                : undefined,
            modelInfoOverride: modelInfoOverrideFor(entry, model),
            supportsComputerUse: supportsComputerUseForModel(entry, model),
          });
          await registerModelProviderForEntry(loaded);
        } else if (source.kind !== "provider") {
          state.config.modelInfo =
            config.resolveEnvModelInfo?.(state.config.model, state.config.style) ?? config.modelInfo;
        }

        state.initialized = true;

        const { model, baseURL, systemPrompt, style } = state.config;
        state.key = `::${style}::${model}::${baseURL}::${systemPrompt}`;
      },

      setHelpRequested: (help: boolean) => {
        state.helpRequested = help;
      },

      /**
       * Select a model (by `/models`) for THIS process: it updates the in-memory
       * `modelsConfig.active` and the config defaults the next agent creation uses.
       *
       * It does NOT write `models.json` (only the config editor's save path does), so a restart
       * starts a NEW session from the file's last save. The session's own choice still survives a
       * restart through `SessionData.model` (the session snapshot) when that session is resumed.
       *
       * Session entries (remote-session hosts) only update `modelsConfig.active`
       * and the display-only `config.serverModel`: the connection fields are
       * server-owned, and writing `config.model` here would flip the agent-chat
       * effect deps and tear down the live remote session. `config.serverModel`
       * is read by the status surfaces (footer/help/usage) and is deliberately
       * kept out of those deps, so it is safe to refresh after a switch.
       */
      selectModel: (entryIndex: number, model: string, entry: LoadedModelEntry) => {
        if (state.modelsConfig) {
          state.modelsConfig = {
            ...state.modelsConfig,
            active: { entryIndex, model },
          };
        }
        if (entry.type === "session") {
          state.config.serverModel = model;
          return;
        }
        state.config.model = model;
        state.config.style = entry.style;
        state.config.baseURL = entry.baseURL;
        state.config.apiKey = entry.apiKey ?? "";
        state.config.providerMode = entry.type === "remote" ? "remote" : "direct";
        state.config.supportsComputerUse = supportsComputerUseForModel(entry, model);
        state.config.modelInfoOverride = modelInfoOverrideFor(entry, model);
        state.config.modelInfo =
          entry.type === "direct" ? state.config.resolveEnvModelInfo?.(model, entry.style) : undefined;
      },

      syncSessionModel: (model: string | undefined, modelEntryIndex: number | undefined, modelEntryId?: string) => {
        if (!model) return;
        const loaded = state.modelsConfig;
        state.config.serverModel = model;
        if (!loaded) return;
        const equivalentConnection = (a: LoadedModelEntry, b: LoadedModelEntry) =>
          a.type === b.type && a.style === b.style && a.baseURL === b.baseURL && (a.apiKey ?? "") === (b.apiKey ?? "");
        const matchingModel = loaded.entries.flatMap((entry, index) => (entry.models.includes(model) ? [index] : []));
        const matchesRecordedIndex = (entry: LoadedModelEntry, candidateIndex: number) =>
          (entry.type === "session" ? entry.sourceEntryIndex : candidateIndex) === modelEntryIndex;
        const byId =
          modelEntryId === undefined
            ? []
            : matchingModel.filter((index) => modelEntryMatchesId(loaded.entries[index], modelEntryId));
        let index = -1;
        if (byId.length > 0) {
          const first = loaded.entries[byId[0]];
          if (byId.every((candidate) => equivalentConnection(loaded.entries[candidate], first))) {
            const recorded =
              modelEntryIndex === undefined
                ? -1
                : (byId.find((candidate) => matchesRecordedIndex(loaded.entries[candidate], candidate)) ?? -1);
            index = recorded >= 0 ? recorded : byId[0];
          }
        }
        // A catalog edit (rename/connection change) can change the derived entryId; fall back to the
        // recorded index when it still serves the model, then to the current active/model match.
        if (index < 0 && modelEntryIndex !== undefined) {
          const sourceIndex = loaded.entries.findIndex(
            (entry, i) => (entry.type === "session" ? entry.sourceEntryIndex : i) === modelEntryIndex
          );
          if (sourceIndex >= 0 && loaded.entries[sourceIndex]?.models.includes(model)) index = sourceIndex;
        }
        if (index < 0) {
          const active = loaded.entries[loaded.active.entryIndex];
          if (active?.models.includes(model)) index = loaded.active.entryIndex;
          else if (matchingModel.length === 1) index = matchingModel[0];
          else if (matchingModel.length > 1) {
            const connection = state.config;
            index =
              matchingModel.find((candidate) => {
                const entry = loaded.entries[candidate];
                return (
                  entry.type === "direct" &&
                  entry.style === connection.style &&
                  entry.baseURL === connection.baseURL &&
                  (entry.apiKey ?? "") === connection.apiKey
                );
              }) ?? matchingModel[0];
          }
        }
        if (index < 0 || !loaded.entries[index]) {
          // No catalog entry serves this model (e.g. a server-owned/session entry or a removed
          // entry). Keep a valid non-negative active index rather than violating the schema.
          return;
        }
        const entry = loaded.entries[index];
        const activeChanged = loaded.active.entryIndex !== index || loaded.active.model !== model;
        if (activeChanged) state.modelsConfig = { ...loaded, active: { entryIndex: index, model } };
        // Resume can adopt a different entry in core; mirror that entry's display/next-creation
        // connection when the session selection actually changed. A mere catalog edit with the same
        // active selection deliberately keeps the running session's connection fields.
        if (entry.type !== "session" && (activeChanged || state.config.model !== model)) {
          state.config.model = model;
          state.config.style = entry.style;
          state.config.baseURL = entry.baseURL;
          state.config.apiKey = entry.apiKey ?? "";
          state.config.providerMode = entry.type === "remote" ? "remote" : "direct";
          state.config.supportsComputerUse = supportsComputerUseForModel(entry, model);
          state.config.modelInfoOverride = modelInfoOverrideFor(entry, model);
          state.config.modelInfo =
            entry.type === "direct" ? state.config.resolveEnvModelInfo?.(model, entry.style) : undefined;
        }
      },

      setConfig: <K extends keyof AppConfig>(key: K, value: AppConfig[K]) => {
        state.config[key] = value;
      },

      /**
       * Adopt a freshly loaded models config (entries + active) after a mid-session
       * `models.json` rewrite. The connection fields (`config.model` / `style` /
       * `baseURL` / `apiKey`) are deliberately NOT written here: they are
       * `useAgentChat`'s rebuild deps-adjacent state and the running session keeps
       * its own connection until the user picks a model with `/models` (which
       * routes through `applyModelSelection`). `modelsConfig` is what `/models`
       * lists. The host runtime uses the same catalog for future restores.
       */
      setModelsConfig: (loaded: LoadedModelsState) => {
        state.modelsConfig = loaded;
      },

      updateConfig: (updates: Partial<AppConfig>) => {
        Object.assign(state.config, updates);
      },

      reset: () => {
        state.searchOverrides = {};
        state.config.model = "";
        state.config.style = DEFAULT_STYLE;
        state.config.baseURL = DEFAULT_LOCAL_OPENAI_BASE_URL;
        state.config.systemPrompt = "";
        state.config.initialPrompt = "";
        state.config.maxIterations = DEFAULT_AGENT_MAX_ITERATIONS;
        state.config.maxConcurrentTasks = undefined;
        state.config.apiKey = "";
        state.config.mcpConfigPath = "";
        state.config.extensionDirs = [];
        state.config.continueSession = false;
        state.config.resumeSession = "";
        state.config.serverModel = "";
        clearOptionalAppConfig(state.config);
        state.helpRequested = false;
        state.initialized = false;
        state.key = "";
      },
    }),

    withDeepSelector: false,
    withStableSelector: true,
    withNamespace: "useConfig",
  }
);

export const initConfig = async (config: Partial<AppConfig>, env?: CoreEnv): Promise<void> => {
  await useConfig.getActions().init(config, env);
};
