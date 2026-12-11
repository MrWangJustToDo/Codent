/**
 * Agent status middleware — status transitions only.
 *
 * Usage tracking, memory commit, run finalization, and stream events live in
 * {@link createLifecycleMiddleware}. Compaction calls {@link AgentStatusController}
 * directly via {@link createCompactionMiddleware}.
 *
 * **The failure verdict is NOT taken from this middleware.** There is deliberately no `onError`
 * hook here: TanStack runs the terminal hooks while the iterator is unwinding, which is *earlier*
 * than the recovery loop's retry decision. An `onError` sitting here therefore settled the attempt as
 * `failed` (status `error` + `agent:stream-error`) for a failure that was then retried inside the
 * same turn — measured on a thrown 429 and a thrown multimodal 403: the app showed red for the whole
 * backoff, the log gained an error row for a turn that completed, and a live `retry` was hidden by
 * the (correct) rule that an `error` status wins the footer. `runManagedSpan`'s `onError` runs AFTER
 * recovery has decided, so it owns the verdict for both profiles (root pump and child task — see
 * `run-subagent`'s `onError`, which settles its own child status). `onFinish` / `onAbort` stay: those
 * are not retried on a guess, and their `maySettle` guard only covers
 * "this attempt is being replaced".
 */

import { defineMiddleware } from "../../runtime-types/middleware-phase.js";

import type { RunToken } from "../../agent/run/run-coordinator.js";
import type { ToolRunContext } from "../../agent/runner/run-context.js";
import type { AgentStatusController } from "../../runtime-types";
import type { ChatMiddleware } from "@tanstack/ai";

// ============================================================================
// Status middleware
// ============================================================================

export interface StatusMiddlewareDeps {
  status: AgentStatusController;
  onApprovalRequested?: (approvalId: string, toolCallId: string) => void;
  /**
   * Currency of the run that is current when a stream starts.
   *
   * The runner (and therefore this middleware) is cached across runs, so a hook carries no run
   * identity of its own. Capturing the token at `onStart` — keyed by the per-`chat()` context
   * object, which is stable for one stream — is what lets a superseded stream's late
   * `onAbort`/`onFinish`/`onChunk` be ignored instead of rewriting the status of the run that
   * replaced it (`aborted` is sticky: every later chunk is dropped and the turn is reported as a
   * user cancel).
   */
  getRunToken?: () => RunToken | null;
  /**
   * Whether the attempt that just stopped is being retried/continued.
   *
   * The recovery loop stops the stream itself on a `length` finish (the max_tokens continuation) and
   * on `RUN_ERROR` (the retry). TanStack ≥ 1.4.1 then runs a terminal hook for that stop — `onFinish`
   * at `RUN_FINISHED`, which would settle an attempt the run is about to replace. (A `RUN_ERROR` stop
   * runs no status hook at all: this middleware has no `onError`; the pump owns the failure verdict.)
   * The guard keeps the terminal status owned by the pump.
   */
  isAttemptRecovering?: () => boolean;
}

export function createStatusMiddleware(deps: StatusMiddlewareDeps): ChatMiddleware<ToolRunContext> {
  /**
   * The run each stream belongs to, keyed by the run context TanStack hands every hook.
   *
   * Weak so a finished stream's entry disappears with its context. `undefined` (no entry) means
   * "no token was available when this stream started" — the guard is opt-in, so hosts and
   * subagent paths that never begin a run keep their current behavior.
   */
  const streamRuns = new WeakMap<object, RunToken>();
  const isSuperseded = (ctx: unknown): boolean => {
    if (typeof ctx !== "object" || ctx === null) return false;
    const token = streamRuns.get(ctx);
    return token !== undefined && !token.isCurrent;
  };
  /**
   * Whether this attempt may write the run's terminal status.
   *
   * Two independent reasons it may not: the stream was superseded by a newer run
   * (`isSuperseded`), or this attempt is being replaced by a retry/continuation
   * (`isAttemptRecovering`). Every terminal hook asks this one question.
   */
  const maySettle = (ctx: unknown): boolean => !isSuperseded(ctx) && deps.isAttemptRecovering?.() !== true;

  return defineMiddleware("observe", {
    name: "status",
    onStart: (ctx) => {
      const token = deps.getRunToken?.() ?? null;
      // Record BEFORE the staleness check: a stream that starts after its run was superseded must
      // not claim the new one, and it must also have its LATER hooks skipped — an entry is what
      // `isSuperseded` reads, so returning without one would let its `onAbort` through.
      if (token && typeof ctx === "object" && ctx !== null) streamRuns.set(ctx, token);
      if (token && !token.isCurrent) return;
      deps.status.onRunStart();
    },
    onChunk: (ctx, chunk) => {
      if (isSuperseded(ctx)) return chunk;
      return deps.status.onStreamChunk(chunk);
    },
    onFinish: (ctx, info) => {
      // A `length` stop is followed by our max_tokens continuation; settling `finished` here ended
      // the run before that continuation (1.4.0 ran no hook on the break, so this restores parity).
      if (!maySettle(ctx)) return;
      deps.status.onRunFinish(info.finishReason);
    },
    onAbort: (ctx) => {
      if (!maySettle(ctx)) return;
      deps.status.onRunAbort();
    },
    onToolPhaseComplete: async (ctx, info) => {
      if (isSuperseded(ctx)) return;
      const parked = deps.status.syncApprovals(info.needsApproval);
      if (!parked) return;
      for (const approval of info.needsApproval) {
        if (!approval.approvalId || !approval.toolCallId) continue;
        deps.onApprovalRequested?.(approval.approvalId, approval.toolCallId);
      }
    },
    onBeforeToolCall: async (ctx) => {
      if (isSuperseded(ctx)) return;
      deps.status.onBeforeToolCall();
      return;
    },
  });
}
