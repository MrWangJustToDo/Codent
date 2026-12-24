/* eslint-disable max-lines -- Persistence orchestration: write coalescing, lock handover and the
   restore/adopt transaction are one ordered protocol over the same SessionStore, so a split would
   separate a decision from the state it protects. The next extraction seam is the restore/adopt
   path, not the write path. */
/**
 * SessionService — session persistence.
 * `uiMessages` are written only when callers pass them (app `useChat` layer).
 * When uiMessages are provided, they are dehydrated (base64 → `media://` refs)
 * before writing to disk. Runtime (hydrated) messages are never mutated.
 */

import { getFirstUserInput } from "../../agent/compaction/message-utils.js";
import { dehydrateUIMessages, hydrateUIMessages, type MediaHydrationMiss } from "../../agent/media/media-utils.js";
import { PersistGate } from "../../agent/persistence/persist-gate.js";
import { SessionLockController } from "../../agent/persistence/session-lock.js";
import { assertSafeSessionId } from "../../agent/persistence/types.js";
import { TITLE_SYSTEM_PROMPT } from "../../agent/prompt/session-summary-prompts.js";
import { SessionCatalog } from "../../agent/session/session-catalog.js";
import { markRestoreReadFailure } from "../../agent/session/session-restore.js";
import { runSideTextQuery } from "../../models/adapter/side-text-query.js";
import { errorMessage } from "../../utils/errors.js";

import type { SessionStore } from "../../agent/persistence/session-store.js";
import type { SessionData, SessionMeta } from "../../agent/persistence/types.js";
import type { TodoManager } from "../../agent/todo";
import type { ModelStyle } from "../../models/types.js";
import type {
  SessionPersistDispatchOptions,
  SessionPersistAllowance,
  SessionPersistInput,
} from "../../runtime-types/session-host.js";
import type { EmitAgentTelemetryFn } from "../telemetry/emit-agent-telemetry.js";
import type { UsageTracker } from "../telemetry/usage-tracker.js";
import type { UIMessage } from "@tanstack/ai";

export interface SessionRestoreInput {
  /** Report media refs that could not be hydrated from disk (read-side of media IO failure). */
  onMissingMedia?: (miss: MediaHydrationMiss) => void;
  /** Caller's staleness predicate: a timed-out/superseded switch must not lock, write or adopt. */
  isStale?: () => boolean;
}

/**
 * A session read from disk, but not yet adopted.
 *
 * The read and the adoption are two steps on purpose: a session switch is `unload → load`, and
 * everything that can fail during a load (metadata refresh, plan-file read, a throwing host hook)
 * happens BETWEEN them. Until {@link SessionService.adoptRestoredSession} runs, `getSessionData()`
 * still points at the session the agent was actually running — so a failed load leaves a coherent
 * agent instead of half of each session.
 */
export interface RestoredSessionRead {
  /** Canonical form (media refs dehydrated) — what `setSessionData` holds after adoption. */
  session: SessionData;
  /** Hydrated messages for the UI channel, approvals and the sync tracker. */
  uiMessages: UIMessage[];
  /** Cross-process lock attempt token acquired by the read (absent when no lock was taken). */
  lockAttempt?: number;
  /** Session id active when the read acquired the target lock (same-id reload guard). */
  previousSessionId?: string;
}

export interface SessionAdoptInput {
  usage: UsageTracker;
  todoManager: TodoManager | null;
}

/**
 * Outcome of {@link SessionService.saveRestoredMessages}.
 *
 * `written` — on disk. `failed` — the store write threw, so `saveToStore` already emitted the one
 * `session:save-error` row. `refused` — a write gate said no (closed / placeholder / deleted / lost
 * lock / blocked gate); nobody else emitted an event. `stale` — the restore was superseded around
 * the write, so nothing may be reported/adopted. `canonicalize-failed` — the dehydrate pass threw,
 * so nothing was attempted.
 */
export type RestoredRepairOutcome = "written" | "failed" | "refused" | "stale" | "canonicalize-failed";

/** Internal result of one `saveToStore` attempt (gates vs actual write failure need different reports). */
type SaveToStoreOutcome = "written" | "failed" | "refused";

/** Epoch surface required by the session-name write path (captured `Epoch` satisfies it). */
export interface SessionNameEpoch {
  isCurrent(): boolean;
  isStable(): boolean;
}

/** Input for the one session-name write path (rename `/rename` and manual title generation). */
export interface SessionNameWriteInput {
  name: string;
  /** Restored if the write does not land (defaults to the record's name before this call). */
  previousName?: string;
  epoch?: SessionNameEpoch;
  /** Additional guard evaluated after the await (the agent's destroyed flag). */
  isStable?: () => boolean;
  /** Persist the state snapshot; resolves true only when the write reached disk. */
  persist: () => Promise<boolean>;
  /** Broadcast the optimistic display name / its rollback. */
  onDisplayName?: (name: string) => void;
}

export type SessionNameWriteOutcome = { ok: true; name: string; stable: boolean } | { ok: false; stable: boolean };

/** Internal result of the auto-title side query; the caller emits the one `session:title` row. */
interface AutoTitleOutcome {
  title: string;
  ok: boolean;
  error?: string;
}

function epochIsStable(epoch: SessionNameEpoch | undefined): boolean {
  return epoch ? epoch.isStable() : true;
}

/** Dispatch-time identity captured by `persistSession` for a queued write. */
interface PersistDispatchContext {
  data: SessionData | null;
  sessionId?: string;
  epoch?: SessionNameEpoch;
  allowance?: SessionPersistAllowance;
}

interface PendingUiPersist {
  resolve: () => SessionPersistInput;
  context: PersistDispatchContext;
}

