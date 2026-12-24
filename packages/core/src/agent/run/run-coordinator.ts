import { isAbortError as matchesAbortError } from "../../runtime-types/abort.js";

import type { AgentRetryState } from "../../runtime-types/agent-retry.js";
import type { AgentIterationState } from "../../runtime-types/session-payloads.js";
import type { MultimodalPartType } from "../../utils/multimodal-part-types.js";

export interface AbortControllerSetup {
  onAborted: () => void;
}

/**
 * Currency marker for the active pump/run. Captured at pump entry; invalidated
 * when the run is interrupted or superseded. Replaces numeric generation
 * counters: "am I still current?" is an object identity check, so a forgotten
 * check site is a visible API omission rather than a comment-only invariant.
 */
export interface RunToken {
  readonly id: number;
  get isCurrent(): boolean;
}

interface RunTokenState {
  readonly id: number;
  valid: boolean;
}

/**
 * Run-scoped state: abort controllers + run-lifecycle flags/timing (continuation
 * mark, turn-finalize guard, stream timing, run id). The reactive-compact retry
 * budget lives on {@link CompactionService}; cross-service orchestration belongs
 * on {@link ManagedAgent}.
 */
export class RunCoordinator {
  currentAbortController: AbortController | null = null;
  cancelAbortController: () => void = () => {};
  pendingAbortControllers: AbortController[] = [];
  private externalAbortListener: ((event: Event) => void) | null = null;
  private externalAbortSignal: AbortSignal | null = null;
  /** Abort reason of the current turn, read by the finalizer to distinguish cancel/switch/destroy. */
  private lastAbortReason: string | undefined;

