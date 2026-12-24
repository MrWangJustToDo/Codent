/**
 * Prepare / finalize / abort run lifecycle for {@link ManagedAgent}.
 */

import { type UIMessage as TanStackUIMessage, type ModelMessage } from "@tanstack/ai";

import { isFaultOutcome } from "../../runtime-types/agent-state.js";
import { isActiveStatus } from "../../runtime-types/agent-status.js";
import { generateId } from "../../utils/generate-id.js";
import { isToolContinuationPrepare } from "../stream/tool-phase-utils.js";
import { lastGenuineUserText } from "../turn-context/turn-context-message.js";

import type { RunFinalizeReason } from "../../runtime-types/agent-status.js";
import type { RunLifecycleHost } from "../../runtime-types/run-host.js";

/**
 * Narrow interface capturing only the methods/fields lifecycle helpers need.
 * ManagedAgent structurally satisfies this via its public API surface.
 * This prevents lifecycle helpers from depending on the full ManagedAgent class.
 */
export async function prepareManagedAgentForRun(
  host: RunLifecycleHost,
  options: {
    prompt?: string;
    messages?: Array<TanStackUIMessage | ModelMessage>;
    abortSignal?: AbortSignal;
  }
): Promise<void> {
  const inputMessages = options.messages || [];

  host.run.setupAbortController(options.abortSignal, {
    onAborted: () => {
      // Only an IN-FLIGHT run can be turned into an abort.
      //
      // The predicate is `isActiveStatus`, deliberately NOT `isTerminalStatus`. Those two
      // tables answer different questions, and this one asked the wrong table once:
      //
      // - `TERMINAL_STATUSES` means "the last run failed or was aborted" (`error` / `aborted`).
      //   It therefore EXCLUDES `completed` (a settled result is not a fault) and does NOT contain
      //   the paused waits: `waiting` / `awaiting_user` are ACTIVE. Using it here left `completed`
      //   unguarded — exactly the case this exists for.
      // - `ACTIVE_STATUSES` means "a run is in flight or the session is parked on a human", which
      //   is precisely "aborting this has something to change".
      //
      // This listener fires SYNCHRONOUSLY inside `RunCoordinator.abort()`, so it runs BEFORE
      // the status check at the end of `abortManagedAgentRun` — a guard placed after that
      // call sees the value this line already rewrote, which is how the original
      // `status !== "completed"` check became dead code.
      //
      // Aborting the CONTROLLER is still correct for a finished agent (late listeners read
      // `signal.aborted`); rewriting its STATUS is not. A run that already has an outcome
      // (completed / aborted / error) or never started (idle) keeps the status it has.
      if (isActiveStatus(host.getStatus())) {
        if (host.transitionStatus) host.transitionStatus({ type: "interrupt" });
        else host.setStatus("aborted", "interrupt");
      }
    },
  });
  // A previous phase's truncation escalation is not this phase's budget.
  host.run.resetMaxOutputTokensOverride();

  // Always consume the flags (avoid `||` short-circuit leaving a stale mark behind).
  const forcedNewTurn = host.consumePrepareAsNewTurn() === true;
  const flaggedContinuation = host.consumePrepareAsContinuation() === true;
  const promptContinuation = host.consumePrepareAsPromptContinuation?.() === true;
  // This pump drained the queue in its first phase and already wrote one `prompt:submit` per
  // released message; the message-derived row below would be the same fact a second time.
  const promptRowsAlreadyEmitted = host.consumePreparePromptRowsEmitted?.() === true;
  // A wake turn runs with the previous assistant message last, so the message-derived rule would
  // classify it as a tool continuation. It is a NEW turn (own `runId`, own turn boundaries), just
  // one without a prompt — see `markNextPrepareAsNewTurn`.
  const isToolContinuation =
    !forcedNewTurn && (isToolContinuationPrepare(host.getStatus(), options.messages) || flaggedContinuation);
  // Remember it for the finalizer: a turn with no prompt skips memory extraction (nothing the user
  // said to remember, and the notification + reply are not worth a side query).
  if (forcedNewTurn) {
    host.run.setPromptlessTurn(true);
    // This turn has no user message, so the transcript still ends on the previous assistant message.
    // Mark the boundary for hosts that group a stream by user message (ACP's `messageId`) — without
    // it the wake's output is appended to the answer the client already has.
    host.getUI?.()?.markTurnStart();
  }
  if (!isToolContinuation || host.getStreamStartedAt() === 0) {
    host.setStreamStartedAt(Date.now());
  }

  // Run scope: one short id per user turn (tool continuations keep the same id).
  //
  // A continuation usually has a run to continue; after a `/resume` it does not, because the
  // switch cleared `currentRunId`. Minting then is what keeps the resumed tail (an answered
  // approval, a half-run tool phase) attributable: without it every `llm:*` row, the persisted
  // `runId`, the `turn:summary` and any task spawned in that phase carried NO run at all, so the
  // log could not slice the turn it belonged to.
  if (!isToolContinuation || host.run.getCurrentRunId() === null) {
    // The reactive-compaction retry budget is RUN-scoped, not phase-scoped. Resetting it in the
    // per-phase prep let a turn split by approvals/tools re-summarize once per phase; the counter's
    // own contract ("max 1 per run") was therefore unenforceable. `resetTurnLifecycle` runs per
    // pump, which is why this lives at the run boundary instead.
    host.getCompaction().resetReactiveCompactRetries();
    // A CHILD's run id belongs to whoever spawned it: `run-subagent` mints one and stamps
    // `subagent:created` / `subagent:started` with it before this call. Minting again here
    // re-scoped every later LLM/tool row of the same child run to a second id, so those two rows
    // could never be sliced with the run they explain.
    if (!host.parentId) {
      const runId = generateId("run");
      host.setCurrentRunId(runId);
      // Emitted AFTER the id exists: a wake turn has no `prompt:submit`, so this row is the only
      // explanation of why the agent is working, and it has to slice with the run it explains.
      if (forcedNewTurn) {
        // Debug-level on purpose — it explains a run without being part of the readable story.
        //
        // `unknown` when no cause was marked: this is the ONLY row that explains an unprompted turn,
        // and defaulting to `job` invented a reason (a task wake read as a command completing).
        host.emitEvent("run:wake", { cause: host.takePendingWakeCause() ?? "unknown" });
      }
    }
  }

  if (!forcedNewTurn && !host.parentId) {
    // A cause left by a wake that never became a promptless turn (merged user input, refused
    // admission) must not label this or a later turn's `run:wake`.
    host.takePendingWakeCause();
    // The user's ask, when this run has one: a run started from `messages` (resume, queued send,
    // wake) carries no `prompt` string, and both consumers below used to receive the literal
    // placeholder "(structured)" — every prompt row claimed a 12-byte prompt and an extension's
    // `before_agent_start` hook got the placeholder instead of what the user said.
    const userMsg =
      (typeof options.prompt === "string" ? options.prompt : undefined) ??
      lastGenuineUserText(host.getUI?.()?.getMessages() ?? []);

    // Extension hooks once per user turn — consumed by the turn-context middleware
    // at onConfig (injection happens after compaction, against the real wire payload).
    // A wake turn is skipped: there is no user prompt, so `before_agent_start` / memory selection
    // would be handed nothing to select against. A drained follow-up is a continuation in
    // pump/turn-budget terms but still a NEW user prompt, so it refreshes these hooks.
    const shouldCollectHooks = !isToolContinuation || promptContinuation;
    if (shouldCollectHooks && userMsg) {
      const hookEpoch = host.captureEpoch?.();
      const hookController = host.run.currentAbortController;
      await host.collectExtensionPromptHooks(userMsg);
      // `collectExtensionPromptHooks` awaits extension callbacks. A session switch or abort can
      // land inside that window: the run is gone (or the transcript now belongs to another session),
      // so it must not emit a prompt row stamped with the NEW session id.
      if (hookEpoch && !hookEpoch.isRunCurrent()) return;
      if (hookController?.signal.aborted) return;
    }

    if (!isToolContinuation && userMsg && !promptRowsAlreadyEmitted) {
      host.emitEvent("prompt:submit", {
        prompt: userMsg,
        contextMessageCount: (host.getUI?.()?.getMessages() ?? inputMessages).length,
        source: "user",
      });
    }
  }
}

