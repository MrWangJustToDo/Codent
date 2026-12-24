/* eslint-disable max-lines -- One ordered session-switch transaction: unload (abort compaction, stop run, clear queues, cascade children, discard pre-fork seats, end command previews, flush transcript) → load (read/adopt) → commit → resume-scope reset, plus the failure recovery for each half. The read/adopt halves are already separate modules (`session-restore`, `session-flush`); what remains is the step list whose ORDER is the invariant, so a split has to carry it (the post-commit failure recovery is the next seam). Written justification is mirrored in `scripts/validate-file-size.mjs`, which counts the same metric. */
/**
 * Session-scoped lifecycle owner.
 *
 * A session switch is not a list of unrelated cleanups: it is one ordered transaction.
 * This service is the single place that stops producers before clearing their buffers and
 * resets the transient state they write into.
 */

import { errorMessage } from "../../utils/errors.js";
import { isCallbackTimeoutError, withCallbackTimeout } from "../extension/callback-timeout.js";

import { SessionCatalog } from "./session-catalog.js";
import {
  flushLeavingTranscript as flushTranscript,
  reassertLiveInteraction,
  restoreTargetSession,
} from "./session-flush.js";
import { isRestoreReadFailure, markRestoreReadFailure } from "./session-restore.js";
import { withSwitchTimeout } from "./session-timeout.js";
import {
  attachQueuedInput,
  isLeavingFlushFailed,
  isSessionUnloadIncomplete,
  markLeavingFlushFailed,
  markSessionUnloadIncomplete,
  queuedInputOf,
} from "./session-unload-failure.js";

import type { SessionSwitchReason } from "../../runtime-types/agent-event-payloads.js";
import type { QueuedMessagesSnapshot } from "../../runtime-types/session-payloads.js";
import type { SessionRuntime } from "../../runtime-types/session-runtime.js";
import type { SessionData } from "../persistence/types.js";

export type SessionLifecycleReason = "session-switch" | "session-new" | "session-resume" | "agent-destroy";

/**
 * Unified bound for one external IO wait inside a session switch (persist drain, leaving flush,
 * target read/restore, lock handover, branch prepare/rollback, background/child teardown). Same
 * order and timeout semantics as every teardown step (`withCallbackTimeout` /
 * `TEARDOWN_STEP_TIMEOUT_MS`): a hung fs/remote operation must not keep `pendingSwitches` open
 * forever (`isTransitioning()` stuck true).
 */
export const SESSION_SWITCH_TIMEOUT_MS = 60_000;

/**
 * Final backstop above the per-IO budget. Generous on purpose: a transaction has several bounded
 * IO waits in sequence, so the backstop only catches something the per-IO wrapper missed while
 * still guaranteeing `pendingSwitches` cannot stay open forever.
 */
const SWITCH_BACKSTOP_MULTIPLIER = 10;

/** Outer backstop for a whole switch transaction; teardown must wait at least this long. */
export const SESSION_SWITCH_BACKSTOP_TIMEOUT_MS = SESSION_SWITCH_TIMEOUT_MS * SWITCH_BACKSTOP_MULTIPLIER;

export interface SessionLifecycleOptions {
  /** Override the per-IO budget (validators use a small value to prove the bound). */
  switchTimeoutMs?: number;
  /** Fired when a switch transaction actually begins (not when it is merely queued). */
  onTransactionStart?: () => void;
  /** Fired when a switch transaction settles, after its post-commit tail and error recovery. */
  onTransactionEnd?: () => void;
}

type CommittedStepMode = "critical" | "lock" | "best-effort";
type CommittedTransitionStep = readonly [label: string, run: () => void | Promise<void>, mode?: CommittedStepMode];

export class SessionLifecycleService {
  /** Serializes complete session transitions; each switch has multiple awaits and one owner. */
  private switchInFlight: Promise<unknown> = Promise.resolve();
  /** Set by {@link settle}; prevents a teardown window from admitting a new switch. */
  private disposed = false;
  /**
   * The background-work reset started by the last {@link resetTransientState}.
   *
   * The reset kills processes and removes records asynchronously; the switch awaits it before
   * completing, or a re-resume of the leaving id can race a late deletion against a fresh restore.
   */
  private pendingBackgroundReset: Promise<void> = Promise.resolve();
  /** Child-agent teardowns started by the same switch; awaited with the background reset. */
  private pendingChildTeardowns: Promise<void> = Promise.resolve();
  /**
   * Admitted transitions that have not settled. Counted at ADMISSION (synchronously), not when
   * `runTransition` starts a microtask later: a send/compact arriving in that gap used to see
   * "not switching" and write into the session being left.
   */
  private pendingSwitches = 0;
  /** Verdict of the last `unloadCurrent` flush; see `flushLeavingTranscript`. */
  private lastLeavingFlushLanded = true;
  /** Set when a failed switch handed parked input back to the departure and it still needs driving. */
  private restoredQueueNeedsRelease = false;
  private readonly switchTimeoutMs: number;
  private readonly onTransactionStart?: () => void;
  private readonly onTransactionEnd?: () => void;

  constructor(
    private readonly rt: SessionRuntime,
    options: SessionLifecycleOptions = {}
  ) {
    const configured = options.switchTimeoutMs;
    this.switchTimeoutMs =
      configured !== undefined && Number.isFinite(configured) && configured > 0
        ? configured
        : SESSION_SWITCH_TIMEOUT_MS;
    this.onTransactionStart = options.onTransactionStart;
    this.onTransactionEnd = options.onTransactionEnd;
  }

  /**
   * Bound one external IO wait to the switch budget. A timeout rejects with `CallbackTimeoutError`,
   * which the switch's own catch/recovery path observes like any other load/unload failure.
   */
  private boundedIo<T>(label: string, operation: Promise<T>): Promise<T> {
    return withCallbackTimeout(operation, label, this.switchTimeoutMs);
  }

  private boundedCall<T>(label: string, operation: () => Promise<T>): Promise<T> {
    return this.boundedIo(label, Promise.resolve().then(operation));
  }

  /** Catalog view over the agent's bound store (null for a store-less host). */
  private transcriptCatalog(): SessionCatalog | null {
    const store = this.rt.transcript.getSessionStore();
    return store ? SessionCatalog.fromStore(store) : null;
  }