export class SessionService {
  private store: SessionStore | null = null;
  /** Catalog/lifecycle view over {@link store}; the only path for reserve/list/delete/lock ops. */
  private catalog: SessionCatalog | null = null;
  private data: SessionData | null = null;
  private config: { modelStyle: string; model: string; modelEntryIndex?: number; modelEntryId?: string } | null = null;
  /**
   * Per-session persist serialization. See {@link persistSession}.
   */
  private persistQueue: Promise<void> = Promise.resolve();
  /**
   * Newest UI snapshot admitted behind the in-flight write (coalesced path).
   *
   * One model call can inject several synthetic messages (ctx sections, a todo nag, a repeat
   * nudge, background work), and each used to enqueue its own full-snapshot write. Only the
   * newest one is written now: the channel is append-only within a session, so the newest
   * snapshot is a superset of the ones it replaces.
   */
  private pendingUiPersist: PendingUiPersist | null = null;
  /** Drain promise for the coalesced UI path; every caller of the burst joins it. */
  private uiPersistDrain: Promise<boolean> | null = null;
  /**
   * Set by {@link close} (session deletion / teardown). Once closed, no new write may reach the
   * store: a queued `pump-complete` save or an async title resolution would otherwise recreate a
   * session file that `deleteSession` just removed.
   */
  private closed = false;
  /**
   * Stand-in session used while a target is being restored (see {@link setSessionDataPlaceholder}).
   * Present ⇒ writes are refused: the transcript it stands for is not loaded yet.
   */
  private restorePlaceholder: SessionData | null = null;
  /** In-flight {@link saveToStore} writes, including the async title write that bypasses the queue. */
  private readonly pendingSaves = new Set<Promise<boolean>>();
  /**
   * In-process name revision per SessionData record.
   *
   * Two overlapping name writes (concurrent `/rename` calls, or a manual rename racing the async
   * auto-title) must not roll each other back: a rollback is allowed only when this write is still
   * the newest one that touched the record. WeakMap so a replaced session record is collectable.
   */
  private readonly nameRevisions = new WeakMap<object, number>();
  /**
   * Sessions whose auto-title side query is already running.
   *
   * Two writes race on a brand-new session (the first user message, then the pump-complete
   * snapshot); each used to start its own paid side query, and the later answer overwrote the
   * earlier title.
   */
  private readonly titleInFlight = new Set<string>();
  /**
   * Aborted by {@link close}: an in-flight auto-title side query is cancelled instead of being
   * allowed to resolve into a closed writer (and its callbacks are independently closed-guarded).
   */
  private readonly titleAbort = new AbortController();
  /** Keep the cross-process lock across {@link close} for a live delete (released after removal). */
  private keepLockAcrossClose = false;
  /**
   * Target lock acquired by the most recent successful restore read and not adopted yet.
   *
   * Cleared on adoption or by {@link abandonUnadoptedRestoreTarget}. Kept here so a timeout/abort
   * path that only knows the service (not the read result) can still release the unadopted target
   * sidecar without touching a recovery that already re-acquired another session.
   */
  private pendingRestoreLock: { targetId: string; previousId?: string; attempt: number } | null = null;

  /**
   * Cross-process lock over the session logs this service opens.
   *
   * On the SERVICE rather than on the store: a store instance is created per binding (and a second
   * one exists for deletion), while "the session this agent is on" is a property of the agent, held
   * for exactly as long as this service and released by {@link close}. See `session-lock.ts` for why
   * the in-process claim cannot cover another process.
   */
  private readonly sessionLock = new SessionLockController();

  /**
   * Name the runtime that owns this service's locks.
   *
   * Called once by the agent, before any store is bound. Composed with a per-process instance id
   * inside `SessionLock`, so two processes that both name their agent "main" cannot agree they are
   * the same owner.
   */
  setLockOwner(ownerId: string): void {
    this.sessionLock.setOwner(ownerId);
  }

  /**
   * Register the handler that reports a lock taken over by another process.
   *
   * The controller cannot emit telemetry itself (it has no bus); the agent wires this to
   * `session:save-error` / `session:diagnostic` so the takeover is visible instead of silent.
   */
  setLockLostHandler(handler: ((sessionId: string, reason?: unknown) => void) | undefined): void {
    this.sessionLock.setLostHandler(handler);
  }

  /**
   * Try to take back a lock another process took over.
   *
   * Called before refusing a write: a peer that has closed (or whose TTL expired) is recoverable on
   * the next message, instead of leaving the session read-only until the process restarts.
   */
  async reacquireLostLock(): Promise<boolean> {
    return this.sessionLock.reacquireLost(this.catalog?.getEnv());
  }

  /**
   * Mark the active session's cross-process lock as lost (e.g. a post-commit lock handover failed
   * because another process holds the target). Writes are refused until the next write attempt
   * reacquires the lock, and the lost handler reports the failure.
   */
  markLockLost(sessionId: string, reason?: unknown): void {
    this.sessionLock.markLost(sessionId, reason);
  }

  setStore(
    store: SessionStore,
    config: { modelStyle: string; model: string; modelEntryIndex?: number; modelEntryId?: string }
  ): void {
    this.store = store;
    this.catalog = SessionCatalog.fromStore(store);
    this.config = config;
  }

  /** The catalog entry for this service's store, or null before a store is bound. */
  getCatalog(): SessionCatalog | null {
    return this.catalog;
  }

  async listSessions(): Promise<SessionMeta[]> {
    if (!this.catalog) return [];
    return this.catalog.list();
  }

  /**
   * Take the cross-process lock for the session this service is now on (POST-COMMIT handover).
   *
   * Called after a COMMIT, not only from the restore read: a `/new` session never goes through
   * `readSessionForRestore`, and a session created and saved here could otherwise be resumed by
   * another process while this one keeps appending to it. Idempotent for the id already held.
   *
   * Throws {@link SessionLockedError} when another process holds it; the caller runs it as a
   * post-commit step, where a failure is reported without undoing a switch that already happened.
   * Because this runtime has ALREADY left the old session, a failed handover releases the old
   * session's own lock (it must not keep heartbeating a session we no longer run) and keeps the
   * new session marked lost so writes are refused until a later re-acquire succeeds.
   */
  async lockSession(sessionId: string): Promise<void> {
    await this.sessionLock.handoverSession(sessionId, this.catalog?.getEnv());
  }

  /**
   * Keep the cross-process session lock held across {@link close}.
   *
   * The live-delete path destroys the agent (whose teardown closes this service) and only then
   * removes the log file. Releasing the lock at the end of `close()` opened a window in which
   * another process could acquire the id before `SessionStore.delete`, making the delete fail with
   * `SessionLockedError` and leaving the file behind. The caller must call
   * {@link releaseSessionLock} after deleting the file.
   */
  holdLockAcrossClose(): void {
    this.keepLockAcrossClose = true;
  }

  /** Release the cross-process lock retained by {@link holdLockAcrossClose}. */
  async releaseSessionLock(): Promise<void> {
    this.keepLockAcrossClose = false;
    await this.sessionLock.releaseAll();
  }

  /**
   * Close this session's writer and wait for writes already in flight.
   *
   * The deletion path must call this before removing the log file: a persist queued by the
   * cancelled pump, or an async title resolution, otherwise lands after `SessionStore.delete`
   * and resurrects the deleted session. Closing is intentionally irreversible here — a
   * `SessionService` belongs to one agent, and an agent whose session was deleted is destroyed.
   */
  async close(): Promise<void> {
    // Any unadopted restore attempt is moot once the writer closes; its lock is released below.
    this.pendingRestoreLock = null;
    // A side query that never settles must not pin a session id forever; after close there is no
    // continuation that could title it anyway.
    this.titleInFlight.clear();
    // Snapshot the admitted tail before flipping the gate. `persistSession` refuses writes
    // submitted after this point, but writes already admitted must still run to completion.
    const admitted = this.persistQueue;
    this.closed = true;
    // Cancel any in-flight auto-title side query; its closed/epoch guards also drop late results.
    this.titleAbort.abort();
    try {
      await admitted;
      // A title save is a direct `saveToStore` call, not part of `persistQueue`; wait for those
      // too. Loop because a queued save can start another one while we await.
      while (this.pendingSaves.size > 0) {
        await Promise.allSettled([...this.pendingSaves]);
      }
    } finally {
      // Hand the disk session back only AFTER the writer has drained. Releasing earlier let another
      // process acquire the id and append while this one still had queued writes — the exact
      // cross-process merge the lock exists to prevent. A live delete retains the lock until the
      // file is removed (see holdLockAcrossClose).
      if (!this.keepLockAcrossClose) await this.sessionLock.releaseAll();
    }
  }

