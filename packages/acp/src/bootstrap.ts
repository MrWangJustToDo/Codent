/**
 * Local bootstrap for the ACP host — the same model-config pipeline as the CLI's
 * local mode and the IM bridge:
 *
 *  1. CoreEnv plane: local workspace fs/shell (`createNodeEnv`, `SANDBOX_ENV`).
 *  2. Provider plane: `.agents/config/models.json` (via `loadModels`) or `.env`
 *     (MODEL / MODEL_STYLE / BASE_URL / API_KEY), then `registerModelProvider`.
 *  3. Session plane: a `CodentAgent` runtime (own env + provider + manager + host).
 *
 * `cwd` MUST be the workspace root: the local CoreEnv is built from it (`createNodeEnv`),
 * so an ACP client should spawn `codent acp` inside the workspace it wants the agent to see.
 *
 * With `--client-env` the local env stops being the whole story: each session gets a CoreEnv whose
 * filesystem and argv execution are borrowed from the ACP client (see `client-env/environment.ts`), with the
 * local env kept as the fallback for everything the client cannot serve. That env is per-session
 * (every client request carries a `sessionId`), so the runtime is per-session too.
 */

import { RequestError } from "@agentclientprotocol/sdk";
import {
  AGENT_DATA_DIR,
  buildDefaultSystemPrompt,
  CodentAgent,
  createDirectModelProvider,
  getModelProvider,
  loadModels,
  MAX_AGENT_ITERATIONS,
  mergeModelsConfigToolConfig,
  registerCoreEnv,
  registerModelProvider,
  registerModelProviderForEntry,
  resolveModelConfig,
  resolveModelConfigFromProvider,
  resolveModelConnectionFromEnv,
  websearchToolConfigFromEnv,
} from "@codent/core";
import { createNodeEnv } from "@codent/node";
import { stat as statPath } from "node:fs/promises";

import { createAcpClientEnv } from "./client-env/environment.js";
import { resolveRoot } from "./wire/paths.js";

import type {
  AcpAgentDefaults,
  AcpAgentOptions,
  AcpSessionRuntime,
  AcpClientEnvFactoryContext,
} from "./agent/options.js";
import type {
  AgentSessionHost,
  ModelProvider,
  ModelStyle,
  ModelCatalogRead,
  LoadedModelEntry,
  SessionMeta,
} from "@codent/core";

/**
 * Explicit model connection for a directly-configured launch
 * (`codent acp --model … --base-url … --api-key …`). When `model` is set it is
 * authoritative and the on-disk `.agents/config/models.json` is skipped.
 */
export interface AcpModelOverride {
  model?: string;
  style?: ModelStyle;
  baseURL?: string;
  apiKey?: string;
  /** Remote model provider URL (`--remote-provider` / REMOTE_PROVIDER). When
   *  set, the provider server holds the LLM keys and supplies the model —
   *  orthogonal to the local CoreEnv, so no explicit `model` is required. */
  remoteProvider?: string;
}

export interface LocalAcpBootstrap {
  host: AgentSessionHost;
  defaults: AcpAgentDefaults;
  rootPath: string;
  /**
   * The runtime's model read (the ONE `loadModels` result) — the host projects it.
   *
   * Present on every path that resolved a model, and every plane yields a read: `models.json` its
   * entries, while the flags and `.env` planes yield a SINGLE-entry read (that connection is the
   * only one reachable). The list is
   * process-wide (one config file), while the *current* model is per-session — see
   * `session/session-config-options.ts`.
   */
  models?: ModelCatalogRead;
  /** The entry the resolved default model came from — seeds a new session's recorded entry. */
  modelsDefaultEntryIndex?: number;
  /**
   * Build a runtime for one session's workspace root. Always present: `cwd` is the session root in
   * ACP, so even without `--client-env` a session whose `cwd` differs needs its own CoreEnv.
   */
  createSessionHost?: (context: AcpClientEnvFactoryContext) => Promise<AcpSessionRuntime>;
  /** Enumerate persisted sessions for a `session/list` root other than the process default. */
  listPersistedSessionsAt?: (rootPath: string) => Promise<SessionMeta[]>;
  /** Delete a persisted session in a root other than the process default. */
  deleteSessionAt?: (rootPath: string, sessionId: string) => Promise<boolean>;
}

