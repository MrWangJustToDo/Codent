/**
 * Single source of truth for agent status transitions.
 *
 * Stream lifecycle, compaction, approvals, client-tool pauses, and post-run
 * reconciliation all flow through this controller. {@link createStatusMiddleware}
 * is the only runtime hook surface; app code calls the reconcile helpers on
 * {@link ManagedAgent}.
 */

import { deriveAgentState, projectAgentStatus, transition } from "../../runtime-types/agent-state.js";
import {
  isActiveStatus,
  isBusyStatus,
  isParkedStatus,
  isStickyStatus,
  isTerminalStatus,
} from "../../runtime-types/agent-status.js";
import {
  countPendingToolApprovals,
  firstPendingInteraction,
  needsAgentResponseAfterTools,
  needsToolPhaseContinue,
} from "../stream/tool-phase-utils.js";
import { clientToolClassifier, type ClientToolClassifier } from "../tools/catalog/tool-names.js";

import { whenClearForReconcilePolicy, type AgentRunOutcome, type StatusReconcilePolicy } from "./agent-run-outcome.js";

import type { EmitAgentTelemetryFn } from "../../runtime-types/agent-events.js";
import type { AgentState, AgentStateEventType, AgentTransitionEvent } from "../../runtime-types/agent-state.js";
import type { AgentStatus } from "../../runtime-types/agent-status.js";
import type { WhenClearStatus } from "../../runtime-types/session-payloads.js";
import type { StreamChunk, ToolPhaseCompleteInfo, UIMessage } from "@tanstack/ai";

export type { AgentRunOutcome, AgentRunOutcomeKind, AgentRunPath, StatusReconcilePolicy } from "./agent-run-outcome.js";

// ============================================================================
// Types
// ============================================================================

export interface AgentStatusControllerDeps {
  getStatus: () => AgentStatus;
  /** Axes behind `getStatus`; lets a wait transition preserve a failed/aborted outcome. */
  getAgentState?: () => AgentState;
  /** The one writer. Present in production; legacy fixtures may provide only `setStatus`. */
  transition?: (event: AgentTransitionEvent) => AgentStatus;
  setStatus?: (status: AgentStatus, event?: AgentStateEventType) => void;
  getError: () => string;
  setError: (error: string) => void;
  setPendingApprovalCount: (count: number) => void;
  /**
   * Whether the HOST answers this tool (a client tool), by identity rather than by name.
   *
   * Optional: a double with no tool service falls back to the static client-tool table. Passing it
   * matters because a SERVER tool that shadows `ask_user` must not be named as the wait the status
   * is parked on.
   */
  isClientTool?: (toolName: string) => boolean;
  /**
   * The live transcript.
   *
   * The pending-approval count is a DERIVED value (`countPendingToolApprovals`), and a writer that
   * computes it from anything else (a batch list, or a hardcoded 0) can disagree with the retained
   * `interactions` projection built from the same messages. Callers pass a reader so every
   * recompute uses the one scan.
   */
  getMessages?: () => UIMessage[];

  /** Record the run's model finish reason (null when a new run starts). */
  setFinishReason?: (reason: string | null) => void;
  /**
   * Whether the pending approvals will be answered without a human (auto mode / plan execution).
   *
   * The request event carries the answer: with it the log policy can drop the request/resolve pair
   * for approvals nobody was asked about, while the `agent:tool-*` rows still record the call.
   */
  shouldAutoApprove?: () => boolean;
  emitEvent?: EmitAgentTelemetryFn;
  /**
   * Coalesce L1 publication across a multi-step verdict change (the detached abort path clears the
   * error text, resets the axes, THEN aborts). Without it each step published its own frame and the
   * parent/ACP read `error -> idle -> aborted` for one state change.
   */
  beginStateBatch?: () => void;
  endStateBatch?: () => void;
}

export interface ReconcileFromUIMessagesOptions {
  whenClear?: WhenClearStatus;
}

// ============================================================================
// Stream chunk → status
// ============================================================================

