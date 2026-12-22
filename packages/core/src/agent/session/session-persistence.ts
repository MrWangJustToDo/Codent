/**
 * Agent-side session persistence: the sync fingerprint, save/persist entry points and the
 * restore transaction.
 *
 * `SessionService` owns the store and the serialized disk write; this class owns "what this agent
 * has already persisted" and the one best-effort error path every fire-and-forget caller shares.
 * `ManagedAgent.restoreSession` keeps only the lifecycle wrapper (ownership, session:switch, log
 * sink rebinding) around {@link SessionPersistence.restore}.
 */

import { errorMessage } from "../../utils/errors.js";
import {
  createSessionSyncTracker,
  type SessionSaveReason,
  type SessionSyncTracker,
} from "../persistence/session-sync-tracker.js";

import { getSessionPersistInput, restoreManagedSession, saveSessionUIMessages } from "./session-restore.js";

import type { SessionHost, SessionPersistAllowance } from "../../runtime-types/session-host.js";
import type { SessionData } from "../persistence/types.js";
import type { UIMessage } from "@tanstack/ai";

export class SessionPersistence {
  private readonly tracker: SessionSyncTracker = createSessionSyncTracker();

  constructor(private readonly host: SessionHost) {}

  getSessionData(): SessionData | null {
    return this.host.session.getSessionData();
  }

  /**
   * Whether a real store is bound. A subagent has none, and `/resume` must fail BEFORE the unload
   * half stops its live run.
   */
  isAvailable(): boolean {
    return this.host.session.getStore() !== null;
  }

  resetTracker(uiMessages?: UIMessage[]): void {
    this.tracker.reset(uiMessages);
  }

  /**
   * Persist `uiMessages` when an explicit trigger fires and the fingerprint changed.
   *
   * Returns the write's verdict (undefined when the tracker skipped it) so a caller that must not
   * claim durability — the background completion push — can wait for the actual result instead of
   * treating "queued" as "landed".
   */
  maybeSave(uiMessages: UIMessage[], reason: SessionSaveReason): Promise<boolean> | undefined {
    if (uiMessages.length === 0) return undefined;
    const sessionId = this.host.session.getSessionData()?.id;
    // Capture identity at dispatch: the queued write must stay bound to this session/epoch even if
    // a `/resume`/`/new` commits before it runs. Only the leaving flush (`session-switch`) is
    // whitelisted to write while the switch is in flight.
    const epoch = this.host.captureEpoch?.();
    // Pin the RUN too (including "none"): an async write/record started while idle must not be
    // stamped with a run that starts before it completes.
    const runId = this.host.getCurrentRunId?.() ?? null;
    const allowDuringSwitch: SessionPersistAllowance | undefined =
      reason === "session-switch" ? "session-switch" : undefined;
    if (!this.tracker.shouldPersist(uiMessages, { reason })) {
      // The fingerprint short-circuit is a write DECISION worth seeing: "nothing was written" and
      // "the write failed" were indistinguishable in the timeline.
      this.emitPersist(reason, uiMessages.length, Date.now(), false, sessionId, true, runId);
      return undefined;
    }
    const startedAt = Date.now();
    return saveSessionUIMessages(this.host, uiMessages, this.tracker, {
      ...(sessionId ? { sessionId } : {}),
      ...(epoch ? { epoch } : {}),
      runId,
      ...(allowDuringSwitch ? { allowDuringSwitch } : {}),
    }).then(
      (saved) => {
        this.emitPersist(reason, uiMessages.length, startedAt, saved, sessionId, false, runId);
        return saved;
      },
      (err) => {
        this.emitPersist(reason, uiMessages.length, startedAt, false, sessionId, false, runId);
        this.reportBackgroundPersistError(err, sessionId, runId);
        return false;
      }
    );
  }