  /** Whether {@link close} has refused further writes. */
  isClosed(): boolean {
    return this.closed;
  }

  /** Update the model used by this session and by new sessions (model switch via `ManagedAgent.setModel`). */
  setModelConfig(modelStyle: ModelStyle, model: string, modelEntryIndex?: number, modelEntryId?: string): void {
    if (this.config) {
      this.config.modelStyle = modelStyle;
      this.config.model = model;
      this.config.modelEntryIndex = modelEntryIndex;
      this.config.modelEntryId = modelEntryId;
    }
    // Mirror onto the active session record: previously only `store.create` wrote
    // the model, so a `/models` switch never reached disk and restoring always
    // fell back to the creation-time (default) model.
    // During a restore this `data` is still the LEAVING session while `modelStyle/model` describe
    // the target. Mirroring here rewrote the departure's record (and a title write racing the
    // restore then persisted it). The adopted record already carries the right values.
    if (this.data && this.persistPaused === 0) {
      this.data.modelStyle = modelStyle;
      this.data.model = model;
      this.data.modelEntryIndex = modelEntryIndex;
      this.data.modelEntryId = modelEntryId;
    }
  }

  getStore(): SessionStore | null {
    return this.store;
  }

  setSessionData(data: SessionData): void {
    this.data = data;
    this.persistGate.clear();
    // Adopting any other session ends a restore placeholder's life (see
    // {@link setSessionDataPlaceholder}).
    if (this.restorePlaceholder && this.restorePlaceholder !== data) this.restorePlaceholder = null;
  }

  /**
   * The one name write path for `/rename` and manual title generation.
   *
   * Mutates the record optimistically, broadcasts the display name, awaits the persist passed by
   * the host, then treats a persisted write as success even if a switch landed while it was in
   * flight (`stable` reports the switch separately). A write that did not land is rolled back in
   * memory; the display name is restored whenever this record is STILL the live session
   * (`this.data === session`), even if a switch is merely in flight (`isStable` false), so the UI
   * cannot show the rolled-back name while `SessionData` shows the old one. Once a switch adopted
   * another record the display belongs to the target and is left untouched. The caller owns
   * emitting the `session:title` outcome.
   *
   * Rollback is revision-guarded: if a newer name write (a concurrent `/rename` or the auto-title)
   * landed while this persist awaited, this call neither overwrites the record nor broadcasts a
   * stale display name.
   */
  async writeSessionName(input: SessionNameWriteInput): Promise<SessionNameWriteOutcome> {
    const stable = () => epochIsStable(input.epoch) && (input.isStable?.() ?? true);
    const session = this.data;
    if (!session) return { ok: false, stable: stable() };
    const priorName = session.name;
    const revision = this.nextNameRevision(session);
    session.name = input.name;
    input.onDisplayName?.(input.name);
    const persisted = await input.persist();
    const stillStable = stable();
    // A closed service has no durable writer: it must not report a landed rename even if a host
    // double returned true for the persist callback.
    const persistedOk = persisted && !this.closed;
    if (!persistedOk) {
      // CAS on BOTH identity and revision: if another rename / auto-title landed while this write
      // was awaiting, rolling back to the old name would overwrite the newer value.
      const stillOwnsName = this.nameRevision(session) === revision && session.name === input.name;
      if (stillOwnsName) {
        session.name = input.previousName ?? priorName;
        const stillCurrent = this.data === session && !this.closed;
        if (stillCurrent) input.onDisplayName?.(session.name);
      }
      return { ok: false, stable: stillStable };
    }
    // The write reached disk. A switch that lands during or after the persist belongs to the
    // leaving record's final flush, not a rollback: restoring the old name in memory here would
    // let that flush overwrite the rename the host was told succeeded.
    return { ok: true, name: input.name, stable: stillStable };
  }

  /** Current name revision of one session record. */
  private nameRevision(session: SessionData): number {
    return this.nameRevisions.get(session) ?? 0;
  }

  /** Advance and return the record's name revision (every name mutation claims a new one). */
  private nextNameRevision(session: SessionData): number {
    const next = this.nameRevision(session) + 1;
    this.nameRevisions.set(session, next);
    return next;
  }

  /** Whether the auto-title may still name this record (unset / whitespace / default label). */
  private isAutoTitlePlaceholder(name: string | undefined): boolean {
    return !name || !name.trim() || name === "New Session";
  }

  /**
   * Adopt a stand-in for a session that is about to be restored.
   *
   * Bootstrap needs the id before the transcript is loaded: the workspace timeline binds at agent
   * construction (independent of the session id), and the session is read once the runtime exists.
   * The stand-in carries only the id and the creation-time model — it is NOT a persistable target,
   * and every write dispatched while it is active is refused.
   *
   * That refusal is the structural guarantee behind the restore ordering: the state carried over
   * before adoption (`/models`-style model, reasoning effort, plan phase, approvals) must reach the
   * *target*, and the target still has to be read. Writing at that moment used to be harmless only
   * because the write path also happened to compare session ids and object identity, which holds
   * exactly as long as nothing between the read and the adoption awaits. Any `await` added there
   * turned the stand-in into "the leaving session with an empty transcript".
   */
  setSessionDataPlaceholder(data: SessionData): void {
    this.data = data;
    this.restorePlaceholder = data;
  }

  /**
   * Give up the stand-in without adopting anything (a failed restore).
   *
   * Clearing the guard alone was not enough: the placeholder stays `data`, so a later state-only
   * persist (teardown/shutdown hooks) rewrote the target log with an empty transcript. Drop the
   * reference too, so "no session" is the honest state until a real one is adopted.
   */
  clearRestorePlaceholder(): void {
    if (this.data === this.restorePlaceholder) this.data = null;
    this.restorePlaceholder = null;
  }

  getSessionData(): SessionData | null {
    return this.data;
  }

  /**
   * Nesting depth of a persistence pause.
   *
   * A restore applies the target's model/effort to the HOST before the target transcript is
   * adopted. Those setters persist as a side effect, and at that moment `getSessionData()` still
   * names the LEAVING session — so the write landed the target's model/effort in the departure's
   * file. The placeholder covers bootstrap restores; this covers a runtime `/resume`, where the
   * leaving session is a real (not stand-in) record.
   */
  private persistPaused = 0;
  private readonly persistGate = new PersistGate();

  /** Refuse writes while a restore is applying the target's state to the host. Nesting-safe. */
  pausePersist(): void {
    this.persistPaused += 1;
  }

  resumePersist(): void {
    this.persistPaused = Math.max(0, this.persistPaused - 1);
  }

  /** Refuse every write until the next session adoption or an explicit recovery clear. */
  blockPersist(): void {
    this.persistGate.block();
  }

  /**
   * Explicit recovery path for a blocked writer: clear the latch once the caller has restored a
   * coherent state. Also cleared by any later adoption (`setSessionData`).
   */
  unblockPersist(): void {
    this.persistGate.clear();
  }