/** Register CoreEnv + model provider and return a local host + defaults. */
export async function bootstrapLocalAcp(
  options: {
    cwd?: string;
    /**
     * `--sandbox`: the launch mode, already resolved by the entry point (flag > `SANDBOX_ENV` >
     * `local`). Omitted ⇒ the same env fallback here, so an embedder keeps the old behaviour.
     */
    sandbox?: "local" | "native";
    model?: AcpModelOverride;
    /** `--client-env`: build each session's env from the ACP client's fs/terminal capabilities. */
    clientEnv?: boolean;
    /** `--system` / `-s`: replaces the built-in prompt for this root (see `SessionCreation.systemPrompt` in `agent/session-creation.ts`). */
    systemPrompt?: string;
    /** `--max-iterations`: per-session agent-loop budget; default is core's schema default. */
    maxIterations?: number;
    /** `--max-concurrent-tasks`: cap on parallel `task` subagents per session. */
    maxConcurrentTasks?: number;
    /** `--extension-dirs`: extra extension directories for every session. */
    extensionDirs?: string[];
    /** `--mcp-config`: MCP config file for every session. */
    mcpConfigPath?: string;
  } = {}
): Promise<LocalAcpBootstrap> {
  // Normalized to absolute HERE, at the boundary that accepts a caller-supplied `cwd`: everything
  // downstream assumes an absolute root (see `wire/paths.ts`), and a relative one would quietly make
  // `toWirePath` resolve against `process.cwd()` — the very fallback that file forbids. The other
  // boundary that takes a root is `createAcpAgent({ rootPath })`, which uses the same helper.
  const rootPath = resolveRoot(options.cwd);
  // The FLAG vocabulary is `local|native` (what a user types); the CoreEnv mode is `os|native`.
  const sandboxMode = options.sandbox ?? (process.env.SANDBOX_ENV === "native" ? "native" : "local");
  const sandboxEnvMode = sandboxMode === "native" ? "native" : "os";
  const env = createNodeEnv({ rootPath, mode: sandboxEnvMode });
  registerCoreEnv(env);

  let provider: ModelProvider | undefined;
  let model: string | undefined;
  let style: ModelStyle | undefined;
  let baseURL: string | undefined;
  let apiKey: string | undefined;
  let modelInfo: AcpAgentDefaults["modelInfo"];
  // Websearch secrets come from BOTH planes, exactly as in the TUI: `.env` (mapped once, in
  // core) wins per field, and the workspace file's `global.toolConfig` fills the gaps. Keeping the
  // raw `global` block here lets the shared merge helper read it at the end of this function.
  let fileToolGlobal: { toolConfig?: { provider?: string; [key: string]: unknown } } | undefined;
  // The flags path deliberately skips `models.json`, and both it and the `.env` plane resolve ONE
  // connection — so neither can offer a choice, and both record a single-entry catalog below.
  /** The one model CATALOG every plane produces; carried by the runtime and projected by the host. */
  let models: ModelCatalogRead | undefined;
  /** The entry that plane's DEFAULT model came from — a seed for a new session, not a selection. */
  let modelsDefaultEntryIndex: number | undefined;
  /** The runtime's read is the catalog; `loaded.active` is only the default a new session is seeded with. */
  const catalogOf = (loaded: { entries: LoadedModelEntry[] }): ModelCatalogRead => ({ entries: loaded.entries });
  /**
   * The flags / `.env` planes: the model is decided outside `models.json`, so the read is ONE entry naming
   * it. That is what lets both model surfaces exist (single fixed value) instead of vanishing.
   */
  const singleModelRead = (c: {
    model: string;
    style: ModelStyle;
    baseURL?: string;
    apiKey?: string;
    supportsComputerUse?: boolean;
  }): ModelCatalogRead => ({
    entries: [
      {
        type: "direct",
        style: c.style,
        baseURL: c.baseURL ?? "",
        ...(c.apiKey ? { apiKey: c.apiKey } : {}),
        models: [c.model],
        ...(c.supportsComputerUse !== undefined ? { supportsComputerUse: c.supportsComputerUse } : {}),
      },
    ],
  });

  if (options.model?.remoteProvider) {
    // Remote provider plane: the server holds the keys and supplies the model,
    // so no explicit `--model` is needed. Mirrors the TUI's remote-provider
    // branch in the release host — CoreEnv stays local, only the provider is
    // remote. `createRemoteProvider` lives in core (global fetch only).
    // ONE pipeline: `loadModels({ kind: "provider" })` asks `/api/provider/info` and builds the entry the
    // client needs (proxy baseURL + sentinel key) *with its selectable list*. The previous branch called
    // `createRemoteProvider` directly, got a connection and no list — which is why this plane had no model
    // selector at all until the host grew a fallback.
    const loaded = await loadModels({ kind: "provider", serverUrl: options.model.remoteProvider });
    if (!loaded) throw new Error(`The provider server at ${options.model.remoteProvider} returned no model info`);
    await registerModelProviderForEntry(loaded);
    provider = getModelProvider();
    const fromProvider = await resolveModelConfigFromProvider({}, provider);
    models = catalogOf(loaded);
    modelsDefaultEntryIndex = loaded.active.entryIndex;
    model = fromProvider.connection.model;
    style = fromProvider.connection.style;
    baseURL = fromProvider.connection.baseURL;
    apiKey = fromProvider.connection.apiKey;
    modelInfo = fromProvider.modelInfo;
  } else if (
    // ANY explicit model flag isolates this session from models.json — the TUI's `modelExplicit`
    // rule. Testing only `model` meant `codent acp --api-key sk-XXX` (or `--base-url`, `--style`)
    // silently fell into the file branch and lost the flag, while the same command in the TUI
    // honoured it. A flag that cannot take effect is worse than one that errors.
    options.model?.model?.trim() ||
    options.model?.style ||
    options.model?.baseURL ||
    options.model?.apiKey
  ) {
    // Explicit CLI override: the flags are authoritative and the on-disk models.json is
    // skipped — same isolation as the TUI's `--model` startup.
    //
    // A flag OVERRIDES the environment, it does not replace it: `--api-key` alone keeps `MODEL` from
    // `.env`. `resolveModelConfig` reads no environment, so the merge happens through the ONE
    // resolver that already encodes that precedence — otherwise a flags-only call resolved an empty
    // model and the process died on "requires a model" even though `.env` named one.
    const envConnection = resolveModelConnectionFromEnv(process.env, {
      model: options.model?.model,
      style: options.model?.style,
      baseURL: options.model?.baseURL,
      apiKey: options.model?.apiKey,
    });
    const { connection, modelInfo: resolvedInfo } = await resolveModelConfig({
      model: envConnection.model,
      style: envConnection.style,
      baseURL: envConnection.baseURL,
      apiKey: envConnection.apiKey,
      ...(envConnection.supportsComputerUse !== undefined
        ? { supportsComputerUse: envConnection.supportsComputerUse }
        : {}),
    });
    modelInfo = resolvedInfo;
    provider = createDirectModelProvider({
      model: connection.model,
      style: connection.style,
      baseURL: connection.baseURL,
      apiKey: connection.apiKey,
      ...(envConnection.supportsComputerUse !== undefined
        ? { supportsComputerUse: envConnection.supportsComputerUse }
        : {}),
    });
    registerModelProvider(provider);
    model = connection.model;
    style = connection.style;
    baseURL = connection.baseURL;
    apiKey = connection.apiKey;
    models = singleModelRead({
      model: connection.model,
      style: connection.style,
      baseURL: connection.baseURL,
      apiKey: connection.apiKey,
      ...(envConnection.supportsComputerUse !== undefined
        ? { supportsComputerUse: envConnection.supportsComputerUse }
        : {}),
    });
    modelsDefaultEntryIndex = 0;
  } else {
    try {
      const loaded = await loadModels({ kind: "file", env });
      if (loaded) {
        // The file's `global.toolConfig` fills the gaps left by `.env` (see the merge below), the
        // same precedence the TUI applies. Runtime knobs are NOT in the file (see
        // `ModelsConfigGlobal`): the prompt comes from `--system`, the budget from
        // `--max-iterations`.
        if (loaded.config.global?.toolConfig) fileToolGlobal = loaded.config.global;
        const entry = loaded.entries[loaded.active.entryIndex];
        const activeModel = loaded.active.model ?? entry?.models[0] ?? "";
        if (entry && activeModel) {
          await registerModelProviderForEntry(loaded);
          provider = getModelProvider();
          const fromProvider = await resolveModelConfigFromProvider({}, provider);
          model = fromProvider.connection.model;
          style = fromProvider.connection.style;
          baseURL = fromProvider.connection.baseURL;
          apiKey = fromProvider.connection.apiKey;
          modelInfo = fromProvider.modelInfo;
          models = catalogOf(loaded);
          modelsDefaultEntryIndex = loaded.active.entryIndex;
        }
      }
    } catch {
      // Corrupt/unreadable models.json — fall back to `.env`.
    }

    if (!model) {
      // Same mapping as the TUI: core parses `MODEL_STYLE` (trim + lowercase) instead of this file's
      // old exact-match copy, which turned `Anthropic` into the default `openai` here only.
      const connection = resolveModelConnectionFromEnv(process.env);
      if (connection.model?.trim()) {
        const resolved = await resolveModelConfig({
          model: connection.model,
          style: connection.style,
          baseURL: connection.baseURL,
          apiKey: connection.apiKey,
          ...(connection.supportsComputerUse !== undefined
            ? { supportsComputerUse: connection.supportsComputerUse }
            : {}),
        });
        modelInfo = resolved.modelInfo;
        provider = createDirectModelProvider({
          model: connection.model,
          style: connection.style,
          baseURL: connection.baseURL,
          apiKey: connection.apiKey,
          ...(connection.supportsComputerUse !== undefined
            ? { supportsComputerUse: connection.supportsComputerUse }
            : {}),
        });
        registerModelProvider(provider);
        model = connection.model;
        style = connection.style;
        baseURL = connection.baseURL;
        apiKey = connection.apiKey;
        models = singleModelRead({
          model: connection.model,
          style: connection.style,
          baseURL: connection.baseURL,
          apiKey: connection.apiKey,
          ...(connection.supportsComputerUse !== undefined
            ? { supportsComputerUse: connection.supportsComputerUse }
            : {}),
        });
        // Same single entry as the flag plane: record it, or a session can only first-match a
        // duplicated model id when it advertises the selector.
        modelsDefaultEntryIndex = 0;
      }
    }
  }

  if (!model?.trim()) {
    throw new Error(
      `ACP host requires a model — pass --model (with --base-url / --api-key), set \`${AGENT_DATA_DIR}/config/models.json\`, or set MODEL/BASE_URL/API_KEY in .env.`
    );
  }

  if (
    options.maxIterations !== undefined &&
    (!Number.isInteger(options.maxIterations) ||
      options.maxIterations < 1 ||
      options.maxIterations > MAX_AGENT_ITERATIONS)
  ) {
    throw new Error(`--max-iterations must be an integer between 1 and ${MAX_AGENT_ITERATIONS}.`);
  }

  const agent = await CodentAgent.create({
    env,
    ...(provider ? { provider } : {}),
    ...(models ? { models } : {}),
    ownsEnv: true,
  });

  // One runtime per session. Without `--client-env` it is still needed when the session's `cwd`
  // differs from the process default: ACP's `cwd` is the session workspace root, so its `.agents`,
  // relative paths and tools must be rooted there. The default root reuses the boot runtime, so a
  // client that never sends another `cwd` pays nothing.
  const createSessionHost = async (context: AcpClientEnvFactoryContext): Promise<AcpSessionRuntime> => {
    const isDefaultRoot = context.rootPath === rootPath;

    // ACP's `cwd` is a real directory. Refuse an unusable one here, before any session or env is
    // created: a root that does not exist would otherwise produce a session whose every read
    // fails later (and whose instruction loader silently reports "no docs").
    if (!isDefaultRoot) {
      let info;
      try {
        info = await statPath(context.rootPath);
      } catch {
        throw RequestError.invalidParams(undefined, `cwd is not an accessible directory: ${context.rootPath}`);
      }
      if (!info.isDirectory()) {
        throw RequestError.invalidParams(undefined, `cwd is not a directory: ${context.rootPath}`);
      }
    }

    // No per-session env needed: the default root and no client-backed fs.
    if (!options.clientEnv && isDefaultRoot) return { host: agent.host, dispose: async () => undefined };

    // A non-default root needs its own runtime even without `--client-env`. Build it first so
    // `getEnv()` gives us the resolved fallback the client-backed env (when enabled) borrows.
    const localAgent =
      options.clientEnv && isDefaultRoot
        ? undefined
        : await CodentAgent.create({
            env: createNodeEnv({ rootPath: context.rootPath, mode: sandboxEnvMode }),
            ...(provider ? { provider } : {}),
            ...(models ? { models } : {}),
            ownsEnv: true,
          });

    if (!options.clientEnv) {
      // `localAgent` is defined here: the default-root case returned above.
      return {
        host: localAgent!.host,
        dispose: () => localAgent!.dispose(),
      };
    }

    const caps = {
      readTextFile: Boolean(context.clientCapabilities?.fs?.readTextFile),
      writeTextFile: Boolean(context.clientCapabilities?.fs?.writeTextFile),
      terminal: Boolean(context.clientCapabilities?.terminal),
    };
    // The capability matrix and every fallback decision are logged (no values, just the shape):
    // a tool route that looks wrong is nearly always a capability the client never declared.
    process.stderr.write(
      `[codent-acp] client-env capabilities: ` +
        `readTextFile=${caps.readTextFile} writeTextFile=${caps.writeTextFile} terminal=${caps.terminal}\n`
    );
    const fallback = localAgent ? localAgent.getEnv() : agent.getEnv();
    const clientEnv = createAcpClientEnv({
      client: context.client,
      sessionId: context.sessionId,
      // The SESSION root, not the process default: `.agents/**` and out-of-workspace routing are
      // judged against the workspace this session actually serves.
      rootPath: context.rootPath,
      // The session's local env (the boot env for the default root), already resolved (`getEnv()`
      // applies the defaults), so the client-backed env inherits this process's fs/path/exec
      // behaviour for everything it does not delegate.
      fallback,
      caps,
      log: (message) => process.stderr.write(`[codent-acp] ${message}\n`),
    });
    const sessionAgent = await CodentAgent.create({
      env: clientEnv,
      ...(provider ? { provider } : {}),
      ...(models ? { models } : {}),
      // The client-backed env borrows its fallback: disposing this runtime must not tear down an
      // env another session (or the boot runtime) still depends on. `localAgent` is ours.
      ownsEnv: false,
    });
    return {
      host: sessionAgent.host,
      dispose: async () => {
        await sessionAgent.dispose();
        if (localAgent) await localAgent.dispose();
      },
      // Surfaced so the approval policy can ask this env the only question that matters:
      // would a write to this path actually leave the process?
      clientEnv,
    };
  };

  // A `session/list` / `session/delete` request carries no session runtime of its own; for a root
  // other than the process default, build a short-lived one over that root and release it.
  const withRootHost = async <T>(root: string, run: (host: AgentSessionHost) => Promise<T>): Promise<T> => {
    if (root === rootPath) return run(agent.host);
    const rootEnv = createNodeEnv({ rootPath: root, mode: sandboxEnvMode });
    const rootAgent = await CodentAgent.create({
      env: rootEnv,
      ...(provider ? { provider } : {}),
      ...(models ? { models } : {}),
      ownsEnv: true,
    });
    try {
      return await run(rootAgent.host);
    } finally {
      await rootAgent.dispose();
    }
  };

  const listPersistedSessionsAt = agent.host.listPersistedSessions
    ? async (root: string): Promise<SessionMeta[]> =>
        withRootHost(root, (host) => host.listPersistedSessions?.() ?? Promise.resolve([]))
    : undefined;

  const deleteSessionAt = agent.host.deleteSession
    ? async (root: string, sessionId: string): Promise<boolean> =>
        withRootHost(root, async (host) => (await host.deleteSession?.(sessionId)) ?? false)
    : undefined;

  // Websearch config for every session: `.env` (per-field winner) over the workspace file.
  const toolConfig = mergeModelsConfigToolConfig(websearchToolConfigFromEnv(process.env), fileToolGlobal);

  return {
    host: agent.host,
    rootPath,
    // Read back from the runtime: the ONE source, not the local variable that fed it.
    ...(agent.readModels() ? { models: agent.readModels()! } : {}),
    ...(modelsDefaultEntryIndex !== undefined ? { modelsDefaultEntryIndex } : {}),
    createSessionHost,
    ...(listPersistedSessionsAt ? { listPersistedSessionsAt } : {}),
    ...(deleteSessionAt ? { deleteSessionAt } : {}),
    defaults: {
      model,
      ...(style ? { modelStyle: style } : {}),
      ...(baseURL ? { modelBaseURL: baseURL } : {}),
      ...(apiKey ? { modelApiKey: apiKey } : {}),
      ...(modelInfo ? { modelInfo } : {}),
      ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
      ...(options.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: options.maxConcurrentTasks } : {}),
      ...(options.extensionDirs?.length ? { extensionDirs: options.extensionDirs } : {}),
      ...(options.mcpConfigPath ? { mcpConfigPath: options.mcpConfigPath } : {}),
      ...(toolConfig ? { toolConfig } : {}),
      // `--system` overrides the built-in prompt for the process root. A session whose `cwd`
      // differs gets a prompt rebuilt from THAT workspace (see `SessionCreation.systemPrompt`), which is
      // why the override is carried here rather than as one string for every root.
      systemPrompt: options.systemPrompt?.trim() ? options.systemPrompt : await buildDefaultSystemPrompt(),
    },
  };
}