  /** Force-persist `uiMessages` (explicit slash-command flushes). */
  save(uiMessages: UIMessage[]): void {
    const sessionId = this.host.session.getSessionData()?.id;
    const epoch = this.host.captureEpoch?.();
    const runId = this.host.getCurrentRunId?.() ?? null;
    const startedAt = Date.now();
    void saveSessionUIMessages(this.host, uiMessages, this.tracker, {
      ...(sessionId ? { sessionId } : {}),
      ...(epoch ? { epoch } : {}),
      runId,
    }).then(
      (saved) => this.emitPersist("force", uiMessages.length, startedAt, saved, sessionId, false, runId),
      (err) => {
        this.emitPersist("force", uiMessages.length, startedAt, false, sessionId, false, runId);
        this.reportBackgroundPersistError(err, sessionId, runId);
      }
    );
  }

  /**
   * Force-persist the current transcript and report whether it landed, bypassing the fingerprint
   * short-circuit. Used when a synthetic message is ALREADY on the channel (a retry after a failed
   * write): there is no new content to queue, but the previous write still has to succeed before
   * the delivery may be marked.
   */
  persistUiMessagesNow(uiMessages: UIMessage[]): Promise<boolean> {
    const sessionId = this.host.session.getSessionData()?.id;
    const epoch = this.host.captureEpoch?.();
    const runId = this.host.getCurrentRunId?.() ?? null;
    const startedAt = Date.now();
    return saveSessionUIMessages(this.host, uiMessages, this.tracker, {
      ...(sessionId ? { sessionId } : {}),
      ...(epoch ? { epoch } : {}),
      runId,
    }).then(
      (saved) => {
        this.emitPersist("force", uiMessages.length, startedAt, saved, sessionId, false, runId);
        return saved;
      },
      (err) => {
        this.emitPersist("force", uiMessages.length, startedAt, false, sessionId, false, runId);
        this.reportBackgroundPersistError(err, sessionId, runId);
        return false;
      }
    );
  }

  /**
   * File the transcript write outcome as a bus event (the log policy decides the row).
   *
   * `written:false, skipped:true` is the fingerprint no-op; `written:false` without `skipped` is a
   * refusal (switch/closed) or a failed write. This is what makes a turn that sits unpersisted for
   * a long `task` batch visible without watching the file's mtime.
   *
   * The session id is the one CAPTURED before the write, not re-read here: a write for session A
   * that completes after `/resume` adopted B must not be filed under B (the same reason the error
   * reporter receives the captured id).
   */
  private emitPersist(
    reason: SessionSaveReason,
    messages: number,
    startedAt: number,
    written: boolean,
    sessionId: string | undefined,
    skipped = false,
    runId?: string | null
  ): void {
    this.host.emitEvent(
      "session:persist",
      {
        reason,
        messages,
        written,
        ...(skipped ? { skipped: true } : {}),
        durationMs: Date.now() - startedAt,
      },
      // Options object, not a spread array: the array form only worked because it was length 0 or
      // 1, and a second scope field would silently become a positional argument.
      sessionId !== undefined || runId !== undefined
        ? { ...(sessionId ? { sessionId } : {}), ...(runId !== undefined ? { runId } : {}) }
        : undefined
    );
  }

  /** Awaitable state-only persist (rename/title need the write to land before returning). */
  async persistStateNow(runIdOverride?: string | null): Promise<boolean> {
    const sessionId = this.host.session.getSessionData()?.id;
    const epoch = this.host.captureEpoch?.();
    const runId = runIdOverride !== undefined ? runIdOverride : (this.host.getCurrentRunId?.() ?? null);
    return this.host.session.persistSession(
      () => ({
        ...getSessionPersistInput(this.host, undefined, epoch ?? null, runId),
        ...(sessionId ? { sessionId } : {}),
      }),
      {
        ...(sessionId ? { sessionId } : {}),
        ...(epoch ? { epoch } : {}),
      }
    );
  }

  /** Persist model/state only (usage, todos, mode); does not write `uiMessages`. */
  persistState(options?: { allowDuringSwitch?: SessionPersistAllowance; runId?: string | null }): void {
    const sessionId = this.host.session.getSessionData()?.id;
    const epoch = this.host.captureEpoch?.();
    const runId = options?.runId !== undefined ? options.runId : (this.host.getCurrentRunId?.() ?? null);
    void this.host.session
      .persistSession(
        () => ({
          ...getSessionPersistInput(this.host, undefined, epoch ?? null, runId),
          ...(sessionId ? { sessionId } : {}),
        }),
        {
          ...(sessionId ? { sessionId } : {}),
          ...(epoch ? { epoch } : {}),
          ...(options?.allowDuringSwitch ? { allowDuringSwitch: options.allowDuringSwitch } : {}),
        }
      )
      .catch((err) => this.reportBackgroundPersistError(err, sessionId, runId));
  }