  private serializeSwitch<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("Agent is being destroyed; session switch refused."));
    this.pendingSwitches += 1;
    // Per-IO waits are bounded inside the transaction so the failure recovery runs with the real
    // timeout error; this outer race is the last-resort backstop for anything that still hangs,
    // and makes `pendingSwitches` / `isTransitioning()` settle even then.
    const runOperation = () => {
      this.onTransactionStart?.();
      return withCallbackTimeout(
        Promise.resolve().then(operation),
        "session switch",
        this.switchTimeoutMs * SWITCH_BACKSTOP_MULTIPLIER
      );
    };
    const run = this.switchInFlight.then(runOperation, runOperation);
    this.switchInFlight = run.then(
      () => {
        this.pendingSwitches -= 1;
        this.onTransactionEnd?.();
      },
      () => {
        this.pendingSwitches -= 1;
        this.onTransactionEnd?.();
      }
    );
    return run;
  }

  /** Actual outer backstop for one switch (honours a configured per-IO timeout). */
  getSwitchBackstopTimeoutMs(): number {
    return this.switchTimeoutMs * SWITCH_BACKSTOP_MULTIPLIER;
  }

  /**
   * Stop accepting switches and wait for an already-admitted transition to finish.
   *
   * Teardown calls this before closing persistence and releasing ownership: otherwise a
   * `resume`/`new` that started just before destroy can adopt a session, bind a log sink, and
   * reattach producers after the sink was flushed and the claim was released.
   */
  async settle(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      // Invalidate epochs captured for this session even when its generation is still the initial
      // 0: the destroyed agent must not accept late callbacks (auto-title, restore corrections,
      // background work). Must happen while the UI channel is still attached (the coordinator
      // calls settle before releasing it).
      this.rt.transcript.advanceSessionGeneration?.();
    }
    await this.switchInFlight;
  }

  /**
   * Stop every producer that can still write session-scoped state.
   *
   * Order is the contract: abort work first, settle command previews, then let the caller clear
   * buffers. A producer started after the buffer is cleared must be impossible.
   */
  stop(reason: SessionLifecycleReason = "session-switch"): QueuedMessagesSnapshot {
    // BEFORE `stopActiveRun`: its abort path clears the queue synchronously, and a later read would
    // only see what survived the abort — not what the user had queued.
    const queued = this.rt.run.peekQueuedInput();
    // Every step is independent producer cleanup, so one failing must not abandon the rest. The old
    // shape let the first throw (a host callback inside `stopActiveRun`, a dead child, a stream hub
    // already disposed) skip everything after it: children kept streaming into the channel that was
    // about to be replaced, pre-forked tasks were never discarded, and the switch rolled back with a
    // HALF-unloaded agent — the state this order exists to make impossible.
    const failures: Array<{ step: string; error: string }> = [];
    const critical: string[] = [];
    const leavingSessionId = this.rt.transcript.getSessionData()?.id;
    // `critical` = the switch cannot commit without it: a live pump or summarizer would keep writing
    // the transcript that is about to be replaced. The rest are independent cleanups that the
    // transaction's own reset repeats (`resetTransientState` destroys children, `stop()` clears the
    // queue), so a failure there is reported and the switch still proceeds.
    const step = (name: string, run: () => void, mode: "critical" | "best-effort" = "best-effort"): void => {
      try {
        run();
      } catch (error) {
        failures.push({ step: name, error: errorMessage(error) });
        if (mode === "critical") critical.push(name);
      }
    };
    step("manual compaction", () => this.rt.run.abortManualCompaction(reason), "critical");
    step("active run", () => this.rt.run.stopActiveRun(reason), "critical");
    // A manual compaction has no pump, so `stopActiveRun` does not clear its queue; and a
    // compaction aborted by this switch can settle AFTER the caller starts awaiting the restore,
    // where `resumeAfterCompaction()` would drain input into the session being replaced (or start
    // a turn on the new one). Drop it here, where every switch path passes.
    step("queued input", () => this.rt.run.clearQueuedInput());
    step("child abort", () => this.rt.run.cascadeAbortToChildren(reason));
    step("prefork discard", () => this.rt.run.discardPreforkRuns());
    step("command previews", () => this.rt.sidecars.streamHub.endAllCommands());
    if (failures.length > 0) {
      // Report first, so a later throw cannot hide which steps failed.
      this.warnSidecar("session unload completed with errors", { reason, failures }, leavingSessionId);
    }
    if (critical.length > 0) {
      // The caller's recovery path (re-open the departure) is the right outcome: committing a
      // switch while the old pump/summarizer may still write is worse than not switching at all.
      // Both facts travel on the error (`session-unload-failure.ts`): the marker tells recovery NOT
      // to reload the transcript, and the queue snapshot is what the failed switch must give back —
      // `stop()` already cleared it below, so nothing else can.
      throw attachQueuedInput(
        markSessionUnloadIncomplete(
          new Error(`Session unload could not stop ${critical.join(", ")}; the switch was aborted.`)
        ),
        queued
      );
    }
    return queued;
  }

  /** Stop producers and clear all transient state (the reset half of a session transaction). */
  reset(reason: SessionLifecycleReason = "session-switch"): void {
    this.rt.transcript.beginStateBatch?.();
    try {
      this.stop(reason);
    } finally {
      // The transient reset runs even when a critical unload step throws: leaving the old
      // mode/approvals/usage/todos behind is the half-unloaded state this transaction prevents.
      try {
        this.resetTransientState(reason, "full");
      } finally {
        this.rt.transcript.endStateBatch?.();
      }
    }
  }

  /**
   * Clear transient session state, in one order for both scopes.
   *
   * `full` is the `reset()` / new-session path: it also clears the persisted-looking parts
   * (mode, approvals, usage, todos). `resume` is the after-restore path, which must NOT clear
   * those before a successful load — a failed target would otherwise reset the current session's
   * mode/approvals/usage/todos even though the session did not switch.
   *
   * The two scopes used to be two hand-maintained lists of the same calls; every new transient
   * field had to be added to both. One ordered list with scoped calls makes the invariant
   * structural (the shared order below is identical in both paths).
   */
  private resetTransientState(
    reason: SessionLifecycleReason,
    scope: "full" | "resume",
    options: { sameSession?: boolean; leavingSessionId?: string } = {}
  ): void {
    const full = scope === "full";
    try {
      if (full) {
        this.rt.mode.mode.reset();
        this.rt.mode.approvals.clear();
      }
      // Status FIRST: `resetRunState()` aborts the previous run, and its abort listener rewrites any
      // ACTIVE status to `aborted`. Aborting before the reset made every resume from an approval
      // pause (and every `/new` while parked) log a cancellation that never happened — the run was
      // merely being unloaded. With the status already `idle` the listener has nothing to change.
      this.rt.run.statusController.resetToIdle();
      this.rt.run.run.resetRunState();
      this.rt.run.run.resetTurnLifecycle();
      this.rt.sidecars.getCompaction().resetReactiveCompactRetries();
      // A committed switch to a DIFFERENT conversation (or `/new`) starts with a clean compaction
      // retry floor. A same-session reload keeps the conversation, so its floor survives — and a
      // FAILED `/resume` never reaches this reset at all, so the departure's floor is preserved.
      if (!options.sameSession) this.rt.sidecars.clearCompactionRetryFloor?.();
      this.rt.run.clearErrorAndRetry();
      // Derived from the transcript; reset for both scopes so a failed reconcile can never carry
      // the departure's badge count into the target session. Resume recomputes it from messages.
      this.rt.run.clearPendingApprovals();
      this.rt.sidecars.memory.resetState();
      if (full) {
        this.rt.sidecars.usage.reset();
        this.rt.mode.resetMediaHydrationMisses();
        this.rt.sidecars.getTodoManager()?.reset();
        this.rt.sidecars.getToolCompactCache?.().clear();
      }
      // `clearAll()` advances the hub's generation, which would (a) silence the live preview of a
      // background command this reload intentionally keeps running and (b) make a kept background
      // task's settle fail its `isCurrentGeneration` check, dropping its tokens/cost from the
      // session. A same-session reload keeps the same conversation, so its streams stay valid.
      if (!options.sameSession) this.rt.sidecars.streamHub.clearAll();
      this.rt.mode.resetTurnContext();
      // Extension render slots describe the conversation, not the agent: a plan board or file tree
      // published for the old transcript must not survive into the new one (and must not be replayed
      // to a later subscriber as that session's initial state).
      //
      // Skipped when the "leaving" session IS the target: the bootstrap create activates extensions
      // and then loads the SAME session (`restoreSession(initialSessionId)`), so clearing here
      // dropped every slot a freshly activated extension had just published — and the Session
      // subscriber that could replay them does not exist yet. "Restart lost my extension panel".
      if (!options.sameSession) {
        this.rt.sidecars.clearExtensionUi?.();
        // Notices are conversation-scoped too: "Extension X is disabled" (or its retraction) must
        // not be replayed into a transcript that never had that extension's tools.
        this.rt.sidecars.clearExtensionSessionNotices?.();
      }
      if (full) this.rt.transcript.resetSessionSyncTracker();
      this.rt.transcript.resetIterationProgress();
      // Session-scoped, like the iteration progress above: a completed task keeps its row for the
      // preview, but the conversation it belonged to is gone. Destroying them (not just aborting)
      // is what releases the child's UI channel, log sink and tool state; `clearTaskRuns` below then
      // drops the phase records/pre-fork seats that pointed at them.
      //
      // `sameSession` (a `/resume` onto the id already open, or the bootstrap load of a fresh id)
      // means the conversation is NOT being left: its runs, spawned subagents and background work
      // all still describe the session that stays on screen. Destroying them turned a "reload" into
      // a silent kill of running build jobs, detached tasks and their previews — and a failed
      // `/resume` was already gentler than a successful reload, which is backwards.
      if (!options.sameSession) {
        this.rt.sidecars.destroyChildAgents(reason);
        // The kill is destructive but asynchronous: awaiting it here is what keeps the leaving
        // session's child teardown (and its `subagent:destroyed` rows) out of the new transcript.
        this.pendingChildTeardowns = this.rt.sidecars.settleChildTeardowns?.() ?? Promise.resolve();
        this.rt.sidecars.clearTaskRuns();
      } else {
        this.pendingChildTeardowns = Promise.resolve();
      }
      this.rt.sidecars.clearToolBeforeHooks?.();
      this.rt.run.resetRunOutcome?.();
    } finally {
      // Invoked synchronously in `finally` so the facade is dropped before the caller continues
      // (a switch that throws mid-reset must not leave the leaving session's facade live), but
      // captured as a promise: an earlier throw used to skip this line entirely, so
      // `settleTransientReset()` awaited the PREVIOUS switch's already-resolved promise — the reset
      // reported success while the leaving session's jobs and tasks survived into the new
      // transcript. A synchronous throw is converted, not rethrown, so it cannot mask the original.
      this.pendingBackgroundReset = (() => {
        // Same-session reload: the background rows and their processes belong to the conversation
        // that stays active, so there is nothing to end. `reset()` would kill them (the command
        // source destroys processes, the task source aborts detached seats).
        if (options.sameSession) return Promise.resolve();
        const reportFailure = (error: unknown): void => {
          // Reported, never rethrown: `reset()` stores this promise without awaiting it (it is a
          // public building block), so a rejection here was an unhandled rejection that could
          // take the host down. The switch still completes; the residue is named in the timeline.
          // The reporter itself is contained too — a throwing sink must not become the rejection
          // this catch exists to prevent (same rule as `settleCommittedTransition`).
          try {
            const timedOut = isCallbackTimeoutError(error);
            this.rt.sidecars.warn?.(
              timedOut ? "Background work reset timed out" : "Background work reset did not complete",
              { error: errorMessage(error) },
              options.leavingSessionId ? { sessionId: options.leavingSessionId } : undefined
            );
          } catch {
            // Unreportable, but the switch still stands.
          }
        };
        try {
          // BOUNDED, like the destroy path's identical step (`LifecycleCoordinator` wraps
          // `destroyBackgroundWork` in `settleStep`). An unbounded await here let one kill that
          // never returned keep `settleCommittedTransition` from completing, so `pendingSwitches`
          // stayed > 0: from then on `isTransitioning()` was true forever and the agent swallowed
          // Esc, refused `/compact` and refused background wake — an unrecoverable inert object.
          return withCallbackTimeout(
            Promise.resolve(this.rt.sidecars.resetBackgroundWork(reason)),
            "background work reset",
            this.switchTimeoutMs
          ).catch(reportFailure);
        } catch (error) {
          // A synchronous throw from `resetBackgroundWork` must not become a bare rejected promise
          // stored on `pendingBackgroundReset` (unhandled unless someone awaits it). Report it and
          // keep the reset slot resolved so `settleTransientReset` never rejects.
          reportFailure(error);
          return Promise.resolve();
        }
      })();
    }
  }

  /**
   * Await the background-work reset and the child-agent teardowns started by the last transient reset
   * (switch transactions only).
   *
   * Both are BOUNDED. `settleTeardowns()` waits on every pending teardown the manager owns, not only
   * the children this switch destroyed, so an unrelated slow teardown could otherwise hold
   * `isTransitioning()` open for minutes — the same trap the background reset's bound exists to
   * close. A residue is reported, never rethrown: the switch has already committed.
   */
  private async settleTransientReset(leavingSessionId?: string): Promise<void> {
    await this.pendingBackgroundReset;
    await withCallbackTimeout(this.pendingChildTeardowns, "subagent teardown", this.switchTimeoutMs).catch(
      (error: unknown) => {
        try {
          const timedOut = isCallbackTimeoutError(error);
          this.rt.sidecars.warn?.(
            timedOut ? "Subagent teardown timed out" : "Subagent teardown did not complete",
            { error: errorMessage(error) },
            leavingSessionId ? { sessionId: leavingSessionId } : undefined
          );
        } catch {
          // A throwing sink must not become the rejection this catch exists to prevent.
        }
      }
    );
  }

  /**
   * Run the post-commit steps of a switch, all attempted, with critical steps protected.
   *
   * Past `lease.commit()` the switch HAS happened, so throwing would tell the host the session was
   * not adopted while the transcript is already on it. What a CRITICAL step (the old transcript
   * clear / transient reset) cannot do is fail silently: leaving the new `SessionData` paired with
   * the previous transcript or transient state would let the next save write the old conversation
   * into the new session's log. A critical failure therefore pauses writes (`blockWrites`, cleared
   * by the next adoption or an explicit `unblockPersist`) AND emits `session:save-error`; truly
   * best-effort steps (cache drop, state refresh, event publication) only warn.
   *
   * A LOCK handover failure is different: the transcript/reset state is coherent, only the
   * cross-process sidecar could not be acquired. It must NOT latch `blockWrites` for the rest of the
   * session. It is reported as a lost lock: writes are refused only while the lock is genuinely
   * lost, and the next write attempt retries acquisition (the same recovery as a heartbeat takeover).
   *
   * Every step still runs so a failure never skips a later one, and each wait is bounded by the
   * switch budget.
   */
  private async settleCommittedTransition(steps: ReadonlyArray<CommittedTransitionStep>): Promise<void> {
    for (const [label, run, mode = "best-effort"] of steps) {
      try {
        // Run synchronously first: a sync critical step (clearTranscript / resetTransientState) must
        // take effect BEFORE the next await yields the event loop, or a queued persist could observe
        // the new SessionData paired with the old transcript/state. Async steps get the same bound.
        const result = run();
        if (result && typeof (result as PromiseLike<void>).then === "function") {
          await withCallbackTimeout(result as Promise<void>, `${label} after session switch`, this.switchTimeoutMs);
        }
      } catch (error) {
        if (mode === "critical") {
          try {
            this.rt.transcript.sessionPersistence.blockWrites?.(
              `${label} failed after the session switch committed; session writes are paused until the next session adoption`,
              error
            );
          } catch {
            // The report below still runs; persistence is already as protected as it can be.
          }
        } else if (mode === "lock") {
          try {
            const sessionId = this.rt.transcript.getSessionData()?.id;
            this.rt.transcript.sessionPersistence.reportLockFailure?.(sessionId, error);
          } catch {
            // The warn below still records the failure; lock writes stay as protected as possible.
          }
        }
        // Reported, never propagated: a throwing reporter must not make the caller treat a
        // committed switch as failed (the `/new` catch would then run the tail a second time).
        try {
          this.rt.sidecars.warn?.(`${label} failed after the session switch committed`, {
            error: errorMessage(error),
          });
        } catch {
          // Last resort: the failure is unreportable, but the switch still stands.
        }
      }
    }
  }

  /**
   * Report input the switch had to drop.
   *
   * `unloadCurrent` clears the queue (the run it belonged to is over), and only a FAILED switch puts it
   * back. A committed switch therefore drops it — correct, but previously silent: the host had already
   * received `ok` for the queued send, so nothing told the user their message went nowhere. Counts
   * only: queue contents are user input and do not belong in the timeline.
   */
  private reportDroppedQueuedInput(queued: QueuedMessagesSnapshot | undefined, leavingSessionId?: string): void {
    const steer = queued?.steer.length ?? 0;
    const followUp = queued?.followUp.length ?? 0;
    if (steer + followUp === 0) return;
    // Commit-adjacent: a throwing sink must not turn "the switch succeeded, with one dropped
    // message" into a failed `/new`. The row belongs to the session whose input was dropped.
    this.warnSidecar("Queued messages were dropped by the session switch", { steer, followUp }, leavingSessionId);
  }

  /** The post-commit tail of `/new` (also used by the committed-failure path). */
  private async settleNewSession(
    next: SessionData,
    reason: "session-new",
    current: SessionData | null,
    queued?: QueuedMessagesSnapshot
  ): Promise<void> {
    const catalog = this.transcriptCatalog();
    await this.settleCommittedTransition([
      // The local critical steps run FIRST, synchronously: clearing the old transcript and
      // resetting transient state before any awaited handover closes the window where the new
      // SessionData could be paired with the previous conversation. Async lock handover follows.
      ["session new transcript clear", () => this.rt.transcript.getChatController()?.clearTranscript(), "critical"],
      [
        "session new reset",
        () => this.resetTransientState(reason, "full", { leavingSessionId: current?.id }),
        "critical",
      ],
      // The new session is this runtime's now: lock it so another process cannot resume the id while
      // this one writes it (`/new` never passes through the restore read). A failure is a LOCK
      // failure, not a transcript/state inconsistency: handled as lost-lock (retry/refuse) rather
      // than latching writes off for the rest of the session.
      ["session lock handover", () => this.rt.transcript.lockSession?.(next.id) ?? undefined, "lock"],
      // The reset kills background jobs/tasks asynchronously; the switch is not complete until
      // they are gone (an immediate re-resume must not race a late record deletion).
      ["session new background reset", () => this.settleTransientReset(current?.id)],
      [
        "session new store cache",
        () => {
          // Drop the departure's transcript fingerprints (a second copy of the transcript) unless
          // its final write did not land — then they are the only evidence it still differs.
          if (current?.id && current.id !== next.id && this.lastLeavingFlushLanded) {
            catalog?.clearCache(current.id);
          }
        },
      ],
      ["session new subagents", () => this.rt.transcript.refreshSubagents?.()],
      ["session new row", () => this.rt.transcript.emitSessionNew(next.id, reason)],
      ["session new state refresh", () => this.rt.transcript.refreshState()],
    ]);
    this.reportDroppedQueuedInput(queued, current?.id);
  }

  /**
   * Start a brand-new disk session and rotate the agent onto it.
   *
   * The previous session is left intact on disk: creating a conversation never clears one. Its
   * latest transcript is drained (the caller can resume it) before the new id is adopted.
   */
  async newSession(reason: "session-new" = "session-new"): Promise<SessionData> {
    try {
      return await this.serializeSwitch(() => this.runTransition(() => this.newSessionInner(reason)));
    } finally {
      // Same post-transaction lifecycle as `resume`: the reset drops the background-work facade,
      // and `wakeForBackgroundCompletion` refuses while `isSessionSwitching()` is true. Rebuild it
      // on success AND failure, or a completion during the `/new` window is never woken.
      this.rt.sidecars.resumeBackgroundWork?.();
      this.releaseRestoredQueueIfNeeded();
    }
  }

  /**
   * Whether a new/resume transaction is admitted and not yet settled (including queued ones).
   *
   * The window spans the whole unload → load transaction, including a second switch queued behind
   * the first. Every interaction offered inside it is dropped (not redirected into the target and
   * not queued for a turn whose transcript is being replaced): see `AgentChatController`'s
   * `dropIfSwitching`.
   */
  isTransitioning(): boolean {
    return this.pendingSwitches > 0;
  }

  /**
   * Drive input restored by a failed switch once the transaction lock is released.
   *
   * `restoreQueuedMessages` only puts the snapshot back into the queues; nothing would drain it
   * until the user typed again. `releaseRestoredQueue` is the explicit chat-controller entry for
   * this recovery (admitted under its own `session-recovery` source, not disguised as a manual
   * compaction release). Called from the transaction's finally — `dropIfSwitching` in the release
   * path consults `isTransitioning`, which is still true inside the catch.
   */
  private releaseRestoredQueueIfNeeded(): void {
    if (!this.restoredQueueNeedsRelease) return;
    if (this.disposed) {
      this.restoredQueueNeedsRelease = false;
      return;
    }
    // Another admitted switch still owns the transition; it will re-run this in its own finally
    // (or drop the queue as a committed switch).
    if (this.pendingSwitches > 0) return;
    this.restoredQueueNeedsRelease = false;
    try {
      this.rt.transcript.getChatController()?.releaseRestoredQueue?.();
    } catch (error) {
      this.warnSidecar("Failed to release queued input restored after a failed session switch", {
        error: errorMessage(error),
      });
    }
  }

  /** Publish one final L1 frame after a complete unload/load transaction. */
  private async runTransition<T>(operation: () => Promise<T>): Promise<T> {
    this.rt.transcript.beginStateBatch?.();
    try {
      return await operation();
    } finally {
      this.rt.transcript.endStateBatch?.();
    }
  }

  /**
   * Unload the current conversation before loading the next one.
   *
   * This is the shared first half of `new` and `resume`: stop every producer and drain the
   * write it may have queued. It deliberately does not publish L1 state; the caller commits
   * the target and {@link runTransition} publishes one final frame.
   */
  private async unloadCurrent(reason: SessionLifecycleReason): Promise<QueuedMessagesSnapshot> {
    // `stop` captures the queue synchronously, before its abort can clear it.
    const queued = this.stop(reason);
    try {
      await this.boundedIo("session persist drain", this.rt.transcript.awaitPersistIdle());
      this.lastLeavingFlushLanded = await this.boundedIo("session leaving flush", this.flushLeavingTranscript());
    } catch (error) {
      // A throwing host/fake must not cost the user their queued input (`stop()` cleared it), and
      // the marker tells recovery not to reload the last successful (now stale) disk copy.
      throw attachQueuedInput(
        isSessionUnloadIncomplete(error) ? error : markLeavingFlushFailed(error as Error),
        queued
      );
    }
    return queued;
  }

  /** The departure's final write — see `session-flush.ts` for the contract. */
  private flushLeavingTranscript(): Promise<boolean> {
    const leavingSessionId = this.rt.transcript.getSessionData()?.id;
    return flushTranscript(this.rt.transcript, (message, data) => this.warnSidecar(message, data, leavingSessionId));
  }

  /**
   * Report a switch-sidecar failure without letting the sink fail the transaction.
   *
   * `warn` reaches a host-provided sink; a throwing one turned a best-effort cleanup failure into a
   * failed switch, the opposite of what every caller here documents.
   */
  private warnSidecar(message: string, data?: Record<string, unknown>, sessionId?: string): void {
    try {
      this.rt.sidecars.warn?.(message, data, sessionId ? { sessionId } : undefined);
    } catch {
      // Nothing else to do — the original outcome is what the caller must see.
    }
  }

  private async newSessionInner(reason: "session-new"): Promise<SessionData> {
    const catalog = this.transcriptCatalog();
    if (!catalog) throw new Error("Session store not available");

    const current = this.rt.transcript.getSessionData();
    // Same rule as `resume`: the unload half clears the queue, and a `/new` that never adopts its
    // target leaves the user on the same conversation.
    let queued: QueuedMessagesSnapshot | undefined;
    const next = catalog.create({
      modelStyle: current?.modelStyle ?? "openai",
      model: current?.model ?? "unknown",
    });
    if (!this.rt.lease.claim(next.id)) {
      throw new Error(`Session "${next.id}" is already active in another live session and cannot be started here.`);
    }

    try {
      // Unload the current conversation. The previous session stays on disk untouched:
      // starting a new conversation is not a clear.
      queued = await this.unloadCurrent(reason);

      // Adopt the new session before applying the reset. The reset then operates on the
      // target's empty state, and the state batch suppresses the intermediate frames that
      // used to carry the old session id.
      this.rt.transcript.setSessionData(next);
      // `/new` gives the session a fresh name ("New Session"); mirror it so live snapshots do not
      // keep showing the leaving conversation's title.
      this.rt.transcript.setDisplayName?.(next.name);
      // Commit the claim at the adoption point: the departure claim is released here, exactly once.
      // `setSessionData` can throw AFTER swapping the data (the log-sink bind), so the catch below
      // asks the data for the truth instead of relying on a boolean written after the call.
      this.rt.lease.commit();
      await this.settleNewSession(next, reason, current, queued);
      return next;
    } catch (error) {
      if (this.rt.transcript.getSessionData()?.id === next.id) {
        // The data was adopted (possibly just before a later step threw): the switch is COMMITTED.
        // Finish the remaining steps best-effort and report success — surfacing a failure here
        // would tell the host the new session was not created while the transcript is already on it.
        this.rt.lease.commit();
        await this.settleNewSession(next, reason, current, queued);
        return next;
      } else {
        this.rt.lease.abortClaim();
        // Unload already ran but nothing was adopted: the run was stopped and its queues cleared,
        // yet the agent is still on the leaving session. Re-apply what its transcript still says
        // (a parked approval / question) so it is usable again — `/resume` does the same through
        // `recoverLeavingSession`; `/new` had no equivalent and left a stopped-looking session with
        // no wait and a discarded queue.
        if (current) {
          // The LIVE channel, not `SessionData.uiMessages` (refreshed only on persist): `stop()`
          // may already have answered an approval, and this can fail before the leaving flush.
          reassertLiveInteraction(
            this.rt.transcript,
            this.rt.run.syncInteractionStateFromUIMessages,
            current.uiMessages
          );
        }
        // Outside `if (current)`: the queue belongs to the chat controller, not to the departure's
        // session record (a bootstrap stand-in has none), and `stop()` already cleared it.
        // A CRITICAL unload failure throws before `unloadCurrent` can return the snapshot, so it
        // travels on the error.
        const restored = queued ?? queuedInputOf(error);
        if (restored) {
          this.rt.transcript.getChatController()?.restoreQueuedMessages(restored);
          this.restoredQueueNeedsRelease = true;
        }
      }
      throw error;
    }
  }

  /**
   * Switch to an existing disk session: `unload` the current conversation, then `load` the target.
   *
   * Two phases, one commit:
   *
   * - **unload** stops every producer and drains the write it may have queued. It does NOT adopt
   *   anything, so a failed load leaves the leaving session intact and active.
   * - **load** reads + hydrates the target, prepares mode/approvals/model, and adopts it LAST
   *   (`restoreManagedSession`'s commit). Everything that can fail runs before that adoption.
   * - **recovery** is the same load applied to the departure: a load that does not commit is a
   *   failed load, and re-opening the session that is still active is what restores its model,
   *   mode, approvals and transcript (see {@link recoverLeavingSession}).
   *
   * Ownership is acquired up front and handed over only after the commit; the old claim is released
   * at the same moment, so "active in another live session" always describes a real holder.
   */
  async resume(sessionId: string, reason: SessionSwitchReason = "resume"): Promise<SessionData> {
    try {
      return await this.serializeSwitch(() => this.runTransition(() => this.resumeInner(sessionId, reason)));
    } finally {
      // AFTER the transaction, for two reasons the in-transaction call could not satisfy: the
      // reset drops the facade, and `wakeForBackgroundCompletion` refuses while `isSessionSwitching()`
      // is true. This runs on failure too: a switch that threw after dropping the facade must not
      // leave the leaving session without `session:jobs`/notifications until the next switch.
      this.rt.sidecars.resumeBackgroundWork?.();
      this.releaseRestoredQueueIfNeeded();
    }
  }

  /**
   * Run a clone/fork as ONE switch transaction.
   *
   * Preparing a branch (drain the queued persist, snapshot the live channel, dehydrate media,
   * write the new session) is several awaits. Doing that before calling `resume()` left it
   * outside the lock: a `/resume` or `/new` admitted in that window could replace the source
   * mid-read, and the branch then wrote the OLD metadata with the NEW messages. The commit half
   * calls `resumeInner` directly — going through `resume()` here would queue behind this very
   * transaction and deadlock.
   *
   * The prepare timeout sets `isStale` synchronously (visible to the prepare callback's
   * checkpoints) and tracks the late promise: a prepare that completes after the timeout still
   * deletes the branch file it wrote, so a timed-out branch cannot survive as a phantom row in
   * `/resume` or race a subsequent switch.
   */
  async branchTransaction(
    reason: SessionSwitchReason,
    prepare: (context: {
      isStale: () => boolean;
    }) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>
  ): Promise<{ ok: true; session: SessionData } | { ok: false; error: string }> {
    const result = await this.serializeSwitch(() =>
      this.runTransition(async () => {
        let stale = false;
        const preparePromise = Promise.resolve().then(() => prepare({ isStale: () => stale }));
        let prepared: { ok: true; sessionId: string } | { ok: false; error: string };
        try {
          prepared = await withSwitchTimeout(preparePromise, "session branch prepare", this.switchTimeoutMs, {
            onTimeout: () => {
              stale = true;
            },
          });
        } catch (error) {
          stale = true;
          // The prepare may still finish after the timeout and write its branch file. Track that
          // late resolution and delete the branch so nothing the user never received becomes a
          // phantom session (or collides with a later switch). Never await the hung prepare here —
          // the timeout exists to release the transaction lock.
          const cleanupCatalog = this.transcriptCatalog();
          if (cleanupCatalog) {
            void preparePromise.then(
              async (late) => {
                if (!late.ok) return;
                try {
                  await cleanupCatalog.delete(late.sessionId);
                } catch {
                  // Best-effort: the original timeout is the failure the caller sees.
                }
              },
              () => undefined
            );
          }
          throw error;
        }
        if (!prepared.ok) return prepared;
        try {
          const session = await this.resumeInner(prepared.sessionId, reason);
          return { ok: true as const, session };
        } catch (error) {
          // `prepare` already WROTE the branch's session file. A failed adoption must not leave a
          // conversation the user never received — it would show up in `/resume` as a phantom.
          // Skip the delete when the target was adopted (a post-commit failure keeps the switch).
          if (this.rt.transcript.getSessionData()?.id !== prepared.sessionId) {
            try {
              await this.boundedCall("session branch rollback", async () => {
                return (await this.transcriptCatalog()?.delete(prepared.sessionId)) ?? false;
              });
            } catch {
              // Best-effort: the original failure is what the caller must see.
            }
          }
          throw error;
        }
      })
    ).finally(() => {
      // Same post-transaction lifecycle as `resume()`, including the failure path: the reset may
      // have dropped the facade, so rebuild it after the switch is decided. In a `finally` — the
      // commit half can throw between the reset and the commit, and a missing facade leaves the
      // session without `session:jobs` or background completions until the next switch.
      this.rt.sidecars.resumeBackgroundWork?.();
      this.releaseRestoredQueueIfNeeded();
    });
    return result;
  }

  private async resumeInner(sessionId: string, reason: SessionSwitchReason): Promise<SessionData> {
    // A failed `/resume` must be a no-op. The target is READ only after `unloadCurrent`, so an
    // unknown id used to abort the run that was still on screen and leave the user with a dead turn
    // plus a "not found" error. Existence is the cheap preflight; a present-but-corrupt log still
    // fails after unload, where `recoverLeavingSession` reopens the departure.
    const catalog = this.transcriptCatalog();
    if (catalog) {
      const exists = await this.boundedIo("session resume exists probe", catalog.exists(sessionId));
      if (!exists) {
        // Tag it as a READ failure: nothing was unloaded or adopted, so the caller must not try to
        // "recover" by reloading the leaving transcript from disk.
        throw markRestoreReadFailure(new Error(`Session not found: ${sessionId}`));
      }
      // The cross-process lock is decidable BEFORE the unload — it is a disk sidecar, not switch
      // state — so a target another process owns must not cost the user the run on screen. The read
      // still acquires the lock; this is only the preflight.
      await this.boundedIo("session resume lock probe", Promise.resolve(catalog.assertUnlocked(sessionId)));
    } else if (this.rt.transcript.sessionPersistence.isAvailable() === false) {
      // Real persistence with no store (a subagent): fail before the unload half stops the live
      // run.
      throw markRestoreReadFailure(new Error("Session store not available"));
    }
    if (!this.rt.lease.claim(sessionId)) {
      throw new Error(`Session "${sessionId}" is already active in another live session and cannot be resumed here.`);
    }

    // Snapshot the departure BEFORE the load: the count belongs to the session being left, and once
    // the load commits `getSessionData()` is the target.
    const leaving = this.rt.transcript.getSessionData();
    const leavingId = leaving?.id;
    // Updated AFTER the leaving flush below: the persisted record's `uiMessages` is only updated
    // by persistence, so counting before `unloadCurrent` omitted the tail this switch was meant
    // to flush. The snapshot here is only the fallback for hosts without a live transcript.
    let leavingMessageCount = leaving?.uiMessages.length ?? 0;
    // The unload half clears the queue. If the load never commits the user is still on this
    // conversation, so its queued input must come back (a failed `/resume` is a no-op).
    let queued: QueuedMessagesSnapshot | undefined;
    let targetAdopted = false;
    let resumeFinished = false;
    const finishCommittedResume = async (session: SessionData, keepLive: boolean): Promise<void> => {
      // COMMITTED: the restore adopted the target last; a real switch advances in `commit()`.
      this.rt.lease.commit();
      const steps: Array<CommittedTransitionStep> = [
        // Clear the leaving run's volatile state first (synchronously): the restore already adopted
        // the target transcript/state, so this must not wait behind an external lock handover.
        // The `resume` scope keeps mode/approvals/usage/todos — the restore just adopted those.
        [
          "session resume reset",
          () =>
            this.resetTransientState("session-resume", "resume", {
              // First load / same-session reload: the slots published by `activate()` belong to
              // this conversation, so the reset must not drop them.
              sameSession: leavingId === sessionId,
              leavingSessionId: leavingId,
            }),
          "critical",
        ],
        // Cross-process lock follows the active session. Same step for `/new` and `/resume`; on the
        // restore path it is idempotent (the read already acquired this id). Failure is a lock
        // failure (lost-lock/report/retry), not a transcript-inconsistency block.
        ["session lock handover", () => this.rt.transcript.lockSession?.(sessionId) ?? undefined, "lock"],
        ["session resume background reset", () => this.settleTransientReset(leavingId)],
        // The reset makes the status idle; re-apply the restored interaction state so a session that
        // was waiting on approval/ask_user does not come back as idle.
        [
          "session resume interaction state",
          () => {
            // A keep-live reload did not adopt the disk copy, so its interaction state may be
            // behind the channel (the unload writes there). Read the live transcript, as recovery
            // does; the restored path uses the snapshot it just adopted.
            const transcript = this.rt.transcript.getTranscriptMessages?.();
            const messages = keepLive && transcript && transcript.length > 0 ? transcript : session.uiMessages;
            this.rt.run.syncInteractionStateFromUIMessages?.(messages);
          },
        ],
        ["session resume subagents", () => this.rt.transcript.refreshSubagents?.()],
      ];
      if (leavingId && leavingId !== sessionId) {
        steps.push([
          "session resume switch row",
          () => {
            // One recorded row carries both ids; the file itself never moves on a switch.
            this.rt.transcript.emitSessionSwitch(leavingId, sessionId, leavingMessageCount, reason);
            // Drop the departure's fingerprints (a later `/resume` re-primes them) unless its final
            // write did not land — then they are the only evidence the tail still differs.
            if (this.lastLeavingFlushLanded) {
              this.transcriptCatalog()?.clearCache(leavingId);
            }
          },
        ]);
      }
      steps.push(["session resume state refresh", () => this.rt.transcript.refreshState()]);
      await this.settleCommittedTransition(steps);
      // Committed: the queue the unload half cleared belongs to a run that replacement ended.
      this.reportDroppedQueuedInput(queued, leavingId);
      resumeFinished = true;
    };

    try {
      // Drain what was already queued, then unload: `stop()` can synchronously queue a
      // `pump-complete` write through `interruptCurrentRun`, and both writes must settle before the
      // restore replaces the active session. A drain timeout means a write may still be in flight:
      // keep the live transcript (like the leaving-flush failure path) instead of reloading a stale
      // disk copy.
      try {
        await this.boundedIo("session persist drain", this.rt.transcript.awaitPersistIdle());
      } catch (error) {
        if (isCallbackTimeoutError(error)) throw markLeavingFlushFailed(error);
        throw error;
      }
      queued = await this.unloadCurrent("session-resume");
      // The flush happened inside the unload half; count what is actually being left behind.
      leavingMessageCount = this.rt.transcript.getTranscriptMessages?.().length ?? leaving?.uiMessages.length ?? 0;

      // Restore-time logs belong to the target. A load that never commits re-points the sink at the
      // still-active leaving session in the catch below.
      let session: SessionData;
      const keepLive = leavingId === sessionId && this.lastLeavingFlushLanded === false && leaving !== undefined;
      if (keepLive) {
        // Keep the live data: disk is the last SUCCESSFUL save, so reading it would drop the tail.
        session = leaving!;
        // Adoption is also the only `PersistGate.clear()`: a failed earlier resume may have left
        // writes blocked. (`commit()` is idempotent for the active id, so bump explicitly below.)
        this.rt.transcript.setSessionData(session);
        // `commit()` is idempotent for the active id, so the same-id bump (`onAdopt`) never runs.
        this.rt.transcript.advanceSessionGeneration?.();
        targetAdopted = true;
      } else {
        session = await restoreTargetSession(this.rt.transcript, sessionId, this.rt.lease, {
          timeoutMs: this.switchTimeoutMs,
          preserveLiveBackground: leavingId === sessionId,
          onAdopted: () => {
            targetAdopted = true;
          },
        });
        // `restoreManagedSession` reports adoption through `onAdopted`; keep the return path
        // assignment explicit for hosts whose restore returns without invoking the callback.
        targetAdopted = true;
      }

      await finishCommittedResume(session, keepLive);
      return session;
    } catch (error) {
      if (targetAdopted && !resumeFinished && this.rt.transcript.getSessionData()?.id === sessionId) {
        // Adoption already happened (the commit point) and only a late post-adoption step failed.
        // Finish the commit/post-commit instead of treating it as a failed switch, which would
        // leave the lease stuck in `restoring` and skip the reset/lock handover.
        const adopted = this.rt.transcript.getSessionData()!;
        try {
          await finishCommittedResume(adopted, leavingId === sessionId);
        } catch {
          // `settleCommittedTransition` contains failures; never mask the committed state.
        }
        return adopted;
      }
      // No commit ⇒ the leaving session is still the active one. Give the target claim back,
      // re-point the log sink at the departure (the recovery's own `session:restore` row belongs to
      // it), then RE-OPEN it through the same load path the switch uses.
      //
      // A bootstrap stand-in must be dropped too: it refuses every write by design, so leaving it
      // behind after a failed load would turn one failed resume into a silently unsaved session.
      this.rt.transcript.sessionPersistence.clearRestorePlaceholder();
      const stillOnTarget = this.rt.transcript.getSessionData()?.id === sessionId;
      const sameId = leavingId === sessionId;
      if (!stillOnTarget) {
        this.rt.lease.abortClaim();
        await this.recoverLeavingSession(leavingId, error);
      } else if (sameId) {
        if (isSessionUnloadIncomplete(error) || isLeavingFlushFailed(error)) {
          // Same-id reload whose unload failed: the transcript was not replaced, so keep it and
          // re-assert the LIVE interaction state (the stopped run may have denied an approval).
          reassertLiveInteraction(this.rt.transcript, this.rt.run.syncInteractionStateFromUIMessages);
        } else {
          // The target read/apply may have written mode/approvals/UI before the failure while the
          // adopted data is still the leaving session (same id): re-open the departure through the
          // same load path (and block writes if that reload fails) instead of leaving a mixed host.
          await this.recoverLeavingSession(leavingId, error);
        }
      }
      // The queue is in-memory only, so recovery cannot restore it. It belongs to the conversation
      // the user is still on: the departure on a non-commit failure, or the same session on a
      // same-id reload. A post-commit failure to a DIFFERENT id kept the target and must not
      // receive the departure's queue.
      const restored = queued ?? queuedInputOf(error);
      if (restored && (!stillOnTarget || sameId)) {
        this.rt.transcript.getChatController()?.restoreQueuedMessages(restored);
        this.restoredQueueNeedsRelease = true;
      } else if (restored) {
        // The switch committed to a DIFFERENT id and then failed. The queue cannot follow the user
        // (it belonged to the departure), but it must not vanish in silence either: it was accepted
        // with an `ok` ack, so the timeline owes one row saying it was dropped. The success path
        // already reports this; only the post-commit failure branch was missing it.
        this.reportDroppedQueuedInput(restored, leavingId);
      }
      throw error;
    }
  }

  /**
   * Re-open the session a failed `/resume` never left.
   *
   * A switch is unload → load. A load that does not commit is simply a failed load, and the
   * recovery is the SAME load applied to the session that is still active — not a hand-maintained
   * snapshot of model / effort / mode / approvals / transcript, which would be a second copy of
   * that state and the copy that can drift. The departure's disk record is authoritative because
   * `unloadCurrent` stopped the run and drained every queued write before the target was read, so a
   * failed load cannot have produced newer state worth preserving.
   *
   * A session that was never written (fresh, no content yet) has nothing to reload; nothing was
   * adopted for it either, so it stays as it was.
   *
   * Deliberately does NOT run `resetTransientState`: that is the `resume` half of a COMPLETED
   * switch, and its `resetBackgroundWork` kills the session's running background jobs and tasks. Here the
   * session did not change, so the jobs belong to the conversation the user is still looking at —
   * killing them would turn a failed `/resume` into collateral damage. `unloadCurrent` already
   * ended the aborted run's streams and cascaded the abort to its children; what it leaves
   * (ended buffers, aborted children, extension slots) describes this same conversation.
   */
  private async recoverLeavingSession(leavingId: string | undefined, cause: unknown): Promise<void> {
    if (!leavingId) return;
    // A failure BEFORE the read means nothing was applied: the agent is still on the leaving
    // transcript (the target was never adopted, and `unloadCurrent` only stopped producers). Reloading
    // from disk here would roll the session back to the last successful persist — silently dropping
    // messages whose write had failed — which is the bug this recovery was meant to avoid.
    // A failure after the read may have applied the target's model/mode/UI, so that case still
    // reloads (and the disk record is authoritative because writes were drained before the load).
    if (isRestoreReadFailure(cause)) return;
    // A critical producer may STILL be writing, and a finished unload whose final write failed
    // leaves disk one save behind: in both cases reloading would replace the live tail. Re-assert
    // the parked interaction state and keep the transcript.
    if (isSessionUnloadIncomplete(cause) || isLeavingFlushFailed(cause) || this.lastLeavingFlushLanded === false) {
      // The LIVE channel, not `SessionData.uiMessages` (refreshed only on persist).
      reassertLiveInteraction(this.rt.transcript, this.rt.run.syncInteractionStateFromUIMessages);
      return;
    }
    try {
      // Same wrapped load as a successful switch: pause writes through the restore and suppress
      // model/mode change rows, so recovering a post-read failure cannot write the target's
      // settings into the departure's record or emit them as live mode changes. Bounded like the
      // switch load: recovery runs inside the transaction and must not keep it (or
      // `isTransitioning()`) open forever.
      await restoreTargetSession(this.rt.transcript, leavingId, this.rt.lease, {
        repairRuntime: false,
        silent: true,
        timeoutMs: this.switchTimeoutMs,
      });
    } catch (error) {
      // The reload is what re-points model / effort / mode / approvals at the departure after a
      // post-read failure applied the target's. When it fails too, the live host is a MIX — the
      // departure's data with the target's settings — and the next save would write those settings
      // into the departure's record (the exact corruption the ordering above exists to prevent).
      // Nothing in memory can prove which half a field came from, so refuse persistence until a
      // later adoption replaces the session: an unsaved conversation is recoverable, a silently
      // rewritten one is not.
      //
      // Only a departure with a real RECORD can be corrupted. A conversation whose first `/resume`
      // failed before it was ever written (or a bootstrap stand-in) has nothing to protect, and
      // blocking it would strand a session that still needs its first save.
      let hasRecord = true;
      const catalog = this.transcriptCatalog();
      try {
        hasRecord = catalog
          ? ((await this.boundedIo("session recovery probe", catalog.exists(leavingId))) ?? false)
          : false;
      } catch {
        // Unknown (a host without a readable store, or a probe that timed out): be conservative.
        hasRecord = true;
      }
      if (hasRecord) {
        this.rt.transcript.sessionPersistence.blockWrites?.(
          "failed to re-open the previous session after a failed resume; session writes are paused until the next session adoption",
          error
        );
      }
      // Best-effort report: the host still gets the original failure, and the report is itself
      // contained so a broken logger cannot replace the actionable error.
      try {
        this.rt.sidecars.warn?.(
          "failed to re-open the previous session after a failed resume; session writes are paused",
          { error: errorMessage(error) },
          { sessionId: leavingId }
        );
      } catch {
        // Nothing else to do.
      }
    }
  }
}