function applyChunkStatus(
  getStatus: () => AgentStatus,
  getState: (() => AgentState) | undefined,
  dispatch: (event: AgentTransitionEvent) => AgentStatus,
  chunk: StreamChunk
): void {
  const type = chunk.type;
  const current = getStatus();

  // Keep interactive pauses and user cancel sticky — leftover chunks must not resurrect "running".
  // `completed` too: the projection checks `run: "streaming"` BEFORE `outcome: "completed"`, so one
  // trailing chunk after `settle` flipped a finished turn back to thinking/running with no pump
  // left to settle it (Esc then did nothing). `error` is sticky for the same reason as `aborted`:
  // projection order protects the LABEL, but a trailing chunk still rewrote the AXES
  // (`run: streaming`, `lifecycle: busy`), so a later `compaction-start` recorded a
  // `resumeRun: "streaming"` for a stream that had already ended.
  // A compaction lease owns the run phase: a late chunk must not promote `run` to streaming/tooling,
  // or the lease's restore guard (`status === "compacting"`) stops matching and the phase is
  // abandoned by `finish()` without ever being restored.
  // The set itself lives in `agent-status.ts` (`STICKY_STATUSES`), derived from the axes: a local
  // list had to be kept in step with parked waits, verdicts and the lease by hand.
  if (isStickyStatus(current)) {
    return;
  }

  // Each branch names the status its chunk implies and moves only when the agent
  // is not already there. A run streams hundreds of reasoning/text chunks in a
  // row, so re-setting the status it already has is not a transition: `setStatus`
  // logs only real transitions but still re-emits the state/mode/interaction
  // projections on every call, and recomputes the interaction snapshot (two full
  // passes over the message list) with them.
  if (type === "TOOL_CALL_START") {
    // Enter the tooling phase even when the projection already reads `running` (prepare does):
    // otherwise the axes stay at `preparing` for a turn that starts with a tool call. Guard on
    // the axes, not the projection, so repeated tool chunks do not re-emit state.
    const axes = getState?.();
    if (axes ? axes.run !== "tooling" : current !== "running") {
      dispatch({ type: "stream-chunk", stream: "tooling" });
    }
    return;
  }

  if (type === "REASONING_MESSAGE_CONTENT" || type === "REASONING_MESSAGE_START") {
    if (current !== "thinking") dispatch({ type: "stream-chunk", stream: "thinking" });
    return;
  }

  if (type === "TEXT_MESSAGE_CONTENT") {
    if (current === "running" || current === "thinking") {
      dispatch({ type: "stream-chunk", stream: "responding" });
    }
  }
}

// ============================================================================
// AgentStatusController
// ============================================================================

export class AgentStatusController {
  private readonly deps: AgentStatusControllerDeps;

  constructor(deps: AgentStatusControllerDeps) {
    this.deps = deps;
    this.clientToolClassifier = clientToolClassifier(deps);
  }

  /** The client-tool classifier, bound once: the host's identity answer, else the static table. */
  private readonly clientToolClassifier: ClientToolClassifier;

  /**
   * Run `fn` as ONE published state frame, when the host supports batching.
   *
   * The two halves are independently optional on the port, and a host that implemented only
   * `beginStateBatch` would leave the depth raised forever — after which every `agent:state` frame
   * is silently dropped. A half-implemented pair is therefore treated as "no batching", which
   * publishes two frames instead of none.
   */
  private withStateBatch(fn: () => void): void {
    const begin = this.deps.beginStateBatch;
    const end = this.deps.endStateBatch;
    if (!begin || !end) {
      fn();
      return;
    }
    begin();
    try {
      fn();
    } finally {
      end();
    }
  }