  private ensureSession(): void {
    const catalog = this.catalog;
    if (this.data || !catalog || !this.config) return;
    this.data = catalog.create({
      modelStyle: this.config.modelStyle,
      model: this.config.model,
      modelEntryIndex: this.config.modelEntryIndex,
      modelEntryId: this.config.modelEntryId,
    });
  }

  /**
   * Ensure in-memory session data exists (allocates the stable `ses_` id without
   * writing to disk; the first `save()` writes the file). Used to fix a fresh
   * session's id before its first persist so file sinks keyed by sessionId have
   * a stable directory from the start.
   */
  ensureSessionData(): SessionData | null {
    this.ensureSession();
    return this.data;
  }

  private async generateSessionTitle(
    userMessage: string,
    input: Pick<
      SessionPersistInput,
      "usage" | "resolveTextAdapter" | "emitSessionTitle" | "emitEvent" | "epoch" | "runId"
    > & {
      /** The session this title belongs to; every event it emits names it explicitly. */
      sessionId?: string;
    }
  ): Promise<AutoTitleOutcome> {
    const { usage, resolveTextAdapter, emitEvent, sessionId, epoch, runId } = input;
    // Nothing to title. An empty prompt made the side LLM invent a title for a conversation
    // that does not exist yet; some providers answer with a plausible-looking name and some
    // reject the request outright (400 → the caller's fallback is also empty). The persist
    // path gates on this before calling, and the guard lives here too so no caller can hand
    // the summarizer an empty conversation.
    if (!userMessage.trim() || this.closed || !epochIsStable(epoch)) {
      return { title: "", ok: false, error: "no title generated" };
    }
    try {
      const textAdapter = (await resolveTextAdapter?.()) ?? null;
      if (!textAdapter || this.closed || !epochIsStable(epoch)) {
        return { title: userMessage.slice(0, 50), ok: true };
      }
      const { text, usage: queryUsage } = await runSideTextQuery(textAdapter, {
        // The ONE title prompt. The auto path used to inline a second copy without the
        // "same language" rule, so a Chinese conversation could get an English title while the
        // manual `/title` path got it right.
        systemPrompt: TITLE_SYSTEM_PROMPT,
        userPrompt: userMessage.slice(0, 500),
        maxOutputTokens: 30,
        purpose: "title",
        // Cancelled by `close()` so teardown does not wait for a paid side query that can no
        // longer write anything.
        abortSignal: this.titleAbort.signal,
        // The port's own facts reach the timeline like the manual `/title` path: without this, a
        // failed auto-title kept only `session:title{ok:false}` and lost mode/duration/raw/fallback
        // (the structured-mode retry was invisible).
        onEvent: (event) => {
          if (this.closed || !epochIsStable(epoch)) return;
          const { type, ...payload } = event;
          // The side query resolves after the session may have switched, and after a later turn may
          // have begun: name the session AND the run it was started for, or the default would file
          // the row under whatever is live now.
          emitEvent?.(
            type,
            payload as never,
            sessionId !== undefined || runId !== undefined
              ? {
                  ...(sessionId !== undefined ? { sessionId } : {}),
                  ...(runId !== undefined ? { runId } : {}),
                }
              : undefined
          );
        },
      });

      // Book the spend to the session that asked. The tracker on `input` belongs to whatever
      // session is live NOW, so an unguarded add moved this conversation's title cost onto a
      // session the user had just switched to (and left the source record short). The guard is
      // `epochIsStable` (current session generation AND no switch in flight), matching the rest of
      // the title path.
      if (queryUsage && !this.closed && epochIsStable(epoch)) {
        usage.addTotal(queryUsage);
      }

      return { title: text.slice(0, 80) || userMessage.slice(0, 50), ok: true };
    } catch (error) {
      // The port reports its own transport / model failures (`side-query:error`); this catch also
      // covers adapter resolution and any non-LLM throw. The fallback title is still applied by the
      // caller, but the generation FAILED: the caller emits exactly one `session:title{ok:false}`
      // row for it (previously this catch emitted one and the outer resolution emitted a second,
      // contradictory `ok:true` for the same attempt).
      return { title: userMessage.slice(0, 50), ok: false, error: errorMessage(error) };
    }
  }

  /**
   * Single save + error-emit path used by both the main persist and the
   * async title save, so a failure is always surfaced (never silently dropped).
   *
   * Returns whether the write landed. A caller that tracks persist state (the
   * session-sync fingerprint) must only mark content persisted on `true`: a
   * failed write that still marks it persisted suppresses every later retry of
   * the same content, so the loss never converges. `false` also covers
   * "no store / no data", where there is nothing to persist.
   */
  private async saveToStore(
    emitEvent: EmitAgentTelemetryFn | undefined,
    data: SessionData,
    target: string,
    options: {
      admitted?: boolean;
      epoch?: SessionPersistInput["epoch"];
      /** Restore repair writes: do not inherit the DEPARTURE session's persist gate. */
      ignorePersistGate?: boolean;
      /** Run identity captured by the caller; explicit `null` pins "no run" on save-error rows. */
      runId?: string | null;
    } = {}
  ): Promise<SaveToStoreOutcome> {
    const catalog = this.catalog;
    // A queued persist was admitted before `close()`; it must still land. Direct writers
    // (the async title save) are not admitted and must stop once the writer is closed.
    if ((this.closed && !options.admitted) || !catalog) return "refused";
    // A title write belongs to the session that asked: a switch in flight (or a committed switch)
    // must not let it land while the transcript is being handed over.
    if (options.epoch && !epochIsStable(options.epoch)) return "refused";
    // Same rule for a restore stand-in: it is never a save target (see setSessionDataPlaceholder).
    if (this.restorePlaceholder && data === this.restorePlaceholder) return "refused";
    if (catalog.isDeleted(data.id)) return "refused";
    // The direct writer (async title save) is not part of `persistQueue`, so it needs the same
    // lost-lock guard. It does not re-acquire: the queued path owns that recovery.
    if (this.sessionLock.hasLost(data.id)) return "refused";
    // A restore repair targets the session about to be adopted; a persistGate latched by a FAILED
    // switch belongs to the departure and must not swallow this target's consistency write.
    if (!options.ignorePersistGate && this.persistGate.isBlocked()) return "refused";
    // Track the direct write too: `generateSessionTitle` calls this outside `persistQueue`, and
    // `close()` must be able to wait for it before the log is deleted.
    const run = (async (): Promise<SaveToStoreOutcome> => {
      try {
        if (options.epoch && !epochIsStable(options.epoch)) return "refused";
        await catalog.save(data);
        return "written";
      } catch (err) {
        const errorMsg = errorMessage(err);
        // This is the direct (queue-bypassing) writer — the async title save — so `data` may be a
        // session that was switched away from before the write failed. Name it explicitly; the
        // envelope default ("the current session") would file the failure under the target.
        emitEvent?.(
          "session:save-error",
          { target, error: errorMsg },
          options.runId !== undefined ? { sessionId: data.id, runId: options.runId } : { sessionId: data.id }
        );
        return "failed";
      }
    })();
    const tracked = run.then(
      (outcome) => outcome === "written",
      () => false
    );
    this.pendingSaves.add(tracked);
    try {
      return await run;
    } finally {
      this.pendingSaves.delete(tracked);
    }
  }