  /** Restore the store snapshot + agent state; called inside `ManagedAgent.restoreSession`. */
  async restore(
    sessionId: string,
    options?: {
      repairRuntime?: boolean;
      silent?: boolean;
      preserveLiveBackground?: boolean;
      isStale?: () => boolean;
      onAdopted?: () => void;
    }
  ): Promise<SessionData> {
    return restoreManagedSession(this.host, sessionId, options);
  }

  /**
   * Suspend writes while a restore applies the TARGET's model/effort to the host.
   *
   * `restoreManagedSession` adopts the target last; the setters that run before that would
   * otherwise persist the target's selection into the leaving session's file.
   */
  pauseWrites(): void {
    this.host.session.pausePersist();
  }

  resumeWrites(): void {
    this.host.session.resumePersist();
  }

  /** Drop the cross-process lock of a restore target that was read but never adopted. */
  async abandonUnadoptedRestoreTarget(targetId?: string): Promise<void> {
    await this.host.session.abandonUnadoptedRestoreTarget?.(targetId);
  }

  /**
   * Refuse every write until the next session adoption (or an explicit `unblockPersist`).
   *
   * The failed-`/resume` recovery path and a failed critical post-commit step: the live host is a
   * mix of the departure's data and the target's settings, and nothing in memory can prove which
   * half a field came from. Persisting it would rewrite the departure's record with the target's
   * model / effort / plan / approvals, so the session is left unsaved until a later adoption
   * replaces it. A reason/error pair is reported as `session:save-error` so the pause is visible,
   * never a silent read-only latch.
   */
  blockWrites(reason?: string, error?: unknown): void {
    this.host.session.blockPersist();
    if (reason) {
      const detail = error === undefined ? "" : `: ${errorMessage(error)}`;
      this.host.emitEvent("session:save-error", {
        target: "session",
        error: `${reason}${detail}`,
      });
    }
  }

  /** Tell the lock controller this session lost the cross-process lock (handover failure). */
  reportLockFailure(sessionId: string | undefined, error: unknown): void {
    if (!sessionId) return;
    this.host.session.markLockLost(sessionId, error);
  }

  /**
   * Give up a restore stand-in after a failed load.
   *
   * Without this the refusal in {@link SessionService.setSessionDataPlaceholder} outlives the failed
   * switch and every later write on this agent is dropped.
   */
  clearRestorePlaceholder(): void {
    this.host.session.clearRestorePlaceholder();
  }

  /**
   * Backstop for fire-and-forget persists. Without it a rejected persist (e.g. a
   * media/dehydrate IO error thrown outside `saveToStore`) becomes an unhandled
   * rejection — and there is no global `unhandledRejection` handler, so the host
   * process would crash. Surface it as `session:save-error` instead.
   */
  private reportBackgroundPersistError(error: unknown, sessionId?: string, runId?: string | null): void {
    const message = errorMessage(error);
    // One fact, one row: this used to write the seam directly AND emit the same failure, so a
    // background persist error appeared twice (and only one of the two carried `event`).
    //
    // A failed write is asynchronous, so a `/resume` or `/new` can commit before it lands. Name the
    // session the write belonged to explicitly so the ROW says which conversation lost the write;
    // the envelope's default would name the target. The row still lands in the sink currently
    // bound (the target's file) — bindings follow the live session, and re-pointing the sink from a
    // background save would race the switch. The explicit id is what makes the row attributable.
    this.host.emitEvent(
      "session:save-error",
      { target: "session+uiMessages", error: message },
      sessionId !== undefined || runId !== undefined
        ? { ...(sessionId !== undefined ? { sessionId } : {}), ...(runId !== undefined ? { runId } : {}) }
        : undefined
    );
  }
}
