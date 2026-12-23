/**
 * Remote AgentSessionHost — implements the Host catalog surface
 * (create / connect / list / destroy) over the `/api/agent` HTTP plane.
 *
 * The host process constructs this when `--remote-session` is configured and
 * injects it into `createAgentSessionFromConfig`; the UI layer stays Session-only.
 */

import { RemoteSessionClient } from "./remote-session-client.js";

import type {
  AgentSessionHost,
  AgentSessionListEntry,
  AgentSessionSnapshot,
  DiskSessionId,
  SessionMeta,
} from "@codent/core";

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/$/, "")}${path}`;
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${text || response.statusText}`);
  }
  return (await response.json()) as T;
}

export interface RemoteAgentSessionHostOptions {
  baseUrl: string;
}

/** connect() reuses a snapshot hydrated within this window instead of refetching. */
const CONNECT_REFRESH_FRESH_MS = 10_000;

/**
 * Create a remote {@link AgentSessionHost} bound to an agent server.
 *
 * @param options.baseUrl - Agent server base URL (e.g. `"http://localhost:3100"`).
 */
export function createRemoteAgentSessionHost(options: RemoteAgentSessionHostOptions): AgentSessionHost {
  // Cache one client per agentId. `connect()` is called repeatedly by UI hooks
  // (e.g. on every snapshot re-read); returning a fresh shell each time resets
  // the snapshot to empty until hydration completes, which makes consumers
  // flicker between empty and full data. Instance identity is the cache key —
  // mirroring the Local host's handle-cache contract.
  const clients = new Map<string, RemoteSessionClient>();
  const client = (agentId: string): RemoteSessionClient => {
    let session = clients.get(agentId);
    if (!session) {
      session = new RemoteSessionClient({ baseUrl: options.baseUrl, agentId });
      clients.set(agentId, session);
    }
    return session;
  };

  return {
    // The hook is executable code, so this host cannot carry it — and refusing it up front (rather
    // than dropping it) is what lets a caller decide not to build one. See `acceptMcpElicit`.
    acceptMcpElicit: false,
    async create(createOptions) {
      if (createOptions.extensions?.length) {
        // ExtensionFactory is executable code, not serializable state. Dropping it would
        // recreate the silent "configured but not loaded" failure the create contract exists
        // to prevent; direct the caller to the supported planes instead.
        throw new Error(
          "In-process extensions are not supported by a remote session host; use extensionDirs on the server or a local runtime."
        );
      }
      if (createOptions.mcpElicit) {
        // A hook is executable code too. The server advertises no `elicitation` capability without
        // one, so silently dropping it here would make every MCP server that asks a question fail
        // with a protocol error while the caller believed the hook had crossed the wire. Callers
        // read `acceptMcpElicit: false` first; this guard catches the ones that do not.
        throw new Error(
          "mcpElicit is not supported by a remote session host; create the session in-process to supply the hook."
        );
      }
      const response = await fetch(joinUrl(options.baseUrl, "/api/agent"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: createOptions.name,
          model: createOptions.model,
          modelEntryIndex: createOptions.modelEntryIndex,
          modelEntryId: createOptions.modelEntryId,
          style: createOptions.modelStyle,
          baseURL: createOptions.modelBaseURL,
          apiKey: createOptions.modelApiKey,
          systemPrompt: createOptions.systemPrompt,
          maxIterations: createOptions.maxIterations,
          maxConcurrentTasks: createOptions.maxConcurrentTasks,
          // Model-stream idle guard (0 disables). `JSON.stringify` drops `undefined`, so an
          // omitted option never becomes an explicit null on the server.
          streamStallTimeoutMs: createOptions.streamStallTimeoutMs,
          mcpConfigPath: createOptions.mcpConfigPath,
          ...(createOptions.mcpServers ? { mcpServers: createOptions.mcpServers } : {}),
          extensionDirs: createOptions.extensionDirs,
          ...(createOptions.builtins ? { builtins: createOptions.builtins } : {}),
          ...(createOptions.modelInfo ? { modelInfo: createOptions.modelInfo } : {}),
          // `providerMode` is deliberately not forwarded: it is a LOCAL decision about whether the
          // runtime adopts a resumed session's persisted model/style, and the agent server owns its
          // own provider (`POST /api/agent` documents the same choice).
          continueSession: createOptions.continueSession,
          resumeSessionId: createOptions.resumeSessionId,
          // Websearch keys / provider preference for the server-side agent loop. The
          // server's create schema accepts this field (write-only; never echoed back).
          ...(createOptions.toolConfig ? { toolConfig: createOptions.toolConfig } : {}),
          // Tuning knobs the local host forwards too. `JSON.stringify` drops `undefined`, so an
          // omitted option never reaches the server as an explicit null.
          temperature: createOptions.temperature,
          maxTokens: createOptions.maxTokens,
          reasoningEffort: createOptions.reasoningEffort,
          ...(createOptions.compaction ? { compaction: createOptions.compaction } : {}),
          ...(createOptions.skillDirs ? { skillDirs: createOptions.skillDirs } : {}),
          ...(createOptions.lazyToolsConfig ? { lazyToolsConfig: createOptions.lazyToolsConfig } : {}),
          ...(createOptions.agentDocFilenames ? { agentDocFilenames: createOptions.agentDocFilenames } : {}),
          ...(createOptions.agentDocLoadOverride !== undefined
            ? { agentDocLoadOverride: createOptions.agentDocLoadOverride }
            : {}),
          ...(createOptions.extensionLlm ? { extensionLlm: createOptions.extensionLlm } : {}),
        }),
      });
      if (!response.ok) {
        // Surface the server's real error (e.g. 400 "No model configured")
        // instead of silently reading `data.id` as undefined, which would turn
        // every later call into a misleading 404 "Session not found".
        const text = await response.text().catch(() => "");
        let detail = text || response.statusText;
        try {
          const body = JSON.parse(text) as { message?: string };
          if (body.message) detail = body.message;
        } catch {
          // keep raw text
        }
        throw new Error(`Failed to create remote agent session (HTTP ${response.status}): ${detail}`);
      }
      const data = (await response.json()) as { id: string; snapshot: AgentSessionSnapshot };
      const session = new RemoteSessionClient({
        baseUrl: options.baseUrl,
        agentId: data.id,
        initialSnapshot: data.snapshot,
      });
      // Mirror the Local host's cache contract so a subsequent `connect()`
      // returns the same instance instead of a fresh shell needing a refresh.
      clients.set(data.id, session);
      return { session };
    },

    connect(agentId) {
      // Synchronous contract like the Local host — hydrate lazily; snapshot
      // failures surface on first use (getSnapshot returns a shell until then).
      const session = client(agentId);
      if (session.isTerminated()) {
        // Server reported this id as gone (404): evict so the caller (e.g. the
        // bridge resolver) falls through to create a fresh session instead of
        // reconnecting to a dead id forever.
        clients.delete(agentId);
        return null;
      }
      // `connect()` runs on every session lookup (resolveAgentSession), so an
      // unconditional refresh re-downloads the full transcript each time.
      // Subscribed clients stay live via SSE anyway; only refetch when the
      // cached snapshot is genuinely stale.
      if (session.isSnapshotStale(CONNECT_REFRESH_FRESH_MS)) {
        void session.refresh().catch(() => {});
      }
      return session;
    },

    async list() {
      const response = await fetch(joinUrl(options.baseUrl, "/api/agent"));
      const data = await readJson<{ agents: AgentSessionListEntry[] }>(response);
      return data.agents;
    },

    async destroy(agentId) {
      await fetch(joinUrl(options.baseUrl, `/api/agent/${agentId}`), { method: "DELETE" });
      clients.delete(agentId);
    },

    // Disk catalog over HTTP: the same optional Host capabilities the local host exposes. A host
    // bound to a remote agent server otherwise could not serve a session picker/delete at all.
    async listPersistedSessions(): Promise<SessionMeta[]> {
      const response = await fetch(joinUrl(options.baseUrl, "/api/agent/sessions"));
      const data = await readJson<{ sessions: SessionMeta[] }>(response);
      return data.sessions;
    },

    async deleteSession(sessionId: DiskSessionId): Promise<boolean> {
      const response = await fetch(joinUrl(options.baseUrl, `/api/agent/sessions/${encodeURIComponent(sessionId)}`), {
        method: "DELETE",
      });
      // `false` is the Host contract for "already gone / no data removed"; a transport failure is
      // still an error, so only 404 is translated.
      if (response.status === 404) return false;
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status}: ${text || response.statusText}`);
      }
      return true;
    },
  };
}