  /**
   * Persist session MESSAGES and/or state.
   *
   * Accepts a thunk so the payload can be resolved when the queued write actually runs.
   * That matters for state-only persists: a mode switch dispatches one while
   * an earlier one is still queued (`dehydrateUIMessages` is async), and a payload
   * captured at dispatch time would write the *pre-switch* state over the newer
   * one. Resolving late means the last write always carries the newest state.
   *
   * Identity does NOT resolve late: `options.sessionId` / `options.epoch` (or the object input's
   * fields) are captured at dispatch and checked BOTH at admission and inside the queued write.
   * A thunk therefore cannot borrow the target session's epoch after a switch. `allowDuringSwitch`
   * is a closed reason whitelist (`session-switch` for the leaving transcript flush,
   * `session-restore` for the restore's own post-adoption writes); even then `isCurrent()` must
   * still hold, so a same-id `/resume` cannot let an old transcript overwrite the adopted record.
   *
   * Callers with a message snapshot that must not move (`saveSessionUIMessages`)
   * still pass the exact messages; only the ambient state is re-read.
   *
   * @returns whether everything the caller asked for reached disk. Callers that
   * mark the content persisted (see {@link saveToStore}) must gate on this.
   */
  async persistSession(
    input: SessionPersistInput | (() => SessionPersistInput),
    options: SessionPersistDispatchOptions = {}
  ): Promise<boolean> {
    if (this.closed) return false;
    const staticInput = typeof input === "function" ? undefined : input;
    const dispatchData = this.data;
    const dispatchSessionId = options.sessionId ?? staticInput?.sessionId ?? dispatchData?.id;
    const dispatchEpoch = options.epoch ?? staticInput?.epoch;
    const allowance = options.allowDuringSwitch;
    // Admission-time gate, for BOTH object inputs and thunks: a write aimed at another session or
    // an unstable epoch is refused now, not only when the queue eventually reaches it.
    if (dispatchSessionId !== undefined && this.data !== null && this.data.id !== dispatchSessionId) {
      return false;
    }
    if (dispatchEpoch && !this.epochAllowed(dispatchEpoch, allowance)) return false;
    // A lock another process took over means this writer no longer owns the log. Try to take it back
    // first (the peer may have exited); appending behind a live peer is the merged-transcript failure
    // the lock exists to prevent, so refuse if it is still held.
    if (this.sessionLock.hasLost(this.data?.id) && !(await this.reacquireLostLock())) return false;
    // The reacquire await is an admission gap: close()/a switch can land while we wait, and a write
    // admitted after that would be enqueued outside the close drain (and after lock release).
    if (this.closed) return false;
    if (dispatchSessionId !== undefined && this.data !== null && this.data.id !== dispatchSessionId) {
      return false;
    }
    if (dispatchEpoch && !this.epochAllowed(dispatchEpoch, allowance)) return false;
    // Refuse at DISPATCH, not at execution: the writes that ride a restore are admitted here, and
    // the queue would run them after adoption (when they look harmless). A placeholder means the
    // target's transcript is not loaded yet, so nothing this session writes can be its truth.
    // A paused restore has the same problem with the OPPOSITE identity: the data is still the
    // leaving session while the setters already describe the target.
    if (this.restorePlaceholder || this.persistPaused > 0 || this.persistGate.isBlocked()) return false;
    const resolveInput = typeof input === "function" ? input : () => input;
    const context: PersistDispatchContext = {
      data: dispatchData,
      ...(dispatchSessionId !== undefined ? { sessionId: dispatchSessionId } : {}),
      ...(dispatchEpoch ? { epoch: dispatchEpoch } : {}),
      ...(allowance ? { allowance } : {}),
    };

    // State-only writes keep their own turn: they carry no transcript, so folding them into a
    // later UI snapshot would silently drop the write they were asked for.
    if (!options.coalesceUiMessages) {
      const run = this.persistQueue.then(() => this.persistSessionInner(resolveInput(), context));
      // Keep the stored chain non-rejecting so one failure cannot stall later saves.
      this.persistQueue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    }

    // Coalesced path: the newest admitted snapshot wins, and the whole burst awaits one drain.
    // Replacing the pending slot is what guarantees the newest snapshot lands; the dispatch
    // context rides with it so the identity checks stay bound to the snapshot owner.
    this.pendingUiPersist = { resolve: resolveInput, context };
    const existing = this.uiPersistDrain;
    if (existing) return existing;
    const drain = this.persistQueue.then(() => this.drainUiPersists());
    this.uiPersistDrain = drain;
    this.persistQueue = drain.then(
      () => undefined,
      () => undefined
    );
    return drain;
  }

  /**
   * The one place that decides whether a captured epoch may write right now.
   *
   * `isCurrent()` is always required (the captured session generation must still be live). A
   * switch in flight (`isStable()` false) is refused unless the write names one of the closed
   * whitelist reasons.
   */
  private epochAllowed(epoch: SessionNameEpoch, allowance: SessionPersistAllowance | undefined): boolean {
    if (!epoch.isCurrent()) return false;
    if (epoch.isStable()) return true;
    return allowance === "session-switch" || allowance === "session-restore";
  }

  private contextAllowed(context: PersistDispatchContext | undefined): boolean {
    if (!context) return true;
    if (context.data !== null && this.data !== context.data) return false;
    if (context.sessionId !== undefined && this.data !== null && this.data.id !== context.sessionId) {
      return false;
    }
    if (context.epoch && !this.epochAllowed(context.epoch, context.allowance)) return false;
    return true;
  }

  /**
   * Write the newest queued UI snapshot, repeating while another arrived meanwhile.
   *
   * The loop takes the pending snapshot *before* awaiting, so anything admitted during the
   * write becomes the next iteration's payload. A burst of injections therefore costs one
   * write (or two when the later ones land while the first is already dehydrating) instead of
   * one per injection.
   *
   * A failed write does not abort the burst: a newer snapshot may still converge, and when it
   * does the burst reports success (its content is the superset that reached disk). Only a
   * failure of the LAST attempt is rethrown, so the caller still reports `session:save-error`
   * when nothing landed.
   */
  private async drainUiPersists(): Promise<boolean> {
    let ok = false;
    let failure: unknown;
    try {
      while (this.pendingUiPersist) {
        const next = this.pendingUiPersist;
        this.pendingUiPersist = null;
        try {
          ok = await this.persistSessionInner(next.resolve(), next.context);
          failure = undefined;
        } catch (error) {
          ok = false;
          failure = error;
        }
      }
    } finally {
      // Synchronous with the loop exit (no await between the check and here), so a caller
      // arriving afterwards starts a new drain instead of joining a finished one.
      this.uiPersistDrain = null;
    }
    if (failure !== undefined) throw failure;
    return ok;
  }