  /**
   * Apply one state event. Production passes the agent's single transition writer; a legacy
   * fixture without one gets the same projection applied through `setStatus`.
   */
  private dispatch(event: AgentTransitionEvent): AgentStatus {
    if (this.deps.transition) return this.deps.transition(event);
    if (!this.deps.setStatus) return this.deps.getStatus();
    const next = transition(deriveAgentState(this.deps.getStatus()), event, {
      strict: false,
    });
    const status = projectAgentStatus(next);
    this.deps.setStatus(status, event.type);
    return status;
  }

  /** Bridge the gap before TanStack `onStart` during {@link AgentChatController} pump. */
  prepareRunPhase(messages: UIMessage[]): void {
    // Parked on the user: whichever interaction was asked FIRST is still unanswered, so starting a
    // pump would only re-ask it. (The old count-only gate missed an unanswered `ask_user` that was
    // not first, and the `awaiting_user` special case only covered one spelling of the same state.)
    if (firstPendingInteraction(messages, this.clientToolClassifier)) return;

    const status = this.deps.getStatus();
    // Anything that is not actively working may start a pump: a settled verdict, a parked wait and
    // `idle` all need the same prepare. Derived (`!isBusyStatus`) so a new busy phase — or a new
    // parked kind — is classified once, in `agent-status.ts`, instead of in a literal list here.
    //
    // A parked wait is cleared EXPLICITLY first — but only the COUNT, never through
    // `clearUnbackedWait`: that helper settles/resets a finished turn, which publishes an extra
    // `completed`/`idle` frame immediately before `prepare`. A pump starting from a stale wait put
    // exactly the transient terminal frame back that this controller's batching removed (ACP read
    // `end_turn` and then a live run). `prepare` already sets `wait: "none"` on its own; the badge
    // is the only thing left to move.
    //
    // Batched, because `setPendingApprovalCount` publishes its own frame: without it a host read
    // `{waiting, 0}` and then `running` for one pump start.
    this.withStateBatch(() => {
      if (isParkedStatus(status)) this.deps.setPendingApprovalCount(0);
      if (!isBusyStatus(this.deps.getStatus())) {
        this.dispatch({ type: "prepare" });
      }
    });
  }

  onRunStart(): void {
    // Gate on the AXIS, not the projection. A compaction that recorded `outcome: error` still owns
    // `run: "compacting"` while projecting `error`, so the old projection read fell through, cleared
    // the fault text, and then had `prepare` refused — `outcome: error` with no message, the same
    // two-conclusions shape `restoreStatusFor` guards by reading the run axis.
    const axis = this.deps.getAgentState?.();
    // Fall back to the projection when the port returns no axes (a legacy/partial fixture).
    const compacting = axis?.run !== undefined ? axis.run === "compacting" : this.deps.getStatus() === "compacting";
    if (compacting) return;
    // Clear only once this stream is confirmed to own a run: a start arriving while compaction owns
    // the phase must not erase the previous turn's finish reason.
    this.deps.setFinishReason?.(null);
    // Clear BEFORE the aborted early-return: that status still begins a new run, and leaving the
    // previous run's message here made the next `running` carry a stale failure (the text has one
    // owner, the run coordinator, and only a new run may clear it).
    this.deps.setError("");
    const status = this.deps.getStatus();
    // `aborted` keeps its verdict: a stream that starts after a cancel must not resurrect `running`.
    // The chat pump prepares the phase explicitly (`prepareRunPhase`), so a real new turn is visible.
    if (status === "aborted") return;
    if (!isParkedStatus(status)) {
      this.dispatch({ type: "prepare" });
    }
  }

  onStreamChunk(chunk: StreamChunk): StreamChunk {
    applyChunkStatus(this.deps.getStatus, this.deps.getAgentState, (event) => this.dispatch(event), chunk);
    return chunk;
  }

