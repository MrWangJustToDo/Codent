/**
 * Agent Session HTTP plane — same contract as LocalAgentSession (REST + SSE).
 * Distinct from CoreEnv workspace routes under `/api/fs`, `/api/command`, etc.
 *
 * Remount support: the server keeps per-agent command snapshots derived from each
 * agent's `AgentStreamHub` and serves task/compact summary snapshots so a reconnecting
 * client can reconstruct in-flight state.
 *
 * Runtime imports from `@codent/core` are dynamic so server dts bundling does not
 * pull TanStack AI types into the CoreEnv server entry.
 */

import { Hono } from "hono";
import { compress } from "hono/compress";
import { streamSSE } from "hono/streaming";
import { z } from "zod";

import { loadServerModelsConfig } from "../load-models-config.js";
import { createMessagesDeltaWriter } from "../messages-delta.js";
import { getServerEnv, getServerManager } from "../server-runtime.js";

import { collectAllowedModels, modelNotAllowedMessage, readServerModelEnv } from "./provider.js";

import type {
  AgentSession,
  AgentSessionChannel,
  AgentSessionCommand,
  AgentSessionCreateOptions,
  McpServerConfig,
  ModelInfo,
  ModelsConfigEntry,
  ModelStyle,
} from "@codent/core";

/**
 * `AgentSession` with only its snapshot payload erased.
 *
 * `AgentSessionSnapshot.messages` is `UIMessage[]` from `@tanstack/ai`, and this file
 * exports the Hono route object — whose type is *inferred* from its handlers. A
 * `getSnapshot(): AgentSessionSnapshot` reachable through those handlers makes the route
 * type unnameable without `@codent/core/node_modules/@tanstack/ai` (TS2742, "cannot be named
 * without a reference to … This is likely not portable"), which would break the emitted
 * declaration of a published entry (`@codent/server` → `dist/index.d.mts`).
 *
 * Only the snapshot is erased. `dispatch` / `subscribe` keep their core types, so a command
 * is still checked against the discriminated union and the `tool` channel payload is still
 * narrowed by its discriminant — the earlier hand-written `SessionLike` erased all of it and
 * needed `as unknown as` at every crossing.
 *
 * `AgentSession` still satisfies this (a snapshot is an `unknown`), so no cast is needed at
 * the `createLocalAgentSession` call site.
 */
interface SessionWithErasedSnapshot extends Omit<AgentSession, "getSnapshot"> {
  getSnapshot(): unknown;
}

const sessions = new Map<string, SessionWithErasedSnapshot>();

/**
 * Drop cache entries whose agent no longer exists in the manager. The map is only pruned by the
 * DELETE route, while an agent can be destroyed by other paths (`destroyAgent`, an owner-session
 * conflict, host teardown) — and a cached handle retains the whole agent graph.
 */
function pruneDeadSessions(): void {
  const manager = getServerManager();
  for (const id of [...sessions.keys()]) {
    if (!manager.getAgent(id)) sessions.delete(id);
  }
}

/**
 * Disconnect recovery: when the last SSE subscriber leaves, a run can keep
 * going (or park in `waiting`/`awaiting_user` with nobody able to answer).
 * After a grace period (covers the client's 500ms-30s reconnect backoff) a
 * still-active session gets `{ type: "stop" }` so the run is finalized, the
 * pump drains and the disk session ownership lock is releasable again.
 */
const SSE_STOP_GRACE_MS = 30_000;
// Statuses that still have a PRODUCER to release. A parked run (`waiting` / `awaiting_user`) has
// none: its only producer is the user, so an idle SSE timeout used to `stop` it and persist the
// pending approval as "Cancelled by user." — a 30s network blip silently answered a question the
// user never saw.
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set(["running", "thinking", "responding", "compacting"]);
const sseClients = new Map<string, number>();
const sseStopTimers = new Map<string, ReturnType<typeof setTimeout>>();

function hasActiveRun(session: SessionWithErasedSnapshot): boolean {
  const status = (session.getSnapshot() as { status?: string } | null | undefined)?.status;
  return status != null && ACTIVE_RUN_STATUSES.has(status);
}