  /**
   * Wait for queued session writes to settle before switching the active transcript.
   *
   * A resume/branch replaces `this.data`; letting a queued write run afterward would make
   * a pre-switch payload race the new session even though `persistSessionInner` now
   * refuses a stale target. The explicit drain makes the switch ordering deterministic.
   */
  async awaitPersistIdle(): Promise<void> {
    while (true) {
      const pending = this.persistQueue;
      await pending;
      if (pending === this.persistQueue) return;
    }
  }

  private async persistSessionInner(input: SessionPersistInput, context?: PersistDispatchContext): Promise<boolean> {
    // Reaching here means `persistSession` admitted this write before `close()`. Drain it:
    // rejecting at execution time would silently drop the final pump-complete on teardown.
    // Identity is re-checked at execution: a queued write captured before a switch must not be
    // retargeted onto the adopted session (even when the id is the same after a same-id /resume).
    if (!this.contextAllowed(context)) return false;
    const {
      usage,
      todoManager,
      planMode,
      autoMode,
      reasoningEffort,
      resolveTextAdapter,
      onTitleResolved,
      emitEvent,
      uiMessages,
      emitSessionTitle,
    } = input;
    const catalog = this.catalog;
    if (!this.store || !catalog) return false;
    if (!this.data) {
      this.ensureSession();
      return this.persistSessionInner(input, context);
    }
    // Capture the target object for the whole write. `this.data` may be replaced by a
    // resume/new while dehydrate/save is awaiting, and a stale write must never be
    // retargeted onto the newly adopted session.
    const data = this.data;
    if (catalog.isDeleted(data.id)) return false;
    if (input.sessionId !== undefined && data.id !== input.sessionId) {
      // A write captured before a session switch must not be retargeted onto the new session.
      return false;
    }
    data.usage = { ...usage.getTotal() };
    data.cost = usage.getTotalCostUsd();
    // Exact per-sample sum; see `SessionData.billedInputTokens` for why it is not derivable.
    data.billedInputTokens = usage.getBilledInputTokens();
    data.contextTokens = usage.getContextFillTokens();
    // Lifetime measured LLM duration / generated output: plain optional fields on the persisted
    // state snapshot (older sessions omit them and restore as 0). Guarded for partial test doubles.
    if (typeof usage.getLlmDurationMs === "function") data.llmDurationMs = usage.getLlmDurationMs();
    if (typeof usage.getLlmOutputTokens === "function") data.llmOutputTokens = usage.getLlmOutputTokens();

    if (todoManager) {
      data.todos = todoManager.getItems();
      data.todoTitle = todoManager.getTitle();
      data.todoPlanBound = todoManager.isPlanBound();
    }

    if (planMode !== undefined) {
      data.planMode = !planMode || planMode.phase === "off" ? null : { ...planMode, steps: [...planMode.steps] };
    }

    if (autoMode !== undefined) {
      data.autoMode = autoMode;
    }

    // `in` check: explicit undefined (e.g. `/models <model> off`) also clears the field.
    if ("reasoningEffort" in input) {
      data.reasoningEffort = reasoningEffort;
    }

    // `messagesPersisted` stays false when dehydrate fails: the messages (the
    // part the caller asked for) never reached `data.uiMessages`, so the caller
    // must not mark them persisted — otherwise the retry is suppressed too.
    let messagesPersisted = true;
    if (uiMessages !== undefined) {
      // An empty list is never written: an empty persist must not erase a session whose
      // messages simply were not passed. Starting a new conversation creates a new session
      // instead of blanking the old one.
      if (uiMessages.length === 0) {
        messagesPersisted = false;
      } else {
        // Dehydrate extracts base64 assets to the media store (disk writes). This
        // runs BEFORE saveToStore, so a media IO failure would reject persistSession
        // and — for fire-and-forget hosts (`void …persist…`) — escape as an
        // unhandled rejection. Keep persist best-effort: surface it like any save
        // failure and fall through with the previous messages, still saving the rest
        // of the session state.
        try {
          const dehydrated = await dehydrateUIMessages(uiMessages, { env: catalog.getEnv() });
          // A resume/new can replace `this.data` during the media write. Do not mutate or
          // save the newly adopted session with the old session's transcript.
          if (this.data !== data) return false;
          data.uiMessages = dehydrated;
        } catch (err) {
          messagesPersisted = false;
          emitEvent?.(
            "session:save-error",
            {
              target: "session+uiMessages",
              error: errorMessage(err),
            },
            // The write belongs to `data`, which may no longer be the live session. Pin the run too.
            input.runId !== undefined ? { sessionId: data.id, runId: input.runId } : { sessionId: data.id }
          );
        }
      }
    }

    // Regenerate the title for blank names too, not just "New Session": legacy
    // sessions whose name was overwritten to "" before the empty-title guard
    // would otherwise never retitle again (name !== "New Session").
    if (!data.name || data.name === "New Session") {
      const firstUserText = getFirstUserInput(uiMessages || []).trim();
      // A brand-new session is persisted *before* its first turn by state-only writes:
      // state-only persists carry no `uiMessages`, and a new-session mode reset queues one,
      // whose lazily-resolved payload lands after the new session is adopted. There is
      // nothing to title at that point — an empty prompt produced a title with no conversation
      // behind it and a wasted side call (some providers reject the empty input outright, which
      // surfaced only as a `side-query` warn). Title only once a persist actually carries a
      // first user message.
      if (firstUserText && !this.titleInFlight.has(data.id)) {
        // Capture the session identity: the title LLM call is async, and a /new or
        // /resume during it swaps `this.data`. Without this guard the old session's
        // title would be written into (and persisted to) the new session.
        const target = data;
        // Capture the name revision too: a manual `/rename` during the side query must win over
        // the late automatic title (which would otherwise overwrite a user-chosen name).
        const titleStartRevision = this.nameRevision(target);
        this.titleInFlight.add(target.id);
        this.generateSessionTitle(firstUserText, {
          usage,
          resolveTextAdapter,
          epoch: input.epoch,
          sessionId: target.id,
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          ...(emitSessionTitle ? { emitSessionTitle } : {}),
          ...(emitEvent ? { emitEvent } : {}),
        })
          .then(async (outcome) => {
            // The title belongs to the session that asked: closed writer, a switch committed (or in
            // flight) while the query ran means neither the name nor its broadcast may land on the
            // target session. Hosts that do not capture an epoch keep the object-identity fallback.
            if (this.closed) return;
            if (input.epoch ? !epochIsStable(input.epoch) : this.data !== target) return;
            // A manual rename that landed while the side query ran owns the name now; abandon the
            // automatic title instead of overwriting it.
            if (this.nameRevision(target) !== titleStartRevision || !this.isAutoTitlePlaceholder(target.name)) {
              return;
            }
            const trimmed = outcome.title.trim();
            const canStillBroadcast = () =>
              !this.closed && (input.epoch ? epochIsStable(input.epoch) : this.data === target);
            if (!trimmed) {
              // A whitespace-only provider reply. Keep "New Session" — and repair legacy
              // blank names so the UI never shows an empty label — until a later persist
              // regenerates the title.
              if (!target.name || !target.name.trim()) {
                const previousName = target.name;
                const blankRevision = this.nextNameRevision(target);
                target.name = "New Session";
                const saved = await this.saveToStore(emitEvent, target, "session-title", {
                  epoch: input.epoch,
                  ...(input.runId !== undefined ? { runId: input.runId } : {}),
                });
                if (saved !== "written") {
                  if (this.nameRevision(target) === blankRevision && target.name === "New Session") {
                    target.name = previousName;
                  }
                  if (this.nameRevision(target) === blankRevision && canStillBroadcast()) {
                    emitSessionTitle?.({ ok: false, error: "the session title could not be saved" }, target.id);
                  }
                }
              }
              return;
            }
            const previousName = target.name;
            const titleRevision = this.nextNameRevision(target);
            target.name = trimmed;
            // Persist FIRST: report success and broadcast the display name only after the write
            // landed. A failed write rolls the in-memory name back (only if it is still ours) and
            // emits `session:title{ok:false}` (the unified save path also emits `session:save-error`
            // target `session-title`).
            const saved = await this.saveToStore(emitEvent, target, "session-title", {
              epoch: input.epoch,
              ...(input.runId !== undefined ? { runId: input.runId } : {}),
            });
            if (saved !== "written") {
              if (this.nameRevision(target) === titleRevision && target.name === trimmed) {
                target.name = previousName;
              }
              if (this.nameRevision(target) === titleRevision && canStillBroadcast()) {
                emitSessionTitle?.({ ok: false, error: "the session title could not be saved" }, target.id);
              }
              return;
            }
            // A manual rename (or any newer name write) that started while the title save was in
            // flight owns the name now — do not broadcast over it.
            if (this.nameRevision(target) !== titleRevision || target.name !== trimmed) return;
            if (!canStillBroadcast()) return;
            // Broadcast the new display name so live UI / snapshots see the
            // auto-generated title (the write above only touches SessionData).
            onTitleResolved?.(trimmed);
            // ONE outcome row per attempt. A failed generation may still apply its fallback name,
            // but the event reports the failure (and never a contradictory `ok:true` as well).
            emitSessionTitle?.(
              outcome.ok
                ? { ok: true, name: trimmed }
                : { ok: false, error: outcome.error ?? "title generation failed" },
              target.id
            );
          })
          .finally(() => this.titleInFlight.delete(target.id));
      }
    }

    // A session reaches disk only once it has something to write. `/new` starts a
    // brand-new session, and a mode/effort/model toggle issued before the first message
    // persists *state* against it — but an empty session that nothing can be resumed from
    // is not worth a file. Create it on the first save that carries a message; the state
    // computed above rides along with that write. This is also what keeps `/resume` free of
    // empty "New Session" rows. A skip is "nothing to write yet", not a failure — the caller
    // asked for state that is derived and will be written by the next content save.
    if (data.uiMessages.length === 0 && !(await catalog.exists(data.id))) {
      return messagesPersisted && this.data === data;
    }
    if (this.data !== data) return false;

    const saveTarget = uiMessages !== undefined ? "session+uiMessages" : "session";
    // Await so callers that `await persistSession` observe durability; emit on
    // failure (do not rethrow — persist remains best-effort for fire-and-forget hosts).
    const saved = await this.saveToStore(emitEvent, data, saveTarget, {
      admitted: true,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
    });
    return messagesPersisted && saved === "written";
  }