  onRunFinish(finishReason?: string | null): void {
    const current = this.deps.getStatus();
    // A parked/terminal turn, a compaction that owns the run phase, or an already-settled completion
    // is not a stream finish. `completed` is not `isTerminalStatus` (that means fault verdicts), so
    // omitting it made a late finish settle an already-completed turn again.
    if (isTerminalStatus(current) || isParkedStatus(current) || current === "completed" || current === "compacting") {
      return;
    }
    // A tool_calls finish is a tool phase, not the turn: the pump continues. Settling here made
    // every phase publish `completed` and reset the stream duration between phases.
    if (finishReason === "tool_calls") {
      this.deps.setFinishReason?.(finishReason);
      return;
    }
    // `length` is a provisional finish: the recovery layer escalates max_tokens or arms a
    // continuation and restarts the stream. Settling here published a `completed` frame (and
    // consumed the stream duration, so the footer's "Completed in" only covered the truncated
    // prefix) that the next attempt immediately overwrote with `running`. The pump's own
    // finalize settles the turn when the continuation budget is exhausted.
    if (finishReason === "length") {
      this.deps.setFinishReason?.(finishReason);
      return;
    }
    // Record it BEFORE the status flip: the status change is what emits the state payload that
    // carries it, and a host reading the final state must see the reason. Deliberately AFTER the
    // terminal/parked guards above: a late duplicate finish must not overwrite the reason recorded
    // for a turn that already completed.
    this.deps.setFinishReason?.(finishReason ?? null);
    this.dispatch({ type: "settle", result: this.deps.getError() ? "error" : "completed" });
  }

  onRunAbort(): void {
    this.dispatch({ type: "interrupt" });
  }

  onRunError(message: string, stack?: string): void {
    this.failWithStreamError(message, stack);
  }

  /** Terminal failure + its one `agent:stream-error` event (both stream and external faults). */
  private failWithStreamError(message: string, stack?: string): void {
    // Batched: `setError` publishes a frame on its own (the signature includes the text), so the
    // parent/ACP/SSE consumers read `running|thinking` beside the new fault before the terminal
    // frame arrives — the same flicker the detached-abort branch below avoids by batching.
    this.withStateBatch(() => {
      this.deps.setError(message);
      this.dispatch({ type: "fail", error: message });
    });
    this.deps.emitEvent?.("agent:stream-error", {
      error: message,
      ...(stack ? { stack } : {}),
    });
  }

  /**
   * Clear error status while waiting to retry a recoverable stream failure.
   * Keeps the panel on `running` during backoff instead of lingering on `error`.
   */
  onRecoveryRetry(): void {
    this.deps.setError("");
    if (this.deps.getStatus() === "error") {
      this.dispatch({ type: "prepare" });
    }
  }

  /**
   * A failure that reached the run from OUTSIDE the stream — a transport/SDK abort-shaped error
   * whose signal is NOT this run's, an external fault.
   *
   * Always terminal: this is not the user's abort (`onRunAbort` owns that), so the turn failed. It
   * used to take an `isAbort` flag that recorded the message WITHOUT the status, which made the
   * pump derive `finished` (its only failure signal is `status === "error"`), run post-run memory
   * extraction, emit `agent:stop{finished}` / `turn:summary{finished}`, and then have
   * `reconcileAfterRun` flip the status to `error` from the leftover text — two conclusions for
   * one run.
   */
  onExternalError(message: string, stack?: string): void {
    // Same failure shape/event as `onRunError`; the external abort-shaped fault arrives with an
    // Error, so its stack travels when present.
    this.failWithStreamError(message, stack);
  }

  onUserCancel(): void {
    // `isActiveStatus`, not a hand-written subset: `waiting` / `awaiting_user` are active waits
    // (a run parked on an approval or `ask_user`), and an abort that reached here used to leave
    // them un-marked while the other abort writer (`abortManagedAgentRun`) did mark them.
    if (isActiveStatus(this.deps.getStatus())) {
      this.dispatch({ type: "interrupt" });
    }
  }