/** Build the full option set by bootstrapping locally. */
export async function bootstrapAcpAgent(
  options: {
    cwd?: string;
    sandbox?: "local" | "native";
    version?: string;
    model?: AcpModelOverride;
    /** `--client-env`: borrow the client's fs/terminal for each session. */
    clientEnv?: boolean;
    /** `--system` / `-s`: overrides the built-in system prompt for the process root. */
    systemPrompt?: string;
    /** `--max-iterations`: per-session agent-loop budget (1..MAX_AGENT_ITERATIONS). */
    maxIterations?: number;
    /** `--max-concurrent-tasks`: cap on parallel `task` subagents per session. */
    maxConcurrentTasks?: number;
    /** `--extension-dirs`: extra extension directories for every session. */
    extensionDirs?: string[];
    /** `--mcp-config`: MCP config file for every session. */
    mcpConfigPath?: string;
  } = {}
): Promise<AcpAgentOptions> {
  const boot = await bootstrapLocalAcp(options);
  return {
    host: boot.host,
    defaults: boot.defaults,
    rootPath: boot.rootPath,
    ...(boot.models ? { models: boot.models } : {}),
    ...(boot.modelsDefaultEntryIndex !== undefined ? { modelsDefaultEntryIndex: boot.modelsDefaultEntryIndex } : {}),
    // Both entry points forward their own package version, so `agentInfo.version` is the real
    // host version instead of the `"0.0.1"` fallback.
    ...(options.version ? { version: options.version } : {}),
    ...(boot.createSessionHost ? { createSessionHost: boot.createSessionHost } : {}),
    ...(boot.listPersistedSessionsAt ? { listPersistedSessionsAt: boot.listPersistedSessionsAt } : {}),
    ...(boot.deleteSessionAt ? { deleteSessionAt: boot.deleteSessionAt } : {}),
  };
}
