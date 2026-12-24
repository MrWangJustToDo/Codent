/**
 * Local AgentSessionHost — wraps AgentManager + LocalAgentSession.
 *
 * Bootstrap resume (`continueSession` / `resumeSessionId` on create) resolves the
 * target id first, adopts it via `initialSessionId` (so the session-scoped log
 * sink is correct from the start), then calls the same
 * {@link ManagedAgent.restoreSession} path as Session command `session.resume`.
 * Mid-session switches should use `session.dispatch({ type: "session.resume", ... })`.
 */

import { SessionCatalog } from "../agent/session/session-catalog.js";
import { getEnv, type ResolvedCoreEnv } from "../env";
import { DEFAULT_AGENT_MAX_ITERATIONS } from "../runtime-types/agent-limits.js";

import { refreshImageGeneration } from "./image-model-commands.js";
import { createLocalAgentSession } from "./local-agent-session.js";

import type {
  AgentSessionCreateOptions,
  AgentSessionCreateResult,
  AgentSessionHost,
  AgentSessionListEntry,
} from "./host-types.js";
import type { LocalAgentSessionManager } from "./local-agent-session.js";
import type { AgentSession } from "./types.js";
import type { SessionMeta } from "../agent/persistence/types.js";
import type { BootstrapSessionTarget } from "../agent/session/session-catalog.js";
import type { AgentManager } from "../managers/agent-manager.js";
import type { ManagedAgent, ManagedAgentConfig } from "../managers/managed-agent.js";
import type { AgentRuntime } from "../runtime/agent-runtime.js";

/** Minimal manager surface required by the Local Host (AgentManager satisfies this). */
export interface LocalAgentSessionHostManager extends LocalAgentSessionManager {
  /** Runtime this host's manager belongs to (env scope for session storage). */
  readonly runtime?: AgentRuntime;
  createManagedAgent(
    config: ManagedAgentConfig,
    parentId?: string,
    id?: string,
    options?: { deferBootstrapEvents?: boolean }
  ): Promise<ManagedAgent>;
  getAgents(): ManagedAgent[];
  destroyAgent(id: string): void;
  /**
   * Await every in-flight teardown (extension flush/deactivate + the log flush chained
   * after it). Optional so the minimal manager surface stays minimal; when absent, the
   * destroy path simply returns without waiting for the teardown to settle.
   */
  settleTeardowns?(): Promise<void>;
  /**
   * Drop this agent's claim on a disk session id (`sessionId → agentId`). Optional so the
   * minimal manager surface stays minimal.
   */
  releaseSessionOwnership?(sessionId: string, agentId: string): void;
  /**
   * The agent holding this disk session in the shared workspace table, if any. Optional so the
   * minimal manager surface stays minimal; the delete guard is best-effort without it.
   */
  getSessionOwner?(sessionId: string): string | undefined;
}

export interface CreateLocalAgentSessionHostOptions {
  manager: LocalAgentSessionHostManager;
}

function toListEntry(managed: ManagedAgent): AgentSessionListEntry {
  return {
    agentId: managed.id,
    name: managed.name,
    ...(managed.parentId ? { parentId: managed.parentId } : {}),
    status: managed.getStatus(),
    ...(managed.getSessionData?.()?.id ? { activeSessionId: managed.getSessionData()!.id } : {}),
    createdAt: managed.createdAt,
    updatedAt: managed.updatedAt,
  };
}