  setupAbortController(abortSignal: AbortSignal | undefined, setup: AbortControllerSetup): void {
    this.cancelAbortController();
    const controller = new AbortController();
    this.currentAbortController = controller;

    const abortListener = () => setup.onAborted();
    this.currentAbortController.signal.addEventListener("abort", abortListener, { once: true });
    this.cancelAbortController = () => {
      this.currentAbortController?.signal.removeEventListener("abort", abortListener);
      if (this.externalAbortSignal && this.externalAbortListener) {
        this.externalAbortSignal.removeEventListener("abort", this.externalAbortListener);
      }
      this.externalAbortSignal = null;
      this.externalAbortListener = null;
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        let item = this.pendingAbortControllers.pop();
        while (item) {
          item.abort(abortSignal.reason);
          item = this.pendingAbortControllers.pop();
        }
        // Captured, not read off the field: this timer lands after the current task, and a new run
        // can have replaced `currentAbortController` by then — reading it would abort the NEXT run.
        setTimeout(() => controller.abort(abortSignal.reason));
      } else {
        // The listener's argument is the abort **Event**, not the reason — forwarding it as
        // one (the old signature read `(reason: Event)`) put an Event object on the internal
        // signals' `signal.reason`, so every downstream consumer that classifies a string
        // reason (`resolveSubagentStopReason`) saw a non-string and lost the cause. Read the
        // reason off the signal instead, which is where `abort(reason)` actually puts it.
        const listener = () => {
          const reason = abortSignal.reason;
          let item = this.pendingAbortControllers.pop();
          while (item) {
            item.abort(reason);
            item = this.pendingAbortControllers.pop();
          }
          // Same capture as above: this run's controller, never whatever is current when it fires.
          setTimeout(() => controller.abort(reason));
        };
        abortSignal.addEventListener("abort", listener);
        this.externalAbortSignal = abortSignal;
        this.externalAbortListener = listener;
      }
    }
  }

  addPendingAbortController(abortController: AbortController): void {
    // A tool that registers AFTER the run was cancelled must not run to completion: `abort()` already
    // drained this list, so nothing would ever abort it. The test is the CURRENT run's signal, not
    // `lastAbortReason`: registration happens inside a live run (`prepareForRun` always mints the
    // controller first), and a fresh controller is not aborted, so an earlier run's reason cannot
    // leak here.
    if (this.currentAbortController?.signal.aborted) {
      abortController.abort(this.currentAbortController.signal.reason);
      return;
    }
    this.pendingAbortControllers.push(abortController);
  }

  removePendingAbortController(abortController: AbortController): void {
    this.pendingAbortControllers = this.pendingAbortControllers.filter((ac) => ac !== abortController);
  }

  /** Record the current turn's abort reason without touching the signal. */
  recordAbortReason(reason?: unknown): void {
    const effective = typeof reason === "string" && reason.length > 0 ? reason : undefined;
    if (effective !== undefined) this.lastAbortReason = effective;
  }

  /**
   * Abort the active controller and any pending tool controllers, carrying the reason.
   *
   * Passing a string reason through matters beyond bookkeeping: it lands on
   * `signal.reason`, which is how a child subagent tells a user cancel (`"user-cancelled"`)
   * apart from its parent's run being reset (`"(no reason)"` / undefined). A bare
   * `AbortController.abort()` produces an `AbortError` with no reason, and that used to be
   * reported downstream as a user cancellation.
   */
  abort(reason?: unknown): void {
    const effective = typeof reason === "string" && reason.length > 0 ? reason : undefined;
    this.recordAbortReason(reason);
    let pending = this.pendingAbortControllers.pop();
    while (pending) {
      pending.abort(effective);
      pending = this.pendingAbortControllers.pop();
    }
    this.currentAbortController?.abort(effective);
  }

  isAbortError(err: unknown): boolean {
    return matchesAbortError(err, this.currentAbortController?.signal);
  }

  // ==========================================================================
  // Run token (currency of the active pump/run)
  // ==========================================================================

  private currentRunToken: RunTokenState | null = null;
  private runTokenSeq = 0;

  /**
   * Begin a new run/pump: invalidates any previous token (supersede) and
   * returns the token the pump must check via `token.isCurrent` before
   * touching outcome/finalize state.
   */
  beginRun(): RunToken {
    if (this.currentRunToken) this.currentRunToken.valid = false;
    // A new turn has no abort cause until something aborts it.
    this.lastAbortReason = undefined;
    const state: RunTokenState = { id: ++this.runTokenSeq, valid: true };
    this.currentRunToken = state;
    return {
      id: state.id,
      get isCurrent() {
        return state.valid;
      },
    };
  }

  /** Invalidate the current run token (interrupt / force-submit / abort path). */
  invalidateCurrentRun(): void {
    if (this.currentRunToken) this.currentRunToken.valid = false;
  }

  /**
   * The token of the run that is current right now, or null before the first run.
   *
   * A fresh view over the shared state: a holder that keeps this across a later `beginRun()`
   * correctly reads `isCurrent === false`, which is what lets a stream captured for one run notice
   * that it was superseded (see `createStatusMiddleware`).
   */
  getRunToken(): RunToken | null {
    const state = this.currentRunToken;
    if (!state) return null;
    return {
      id: state.id,
      get isCurrent() {
        return state.valid;
      },
    };
  }

  /** Whether the latest begun run is still current (no interrupt/supersede since). */
  isCurrentRunValid(): boolean {
    return this.currentRunToken?.valid ?? false;
  }

  // ==========================================================================
  // Run outcome surface (status text, finish reason, iteration, retry)
  // ==========================================================================

  private errorMessage = "";
  private lastFinishReason: string | null = null;
  private iterationState: AgentIterationState | null = null;
  private lastIterationState: AgentIterationState | null = null;
  private retryInfo: AgentRetryState | null = null;

  getError(): string {
    return this.errorMessage;
  }

  setError(error: string): void {
    this.errorMessage = error;
  }

  getLastFinishReason(): string | null {
    return this.lastFinishReason;
  }

  setLastFinishReason(reason: string | null): void {
    this.lastFinishReason = reason;
  }

  getIterationState(): AgentIterationState | null {
    return this.iterationState;
  }

  setIterationState(state: AgentIterationState | null): void {
    this.iterationState = state;
  }

  getLastIterationState(): AgentIterationState | null {
    return this.lastIterationState;
  }

  setLastIterationState(state: AgentIterationState | null): void {
    this.lastIterationState = state;
  }

  getRetryState(): AgentRetryState | null {
    return this.retryInfo;
  }

  setRetryState(retry: AgentRetryState | null): void {
    this.retryInfo = retry;
  }

  // ==========================================================================
  // Run lifecycle flags + timing (moved from ManagedAgent — run-scoped state)
  // ==========================================================================

  /** When true, next prepareForRun skips memory prefetch / prompt:submit (steer / tool continue). */
  private prepareAsContinuation = false;
  /**
   * True for a follow-up drained inside the same pump: turn/run identity stays a continuation
   * (same runId, same pump baselines), but extension prompt hooks + context providers MUST still
   * refresh for the drained user message.
   */
  private prepareAsPromptContinuation = false;
  /**
   * The CURRENT attempt is being replaced by a retry / max_tokens continuation, not ending the run.
   *
   * TanStack >= 1.4.1 runs a middleware terminal hook when the consumer stops iterating
   * (`onFinish` for a stop at `RUN_FINISHED`; `onAbort` is a genuine cancel). This loop stops on a
   * `length` finish deliberately, so the continuation can run — that hook would settle an attempt
   * the run is about to replace, so `status-middleware` consults this flag and stands down. The
   * failure verdict is NOT taken from such a hook at all: `status-middleware` has no `onError`, and
   * `runManagedSpan` / `run-subagent` settle a failure only after recovery gave up (the engine's
   * error hook fires while the iterator unwinds, i.e. BEFORE the retry decision).
   * The recovery layer clears this flag when the next attempt starts.
   */
  private attemptRecovering = false;
  /**
   * When true, the next prepareForRun starts a NEW turn even though the channel's last message is
   * not a user message — the background-completion wake, which runs a turn nobody typed.
   *
   * Kept separate from {@link prepareAsContinuation} because the two answer different questions:
   * continuation is "same turn, no prompt"; this is "new turn, and still no prompt". Run scoping
   * (a fresh `runId`, a `turn:start`/`turn:summary` pair) is what a wake turn needs, while the
   * prompt hooks (`collectExtensionPromptHooks` / `prompt:submit`) describe a USER prompt and have
   * nothing to collect here.
   */
  private prepareAsNewTurn = false;
  /**
   * Set while the CURRENT turn was started without a user prompt (the background wake).
   *
   * Only post-run memory extraction reads it: mining "a build finished" for durable memories costs
   * a real LLM call and writes files, and there is no user input to remember. Cleared on finalize
   * and on session reset.
   */
  private promptlessTurn = false;
  /** Guards turn-level finalizeRun so stop() + pump outcome do not double-fire. */
  private turnLifecycleFinalized = false;
  private streamStartedAt = 0;
  private lastStreamDurationMs = 0;
  private currentRunId: string | null = null;
  /** See {@link markNextPreparePromptRowsEmitted}. */
  private preparePromptRowsEmitted = false;

  markNextPrepareAsContinuation(): void {
    this.prepareAsContinuation = true;
  }

  /** Continuation whose drained follow-up still wants per-prompt extension hooks. */
  markNextPrepareAsPromptContinuation(): void {
    this.prepareAsPromptContinuation = true;
  }

  /** Clear a leftover continuation mark (e.g. on turn finalize). */
  clearPrepareAsContinuation(): void {
    this.prepareAsContinuation = false;
    this.prepareAsPromptContinuation = false;
  }

  /** Mark the current attempt as retried/continued, so its SDK terminal hook is not the run's. */
  markAttemptRecovering(): void {
    this.attemptRecovering = true;
  }

  /** The next attempt owns its own terminal hooks again. */
  clearAttemptRecovering(): void {
    this.attemptRecovering = false;
  }

  /** Whether the attempt that just stopped is being replaced (see `markAttemptRecovering`). */
  isAttemptRecovering(): boolean {
    return this.attemptRecovering;
  }

  /** Consume and clear the continuation flag for prepareForRun. */
  consumePrepareAsContinuation(): boolean {
    const value = this.prepareAsContinuation;
    this.prepareAsContinuation = false;
    return value;
  }

  /** Consume and clear the follow-up continuation flag (hooks still run). */
  consumePrepareAsPromptContinuation(): boolean {
    const value = this.prepareAsPromptContinuation;
    this.prepareAsPromptContinuation = false;
    return value;
  }

  /** The pump about to run was started without a user prompt (background completion wake). */
  markNextPrepareAsNewTurn(): void {
    this.prepareAsNewTurn = true;
  }

  clearPrepareAsNewTurn(): void {
    this.prepareAsNewTurn = false;
  }

  /** Consume and clear the new-turn flag for prepareForRun. */
  consumePrepareAsNewTurn(): boolean {
    const value = this.prepareAsNewTurn;
    this.prepareAsNewTurn = false;
    return value;
  }

  /**
   * This pump already released queued input and recorded its `prompt:submit` rows.
   *
   * The chain-pump's first phase drains the queue itself (so the model's first call sees the user's
   * message) and writes one row per released message. `prepareForRun` would then write a "user"
   * row for the same message, because the drained message IS the last genuine user text — one
   * message, two lifecycle rows. The flag suppresses only that second row; extension hooks still run.
   */
  markNextPreparePromptRowsEmitted(): void {
    this.preparePromptRowsEmitted = true;
  }

  clearPreparePromptRowsEmitted(): void {
    this.preparePromptRowsEmitted = false;
  }

  /** Consume and clear {@link markNextPreparePromptRowsEmitted}. */
  consumePreparePromptRowsEmitted(): boolean {
    const value = this.preparePromptRowsEmitted;
    this.preparePromptRowsEmitted = false;
    return value;
  }

  /** Mark the turn as having no user prompt (see {@link promptlessTurn}). */
  setPromptlessTurn(value: boolean): void {
    this.promptlessTurn = value;
  }

  /** Consume and clear the promptless-turn mark at finalize. */
  consumePromptlessTurn(): boolean {
    const value = this.promptlessTurn;
    this.promptlessTurn = false;
    return value;
  }

  /** Call at the start of a chat pump or detached run so finalize can run once for that turn. */
  resetTurnLifecycle(): void {
    this.turnLifecycleFinalized = false;
  }

  /** Claim turn finalization. @returns false when already finalized for this turn. */
  beginTurnFinalize(): boolean {
    if (this.turnLifecycleFinalized) return false;
    this.turnLifecycleFinalized = true;
    return true;
  }

  /**
   * Whether a finalize for the current turn would be accepted, WITHOUT claiming it.
   *
   * `ManagedAgent.finalizeRun` writes run-scoped state before delegating (the reading must be
   * captured while `iterationState` still holds it, and the status flip inside the finalize is
   * what publishes it). A late caller — the idle `forceSubmit` path reached it — therefore used
   * to corrupt `lastIteration` and the retained iteration channel before the claim rejected it.
   */
  canFinalizeTurn(): boolean {
    return !this.turnLifecycleFinalized;
  }

  getStreamStartedAt(): number {
    return this.streamStartedAt;
  }

  setStreamStartedAt(value: number): void {
    this.streamStartedAt = value;
  }

  getLastStreamDurationMs(): number {
    return this.lastStreamDurationMs;
  }

  /** Snapshot wall-clock duration for the current turn into lastStreamDurationMs. */
  recordStreamDuration(): void {
    if (this.streamStartedAt <= 0) return;
    this.lastStreamDurationMs = Math.max(0, Date.now() - this.streamStartedAt);
    // One-shot: a second call (re-applying the same terminal outcome on a compaction restore)
    // would otherwise re-measure from the old start and swallow the time spent compacting.
    this.streamStartedAt = 0;
  }

  /** Clear the previous session's completed-run duration before adopting a new transcript. */
  resetLastStreamDuration(): void {
    this.lastStreamDurationMs = 0;
    this.streamStartedAt = 0;
  }

  /** Track the active run id for log run-scoping (see RunLifecycleHost). */
  setCurrentRunId(runId: string | null): void {
    this.currentRunId = runId;
  }

  getCurrentRunId(): string | null {
    return this.currentRunId;
  }

  /** Abort reason of the current/last finished turn (`user-cancelled`, `session-switch`, …). */
  getAbortReason(): string | undefined {
    return this.lastAbortReason;
  }

  resetRunState(): void {
    this.promptlessTurn = false;
    // A parked turn never reaches `finalizeManagedAgentRun`, so its deferred clear does not run.
    // Leaving the id set made the NEXT session's early rows (reset/switch/title/diagnostic) carry
    // the abandoned run; the bus resolves runId from here, so it must be empty again.
    this.currentRunId = null;
    this.abort();
    // A session reset / switch invalidates the old pump's token too and forgets it: leaving a
    // valid token (or a stale invalid one as the "current" token) let a late continuation pass its
    // currency check or made a post-reset epoch outside a run look run-stale.
    this.invalidateCurrentRun();
    this.currentRunToken = null;
    this.lastAbortReason = undefined;
    this.pendingAbortControllers = [];
    this.cancelAbortController();
    this.currentAbortController = null;
    this.maxOutputTokensOverride = undefined;
    // Run/pump marks belong to the abandoned run; none may leak into the next session's turn.
    this.clearPrepareAsContinuation();
    this.clearPrepareAsNewTurn();
    this.clearPreparePromptRowsEmitted();
    this.clearAttemptRecovering();
    this.turnLifecycleFinalized = false;
    // A new session inherits no wire decision: a strip widened for the previous model/conversation
    // must not suppress media in the first turn of the next one (the "first action is answering a
    // restored approval" path is a chained pump, so the pump's own turn clear is skipped there).
    this.resetWireOverrideForTurn();
  }

  /**
   * Per-run output-token ceiling. A `max_tokens` truncation raises it for the recovery
   * streams of THAT run only; writing it onto the cached `AgentRunner` (whose config outlives
   * the run) raised the cap for every later turn in the process, which an endpoint with a
   * lower real ceiling rejects. Cleared when the next run is prepared.
   */
  private maxOutputTokensOverride?: number;

  getMaxOutputTokensOverride(): number | undefined {
    return this.maxOutputTokensOverride;
  }

  setMaxOutputTokensOverride(max: number | undefined): void {
    this.maxOutputTokensOverride = max;
  }

  resetMaxOutputTokensOverride(): void {
    this.maxOutputTokensOverride = undefined;
  }

  // ==========================================================================
  // Per-run wire override (content the model must see that is NOT in the channel)
  // ==========================================================================

  /**
   * Two pieces of per-run wire state that must survive the channel projection:
   *
   * - `wireDropPartTypes` — multimodal part types this model cannot accept (the
   *   pre-send capability strip, or the wider strip of a post-rejection retry).
   * - `wireContinuationArmed` — append the `max_tokens` continuation prompt as a
   *   synthetic user turn.
   *
   * Why this lives on the run instead of on the messages handed to the engine:
   * `compaction` rebuilds every wire call from `channel.getMessages()` and discards
   * the incoming `config.messages`, so a strip or an appended prompt applied there
   * reaches the first call only and is silently overwritten on every later one. The
   * `wire-recovery` middleware runs after that projection and applies this state.
   *
   * Both fields are wire-only: the channel (and therefore the persisted session and
   * the UI) keeps the original media parts.
   */
  private wireDropPartTypes: Set<MultimodalPartType> | null = null;
  private wireContinuationArmed = false;

  getWireDropPartTypes(): Set<MultimodalPartType> | null {
    return this.wireDropPartTypes;
  }

  setWireDropPartTypes(drop: Set<MultimodalPartType> | null): void {
    this.wireDropPartTypes = drop;
  }

  isWireContinuationArmed(): boolean {
    return this.wireContinuationArmed;
  }

  setWireContinuationArmed(armed: boolean): void {
    this.wireContinuationArmed = armed;
  }

  /**
   * Clear the attempt-scoped override, before an attempt's first wire build.
   *
   * The multimodal drop set is deliberately NOT cleared here: it is a TURN decision, and a widened
   * strip (armed after a multimodal rejection) must survive into the next tool phase. Clearing it per
   * phase re-sent the media, got rejected again and paid for another widened retry — once per phase.
   * {@link resetWireOverrideForTurn} owns that clear.
   */
  resetWireOverride(): void {
    this.wireContinuationArmed = false;
  }

  /**
   * Clear every wire override, including the multimodal drop set. Called once per turn/pump before
   * its first wire build, so a strip armed by an earlier turn (or an earlier model) cannot leak in.
   *
   * A worker (subagent) has no chat pump and therefore no turn boundary: one task is one turn on one
   * model, and `armCapabilityStrip` only widens the set, so the missing clear there can never narrow
   * what a live run needs.
   */
  resetWireOverrideForTurn(): void {
    this.wireDropPartTypes = null;
    this.wireContinuationArmed = false;
  }
}