  /**
   * Record the engine's approval batch in the status projection.
   *
   * @returns whether the batch is a question a user can actually answer. `false` means the pause
   * was REFUSED (a settled verdict, a compaction lease, a retry unwinding), so the caller must not
   * publish `agent:tool-approval-request` nor persist a `pending` row: the timeline and the approval
   * table would then claim a gate the status never entered.
   */
  syncApprovals(needsApproval: ToolPhaseCompleteInfo["needsApproval"]): boolean {
    const count = needsApproval.length;

    if (count === 0) {
      // One batch: the badge and the resume describe the same change.
      this.withStateBatch(() => {
        this.deps.setPendingApprovalCount(0);
        if (this.deps.getStatus() === "waiting") {
          this.dispatch({ type: "resume" });
        }
      });
      return true;
    }

    // Conversation order decides which wait the status names. The batch is authoritative for "an
    // approval was just requested", but a question asked EARLIER keeps its status until answered —
    // otherwise the status flips every time either side re-asserts itself.
    const messages = this.deps.getMessages?.();
    const first = messages ? firstPendingInteraction(messages, this.clientToolClassifier) : undefined;
    // A question owning the status does not invalidate the approval: both are real, and this batch
    // is the approval's only record.
    const questionOwnsStatus = first !== undefined && first.kind !== "approval";
    let landed = questionOwnsStatus;
    // The pause and the badge describe ONE change; publishing them separately showed
    // `{waiting, 0}` and then `{waiting, 1}` while a single approval arrived.
    this.withStateBatch(() => {
      if (!questionOwnsStatus) {
        if (this.deps.getStatus() !== "waiting") {
          this.dispatch({ type: "pause", wait: "approval" });
        }
        landed = this.deps.getStatus() === "waiting";
      }
      if (landed) this.deps.setPendingApprovalCount(count);
    });
    if (!landed) {
      // Recount from the transcript: the status is not parked, so the batch's count (which came
      // from the engine, not the parts) is the only thing claiming a question exists. Written once,
      // with its FINAL value — setting the batch count first left a frame that the recount undid.
      this.deps.setPendingApprovalCount(messages ? countPendingToolApprovals(messages) : count);
      return false;
    }

    const auto = this.deps.shouldAutoApprove?.() ?? false;
    for (const approval of needsApproval) {
      this.deps.emitEvent?.("agent:tool-approval-request", {
        tool_call_id: approval.toolCallId,
        tool_name: approval.toolName,
        approval_id: approval.approvalId,
        tool_input: approval.input,
        ...(auto ? { auto: true } : {}),
      });
    }
    return true;
  }

  onBeforeToolCall(): void {
    if (this.deps.getStatus() !== "waiting") return;
    // Recompute from the transcript instead of zeroing. A parallel batch can hold one answered
    // call and one still-unanswered sibling; zeroing here reported `pendingApprovalCount: 0`
    // beside `interactions.approvals: [1]` (the badge flickered to "no approval" until the next
    // phase), and the run is genuinely still parked on the user for the second call.
    const messages = this.deps.getMessages?.();
    const remaining = messages ? countPendingToolApprovals(messages) : 0;
    this.deps.setPendingApprovalCount(remaining);
    if (remaining === 0) this.dispatch({ type: "resume" });
  }

  setClientToolWaiting(active: boolean): void {
    // Derive from the transcript first: a batch can hold both an approval and a question, and the
    // host answers them in the order they were asked, so the status names whichever is FIRST.
    const messages = this.deps.getMessages?.();
    const first = messages ? firstPendingInteraction(messages, this.clientToolClassifier) : undefined;
    if (first) {
      // Re-asserting the same status every time the host re-dispatches is cheap: `setStatus` emits
      // `agent:status` only on a real transition, and `emitStateChange` dedupes its frame by
      // signature, so this cannot feed an app↔core emit loop.
      this.dispatch({ type: "pause", wait: first.kind === "approval" ? "approval" : "question" });
      return;
    }
    if (active) {
      // The caller asserts a question the transcript does not (yet) show — honour the only signal
      // we have rather than dropping the wait.
      if (this.deps.getStatus() !== "awaiting_user") {
        this.dispatch({ type: "pause", wait: "question" });
      }
      return;
    }
    if (this.deps.getStatus() === "awaiting_user") {
      const axes = this.deps.getAgentState?.();
      if (axes?.outcome === "completed") {
        // The turn had already settled while parked (a late answer): only the wait is cleared.
        this.dispatch({ type: "settle", result: "completed", clearWait: true });
      } else {
        // A LIVE turn parked on the answer — or one that ended in error/aborted, where the answer
        // clears the wait and keeps the verdict. `resume` is the only correct one here: settling the
        // turn `completed` before the pump resumed made the pump continue streaming under a terminal
        // status, and ACP returned `end_turn` for a turn that was still running (the client lost its
        // running indicator while output kept arriving).
        this.dispatch({ type: "resume" });
      }
    }
  }

