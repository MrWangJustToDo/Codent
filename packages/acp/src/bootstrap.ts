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
  createModelProviderForEntry,
  loadModels,
  MAX_AGENT_ITERATIONS,
  mergeModelsConfigToolConfig,
  modelInfoOverrideFor,
  registerCoreEnv,
  registerModelProvider,
  resolveModelConfig,
  resolveModelConfigFromProvider,
  readModelEnvFields,
  resolveDirectStartupModel,
  singleModelCatalog,
  websearchToolConfigFromEnv,
} from "@codent/core";
import { createNodeEnv, resolveStartupEnvModelInfo } from "@codent/node";
import { stat as statPath } from "node:fs/promises";

import { createAcpClientEnv } from "./client-env/environment.js";
import { resolveRoot } from "./wire/paths.js";

import type {
  AcpAgentDefaults,
  AcpAgentOptions,
  AcpSessionRuntime,
  AcpClientEnvFactoryContext,
} from "./agent/options.js";
import type { AgentSessionHost, ModelProvider, ModelStyle, ModelCatalogRead, SessionMeta } from "@codent/core";

/**
 * Explicit model connection fields override matching fields from models.json; unspecified fields
 * still inherit from the active file entry and then `.env`.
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
   * Present on every path that resolved a model: `models.json` provides its entries (with explicit
   * flags and `.env` overlaid), while a host with no file catalog falls back to a SINGLE-entry
   * env/flags read. The list is process-wide (one config file), while the *current* model is
   * per-session — see `session/session-config-options.ts`.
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
  const remoteProvider = options.model?.remoteProvider;
  const createLocalEnv = (root: string) =>
    createNodeEnv({ rootPath: root, mode: sandboxEnvMode, localImageGeneration: !remoteProvider });
  const env = createLocalEnv(rootPath);
  registerCoreEnv(env);

  let provider: ModelProvider | undefined;
  let model: string | undefined;
  let style: ModelStyle | undefined;
  let baseURL: string | undefined;
  let apiKey: string | undefined;
  let modelInfo: AcpAgentDefaults["modelInfo"];
  const modelEnv = { ...process.env };
  const resolveEnvModelInfo = (model: string, style: ModelStyle) => resolveStartupEnvModelInfo(modelEnv, model, style);
  // Websearch secrets come from BOTH planes, exactly as in the TUI: `.env` (mapped once, in
  // core) wins per field, and the workspace file's `global.toolConfig` fills the gaps. Keeping the
  // raw `global` block here lets the shared merge helper read it at the end of this function.
  let fileToolGlobal: { toolConfig?: { provider?: string; [key: string]: unknown } } | undefined;
  /** The one model CATALOG every plane produces; carried by the runtime and projected by the host. */
  let models: ModelCatalogRead | undefined;
  const envConnection = readModelEnvFields(modelEnv);
  const loaded = remoteProvider
    ? await loadModels({ kind: "provider", serverUrl: remoteProvider })
    : await loadModels({ kind: "file", env, modelEnv: envConnection, modelFlags: options.model }).catch(() => null);
  if (loaded && !remoteProvider) {
    fileToolGlobal = loaded.config.global;
  }
  const entry = loaded?.entries[loaded.active.entryIndex];
  if (entry?.type === "remote") {
    provider = createModelProviderForEntry(entry, loaded?.active.model);
    const resolved = await resolveModelConfigFromProvider({ model: loaded?.active.model }, provider);
    ({ model, style, baseURL, apiKey } = resolved.connection);
    modelInfo = resolved.modelInfo;
  } else {
    const connection = entry
      ? { model: loaded?.active.model ?? "", style: entry.style, baseURL: entry.baseURL, apiKey: entry.apiKey ?? "" }
      : resolveDirectStartupModel(options.model, undefined, undefined, envConnection);
    const supportsComputerUse = entry?.supportsComputerUse;
    const resolved = await resolveModelConfig({
      ...connection,
      supportsComputerUse,
      modelInfoOverride: modelInfoOverrideFor(entry, connection.model),
      modelInfo: resolveEnvModelInfo(connection.model, connection.style),
    });
    ({ model, style, baseURL, apiKey } = resolved.connection);
    modelInfo = resolved.modelInfo;
    provider = createDirectModelProvider({ ...connection, supportsComputerUse });
    if (!loaded) models = { entries: singleModelCatalog({ ...connection, supportsComputerUse }).entries };
  }
  if (loaded) models = { entries: loaded.entries };
  const modelsDefaultEntryIndex = loaded?.active.entryIndex ?? 0;
  registerModelProvider(provider);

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
    resolveEnvModelInfo,
    restoreModelAcrossProviders: !!loaded && !remoteProvider,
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
            env: createLocalEnv(context.rootPath),
            ...(provider ? { provider } : {}),
            ...(models ? { models } : {}),
            resolveEnvModelInfo,
            restoreModelAcrossProviders: !!loaded && !remoteProvider,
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
      resolveEnvModelInfo,
      restoreModelAcrossProviders: !!loaded && !remoteProvider,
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
    const rootEnv = createLocalEnv(root);
    const rootAgent = await CodentAgent.create({
      env: rootEnv,
      ...(provider ? { provider } : {}),
      ...(models ? { models } : {}),
      resolveEnvModelInfo,
      restoreModelAcrossProviders: !!loaded && !remoteProvider,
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

  const catalog = agent.readModels();
  return {
    host: agent.host,
    rootPath,
    // Read back from the runtime: the ONE source, not the local variable that fed it.
    ...(catalog ? { models: catalog } : {}),
    modelsDefaultEntryIndex,
    createSessionHost,
    ...(listPersistedSessionsAt ? { listPersistedSessionsAt } : {}),
    ...(deleteSessionAt ? { deleteSessionAt } : {}),
    defaults: {
      model,
      ...(style ? { modelStyle: style } : {}),
      ...(baseURL ? { modelBaseURL: baseURL } : {}),
      ...(apiKey !== undefined ? { modelApiKey: apiKey } : {}),
      ...(provider ? { providerMode: (await provider.getConnection()).mode } : {}),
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