  /**
   * Read + hydrate + canonicalize a persisted session, WITHOUT adopting it.
   *
   * The canonical form is written back to disk here (repairs stringified multimodal, blank names),
   * but `this.data` is untouched — see {@link RestoredSessionRead} for why the two are separate.
   */
  async readSessionForRestore(sessionId: string, input: SessionRestoreInput = {}): Promise<RestoredSessionRead> {
    if (!this.store || !this.catalog) throw new Error("Session store not available");
    const catalog = this.catalog;
    const isStale = (): boolean => input.isStale?.() === true;
    const assertNotStale = (): void => {
      if (isStale()) throw markRestoreReadFailure(new Error("Session restore was superseded"));
    };

    // Validate before touching the filesystem: the lock path is derived from the id, and an unsafe
    // id must fail as "invalid session id" rather than writing a lock file first.
    assertSafeSessionId(sessionId);
    // A timed-out restore must not take a lock or write the canonical form after the timeout flag
    // is set; the synchronous timer flag from restoreTargetSession is already visible here.
    assertNotStale();
    const previousId = this.data?.id;
    // Cross-process exclusivity. Two terminals resuming the same id used to both claim it (the
    // in-process table cannot see the other process) and append to one JSONL, which `load()` then
    // folded into a merged transcript. Acquired BEFORE the read so the refusal happens before
    // anything is written, and thrown out of here so the switch's existing failure path (abort the
    // claim, re-open the departure) owns the cleanup.
    //
    // Tagged as a READ failure: the refusal happens before anything of the target was read, so the
    // recovery must not reload the departure from disk (that would roll back an in-memory message
    // whose earlier persist failed) — the same rule the missing/corrupt branch below follows.
    let lockAttempt: number | undefined;
    try {
      lockAttempt = await this.sessionLock.lockSessionForRestore(sessionId, catalog.getEnv());
    } catch (error) {
      if (isStale()) throw markRestoreReadFailure(new Error("Session restore was superseded"));
      throw markRestoreReadFailure(error);
    }

    try {
      assertNotStale();
      // Mark a missing/corrupt target. This is the `/resume <bad id>` case: nothing of the target
      // was read, so the recovery must not re-load the departure from disk (that would roll back an
      // in-memory message whose earlier persist failed). A later failure — including the canonical
      // rewrite below — is NOT marked, because the target was readable and the switch's recovery path
      // still owns the cleanup.
      let session: SessionData | null;
      try {
        session = await catalog.load(sessionId);
      } catch (error) {
        if (isStale()) throw markRestoreReadFailure(new Error("Session restore was superseded"));
        throw markRestoreReadFailure(error);
      }
      if (!session) throw markRestoreReadFailure(new Error(`Session not found: ${sessionId}`));

      // Hydrate reads media files; canonicalize re-extracts media:// refs (writes).
      // Neither must abort a resume on media IO failure, so degrade to the stored
      // messages instead of throwing out of restore. Missing media is reported
      // through `onMissingMedia` so the silent data loss becomes observable.
      let hydrated: UIMessage[];
      try {
        hydrated = await hydrateUIMessages(session.uiMessages, {
          onMissing: input.onMissingMedia,
          env: catalog.getEnv(),
        });
        try {
          const dehydrated = await dehydrateUIMessages(hydrated, { env: catalog.getEnv() });
          session.uiMessages = dehydrated;
        } catch {
          // Canonicalize is best-effort; keep the stored form when media writes fail.
        }
      } catch {
        hydrated = session.uiMessages;
      }
      // Repair legacy sessions whose name was overwritten to a blank string before
      // the empty-title guard existed. Reset to the default so the UI never shows
      // an empty label and the next persist retitles via auto-title.
      if (!session.name?.trim()) {
        session.name = "New Session";
      }

      // Persist the canonical rewrite BEFORE anyone adopts it: a save failure must leave the agent on
      // the session it was actually running, otherwise ownership/log/tracker and live state disagree.
      assertNotStale();
      await catalog.save(session);
      assertNotStale();

      const read: RestoredSessionRead = {
        session,
        uiMessages: hydrated,
        ...(lockAttempt !== undefined ? { lockAttempt } : {}),
        ...(previousId !== undefined ? { previousSessionId: previousId } : {}),
      };
      if (lockAttempt !== undefined) {
        this.pendingRestoreLock = {
          targetId: sessionId,
          ...(previousId !== undefined ? { previousId } : {}),
          attempt: lockAttempt,
        };
      }
      return read;
    } catch (error) {
      if (isStale()) {
        // This attempt was already superseded. Do not restore the departure over whatever the
        // recovery has since acquired; release only the TARGET sidecar belonging to THIS attempt's
        // token (a recovery acquire of the departure may be queued/in flight now).
        await this.sessionLock.abandonFailedReadTarget(previousId, sessionId, lockAttempt);
        throw markRestoreReadFailure(new Error("Session restore was superseded", { cause: error }));
      }
      // The target lock is already ours, but the load did not commit: hand the lock back to the
      // session that never left (a read failure must not leave the departure unlocked and a bogus
      // target locked). Best-effort — the TTL expires a stranded target lock.
      await this.sessionLock.restoreAfterFailedRead(catalog.getEnv(), previousId, sessionId);
      throw error;
    }
  }