  resetToIdle(): void {
    this.deps.setError("");
    this.dispatch({ type: "reset" });
  }

  /**
   * Clear a `waiting` / `awaiting_user` that no transcript interaction backs.
   *
   * `setClientToolWaiting(true)` may assert a question before its part is visible (and a host can
   * assert one that never arrives, e.g. a stale UI after a session switch). Nothing else clears
   * that wait: input queues forever, `stop()` finds no pending interaction, and `interrupt` keeps a
   * question by design. Resolving it on the next input / Esc is the escape hatch.
   */
  clearUnbackedWait(kind: "question" | "any" = "any", options?: { livePump?: boolean }): void {
    const status = this.deps.getStatus();
    // `any` means "whichever wait is standing", so it asks the derived predicate; `question` names
    // ONE wait and stays a literal.
    const matches = kind === "question" ? status === "awaiting_user" : isParkedStatus(status);
    if (!matches) return;
    const messages = this.deps.getMessages?.() ?? [];
    const first = firstPendingInteraction(messages, this.clientToolClassifier);
    // A question wait is backed only by an unanswered client-tool part; a pending approval is a
    // different interaction and must not keep a stale `awaiting_user` alive. `any` still accepts
    // whichever interaction exists.
    if (kind === "question" ? first?.kind === "clientTool" : first !== undefined) return;
    this.withStateBatch(() => {
      // Keep the badge consistent with the transcript: when only the wait is stale, a still-pending
      // approval remains counted instead of being zeroed with the cleared wait.
      this.deps.setPendingApprovalCount(messages ? countPendingToolApprovals(messages) : 0);
      const outcome = this.deps.getAgentState?.()?.outcome;
      if (outcome === undefined || outcome === "none") {
        // No verdict exists, so there is no turn to settle: a `settle` here fabricated a `completed`
        // for a wait that never started — one with no `turn:start`, no `agent:stop` and no finalize.
        // A wait with NO run behind it is what `reset` describes.
        //
        // But a LIVE run may have asserted the question before its part reached the transcript
        // (`setClientToolWaiting(true)`); resetting would clear `run`/`stream` underneath a streaming
        // turn. `resume` clears only the wait there.
        //
        // `run !== "idle"` is a last-resort proxy for "a pump is live": a turn parked on a wait also
        // keeps `run` non-idle while no pump exists. Callers that know the pump state (ChatController)
        // pass it explicitly so a parked turn whose wait lost its transcript backing converges to
        // `reset` instead of projecting a pump-less `running`.
        const state = this.deps.getAgentState?.();
        const livePump = options?.livePump ?? (state !== undefined && state.run !== "idle");
        if (livePump) {
          this.dispatch({ type: "resume" });
          return;
        }
        this.dispatch({ type: "reset" });
        return;
      }
      this.dispatch({ type: "settle", result: outcome, clearWait: true });
    });
  }