function scheduleIdleStop(id: string, session: SessionWithErasedSnapshot): void {
  if (sseStopTimers.has(id)) return;
  const timer = setTimeout(() => {
    sseStopTimers.delete(id);
    if ((sseClients.get(id) ?? 0) > 0) return;
    if (!hasActiveRun(session)) return;
    diag(`no SSE subscribers for ${id} with active run — dispatching stop`);
    void session.dispatch({ type: "stop" }).catch(() => {});
  }, SSE_STOP_GRACE_MS);
  sseStopTimers.set(id, timer);
}

function clearIdleStop(id: string): void {
  const timer = sseStopTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    sseStopTimers.delete(id);
  }
}

/** Verbose per-request diagnostics — enable with AGENT_SESSION_DEBUG=1. */
const AGENT_SESSION_DEBUG = process.env.AGENT_SESSION_DEBUG === "1";

function diag(message: string): void {
  if (AGENT_SESSION_DEBUG) console.log(`[agent-diag] ${message}`);
}

const createBodySchema = z.object({
  name: z.string().optional(),
  // Optional: when omitted (or empty), the server falls back to its own `.env`
  // provider so a `--remote-session` client needs no local keys or model.
  model: z.string().optional(),
  style: z.string().optional(),
  baseURL: z.string().optional(),
  apiKey: z.string().optional(),
  systemPrompt: z.string().optional(),
  maxIterations: z.number().int().positive().optional(),
  maxConcurrentTasks: z.number().optional(),
  /** Model-stream idle guard while a tool call waits for its arguments; `0` disables it. */
  streamStallTimeoutMs: z.number().int().nonnegative().optional(),
  // Loose here on purpose: `AgentConfigSchema` owns the bounds/enums, and a violation is mapped to
  // a 400 below. Duplicating them in this schema would be a second source of truth.
  temperature: z.number().optional(),
  maxTokens: z.number().int().optional(),
  reasoningEffort: z.string().optional(),
  compaction: z.record(z.string(), z.unknown()).optional(),
  skillDirs: z.array(z.string()).optional(),
  lazyToolsConfig: z.record(z.string(), z.unknown()).optional(),
  agentDocFilenames: z.array(z.string()).optional(),
  agentDocLoadOverride: z.boolean().optional(),
  extensionLlm: z
    .object({
      callsPerRun: z.number().int().positive().optional(),
      maxOutputTokens: z.number().int().positive().optional(),
    })
    .optional(),
  mcpConfigPath: z.string().optional(),
  mcpServers: z.record(z.string(), z.unknown()).optional(),
  extensionDirs: z.array(z.string()).optional(),
  builtins: z
    .object({
      lsp: z.boolean().optional(),
      skills: z.boolean().optional(),
      memory: z.boolean().optional(),
      mcp: z.boolean().optional(),
      codeMode: z.boolean().optional(),
      // Computer use drives THIS machine's screen, so the toggle has to survive the wire: dropping it
      // here (zod strips unknown keys) would make `computerUse: false` a no-op over `--remote-session`.
      computerUse: z.boolean().optional(),
      // Same rule: a remote client's `commitAttribution: false` must reach the server's agent, or the
      // trailer is silently added to commits a host had turned off.
      commitAttribution: z.boolean().optional(),
      // Hooks run repo-controlled shell commands, so only the ENABLE/DISABLE flag crosses the wire.
      // `hooks.path` is deliberately not accepted: a client that could name the server's config file
      // would gain command execution on the server that skips approval entirely — a strictly wider
      // capability than the agent's own `run_command`, whose calls the client at least sees.
      hooks: z.boolean().optional(),
    })
    .optional(),
  modelInfo: z.record(z.string(), z.unknown()).optional(),
  continueSession: z.boolean().optional(),
  resumeSessionId: z.string().optional(),
  // Websearch secrets / provider preference for the server-side agent loop. Like the
  // model `apiKey` above, this is write-only: it is never echoed in the snapshot.
  toolConfig: z
    .object({
      websearch: z
        .object({
          braveApiKey: z.string().optional(),
          exaApiKey: z.string().optional(),
          parallelApiKey: z.string().optional(),
          tavilyApiKey: z.string().optional(),
          provider: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});

/**
 * Loose envelope for `POST /:id/command`.
 *
 * The command itself is validated by core's typed dispatch (`AgentSessionCommand` is a
 * discriminated union), but the BODY has to be an object with a string `type` first: `null`, an
 * array or a JSON scalar reached `command.type` and threw a TypeError → 500 instead of a 400.
 * `passthrough` keeps every command-specific field.
 */
const commandBodySchema = z.object({ type: z.string().min(1) }).passthrough();

async function loadCore() {
  return import("@codent/core");
}

/**
 * Every style, keyed by `ModelStyle`.
 *
 * A `Record<ModelStyle, true>` rather than an array literal, because that is the shape TypeScript
 * refuses to accept once core adds a style: a bare list would keep compiling and silently start
 * treating the new style as "not a style" on this plane, while `coding` it as a record is a
 * compile error until it is listed. It is a local table (not core's `MODEL_STYLES`) only because
 * this file keeps its core RUNTIME imports dynamic — see the header comment.
 */
const MODEL_STYLE_GUARD: Record<ModelStyle, true> = { openai: true, anthropic: true, responses: true };

function isModelStyle(value: unknown): value is ModelStyle {
  return typeof value === "string" && Object.hasOwn(MODEL_STYLE_GUARD, value);
}

/**
 * Resolve a model against the **server's** own connection.
 *
 * `--remote-session` clients never send upstream credentials — the server picks the connection from
 * its own models.json (the direct entry containing the model) or falls back to its `.env` provider.
 *
 * Shared by session creation and `model.set`, which used to disagree: creation trusted whatever
 * connection the request carried, so `--model X` alone (no `--base-url` / `--api-key`) sent the
 * client's resolved defaults — `https://api.openai.com/v1` with an empty key — and overrode the
 * server's provider. That is a 401 at best and the client's own key in plaintext at worst, and it is
 * the exact inverse of what `model.set` documented.
 */
async function resolveServerModelConnection(model: string, style?: ModelStyle) {
  const { resolveModelConfig, resolveModelConnection } = await loadCore();
  const config = await loadServerModelsConfig();
  const envConnection = readServerModelEnv();
  const entry = (config?.models ?? []).find(
    (e): e is Extract<ModelsConfigEntry, { type: "direct" }> => e.type === "direct" && !!e.models?.includes(model)
  );
  if (entry) {
    const supportsComputerUse = entry.supportsComputerUse ?? envConnection.supportsComputerUse;
    return await resolveModelConfig({
      model,
      style: entry.style,
      baseURL: entry.baseURL,
      apiKey: entry.apiKey,
      ...(supportsComputerUse !== undefined ? { supportsComputerUse } : {}),
    });
  }
  // The model is not in any models.json entry. Falling back to the server's `.env` connection is the
  // documented default, but it must not become a way to run an ARBITRARY id on the server's key:
  // the proxy plane refuses ids outside the allowlist, and this plane runs the same credential.
  const allowed = collectAllowedModels(config, envConnection);
  // Only enforce the allowlist when there is something to protect: a configured credential, a
  // configured endpoint/model, or a models.json entry. With NO server-side connection at all there is
  // nothing to spend and the client is simply naming the model it will supply itself (a bare create
  // still succeeds, as the HTTP parity harness relies on). A keyless `BASE_URL` (Ollama/vLLM/gateway)
  // still counts as a configured server endpoint.
  const defaultEnvBaseURL = resolveModelConnection({
    style: envConnection.style ?? "openai",
    model: envConnection.model ?? "",
  }).baseURL;
  const explicitEnvBaseURL =
    Boolean(envConnection.baseURL) &&
    (envConnection.baseURL ?? "").replace(/\/+$/, "") !== (defaultEnvBaseURL ?? "").replace(/\/+$/, "");
  const hasServerCredential =
    Boolean(envConnection.apiKey?.trim()) ||
    Boolean(envConnection.model?.trim()) ||
    explicitEnvBaseURL ||
    (config?.models?.length ?? 0) > 0;
  if (hasServerCredential && !allowed.has(model)) return { error: modelNotAllowedMessage(model, allowed) };
  return await resolveModelConfig({ ...envConnection, model, ...(style ? { style } : {}) });
}

/**
 * Client-supplied modelInfo wins for display metadata (models.dev labels), but the server's
 * resolved connection owns an explicit `supportsComputerUse` from its models.json entry/env — the
 * client's models.dev lookup never carries that field and must not erase the server's flag.
 */
function preferServerComputerUse(
  clientInfo: ModelInfo | null | undefined,
  serverInfo: ModelInfo | undefined
): ModelInfo | undefined {
  const base = clientInfo ?? serverInfo;
  if (!base) return undefined;
  if (serverInfo?.supportsComputerUse === undefined) return base;
  return { ...base, supportsComputerUse: serverInfo.supportsComputerUse };
}

async function resolveServerModelSetCommand(
  command: AgentSessionCommand
): Promise<{ command: AgentSessionCommand } | { error: string }> {
  // The body schema only guarantees an object with a string `type`; a malformed `model` (number,
  // object) must reach the typed dispatch as a normal failure instead of throwing in `.trim()`.
  if (command.type !== "model.set" || typeof command.model !== "string" || !command.model.trim()) {
    return { command };
  }
  if (command.modelBaseURL || command.modelApiKey) return { command };

  const style = isModelStyle(command.modelStyle) ? command.modelStyle : undefined;
  const resolution = await resolveServerModelConnection(command.model, style);
  if ("error" in resolution) return { error: resolution.error };
  const { connection, modelInfo } = resolution;
  if (!connection.baseURL) return { command };
  return {
    command: {
      ...command,
      modelStyle: connection.style,
      modelBaseURL: connection.baseURL,
      ...(connection.apiKey ? { modelApiKey: connection.apiKey } : {}),
      modelInfo: preferServerComputerUse(command.modelInfo, modelInfo) ?? null,
    },
  };
}

async function getSession(id: string): Promise<SessionWithErasedSnapshot | undefined> {
  const existing = sessions.get(id);
  if (existing) {
    // Evicting is not enough: returning the entry we just deleted would hand this request a
    // handle to an agent the manager no longer owns (and keep it alive for one more call).
    if (getServerManager().getAgent(id)) return existing;
    sessions.delete(id);
  }
  const { createLocalAgentSession } = await loadCore();
  const manager = getServerManager();
  const managed = manager.getAgent(id);
  if (!managed) return undefined;
  const session = createLocalAgentSession({ managed, manager });
  sessions.set(id, session);
  return session;
}

/** Command snapshots for a root and its live child agents. */
function listCommandSnapshots(rootId: string) {
  const manager = getServerManager();
  const root = manager.getAgent(rootId);
  if (!root) return [];
  // Task children use `autoDestroy: false`, and a session switch aborts but does not destroy them.
  // Scope the walk to the active disk session: otherwise a remount of the new conversation seeds
  // its command buffers from the old child's stream hub.
  return [root, ...manager.getAllSubagents(rootId, root.getSessionData()?.id)].flatMap((agent) =>
    (agent.getStreamHub().listSnapshots() ?? []).filter((snapshot) => snapshot.source === "command")
  );
}

export const agentSessionRoutes = new Hono()
  // Catalog list — mirrors Local `AgentSessionHost.list()`.
  .get("/", async (c) => {
    pruneDeadSessions();
    const manager = getServerManager();
    const entries = manager.getAgents().map((managed) => ({
      agentId: managed.id,
      name: managed.name,
      ...(managed.parentId ? { parentId: managed.parentId } : {}),
      status: managed.getStatus(),
      ...(managed.getSessionData?.()?.id ? { activeSessionId: managed.getSessionData()!.id } : {}),
      createdAt: managed.createdAt,
      updatedAt: managed.updatedAt,
    }));
    return c.json({ agents: entries });
  })
  // Persisted-session catalog (disk), distinct from the live-agent catalog above. The remote host's
  // optional `listPersistedSessions` / `deleteSession` capabilities map to these; without them an
  // ACP client over a remote-session host silently lost `session/list` / `session/delete`.
  .get("/sessions", async (c) => {
    const { createLocalAgentSessionHost } = await loadCore();
    const host = createLocalAgentSessionHost({ manager: getServerManager() });
    const sessions = (await host.listPersistedSessions?.()) ?? [];
    return c.json({ sessions });
  })
  .delete("/sessions/:sessionId", async (c) => {
    // `errorMessage` / `SessionLockedError` come from the same dynamic import as the host: this route
    // must not add a static `@codent/core` runtime import (the dts bundle resolves core as types only).
    const { createLocalAgentSessionHost, errorMessage, SessionLockedError } = await loadCore();
    const host = createLocalAgentSessionHost({ manager: getServerManager() });
    let removed: boolean;
    try {
      removed = (await host.deleteSession?.(c.req.param("sessionId"))) ?? false;
    } catch (error) {
      // ONLY a held log is a conflict (retry later). Anything else — a disk fault, a serialization bug
      // — is the server failing, and mapping it to 409 told the client to wait instead of reporting a
      // broken server. Everything else falls through to the app's one error boundary (500 + logged).
      if (!(error instanceof SessionLockedError)) throw error;
      return c.json({ error: true, message: errorMessage(error) }, 409);
    }
    if (!removed) return c.json({ error: true, message: "Session not found" }, 404);
    return c.json({ ok: true });
  })
  // Selectable model list for `--remote-session` clients (`/models` command).
  // Mirrors the sanitized `/api/provider/info` contract: styles + model ids
  // only — upstream baseURL/apiKey never leave the server, because `model.set`
  // resolution happens server-side (resolveServerModelSetCommand).
  .get("/models", async (c) => {
    const config = await loadServerModelsConfig();
    const envConnection = readServerModelEnv();
    const sourceEntries = config?.models ?? [];
    const entries: Array<{ style: ModelStyle; models: string[] }> = [];
    // Remember which ORIGINAL entry each filtered row came from: `config.active.entryIndex` indexes
    // `config.models`, and returning a filtered list while echoing that index made the client point
    // at the wrong row (or past the end) whenever a non-direct entry preceded the active one.
    const sourceIndexByEntry: number[] = [];
    for (let index = 0; index < sourceEntries.length; index += 1) {
      const entry = sourceEntries[index];
      if (entry.type !== "direct") continue;
      entries.push({ style: entry.style, models: entry.models ?? [] });
      sourceIndexByEntry.push(index);
    }
    // The server's own default — its `.env` model, the connection `POST /api/agent`
    // resolves when a client names none — must always be offered. It used to be offered
    // only when models.json was absent, so a models.json listing other ids advertised a
    // list in which a session could not select the model it would actually run.
    const envModel = envConnection.model?.trim();
    if (envModel && !entries.some((e) => e.models.includes(envModel))) {
      entries.push({ style: envConnection.style, models: [envModel] });
      sourceIndexByEntry.push(-1);
    }
    const active = (() => {
      const recordedIndex = config?.active?.entryIndex;
      const mappedIndex = recordedIndex === undefined ? -1 : sourceIndexByEntry.indexOf(recordedIndex);
      const entryIndex =
        mappedIndex >= 0
          ? mappedIndex
          : // No usable recorded selection: the server's own model is what a session started now
            // would use, so that is what the client should show as current.
            envModel
            ? Math.max(
                0,
                entries.findIndex((e) => e.models.includes(envModel))
              )
            : 0;
      const activeModels = entries[entryIndex]?.models ?? [];
      const requested = config?.active?.model ?? envModel;
      // Same rule as `loadModels`' file branch: a selection the entry does not offer is reported as
      // the entry's served model, so the client's "current" marker names what it will actually send.
      const healed =
        requested && activeModels.length > 0 && !activeModels.includes(requested) ? activeModels[0] : requested;
      return healed ? { entryIndex, model: healed } : { entryIndex };
    })();
    return c.json({ entries, active });
  })
  .post("/", async (c) => {
    const body = createBodySchema.parse(await c.req.json());
    const {
      buildDefaultSystemPrompt,
      createLocalAgentSessionHost,
      MAX_AGENT_ITERATIONS,
      resolveModelConfig,
      resolveModelConnection,
      websearchToolConfigFromEnv,
    } = await loadCore();
    // The bound is core's single `MAX_AGENT_ITERATIONS`. This check exists for the MESSAGE (it
    // names the bound); every other schema violation — here, in `AgentConfigSchema`, or in the
    // compaction schema — is a 400 through the app's one `ZodError` boundary.
    if (body.maxIterations !== undefined && body.maxIterations > MAX_AGENT_ITERATIONS) {
      return c.json({ error: true, message: `maxIterations must be between 1 and ${MAX_AGENT_ITERATIONS}.` }, 400);
    }
    // Where the connection comes from, in order of authority:
    //   1. a USABLE connection in the request — an apiKey, or a baseURL the user actually chose.
    //      A `--remote-session --model X` client with local keys is a direct-provider client by
    //      design, so it keeps them;
    //   2. the SERVER's provider for a named model that arrived without one — the case above when
    //      the client has NO key: `resolveModelConnection` always fills the provider DEFAULT
    //      (`https://api.openai.com/v1` for openai style), so "no apiKey + a default URL" is not a
    //      connection the user made, it is the client's env default. Trusting it produced a 401 on
    //      the first request and overrode the server's own provider;
    //   3. the server's `.env` provider when the client named no model at all.
    const explicitModel = body.model?.trim();
    const clientStyle = isModelStyle(body.style) ? body.style : undefined;
    const clientBaseURL = body.baseURL?.trim();
    // The default for the client's style, read from core's one env→connection mapping rather than a
    // copied URL table, so a new provider default cannot silently become "user-supplied".
    const defaultBaseURL = clientBaseURL
      ? resolveModelConnection({ style: clientStyle ?? "openai", model: explicitModel ?? "" }).baseURL
      : undefined;
    const clientBaseURLKey = clientBaseURL?.replace(/\/+$/, "");
    const clientSuppliedConnection =
      Boolean(body.apiKey?.trim()) || (clientBaseURLKey !== undefined && clientBaseURLKey !== defaultBaseURL);
    const resolvedConnection = !explicitModel
      ? await resolveModelConfig(readServerModelEnv())
      : clientSuppliedConnection
        ? await resolveModelConfig({
            model: body.model,
            style: clientStyle,
            baseURL: body.baseURL,
            apiKey: body.apiKey,
          })
        : await resolveServerModelConnection(explicitModel, clientStyle);
    if ("error" in resolvedConnection) {
      return c.json({ error: true, code: "model_not_allowed", message: resolvedConnection.error }, 400);
    }
    const { connection, modelInfo } = resolvedConnection;
    if (!connection.model?.trim()) {
      return c.json(
        {
          error: true,
          message:
            "No model configured: pass `model` in the request body, or set MODEL / API_KEY / BASE_URL in the server .env (see --remote-session).",
        },
        400
      );
    }
    const manager = getServerManager();
    const host = createLocalAgentSessionHost({ manager });
    // Websearch credentials: the REQUEST wins per field, the server's own environment fills the
    // gaps. `--remote-session` runs the agent loop here, so a server started with BRAVE_API_KEY must
    // be able to serve `websearch` even when the client never sends a `toolConfig`.
    const envToolConfig = websearchToolConfigFromEnv(process.env);
    const requestToolConfig = body.toolConfig as AgentSessionCreateOptions["toolConfig"];
    // Request wins per field, env fills gaps — but an explicitly EMPTY request value is not a value
    // (the app sends `""` for an unset key), so it must not clobber a configured server key.
    const websearch: Record<string, string> = { ...(envToolConfig?.websearch ?? {}) };
    for (const [field, value] of Object.entries(requestToolConfig?.websearch ?? {})) {
      if (typeof value === "string" && value !== "") websearch[field] = value;
    }
    const toolConfig =
      envToolConfig || requestToolConfig ? { ...envToolConfig, ...requestToolConfig, websearch } : undefined;
    // Annotated deliberately: `host.create()` returns the real `AgentSession`, and leaving that
    // inferred would make this route object's type unnameable without `@tanstack/ai`
    // (see SessionWithErasedSnapshot).
    const { session }: { session: SessionWithErasedSnapshot } = await host.create({
      name: body.name || "remote",
      model: connection.model,
      // Every session setting comes from the REQUEST body or the built-in default. The server's
      // own `.agents/config/models.json` supplies provider entries (via `loadServerModelsConfig`,
      // for the `/models` plane) — not session config: a server serves many clients, so its file
      // must not decide their prompts or budgets.
      systemPrompt: body.systemPrompt || (await buildDefaultSystemPrompt(undefined, getServerEnv())),
      // No `providerMode` in the body: the server owns the connection, so `applyPersistedModel`
      // takes the non-remote branch and adopts a resumed session's persisted model — which the
      // server itself wrote through `model.set`, so that is the intended choice.
      maxIterations: body.maxIterations,
      ...(body.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: body.maxConcurrentTasks } : {}),
      ...(body.streamStallTimeoutMs !== undefined ? { streamStallTimeoutMs: body.streamStallTimeoutMs } : {}),
      mcpConfigPath: body.mcpConfigPath,
      ...(body.mcpServers ? { mcpServers: body.mcpServers as Record<string, McpServerConfig> } : {}),
      extensionDirs: body.extensionDirs,
      ...(body.builtins ? { builtins: body.builtins } : {}),
      modelStyle: connection.style,
      modelBaseURL: connection.baseURL,
      modelApiKey: connection.apiKey,
      modelInfo: preferServerComputerUse(body.modelInfo as ModelInfo | undefined, modelInfo),
      continueSession: body.continueSession,
      resumeSessionId: body.resumeSessionId,
      ...(toolConfig ? { toolConfig } : {}),
      ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
      ...(body.maxTokens !== undefined ? { maxTokens: body.maxTokens } : {}),
      ...(body.reasoningEffort
        ? { reasoningEffort: body.reasoningEffort as AgentSessionCreateOptions["reasoningEffort"] }
        : {}),
      ...(body.compaction
        ? { compaction: body.compaction as NonNullable<AgentSessionCreateOptions["compaction"]> }
        : {}),
      ...(body.skillDirs ? { skillDirs: body.skillDirs } : {}),
      ...(body.lazyToolsConfig
        ? { lazyToolsConfig: body.lazyToolsConfig as NonNullable<AgentSessionCreateOptions["lazyToolsConfig"]> }
        : {}),
      ...(body.agentDocFilenames ? { agentDocFilenames: body.agentDocFilenames } : {}),
      ...(body.agentDocLoadOverride !== undefined ? { agentDocLoadOverride: body.agentDocLoadOverride } : {}),
      ...(body.extensionLlm ? { extensionLlm: body.extensionLlm } : {}),
    });
    sessions.set(session.id, session);
    // Redact secrets: `body` now carries toolConfig (websearch API keys) alongside the model
    // apiKey, so never stringify the whole payload — only its non-secret shape.
    const { apiKey: _apiKey, toolConfig: _toolConfig, ...safeBody } = body;
    diag(
      `POST /api/agent body=${JSON.stringify({ ...safeBody, toolConfig: body.toolConfig ? "[redacted]" : undefined })} ` +
        `-> id=${session.id} sessions.size=${sessions.size} ` +
        `inManager=${manager.getAgent(session.id)?.id ?? "NONE"}`
    );
    return c.json({ id: session.id, snapshot: session.getSnapshot() });
  })
  .get("/:id/snapshot", compress(), async (c) => {
    const id = c.req.param("id");
    const session = await getSession(id);
    diag(`GET /:id/snapshot id=${id} inSessions=${sessions.has(id)} inManager=${session ? "yes" : "no"}`);
    if (!session) return c.json({ error: true, message: "Session not found" }, 404);
    return c.json(session.getSnapshot());
  })
  .get("/:id/summary-streams", compress(), async (c) => {
    const session = await getSession(c.req.param("id"));
    if (!session) return c.json({ error: true, message: "Session not found" }, 404);
    return c.json({
      snapshots: (session.listAgentStreamSnapshots?.() ?? []).filter((snapshot) => snapshot.source !== "command"),
    });
  })
  .get("/:id/tool-buffers", compress(), async (c) => {
    const id = c.req.param("id");
    const session = await getSession(id);
    if (!session) return c.json({ error: true, message: "Session not found" }, 404);
    // Command output is a projection of the same stream hub the SSE channel uses —
    // there is no second server-side tool buffer to keep in sync.
    const buffers: Record<string, { stdout: string; stderr: string }> = {};
    for (const snapshot of listCommandSnapshots(id)) {
      // Only in-flight commands: an ended preview is retained by the hub for the transcript, and
      // seeding it would resurrect a finished call on remount (same rule as the local projection).
      if (snapshot.status !== "active" || !snapshot.toolCallId) continue;
      const channel = snapshot.channel === "stderr" ? "stderr" : "stdout";
      const text = snapshot.lines.map((line) => `${line}\n`).join("") + snapshot.pendingLine;
      const entry = buffers[snapshot.toolCallId] ?? { stdout: "", stderr: "" };
      entry[channel] = text;
      buffers[snapshot.toolCallId] = entry;
    }
    return c.json({ buffers });
  })
  .post("/:id/command", async (c) => {
    const id = c.req.param("id");
    const session = await getSession(id);
    diag(`POST /:id/command id=${id} inSessions=${sessions.has(id)} inManager=${session ? "yes" : "no"}`);
    if (!session) return c.json({ error: true, message: "Session not found" }, 404);
    const parsed = commandBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: true, message: "Invalid command body: expected an object with a string `type`." }, 400);
    }
    const command = parsed.data as AgentSessionCommand;
    const resolved = await resolveServerModelSetCommand(command);
    if ("error" in resolved) {
      return c.json({ ok: false, code: "failed", error: resolved.error });
    }
    const result = await session.dispatch(resolved.command);
    return c.json(result);
  })
  .get("/:id/events", async (c) => {
    const id = c.req.param("id");
    const session = await getSession(id);
    if (!session) return c.json({ error: true, message: "Session not found" }, 404);

    const channelsParam = c.req.query("channels");
    // `?channels=` is untrusted URL text; narrow it to the protocol's channel names (core's
    // list, not a copy). An unknown name is rejected rather than dropped: dropping it would
    // narrow the set, and a client that asked for one typo'd name would then receive the frames it
    // did NOT ask for (or, with the current empty-list semantics, nothing at all) instead of an
    // error it can act on.
    let channels: AgentSessionChannel[] | undefined;
    if (channelsParam) {
      const { AGENT_SESSION_CHANNELS } = await loadCore();
      const known = new Set<string>(AGENT_SESSION_CHANNELS);
      const requested = channelsParam
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      // `?channels=,` parses to an empty list. A subscription to NOTHING cannot be expressed over
      // this SSE route (the stream would carry no frames), so reject it explicitly instead of
      // opening a connection that can never deliver anything.
      if (requested.length === 0) {
        return c.json({ error: true, message: "channels must name at least one channel" }, 400);
      }
      const unknown = requested.filter((s) => !known.has(s));
      if (unknown.length > 0) {
        return c.json({ error: true, message: `Unknown channel(s): ${unknown.join(", ")}` }, 400);
      }
      channels = requested.filter((s): s is AgentSessionChannel => known.has(s));
    }

    return streamSSE(c, async (stream) => {
      let closed = false;
      let released = false;
      // Subscriber bookkeeping: a reconnect cancels a pending idle-stop; the
      // last departure arms one (see SSE_STOP_GRACE_MS above).
      sseClients.set(id, (sseClients.get(id) ?? 0) + 1);
      clearIdleStop(id);
      const release = (): void => {
        if (released) return;
        released = true;
        const count = (sseClients.get(id) ?? 1) - 1;
        if (count <= 0) {
          sseClients.delete(id);
          if (hasActiveRun(session)) scheduleIdleStop(id, session);
        } else {
          sseClients.set(id, count);
        }
      };
      const writeFrame = async (channel: string, payload: unknown): Promise<void> => {
        if (closed) return;
        await stream.writeSSE({
          event: channel,
          data: JSON.stringify({ channel, payload, ts: Date.now() }),
        });
      };
      // `messages` payloads are delta-encoded by default: full arrays only as
      // baselines and safety nets, sparse patches in between (messages-delta.ts).
      // The writer runs in-process, so it diffs by message-object identity —
      // only changed messages are serialized per event.
      const delta = createMessagesDeltaWriter((payload) => {
        void writeFrame("messages", payload).catch(() => {});
      });
      const unsub = session.subscribe(
        async (event) => {
          if (closed) return;
          if (event.channel === "messages") {
            delta.push(event.payload);
            return;
          }
          await writeFrame(event.channel, event.payload);
        },
        channels ? { channels } : undefined
      );

      stream.onAbort(() => {
        closed = true;
        delta.close();
        unsub();
        release();
      });

      // Heartbeat: comment frames keep proxies from idling out the stream and
      // give the client a liveness signal (data-less blocks are ignored there).
      const heartbeat = setInterval(() => {
        if (!closed) void stream.writeSSE({ event: "ping", data: "" }).catch(() => {});
      }, 15_000);

      await new Promise<void>((resolve) => {
        stream.onAbort(() => resolve());
      });
      clearInterval(heartbeat);
      unsub();
      release();
    });
  })
  .delete("/:id", async (c) => {
    const id = c.req.param("id");
    sessions.delete(id);
    clearIdleStop(id);
    const manager = getServerManager();
    const live = manager.getAgent(id);
    // A child is not a top-level session: destroying one through the handle plane is how a remote
    // `AgentSession.close()` (or a stray host.destroy) would kill a running subagent. Roots cascade
    // to their children on their own DELETE.
    if (live?.parentId) {
      return c.json({ error: true, message: "Refusing to destroy a child agent — close its parent session." }, 409);
    }
    if (live) {
      manager.destroyAgent(id);
      // `destroyAgent` is synchronous: teardown (and releasing the disk-session claim) runs
      // asynchronously. Answering before it settles made an immediate re-create/resume of the
      // same agent id fail with "already active in another live session".
      await manager.settleTeardowns?.();
    }
    pruneDeadSessions();
    return c.json({ ok: true });
  });