  /**
   * Write the transcript a restore REPAIRED (settled tool calls, interrupted handles).
   *
   * `readSessionForRestore` writes the canonical form before anyone adopts it, but the interrupted
   * run handles (`task`, background `run_command`) and the half-open tool calls are repaired from
   * the hydrated messages AFTER that write. Without this second write the repaired transcript only
   * exists in memory: `tracker.reset(uiMessages)` is given the repaired array, so the sync tracker
   * believes it is already on disk and every later `maybeSaveSessionUIMessages` is a no-op — the
   * file keeps a `running` handle that `session_read` / another process still reports, while the UI
   * (correctly) shows it settled. Only called when a repair actually changed the transcript (the
   * helpers are copy-on-write).
   *
   * @returns the outcome, because WHO reports differs per cause: `"failed"` means the store write
   * threw and `saveToStore` already emitted the one `session:save-error` row; the caller must not
   * report it again. `"refused"` (a gate said no) and `"canonicalize-failed"` are silent there and
   * must be reported by the caller; `"stale"` is handled by the caller as a superseded restore (no
   * event, no adoption).
   */
  async saveRestoredMessages(
    session: SessionData,
    uiMessages: UIMessage[],
    emitEvent?: EmitAgentTelemetryFn,
    options: { isStale?: () => boolean; runId?: string | null } = {}
  ): Promise<RestoredRepairOutcome> {
    const catalog = this.catalog;
    if (!this.store || !catalog) return "refused";
    const isStale = (): boolean => options.isStale?.() === true;
    if (isStale()) return "stale";
    try {
      session.uiMessages = await dehydrateUIMessages(uiMessages, { env: catalog.getEnv() });
    } catch {
      // Canonicalize is best-effort here too: the repaired in-memory form is still what the agent
      // adopts, and the next real save will canonicalize from the same arrays.
      return "canonicalize-failed";
    }
    if (isStale()) return "stale";
    // Through the write gate, not a direct `store.save`: `closed`, the lost-lock guard and the
    // deleted/placeholder checks still apply. Only the DEPARTURE's `persistGate` is intentionally
    // bypassed — this repair target is about to be adopted, and an earlier failed switch's blocked
    // gate must not swallow its consistency write. (`readSessionForRestore` still writes the
    // canonical form directly before adoption.)
    const outcome = await this.saveToStore(emitEvent, session, "session+uiMessages", {
      ignorePersistGate: true,
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
    });
    if (isStale()) return "stale";
    // Preserve the gate-vs-write distinction: a write failure was already reported by saveToStore,
    // while a refusal (closed / placeholder / deleted / lost lock) was not. `persistGate` was
    // bypassed above, so "blocked gate" is not a refusal cause here.
    return outcome === "written" ? "written" : outcome === "failed" ? "failed" : "refused";
  }

  /**
   * Release the cross-process lock of a restore target that was read but never adopted.
   *
   * Attempt-scoped: if a failed-switch recovery has already re-acquired the departure (or another
   * session), the token/slot no longer matches and this is a no-op — it never disturbs the recovery's
   * lock. `targetId` narrows cleanup to the attempt this caller owns.
   */
  async abandonUnadoptedRestoreTarget(targetId?: string): Promise<void> {
    const pending = this.pendingRestoreLock;
    if (!pending) return;
    if (targetId !== undefined && pending.targetId !== targetId) return;
    this.pendingRestoreLock = null;
    await this.sessionLock.abandonFailedReadTarget(pending.previousId, pending.targetId, pending.attempt);
  }

  /**
   * Adopt a session read by {@link readSessionForRestore} — the switch's COMMIT.
   *
   * Call this last and synchronously. It replaces the active session and its lifetime counters;
   * anything that can fail must run before it, or the agent ends up with one session's data and
   * another's transcript (the bug this split removes: the read used to adopt, so a failure in
   * `restoreManagedSession` after it left `getSessionData()` on the target while the channel still
   * held the previous transcript, and the next save rewrote the target's log with it).
   */
  adoptRestoredSession(restored: RestoredSessionRead, input: SessionAdoptInput): void {
    if (this.pendingRestoreLock?.targetId === restored.session.id) this.pendingRestoreLock = null;
    // The restore's pre-adoption write pause ends HERE: everything after this commit targets the
    // adopted id and must persist normally (the model correction below, usage, the title).
    // One decrement, not a reset: the pause is nesting-safe and another owner may hold a level.
    this.resumePersist();
    const { session } = restored;
    const { usage, todoManager } = input;

    usage.reset();
    if (session.usage) {
      // Carry the persisted exact count: re-deriving it from the aggregate changed the cache-hit
      // ratio across a resume (see `UsageTracker.restoreTotals`).
      usage.restoreTotals(session.usage, session.billedInputTokens);
    }
    if (session.contextTokens) {
      // Set (do not accumulate) the window: the restored fill is already part of the
      // restored lifetime totals, so `updateWindowUsage` would double-count it.
      usage.setWindowUsage({
        inputTokens: session.contextTokens,
        outputTokens: 0,
        totalTokens: session.contextTokens,
      });
    }
    if (session.cost != null) {
      usage.setTotalCostUsd(session.cost);
    }
    if (typeof usage.restoreLlmLifetime === "function") {
      usage.restoreLlmLifetime(session.llmDurationMs, session.llmOutputTokens);
    }

    if (todoManager) {
      if (session.todos?.length) {
        todoManager.restoreTodos(session.todos, {
          title: session.todoTitle,
          planBound: session.todoPlanBound,
        });
      } else {
        todoManager.reset();
      }
    }

    this.setSessionData(session);
  }
}