  reconcileFromUIMessages(messages: UIMessage[], options?: ReconcileFromUIMessagesOptions): void {
    const whenClear = options?.whenClear ?? "idle";
    // The badge counts every pending approval, independent of which wait the status names.
    this.deps.setPendingApprovalCount(countPendingToolApprovals(messages));

    // Conversation order: the status describes the interaction the host is asking FIRST.
    const first = firstPendingInteraction(messages, this.clientToolClassifier);
    if (first?.kind === "approval") {
      this.dispatch({ type: "pause", wait: "approval" });
      return;
    }
    if (first?.kind === "clientTool") {
      this.dispatch({ type: "pause", wait: "question" });
      return;
    }
    if (isParkedStatus(this.deps.getStatus())) {
      if (whenClear === "running") this.dispatch({ type: "resume" });
      else if (whenClear === "completed") this.dispatch({ type: "settle", result: "completed", clearWait: true });
      else this.dispatch({ type: "reset" });
    }
  }

  /** Mid-run / resume reconcile using a named policy instead of raw `whenClear` literals. */
  reconcileWithPolicy(messages: UIMessage[], policy: StatusReconcilePolicy): void {
    this.reconcileFromUIMessages(messages, { whenClear: whenClearForReconcilePolicy(policy) });
  }

  /**
   * Reconcile status after a chat pump finishes.
   *
   * TanStack `chat()` may end the AG-UI stream while `toolPhase === "wait"` —
   * lifecycle `onFinish` never runs and status can remain `running`.
   */
  reconcileAfterRun(messages: UIMessage[]): void {
    this.reconcileFromUIMessages(messages, { whenClear: "completed" });

    const status = this.deps.getStatus();
    if (isParkedStatus(status)) return;
    if (needsToolPhaseContinue(messages, this.clientToolClassifier)) return;
    if (needsAgentResponseAfterTools(messages, this.clientToolClassifier)) return;
    if (isTerminalStatus(status)) return;

    if (isBusyStatus(status)) {
      const result = this.deps.getError() ? "error" : "completed";
      if (status === "compacting") this.dispatch({ type: "stream-end", result });
      else this.dispatch({ type: "settle", result });
    }
  }

  /**
   * A terminal run that still owns an unanswered `ask_user` is parked on the USER, not finished.
   *
   * `ask_user` is a client tool: the server run cannot answer it, and it is deliberately NOT
   * cancelled on error/abort (cancelling it would make the question unanswerable and throw away the
   * user's input). Leaving the status at `error` / `aborted` while that interaction is still pending
   * is a contradiction the input queue reads literally: `sendMessage` is admitted instead of
   * deferred, the next pump breaks immediately on the pending interaction, and `deriveChatOutcome`
   * re-derives the old terminal status from the field it never left — so every later user message was
   * appended to the transcript and never sent, with no visible change. Naming the wait keeps input
   * queued (released when the question is answered) and matches the interaction snapshot.
   */
  syncPendingQuestionWait(messages: UIMessage[]): void {
    if (firstPendingInteraction(messages, this.clientToolClassifier)?.kind !== "clientTool") return;
    if (this.deps.getStatus() === "awaiting_user") return;
    this.dispatch({ type: "pause", wait: "question" });
  }