function toManagedConfig(options: AgentSessionCreateOptions): ManagedAgentConfig {
  // Forward every declared option generically. The old field-by-field copy silently dropped any
  // option the host contract gained but this function did not (temperature / maxTokens /
  // reasoningEffort / compaction / skillDirs / … did nothing through `host.create`).
  //
  // Only the host-owned keys are destructured out: `continueSession` / `resumeSessionId` are
  // consumed by `create()` before this point, and `builtins` is an alias group for the
  // `ManagedAgentConfig` gates it mirrors.
  const { builtins, continueSession: _continueSession, resumeSessionId: _resumeSessionId, ...forwarded } = options;
  // `undefined` inside the alias group means "keep the built-in default", not "set undefined" —
  // spreading it directly would overwrite a `false` that a runtime default merged in.
  const { lsp, skills, memory, mcp, codeMode, computerUse, commitAttribution, hooks } = builtins ?? {};
  return {
    ...forwarded,
    // `AgentConfig` types this as required (the schema's `.default()` makes the parsed output
    // non-optional), so the host materializes the ONE default constant rather than restating it.
    maxIterations: options.maxIterations ?? DEFAULT_AGENT_MAX_ITERATIONS,
    ...(lsp !== undefined ? { lsp } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(memory !== undefined ? { memory } : {}),
    ...(mcp !== undefined ? { mcp } : {}),
    ...(codeMode !== undefined ? { codeMode } : {}),
    ...(computerUse !== undefined ? { computerUse } : {}),
    ...(commitAttribution !== undefined ? { commitAttribution } : {}),
    ...(hooks !== undefined ? { hooks } : {}),
  };
}

/**
 * Resolve the on-disk session to restore at bootstrap (before the managed agent
 * is created, so its id is fixed before the log sink attaches):
 * - explicit `resumeSessionId`
 * - `continueSession` → most recently updated session
 * - default → most recently updated *empty* session (no user messages), reserved
 *   here so a concurrent process skips it and picks a different one
 *
 * The empty-session branch is **defensive**: a session is written to disk only on its
 * first content save, so a fresh launch has no leftover empty file to reuse and this
 * normally resolves to `undefined` (a new session). It still covers a leftover empty
 * file from an older build or one written empty by `SessionStore.reserveSession`.
 *
 * Returns `undefined` when a fresh session should be created. Best-effort: a
 * degraded/missing CoreEnv fs falls back to a fresh session.
 */
async function resolveBootstrapSessionId(
  options: AgentSessionCreateOptions,
  catalog: SessionCatalog,
  /**
   * Whether a disk session is already being run by a live agent in this manager.
   *
   * An IDLE agent's session is an empty, unreserved file as soon as anything persists it (a rename
   * is enough), so `getLatestEmpty()` used to hand that file to the next `create()` — which then hit
   * the ownership table and failed with a 500 ("already active in another live session") instead of
   * starting the fresh session the caller asked for. The reuse is for a session NOBODY is running.
   */
  isTaken: (sessionId: string) => boolean = () => false
): Promise<BootstrapSessionTarget | undefined> {
  if (options.resumeSessionId) return { id: options.resumeSessionId, reserved: false };
  try {
    // The same ownership rule as the empty branch: a session another live root is running is not
    // a candidate, or `create` would fail with "already active in another live session" instead
    // of starting the fresh session the caller asked for.
    return await catalog.findBootstrapTarget({
      continueSession: options.continueSession,
      isTaken,
    });
  } catch {
    return undefined;
  }
}

class LocalAgentSessionHostImpl implements AgentSessionHost {
  private readonly manager: LocalAgentSessionHostManager;
  private readonly sessions = new Map<string, AgentSession>();

  constructor(options: CreateLocalAgentSessionHostOptions) {
    this.manager = options.manager;
  }

  async create(options: AgentSessionCreateOptions): Promise<AgentSessionCreateResult> {
    const catalog = SessionCatalog.fromEnv(this.storeEnv);
    // Resolve the reuse/resume target up front and pass it through as
    // `initialSessionId`, so the managed agent's session id (and thus the
    // session-scoped log sink) is correct before any bootstrap log entry.
    const target = await resolveBootstrapSessionId(
      options,
      catalog,
      (sessionId) =>
        this.manager.getSessionOwner?.(sessionId) !== undefined ||
        this.manager.getAgents().some((agent) => agent.getSessionData?.()?.id === sessionId)
    );
    const targetSessionId = target?.id;
    let managed: ManagedAgent | undefined;
    let adoptedReservation = false;
    try {
      managed = await this.manager.createManagedAgent(
        {
          ...toManagedConfig(options),
          ...(targetSessionId ? { initialSessionId: targetSessionId } : {}),
          ...(target?.reserved ? { initialSessionReserved: true } : {}),
          ...(target?.reserved && target.reservedAt !== undefined
            ? { initialSessionReservedAt: target.reservedAt }
            : {}),
        },
        undefined,
        undefined,
        { deferBootstrapEvents: true }
      );
      // Snapshot BEFORE any await: a concurrent teardown releases the lease (which clears its
      // `reserved` flag) and later code would misread "never adopted" and release a second time.
      adoptedReservation = managed.sessionLease?.isReserved?.() === true;
      // Full disk restore — same `restoreSession` path as `session.resume`
      // (queues cleared + approval/ask_user reconciled inside restore).
      const restored = targetSessionId ? await managed.restoreSession(targetSessionId) : undefined;
      await refreshImageGeneration(managed);
      const initial = restored?.uiMessages ?? [];

      // `AgentManager.dispose()` waits for in-flight BUILDS, not for the rest of this create (the
      // restore, `initChat`, bootstrap events). If it ran in that window the agent is already torn
      // down, and installing a chat controller now would leave a live pump on a dead transcript that
      // no later teardown step settles. Fail into the catch, which destroys it idempotently.
      if (managed.isDestroyed?.() === true) throw new Error("Agent was destroyed while its session was being created");

      // Fix the session id before the first persist (in-memory only; no disk
      // write until the first save()). The JSONL log sink is attached by the
      // manager before bootstrap events fire, so the timeline includes them.
      managed.ensureSessionData();

      // Cross-process exclusivity for a DEFAULT create. `/new` and `/resume` hand the lock over
      // after their commit, but a plain startup takes neither path: the first session it writes
      // was left unlocked, so another process could `/resume` it and append to the same JSONL
      // (which `load()` then folds into one merged transcript). Acquired before the first persist.
      const ensured = managed.getSessionData();
      // Duck-typed host doubles may not implement the lock; the feature degrades to in-process
      // ownership there (the same rule `SessionLockController` applies when the fs lacks the
      // required capabilities).
      if (ensured) await managed.lockSession?.(ensured.id);
      // If teardown ran while the lock was being acquired, do not init a chat controller on the
      // dead runtime (the acquire itself is guarded and wrote no unowned sidecar).
      if (managed.isDestroyed?.() === true) throw new Error("Agent was destroyed while its session was being created");

      // Chat controller stays behind Session; adapters must not call ManagedAgent.initChat.
      managed.initChat(this.manager as AgentManager, initial);
      managed.syncInteractionStateFromUIMessages(initial);

      // Bootstrap telemetry is deferred until the transcript and chat controller exist:
      // session:start handlers inspect the live session, not the empty pre-restore shell.
      await managed.emitBootstrapEvents?.();

      // `restoreSession` runs BEFORE `initChat`, so its `resumeBackgroundWork()` could not wake
      // (the chat controller did not exist yet) and the pending completion was left waiting for
      // the user's next message. Re-run it now that the controller exists — only for a restored
      // session; a fresh create has no records and should not build the background facade.
      if (restored) await managed.resumeBackgroundWork?.();

      // A create is also a natural boundary: the previous conversation's children are gone.
      this.pruneDanglingSessions();
      // Final synchronous re-check: `dispose()` may have run during the awaited bootstrap events
      // above (it only waits for in-flight BUILDS, and this create already returned from that).
      // Returning a session handle for a dead agent is worse than failing this create.
      if (managed.isDestroyed?.() === true) throw new Error("Agent was destroyed while its session was being created");
      const session = createLocalAgentSession({
        managed,
        manager: this.manager,
      });
      this.sessions.set(session.id, session);

      return { session, ...(initial.length ? { initialMessages: initial } : {}) };
    } catch (error) {
      // Once createManagedAgent returns, the agent is registered and holds its
      // session claim/log sink. A later restore/chat/bootstrap failure must not
      // leave that half-live agent visible to the manager or owning the session.
      // The session lease releases the startup reservation (it knows whether THIS agent made it).
      // A lease that never adopted the reservation (claim refused before setting `reserved`) leaves
      // it on disk, so release only in that case. Pass the stamp we wrote so a fresh reservation
      // written meanwhile by another process is never cleared.
      if (managed) {
        try {
          await this.destroy(managed.id);
        } catch {
          // Preserve the original construction error; teardown is best-effort.
        }
      }
      if (target?.reserved && !adoptedReservation) {
        try {
          await catalog.releaseReservation(target.id, target.reservedAt);
        } catch {
          // Best-effort, same as the reservation itself.
        }
      }
      throw error;
    }
  }

  /**
   * Drop cached sessions whose agent is no longer registered.
   *
   * A session switch destroys the previous conversation's subagents through
   * `manager.destroyAgent` (`ManagedAgent.childIds`), which does not pass through this host — so
   * only the entry requested by `connect()` used to be cleaned. A host that had opened child
   * sessions (ACP does) kept every one of them, and with it the child's whole object graph
   * (transcript, runner, tool registry, log sink) for the life of the process.
   */
  private pruneDanglingSessions(): void {
    for (const [id, entry] of [...this.sessions.entries()]) {
      if (this.manager.getAgent(id)) continue;
      this.sessions.delete(id);
      // Same teardown as `destroy`: dropping the cache entry alone leaves the handle's bus
      // subscription and every subscriber disposer alive, pinning the destroyed agent's object
      // graph until the caller happens to GC the handle.
      void entry.close?.().catch(() => undefined);
    }
  }

  connect(agentId: string): AgentSession | null {
    this.pruneDanglingSessions();
    // Resolve the live agent FIRST: a session switch destroys the conversation's subagents
    // (`destroyChildAgents` → `manager.destroyAgent`), which happens outside this host. A cached
    // entry can therefore outlive the agent it wraps, and handing it back would give the caller a
    // handle whose `dispatch`/`getSnapshot` target a registry-less agent (and pin its whole object
    // graph: UI channel, runner, tool state) for the life of the process.
    const managed = this.manager.getAgent(agentId);
    if (!managed) {
      this.sessions.delete(agentId);
      return null;
    }
    const cached = this.sessions.get(agentId);
    if (cached) return cached;
    const session = createLocalAgentSession({
      managed,
      manager: this.manager,
    });
    this.sessions.set(agentId, session);
    return session;
  }

  /** Close and drop every cached AgentSession handle (runtime teardown). */
  async closeAll(): Promise<void> {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    for (const entry of entries) {
      try {
        await entry.close?.();
      } catch {
        // Best-effort: a failed close must not strand the remaining handles.
      }
    }
  }

  async list(): Promise<AgentSessionListEntry[]> {
    this.pruneDanglingSessions();
    return this.manager.getAgents().map(toListEntry);
  }

  /** Disk catalog: the workspace's persisted sessions, not the live agents `list()` reports. */
  async listPersistedSessions(): Promise<SessionMeta[]> {
    return SessionCatalog.fromEnv(this.storeEnv).list();
  }

  /**
   * Remove a persisted session.
   *
   * Success is "it was live, or its file is gone". A session minted by `create` and not yet
   * persisted exists only in memory, so `store.delete` returns false for it and reporting that
   * as "not found" would deny the deletion of a session the caller is currently holding.
   */
  async deleteSession(sessionId: string): Promise<boolean> {
    // `sessionId` here is the DISK id; agents are keyed by their own id, so resolve through the
    // ownership-by-session lookup (`manager.getAgent(sessionId)` always missed — it was kept as a
    // "cheap probe" and only obscured that fact).
    const live = this.sessionOwningAgent(sessionId);
    // Ownership is per WORKSPACE, not per manager. Another live runtime in this process (a second
    // key / host over the same root) can hold the id; deleting it would tombstone the file and make
    // every later save in that agent a silent no-op while its transcript still looked alive.
    // Read the manager's OWN table: `sharedSessionOwnership(this.storeEnv)` is a different table
    // for a remote env (keyed by `sourceEnv` identity), so recomputing it was inert there.
    const ownerId = this.manager.getSessionOwner?.(sessionId);
    if (ownerId !== undefined && ownerId !== live?.id) {
      throw new Error(`Session "${sessionId}" is active in another live session and cannot be deleted here.`);
    }
    if (live?.isSessionSwitching?.() === true) {
      // Deleting a live session while a switch is in flight let the switch commit to the target
      // AFTER the delete tore the agent down, deleting the wrong session id and releasing the
      // target's lock. Refuse instead of racing.
      throw new Error(`Session "${sessionId}" is currently switching and cannot be deleted.`);
    }
    const catalog = SessionCatalog.fromEnv(this.storeEnv);
    if (live) {
      // Do NOT release the disk-session claim here. `destroy` below releases it at the END of
      // teardown (after the pump is aborted, writes drained, log flushed). Releasing first opened
      // a window where another live agent could resume a session that is about to be deleted,
      // adopt it, and then have every later save silently refused by the tombstone.
      //
      // Do NOT close the session store here either. `destroy` runs the ordered teardown —
      // `session:shutdown` → extension destroy → `close()` → drain → log flush — and awaits it
      // (`destroyAgent` is sync, but `settleTeardowns` is not). Closing first made every write a
      // shutdown handler performs a no-op (`persistSession` refuses after close), so the final
      // extension work was silently dropped on the delete path only. The file is removed after
      // that teardown returns, so the ordering this barrier was protecting still holds.
      // Record the deletion in the session's own log before teardown flushes it; a session with no
      // live agent has no sink to write to (and no log that would outlive the delete).
      //
      // The catalog owns the tombstone → lock-hold → teardown → delete → release ordering (see
      // `SessionCatalog.deleteSession`).
      await catalog.deleteSession(sessionId, {
        onBeforeDestroy: () => {
          live.emitEvent?.("session:deleted", { sessionId });
        },
        holdLock: () => {
          live.session?.holdLockAcrossClose?.();
        },
        destroy: async () => {
          // Re-check right before teardown: a switch admitted after the entry guard (during the
          // catalog awaits) must not be torn down / have its target deleted.
          if (live.isSessionSwitching?.() === true || live.getSessionData?.()?.id !== sessionId) {
            throw new Error(`Session "${sessionId}" is currently switching and cannot be deleted.`);
          }
          await this.destroy(live.id);
        },
        releaseLock: async () => {
          await live.session?.releaseSessionLock?.();
        },
      });
      // The session was live, so the caller's delete succeeded whether or not it had a file yet.
      return true;
    }
    return catalog.deleteSession(sessionId);
  }

  /** Find the live root agent currently holding `sessionId` (ownership table lookup). */
  private sessionOwningAgent(sessionId: string): ManagedAgent | undefined {
    for (const managed of this.manager.getAgents()) {
      if (managed.parentId) continue;
      if (managed.getSessionData?.()?.id === sessionId) return managed;
    }
    return undefined;
  }

  private get storeEnv(): ResolvedCoreEnv {
    return this.manager.runtime?.env ?? getEnv();
  }

  getModelProvider() {
    return this.manager.runtime?.modelProvider;
  }

  getEnv() {
    return this.manager.runtime?.env;
  }

  async destroy(agentId: string): Promise<void> {
    // Cascade: drop cached sessions for the agent and any children (the manager
    // already removes them from its registry).
    for (const [id, entry] of [...this.sessions.entries()]) {
      // `parentId` is identity, not presentation. `getSnapshot()` builds the whole UI projection —
      // a transcript copy, subagent summaries, jobs and the tool catalog — for one constant field,
      // and this loop runs for every cached session on every switch/new/delete. A ROOT agent's
      // `parentId` is `undefined`, so `?? snapshot` would pay the full projection for the one entry
      // that is always present; only an entry the manager no longer holds needs the fallback.
      const agent = this.manager.getAgent(id);
      const parentId = agent ? agent.parentId : entry.getSnapshot().parentId;
      if (id === agentId || parentId === agentId) {
        this.sessions.delete(id);
        // Release the handle's bus subscription with it. `destroyAgent` clears the agent scope,
        // which happens to detach the readers too, but relying on that left a closed handle able to
        // re-subscribe to a disposed bus.
        void entry.close?.().catch(() => undefined);
      }
    }
    this.manager.destroyAgent(agentId);

    // `destroyAgent` is synchronous but tears extensions down asynchronously; settle here so
    // an awaiting caller (CLI exit, `/new`, tests) is guaranteed the log's final batch is on
    // disk before this returns. Without it the flush races session teardown.
    await this.manager.settleTeardowns?.();

    // The session lease releases the startup reservation (it knows whether THIS agent made it);
    // releasing it here again would also clear another process's claim on the same empty session.
  }
}

/**
 * Create an in-process AgentSessionHost backed by an AgentManager (or test double).
 */
export function createLocalAgentSessionHost(options: CreateLocalAgentSessionHostOptions): AgentSessionHost {
  return new LocalAgentSessionHostImpl(options);
}