export function finalizeManagedAgentRun(
  host: RunLifecycleHost,
  reason: RunFinalizeReason,
  options: { detached?: boolean } = {}
): boolean {
  // Idempotent per turn — pump `stop()` and outcome paths may both attempt finalize.
  if (!host.beginTurnFinalize()) return false;

  host.clearPrepareAsContinuation();
  // A mark that never reached its `prepareForRun` (a pre-prepare throw) must not suppress the next
  // turn's prompt row.
  host.clearPreparePromptRowsEmitted?.();
  host.recordStreamDuration();
  host.persistSession();
  host.clearTurnContext();
  // Always consume: a wake turn that was aborted must not leave the mark for the NEXT turn.
  const promptless = host.run.consumePromptlessTurn();
  if (reason === "finished" && !promptless) {
    const sideEpoch = host.captureEpoch?.();
    const sideSessionId = host.getSessionData?.()?.id;
    // Pin the producing run: extraction settles after the turn, so the live-run fallback would
    // book its spend to a turn that started meanwhile.
    const sideRunId = host.run.getCurrentRunId?.() ?? undefined;
    host.memory.runExtraction({
      getMessagesForLLM: () => host.getMessagesForLLM(),
      emitEvent: (type, payload) =>
        host.emitEvent(type, payload as never, {
          ...(sideSessionId ? { sessionId: sideSessionId } : {}),
          runId: sideRunId ?? null,
        }),
      onSideQuery: (event) => {
        if (sideEpoch && !sideEpoch.isCurrent()) return;
        const { type, ...payload } = event;
        host.emitEvent(type, payload as never, {
          ...(sideSessionId ? { sessionId: sideSessionId } : {}),
          runId: sideRunId ?? null,
        });
      },
      // Extraction and consolidation are real LLM spend; the tracker is what makes it
      // show up in the session's lifetime totals.
      usage: host.usage,
      // Captured before the query; a `/new` or `/resume` that lands while it is in flight makes it
      // stale, so the result is not booked to the session that did not spend it.
      epoch: host.captureEpoch?.(),
      // The turn's persist already ran (above); extraction books its own spend afterwards, so the
      // session needs one more state-only write once the queries settle.
      persist: () => host.persistSession({ runId: sideRunId ?? null }),
      resolveTextAdapter: host.resolveTextAdapter,
      // Best-effort pass-through of the run's controller. Note the limit: this
      // runs from `finalize`, which only happens once the turn has settled (and
      // only for `reason === "finished"`, so an aborted turn never gets here),
      // and the coordinator's controller is replaced per run rather than aborted
      // on completion. The signal is therefore live but nothing aborts it while
      // extraction is in flight — cancellation of a later turn does not reach
      // this call. Kept so the port's abort plumbing stays uniform with prefetch,
      // where the same signal is genuinely live mid-turn.
      abortSignal: host.run.currentAbortController?.signal,
    });
  }
  const cause = host.run.getAbortReason?.();
  // One emission, and it IS the hook surface: a configured `agent:stop` / `subagent:stop` hook is an
  // extension OBSERVER of this event, not a second dispatch from here. The envelope already carries
  // `agentId` / `parentId`, so a root's hook can tell its own stop from a child's (child scopes
  // up-flow) — which is exactly what separates the two config points.
  host.emitEvent("agent:stop", {
    outcome: reason,
    ...(cause ? { cause } : {}),
  });
  // Clear the run scope in a LATER task, not now.
  //
  // Teardown outlives the run it tears down: a cancelled tool's `onAfterToolCall` —
  // and, in the pump path, the `turn:summary` that reports the run — is delivered
  // after `agent:stop`, so clearing synchronously here stamped those entries with no
  // run at all (observed: the cancelled `run_command`'s `tool-end` was the only line
  // in the session log without a run id). Deferring keeps a late entry inside the run
  // that produced it while still clearing before the next run, which stamps a fresh id
  // with `setCurrentRunId` in `prepareManagedAgentForRun` anyway.
  //
  // A microtask is enough for the pump path (`emitEvent` dispatches synchronously, so
  // `turn:summary` lands before this checkpoint); the `setCurrentRunId` in prepare is
  // the backstop for anything slower, since it overwrites unconditionally.
  queueMicrotask(() => {
    host.setCurrentRunId(null);
  });
  // An `ask_user` is a question addressed to the USER: a terminal turn does not answer it, and
  // the session must keep naming that wait (WaitKind.question) or input is admitted against a
  // "failed" status and the next pump breaks on the question without calling the model.
  //
  // Detached (subagent) runs are exempt: `applyRunOutcome` already forced a terminal status, and
  // re-asserting a question wait here put a finished child back into `awaiting_user` (a "ghost"
  // active task row). A subagent has no user to answer it anyway.
  const messages = host.getUI?.()?.getMessages();
  if (messages && options.detached !== true) host.syncPendingWait?.(messages);
  return true;
}