  /**
   * Single entry for end-of-run status finalization (chat pump and detached/subagent).
   *
   * Prefer this over calling {@link reconcileAfterRun} / legacy detached helpers directly.
   */
  applyRunOutcome(outcome: AgentRunOutcome): void {
    const path = outcome.path ?? "chat";
    const { kind, messages } = outcome;

    this.withStateBatch(() => {
      // Keep approval badge in sync even when we take a terminal shortcut (error/abort).
      this.deps.setPendingApprovalCount(countPendingToolApprovals(messages));

      if (kind === "aborted") {
        // A DETACHED worker's verdict is the caller's: `runSubagent` clears `failed` when an abort
        // lands ("an Esc that lands as the provider errors must read as a STOP"), while `interrupt`
        // deliberately keeps an existing `error` so a CHAT turn cannot relabel a failure. Without
        // this the task row said "cancelled" while the child's axes still said `error`, and the
        // parent projection / ACP subagent_update rendered it as a failure.
        const overridesFault = path === "detached" && this.deps.getAgentState?.()?.outcome === "error";
        if (overridesFault) {
          // The axes are reset below, so the L1 `error` text must go with them: `runSubagent` cleared
          // its local `failed`/`errorMessage` when the abort outranked the fault, and a snapshot that
          // still carried "stream died" beside `aborted` is the same two-conclusions bug one field over.
          //
          // Batched INCLUDING the abort: `setError` + `reset` + `interrupt` would otherwise publish
          // three frames (`error` with empty text, `idle`, `aborted`) and the parent's subagent
          // projection read a flicker. The batch publishes once, at the final verdict.
          this.withStateBatch(() => {
            this.deps.setError("");
            this.dispatch({ type: "reset" });
            this.onRunAbort();
          });
        } else {
          this.onRunAbort();
        }
        // Chat only: a detached worker must not stay in an active wait (see `syncPendingQuestionWait`).
        // A detached subagent terminates on abort: any question wait it asserted must be cleared so
        // the task panel/active list does not keep an `awaiting_user` ghost forever.
        if (path !== "detached") this.syncPendingQuestionWait(messages);
        else this.forceDetachedTerminal();
        return;
      }

      if (kind === "error") {
        // Dedupe on the AXES, not the projected status: a pending `ask_user` keeps projecting
        // `awaiting_user` while `outcome` is already `error`, so the old test re-emitted the same
        // failure (once from the stream hook, once from the pump finalizer).
        const axes = this.deps.getAgentState?.();
        const alreadyError = axes ? axes.outcome === "error" : this.deps.getStatus() === "error";
        if (!alreadyError) {
          if (outcome.errorMessage) {
            this.onRunError(outcome.errorMessage);
          } else {
            this.dispatch({ type: "fail", error: outcome.errorMessage ?? "Run failed" });
          }
        } else if (outcome.errorMessage && !this.deps.getError()) {
          this.deps.setError(outcome.errorMessage);
        }
        // Chat only: `finalizeDetached` right after this must end on a terminal status, and a
        // detached worker has no UI that could answer a `clientTool` anyway.
        if (path !== "detached") this.syncPendingQuestionWait(messages);
        else this.forceDetachedTerminal();
        return;
      }

      if (kind === "waiting") {
        // Pending approval / ask_user: reconcile sets waiting|awaiting_user from messages.
        //
        // The unbacked case (the answer landed between the finalize snapshot and here) must SETTLE,
        // not resume: `during-run` restored `running` with no pump behind it, which left the UI
        // spinning, gave `Esc` nothing to abort (no pump, no wait, no pre-fork) and kept the session
        // out of the wake allowlist. This is a finished turn; `completed` is its correct clear.
        this.reconcileWithPolicy(messages, "after-chat-run");
        if (path === "detached") {
          this.forceDetachedTerminal();
        }
        return;
      }

      // finished
      this.reconcileAfterRun(messages);
      if (path === "detached") {
        this.forceDetachedTerminal();
      }
    });
  }

  private forceDetachedTerminal(): void {
    const status = this.deps.getStatus();
    if (isParkedStatus(status)) {
      // Subagent run is over — do not linger as "active" for the task panel. A fault verdict is
      // preserved by `coerceSettledOutcome`; only the stale wait is cleared.
      const state = this.deps.getAgentState?.();
      const fault = state !== undefined && state.outcome !== "none" ? state.outcome : undefined;
      const result =
        fault === "error" || this.deps.getError() ? "error" : fault === "aborted" ? "aborted" : "completed";
      this.dispatch({ type: "settle", result, clearWait: true });
      return;
    }
    if (isTerminalStatus(status) || status === "completed" || status === "idle") return;

    if (isBusyStatus(status)) {
      const result = this.deps.getError() ? "error" : "completed";
      if (status === "compacting") this.dispatch({ type: "stream-end", result });
      else this.dispatch({ type: "settle", result, clearWait: true });
    }
  }
}

export function createAgentStatusController(deps: AgentStatusControllerDeps): AgentStatusController {
  return new AgentStatusController(deps);
}