export function abortManagedAgentRun(
  host: RunLifecycleHost,
  reason?: string,
  options: { hadLiveRun?: boolean; skipSignalAbort?: boolean } = {}
): void {
  // "(no reason)" when the caller stated none. `RunCoordinator.abort` now forwards the
  // reason to the controller, so it reaches child subagent signals, which read it to say
  // *why* they stopped. A caller that rushes to default `"user-cancelled"` here would
  // relabel the run-lifecycle reset (a restart) as an operator cancel — the misattribution
  // this wiring removes; the actual Esc path passes `"user-cancelled"` explicitly.
  const effectiveReason = reason ?? "(no reason)";
  // An abort is only a fact when a run (or a turn parked on the user) exists. Destroying an idle
  // agent used to write `agent:abort` anyway: every normal shutdown produced a `warn` row
  // ("Agent aborted (Agent destroyed)") that read as a fault, and it dwarfed real cancels
  // (measured: 459 rows across 390 logs vs 58 `user-cancelled`). The signal is still aborted below
  // — that is what cancels in-flight work such as memory extraction.
  //
  // A run that already reached a verdict (`error` / `aborted`) is over even when a pending
  // `ask_user` keeps projecting `awaiting_user`; reading only the projection filed an abort row
  // for a turn that had failed before the user pressed Esc.
  const axes = host.getAgentState?.();
  const alreadySettled = axes ? isFaultOutcome(axes.outcome) : false;
  // `hadLiveRun` is supplied by a teardown that had to project `idle` BEFORE aborting (a destroyed
  // agent must stay destroyed for the unwinding pump). Reading the status then is too late, and the
  // teardown cancel of a genuinely running turn produced no `agent:abort` row at all.
  //
  // `alreadySettled` still wins: a run that FAILED and is only kept `awaiting_user` by a pending
  // `ask_user` has no running work left, so a teardown must not label it "aborted" (the noise the
  // status read alone was added to suppress — 459 rows vs 58 real cancels).
  // An EXPLICIT `hadLiveRun` is authoritative: the caller snapshotted it before an abort path
  // (the compaction lease) wrote the verdict, so `alreadySettled` here describes the abort itself
  // rather than the turn that was running before it.
  const hadRun = options.hadLiveRun ?? (!alreadySettled && isActiveStatus(host.getStatus()));
  if (hadRun) host.emitEvent("agent:abort", { cause: effectiveReason });
  // A queued-only pump has no controller of its own: the coordinator still holds the previous
  // completed turn's controller, whose signal write-in-flight extraction is using. Skip the signal
  // abort there so cancelling the queued turn does not cancel unrelated post-run work, but still
  // record the reason so agent:stop carries this turn's cause.
  if (!options.skipSignalAbort) host.run.abort(effectiveReason);
  else host.run.recordAbortReason(effectiveReason);
  // The status flip normally already happened in the abort listener above (it fires
  // synchronously inside `run.abort()`). This remainder covers the no-controller path: an
  // agent that never prepared a run has no listener to fire, so an explicit abort still
  // records the status. Same predicate as the listener, for the same reason — and both must
  // match, or one of them undoes the other (an `error` agent was being relabelled `aborted`
  // here once the listener stopped pre-empting it).
  if (isActiveStatus(host.getStatus())) {
    if (host.transitionStatus) host.transitionStatus({ type: "interrupt" });
    else host.setStatus("aborted", "interrupt");
  }
}
