/* eslint-disable max-lines -- Chat run orchestration. One loop owns admission, the mid-run queue
   (steer / follow-up / force-submit), the switch refusal contract, approval answering and
   stream-outcome finalization; those are separate protocols but their ORDER is the invariant, so
   moving one out would separate a decision from the loop that enforces it. The refusal gate and
   the queue drain helpers are the next extracted unit; the `SendMessageOutcome` contract added here
   is what pushed the file over the ceiling. */
import { TOOL_CANCELLED_MESSAGE } from "../../runtime-types/abort.js";
import { isParkedStatus, isTerminalStatus, isWakeableStatus } from "../../runtime-types/agent-status.js";
import { toError } from "../../utils/errors.js";
import { ApprovalDecisionCoordinator } from "../approval/approval-decision-coordinator.js";
import { assertNotCompactionSummaryInput } from "../compaction";
import { SESSION_END_CANCELLED_MESSAGE, type BackgroundWakeCause } from "../jobs/background-work.js";
import { shouldDeferMidRunQueue } from "../queue/defer-mid-run-queue.js";
import { PendingMessageQueue, type QueueMode } from "../queue/pending-message-queue.js";
import { deriveCancelVerdict } from "../state/agent-run-outcome.js";
import { stripEmptyAssistantShells } from "../stream/empty-assistant-shell.js";
import { extractAssistantText } from "../stream/extract-assistant-text.js";
import {
  TOOL_APPROVAL_ABANDONED_MESSAGE,
  TOOL_RUN_ENDED_MESSAGE,
  describeToolCallBatch,
  settleChatToolCalls,
  hasCancellableIncompleteToolCalls,
  hasInFlightToolCalls,
  hasTruncatedToolCalls,
  hasValidToolArguments,
  toolSchemaRequiresArguments,
} from "../stream/incomplete-tool-calls.js";
import { findLastToolCallPart, isSettledToolCallPart, isToolCallPart } from "../stream/message-parts.js";
import {
  countPendingToolApprovals,
  hasPendingAskUser,
  hasPendingInteraction,
  needsAgentResponseAfterTools,
  needsToolPhaseContinue,
  shouldContinueAgentPump,
} from "../stream/tool-phase-utils.js";
import { peekTaskPreforkCoordinator } from "../subagent/subagent-runs.js";
import { reconcileSettledTaskParts } from "../subagent/task-background.js";
import { clientToolClassifier, type ClientToolClassifier } from "../tools/catalog/tool-names.js";
import { assertNotSyntheticContextInput } from "../turn-context/turn-context-message.js";
import { AgentUIChannel } from "../ui/ui-channel.js";

import { runManagedSpan } from "./run-span.js";
import { countToolCalls } from "./tool-call-count.js";

import type { AgentEventBus } from "../agent-event-bus";
import type { RunToken } from "./run-coordinator.js";
import type { ToolCallRef } from "../../runtime-types/agent-event-payloads.js";
import type { AgentChatHost } from "../../runtime-types/chat-host.js";
import type { Epoch } from "../../runtime-types/epoch.js";
import type { AgentManager } from "../../runtime-types/hosts.js";
import type { QueuedMessageContent, QueuedMessagesSnapshot } from "../../runtime-types/session-payloads.js";
import type { PromptSubmitVerdict } from "../extension/prompt-submit-hook.js";
import type { SessionSaveReason } from "../persistence/session-sync-tracker.js";
import type { ContentPart, UIMessage } from "@tanstack/ai";

/**
 * Model/tool phases for ONE user prompt, across every chained pump.
 *
 * The `keepPumping` hand-off deliberately starts a new pump without finalizing the turn (a long tool
 * loop is not a turn end), and nothing bounded the chain: a degenerate response — a batch whose tool
 * calls never settle, a stream that ends before its tools — handed off forever, each pump with a
 * fresh `maxIterations` allowance, so one prompt could spend an unbounded number of paid calls while
 * `agent:iteration` restarted at 1/max every time.
 *
 * There is no separate per-pump cap: the loop below spends THIS budget, and a chained pump continues
 * against what the prompt has left. The value is the old per-pump ceiling (40) × 4, which is what
 * keeps every legitimate long turn the previous per-pump cap already admitted.
 */
const MAX_TURN_TOOL_PHASES = 160;
/** Reported when {@link MAX_TURN_TOOL_PHASES} is exhausted (a failed turn, not a silent halt). */
const TURN_PHASE_BUDGET_MESSAGE =
  "Stopped this turn after its tool-phase budget was exhausted. Send another message to continue.";

/** Boundary that ran a settle pass (mirrors the `tool:settle` payload). */
type ToolSettleCause = "pump-start" | "pre-send" | "turn-end" | "abort" | "stream-error" | "engine";

/**
 * What happened to a submitted message.
 *
 * `dropped` is a REFUSAL, not a silent success: a session switch (unload → load) is in flight, so
 * the text belongs to neither the transcript being replaced nor the target the user has not seen
 * yet. Hosts must report it back to the user instead of clearing their input on a false `ok`.
 */
export type SendMessageOutcome = "sent" | "queued" | "dropped";

export type { QueuedMessageContent, QueuedMessagesSnapshot } from "../../runtime-types/session-payloads.js";

/** Plain text of a queued message: the string itself, or the text parts of a content array. */
function queuedContentText(content: QueuedMessageContent): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      const record = part as { text?: unknown; content?: unknown };
      if (typeof record.text === "string") return record.text;
      if (typeof record.content === "string") return record.content;
      return "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

/**
 * The reserved-input rules every admission path shares (send / steer / follow-up / force-submit).
 *
 * User text must not be able to impersonate core's own control-plane messages: a compaction marker
 * would be read as a checkpoint, and a `<ctx kind=…>` shell as synthetic context — the latter is
 * hidden from the transcript, skipped by the "real prompt" scans, and counted as an already-admitted
 * section (so a forged `current_date` froze the real injection and a forged `jobs="…"` made a
 * background completion look delivered). Both refuse rather than rewrite what the user typed.
 *
 * Returns the refusal reason instead of throwing. A throw here leaves the four entry points as
 * rejected promises, and the layers above have no receipt for that: the command plane awaits the
 * same promise — a user pasting a reserved marker got a 500 (or an unhandled rejection in the TUI)
 * instead of "reword the message".
 */
function admitUserInput(content: string | ContentPart[]): string | null {
  try {
    assertNotCompactionSummaryInput(content);
    assertNotSyntheticContextInput(content);
    return null;
  } catch (error) {
    return toError(error).message;
  }
}

/**
 * Why a root run is being admitted.
 *
 * One union for the whole controller: a producer declares WHY it starts (or continues) a turn,
 * instead of re-deriving `pendingContinuesTurn` / `pendingStartsNewTurn` at its call site. This is
 * the root-side counterpart of `runSubagent` — the one place a turn begins.
 *
 * `turn` is the pump's own contract:
 * - `prompt`     — a new user prompt. The transcript ends with it, so the "settled transcript"
 *                  admission guard passes on its own.
 * - `promptless` — a wake: a real new turn (run id + turn boundaries) with NO prompt, so the pump
 *                  must skip that guard even though the channel ends on an assistant message.
 * - `continue`   — the NEXT pump of the SAME prompt (an approval / client-tool answer): the turn's
 *                  tool-phase budget and its tool-before hook ledger continue instead of resetting.
 */
type RunTurn = "prompt" | "promptless" | "continue";

/**
 * Origin of an admitted run, so the map below is exhaustive and a new producer has to choose one.
 *
 * | source              | producer                                             |
 * |---------------------|------------------------------------------------------|
 * | `prompt`            | `sendMessage`; `steer` / `followUp` when idle         |
 * | `force-submit`      | `forceSubmit` (interrupts a live run when there is one)|
 * | `approval`          | `ApprovalDecisionCoordinator` (answer, auto/plan, policy) |
 * | `client-tool`       | `addToolResult` (`ask_user` answer)                  |
 * | `compaction-release`| `resumeAfterCompaction` (manual `/compact` finished) |
 * | `session-recovery`  | `releaseRestoredQueue` (input restored by a failed session switch) |
 * | `queue-drain`       | `releaseQueuedInputIfIdle`, and the pump's own drain after a failed run |
 * | `wake`              | `wakeForBackgroundCompletion` (promptless turn)      |
 * | `chain`             | the pump chaining itself (`keepPumping`)             |
 */
type RunSource =
  | "prompt"
  | "force-submit"
  | "approval"
  | "client-tool"
  | "compaction-release"
  | "session-recovery"
  | "queue-drain"
  | "wake"
  /** The pump chaining itself: the stream ended while tools/model still need work. */
  | "chain";

interface RunIntent {
  /**
   * Provenance only (kept so the producer table above stays exhaustive and readable): admission
   * derives its behavior from {@link turn}, not from this label — no runtime branch reads it.
   */
  source: RunSource;
  turn: RunTurn;
}

/** Per-call refusal receipt, so concurrent admissions cannot read each other's hook verdict. */
export interface PromptRefusalReceipt {
  refusal?: string;
}

/**
 * Core-owned main chat session: StreamProcessor + explicit tool-phase continuation.
 * Status transitions are owned by {@link AgentStatusController} via status middleware.
 *
 * Mid-run user input uses two queues (Pi-style):
 * - {@link steer} — delivered after the current assistant/tool batch, before the next LLM call
 * - {@link followUp} — delivered only when the agent would otherwise stop
 */

export class AgentChatController {
  private readonly channel: AgentUIChannel;
  private runChain: Promise<void> = Promise.resolve();
  /** Currency token of the pump in flight — superseded/interrupted tokens go stale. */
  private currentToken: RunToken | null = null;
  /** Why the last direct admission was refused, so the command receipt can name the hook. */
  private promptRefusal: string | undefined;
  /** Nested-safe depth; reset only by the single interrupt owner (see interruptCurrentRun). */
  private pumpDepth = 0;
  /**
   * Baselines for the live pump's `turn:summary`, retained outside `pumpToolPhases`.
   *
   * The Esc path finalizes in `interruptCurrentRun` (the pump's own outcome path is skipped once
   * its token is invalidated), so without this the most common turn ending — a user abort — was
   * the only one with no `turn:summary` at all. Null when no pump is live.
   */
  private pumpBaselines: {
    startedAt: number;
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
    cost: number;
    toolCalls: number;
    phases: number;
  } | null = null;
  /** Signature of the last `tool:phase` decision set, so a text-only follow-up phase adds no row. */
  private lastToolPhaseSignature: string | null = null;
  /**
   * Tool phases spent by the current user prompt, across chained pumps.
   *
   * Reset by a pump that is NOT a continuation (and by a transcript clear). See
   * {@link MAX_TURN_TOOL_PHASES}.
   */
  private turnPhases = 0;
  /**
   * The pump's client-tool classifier: the live tool's identity, not its name.
   *
   * The identity answer is cheap for a non-client name (`ToolFacet.isClientTool` gates on the static
   * set first), so this runs on every tool part without a registry walk. A SERVER tool that shadows
   * `ask_user` is therefore not parked on as a host-answered question; a host double without the
   * optional method keeps the static answer.
   */
  private classifierCache: ClientToolClassifier | undefined;

  private get classifyClientTool(): ClientToolClassifier {
    // Memoized: the pump asks this per tool part. Reading `this.managed` here (not in a field
    // initializer) keeps it independent of parameter-property initialization order.
    return (this.classifierCache ??= clientToolClassifier(this.managed));
  }
  /**
   * Set by the `keepPumping` hand-off so the next pump knows it continues the same prompt.
   *
   * Consumed (and cleared) as the first thing a pump does — before its admission check can return —
   * so a refused chain pump cannot make the next real turn look like a continuation. It marks the
   * next PUMP rather than the next enqueue, so it survives a `runPending()` join: another caller may
   * already have scheduled the pump that will do this work.
   */
  private pendingContinuesTurn = false;
  /**
   * A pump is QUEUED as a promptless wake (no `turn:start` yet).
   *
   * Set when the enqueue actually SCHEDULES the pump (a join onto an already-queued user pump must
   * not inherit it), cleared when that pump starts or the epoch advances. `stop()`/`stopIfActive`
   * use it to cancel a wake without publishing a turn verdict; keying that on the pending wake
   * CAUSE was wrong, because a cause outlives its wake whenever the wake merges queued user input.
   */
  private pendingStartsNewTurn = false;
  /**
   * Epoch of the single pump queued on {@link runChain} but not yet started. A stale
   * callback must not clear a newer epoch's slot; `null` means no current-epoch pump
   * is pending (stale callbacks may still be in the chain).
   */
  private pendingRunEpoch: number | null = null;
  /**
   * Session-generation token for queued pumps. A pump captures this when scheduled;
   * `clearTranscript` / `stopIfActive` advance it so work queued for the old
   * transcript cannot start a real LLM turn after a clear/resume.
   */
  private lifecycleEpoch = 0;

  private readonly steeringQueue = new PendingMessageQueue<QueuedMessageContent>();
  private readonly followUpQueue = new PendingMessageQueue<QueuedMessageContent>();
  /**
   * Assistant message ids whose malformed batch was already reported.
   *
   * Esc settles twice (the interrupt path and the fallback when the stale pump unwinds), and an
   * already-settled batch stays in the transcript for every later turn. Without this key the same
   * degeneracy wrote a warn row per call site and per later turn.
   */
  private readonly reportedMalformedBatches = new Set<string>();
  /** Channel/table/status/persist/repump transaction for approval decisions. */
  private readonly approvalDecisions: ApprovalDecisionCoordinator;

  /** Unified event bus for the owning agent (session `queues` projection). */
  private eventBus?: AgentEventBus;

  /** @internal Attach the agent's scoped unified event bus. */
  setEventBus(bus: AgentEventBus): void {
    // Same-bus rebind is a no-op: `initChat` wires the channel once through `setUIChannel` and again
    // through the controller, and each call would otherwise replace the retained provider.
    if (this.eventBus === bus) return;
    this.eventBus = bus;
    this.channel.setEventBus(bus);
    // `session:queues` is retained by `ManagedAgent.setEventBus` (one owner for both the chat and the
    // subagent case), which reads this controller's queue. Retaining it here too replaced that provider
    // the moment `initChat` ran after the bus was attached.
  }

  constructor(
    private readonly managed: AgentChatHost,
    private readonly manager: AgentManager,
    initialMessages?: UIMessage[]
  ) {
    this.channel = new AgentUIChannel({ initialMessages });
    this.managed.setUIChannel(this.channel);
    this.approvalDecisions = new ApprovalDecisionCoordinator({
      getMessages: () => this.channel.getMessages(),
      addToolApprovalResponse: (approvalId, approved, reason, overwrite) =>
        this.channel.addToolApprovalResponse(
          approvalId,
          approved,
          reason,
          undefined,
          overwrite ? { overwrite } : undefined
        ),
      upsertApproval: (input) => this.managed.getApprovals().upsert(input),
      // The table is the decision store; the channel part is its projection.
      projectApproval: (input) =>
        this.channel.addToolApprovalResponse(
          input.approvalId,
          input.approved,
          input.reason,
          input.decidedAt,
          input.overwrite ? { overwrite: input.overwrite } : undefined
        ),
      getPolicyFacts: () => this.managed.getPolicyFacts(),
      getApprovalRequirement: (toolName) => this.managed.getApprovalRequirement(toolName),
      runToolBeforeHook: (toolCallId, toolName, args) => this.managed.runToolBeforeHook(toolCallId, toolName, args),
      reconcile: () => this.managed.statusController.reconcileWithPolicy(this.channel.getMessages(), "during-run"),
      persist: () => this.persistMessages("pump-complete"),
      // The coordinator only ever resumes a parked prompt: one intent, no flags to thread.
      enqueueRun: () => this.admitRun({ source: "approval", turn: "continue" }),
      isSessionSwitching: () => this.managed.isSessionSwitching(),
      captureEpoch: () => this.managed.captureEpoch(),
      getCoreEnv: () => this.managed.getCoreEnv(),
      isIncumbentTool: (name) => this.managed.toolService.isIncumbent(name),
      reportDiagnostic: (message, details) =>
        this.managed.emitEvent("session:diagnostic", {
          area: "tool",
          level: "warn",
          message,
          ...(details ? { details } : {}),
        }),
    });
  }

  getUIChannel(): AgentUIChannel {
    return this.channel;
  }

  getMessages(): UIMessage[] {
    return this.channel.getMessages();
  }

  setMessages(messages: UIMessage[]): void {
    this.channel.setMessages(messages);
  }

  /** Advance the queued-pump generation and invalidate the current pending slot. */
  private advanceLifecycleEpoch(): void {
    this.lifecycleEpoch += 1;
    this.pendingRunEpoch = null;
    // The turn budget belongs to the run/turn being abandoned. Reset it HERE, not only in
    // `clearTranscript`: a queued chain pump whose `run()` then returns on the epoch check never
    // reaches `pumpToolPhases`, so `pendingContinuesTurn` would survive and the next prompt would
    // start as a continuation with the previous prompt's spent budget (stopping after ~1 phase).
    this.turnPhases = 0;
    this.pendingContinuesTurn = false;
    // A cancelled wake's intent belongs to the abandoned pump, not to whatever queues next.
    this.pendingStartsNewTurn = false;
  }

  /** Drop the turn's phase budget (session adoption / reset). */
  resetTurnBudget(): void {
    this.turnPhases = 0;
    this.pendingContinuesTurn = false;
  }

  /** Drop queued and visible transcript state only; lifecycle owns the other resets. */
  clearTranscript(): void {
    this.advanceLifecycleEpoch();
    this.clearQueuedMessages();
    // The dedupe key is an assistant message id; a cleared transcript can never re-report one.
    this.reportedMalformedBatches.clear();
    this.channel.clearMessages();
    // "Clearing the transcript must invalidate the projection" belongs in the same place as the
    // clear, not only in the store's revision counter: a fingerprint that does not move would
    // serve the previous conversation's wire to the next model call.
    this.managed.invalidateWireProjection?.();
  }

  /** A pump is executing or queued. Distinct from "the run is parked on the user". */
  private isPumpLive(): boolean {
    return this.pumpDepth > 0 || this.runPending();
  }

  /**
   * The fields the "is there work?" predicates read, in one place.
   *
   * They are deliberately NOT one boolean, and the composition differs per caller:
   *
   * | predicate        | pump | queued pump | parked | compaction | stale pump |
   * |------------------|------|-------------|--------|------------|------------|
   * | isPumpLive       |  ✓   |      ✓      |   –    |     –      |     ✓      |
   * | isRunActive      |  ✓   |      ✓      |   ✓*   |     ✓      |     ✓      |
   * | shouldDeferQueue |  ✓   |      ✓      |   ✓    |     ✓      |  stops it  |
   *
   * (* `isRunActive` reads the transcript's pending interaction, not the status projection, and
   * the compaction term there is the LEASE — a `fail`/`interrupt` inside a compaction records the
   * verdict while `run` still says `compacting`, so the projection alone would admit a turn.)
   *
   * Queue admission additionally treats a STALE pump (interrupted, still unwinding) as idle: new
   * input must execute immediately rather than queue behind a pump that is already gone. That is
   * the only reader of `stalePump`: `pump`/`isRunActive` still see the unwinding pump (it holds
   * `pumpDepth`), which is correct — the run has not been finalized yet.
   */
  private activity() {
    const status = this.managed.getStatus();
    return {
      status,
      pump: this.isPumpLive(),
      queuedPump: this.runPending(),
      parked: isParkedStatus(status),
      compaction: this.managed.compactions.isRunning(),
      compactionProjection: status === "compacting",
      stalePump: this.currentToken != null && !this.currentToken.isCurrent,
    };
  }

  stop(): void {
    // A switch is unload → load: the run being abandoned there already has its stop (the unload
    // half), and a late Esc must not cancel an approval the target session restored after commit.
    if (this.dropIfSwitching("stop")) return;
    // A manual `/compact` has no pump, but it is still the user's Esc target: the summarizer is a
    // real model call. Aborting it must stop BOTH the summary and anything queued behind it — the
    // same verdict an Esc reaches on the auto path (where the pump is live, so it lands below).
    // Without this branch the guard below returned early and Esc did nothing at all.
    if (this.managed.compactions.ownsManual()) {
      this.clearQueuedMessages();
      this.managed.compactions.cancel("user-cancelled");
      return;
    }
    // An idle stop is not a run: it must not abort a completed turn's controller (that signal is
    // still held by finalize-time memory extraction, and aborting it cancelled work the run had
    // already started), nor emit `agent:abort` for a run that does not exist. A run PARKED on an
    // approval has no live pump but is still the user's Esc target, so a pending interaction is
    // reason enough — as is a live pump, a queued pump, or an eagerly started `task` subagent.
    // Foreground only: a background task must survive Esc, so its detached seat is not a reason to
    // interrupt anything.
    const registeredPrefork = peekTaskPreforkCoordinator(this.managed)?.foregroundSize ?? 0;
    // A wait whose interaction is gone is not a run to interrupt and not a reason to ignore Esc.
    // `setClientToolWaiting(true)` can outlive the part it asserted (stale host UI, a switch that
    // dropped the question); clearing it here is the only recovery short of `/new`. Only when no
    // pump/pre-fork is live: with a live run the stale wait is a symptom, and Esc must still abort.
    const activity = this.activity();
    const pending = hasPendingInteraction(this.channel.getMessages(), this.classifyClientTool);
    if (!pending && !activity.pump && registeredPrefork === 0) {
      if (activity.parked) {
        // Esc also drops queued input, matching the normal abort path.
        this.clearQueuedMessages();
        // `!activity.pump` is a precondition of this branch, so no pump is live: a parked turn
        // whose wait lost its transcript backing converges to `reset` instead of a pump-less
        // `running`.
        this.managed.statusController.clearUnbackedWait("any", { livePump: false });
        return;
      }
    }
    if (!activity.pump && registeredPrefork === 0 && !pending) return;
    // A pump that is QUEUED but has not started has opened no turn — cancel it quietly. See
    // `cancelQueuedWake` for why the pump's own intent, not the wake cause, is the discriminator.
    if (this.cancelQueuedWake()) return;
    this.interruptCurrentRun("user-cancelled");
  }

  /**
   * Cancel a queued pump that has opened no turn — a background wake.
   *
   * Interrupting one published `agent:stop {aborted}` with no `turn:start` behind it and flipped an
   * idle agent to `aborted`; `advanceLifecycleEpoch()` also invalidated the wake while the
   * completion's signature was already recorded, so it was never re-armed. Dropping the queued
   * pump is the whole cancel, and there is no turn outcome to report.
   *
   * The discriminator is the pump's own intent (`pendingStartsNewTurn`), NOT the pending wake
   * cause. A cause outlives its wake whenever the wake pump merges queued user input (that path
   * never consumes it), and keying on it would then silently cancel a later user-prompt pump —
   * leaving the prompt in the transcript, unanswered, with an idle status.
   */
  private cancelQueuedWake(): boolean {
    if (this.pumpDepth !== 0 || !this.runPending() || this.pendingContinuesTurn) return false;
    // A queued prompt that never started (like a wake) has no turn: cancelling it drops the queue
    // and invalidates the pending pump, without fabricating an `agent:stop` for a turn with no
    // `turn:start`. Continuations (same prompt) and parked interactions still finish/interrupt.
    if (hasPendingInteraction(this.channel.getMessages(), this.classifyClientTool)) return false;
    this.clearQueuedMessages();
    this.advanceLifecycleEpoch();
    // The turn is cancelled, so its label goes with it: a later `run:wake` must not report a
    // completion this session never answered.
    this.managed.takePendingWakeCause?.();
    return true;
  }

  /**
   * Whether a pump is executing or queued, OR the run is parked on a user interaction (tool
   * approval / `ask_user`), OR a manual `/compact` owns the agent.
   *
   * The parked case matters: `pumpDepth` is 0 and nothing is queued while the agent waits, yet
   * the turn is still open. `/compact` inside that window appended a checkpoint in front of a
   * tool loop that had not finished, and `/clone` / `/fork` dehydrated a branch whose last turn
   * can never complete.
   *
   * The compaction term matters for the same reason one level up: a manual `/compact` is a real
   * summarizer call running with **no pump**, so every check keyed on the pump reported "idle".
   * Anything that promises "the transcript is settled" (`/clone`, `/fork`) must see it.
   */
  isRunActive(): boolean {
    const activity = this.activity();
    return (
      activity.pump ||
      hasPendingInteraction(this.channel.getMessages(), this.classifyClientTool) ||
      // The LEASE, not the projection: a `fail`/`interrupt` inside a compaction records the verdict
      // while `run` keeps `compacting`, so the status reads error/aborted with the summarizer still
      // writing its checkpoint.
      activity.compaction
    );
  }

  /**
   * Resolve once the queued pump chain has finished.
   *
   * Teardown must not close persistence while a pump is still writing its final tool state; the
   * chain already serializes every pump, so awaiting it is the barrier (a parked approval has no
   * live pump and resolves).
   */
  settleRun(): Promise<void> {
    return (async () => {
      for (;;) {
        const chain = this.runChain;
        await chain.then(
          () => undefined,
          () => undefined
        );
        // A pump can append another pump while we await the previous chain (e.g. a late drain).
        // Only settle once the chain reference is stable.
        if (chain === this.runChain) return;
      }
    })();
  }

  /**
   * Invalidate queued/not-yet-started pumps when the owning agent is being destroyed.
   *
   * `destroy()` marks the agent destroyed, but a pump already queued on `runChain` checks only its
   * captured epoch — advancing it here makes that callback a no-op, and clearing the queues removes
   * input that must not be drained onto a dead transcript.
   */
  cancelPendingWorkOnDestroy(): void {
    this.clearQueuedMessages();
    this.advanceLifecycleEpoch();
  }

  /**
   * Current pump/session-switch generation.
   *
   * Exposed as an `Epoch` source (see `runtime-types/epoch.ts`): the controller owns this counter,
   * and composing it with the session generation and run token is what makes one predicate replace
   * the per-call-site staleness checks.
   */
  getLifecycleEpoch(): number {
    return this.lifecycleEpoch;
  }

  /**
   * Stop the in-flight run when any part of it is still running.
   *
   * `pumpDepth` is not the whole question. A run PAUSED for an approval or a client tool has no live
   * pump, yet it can still have eagerly started `task` subagents streaming into the channel this is
   * about to replace — nothing else will join them, and this is their only stop, so a registered
   * pre-fork is reason enough to stop the run. With neither a pump nor a pre-fork it stays a no-op,
   * so a plain resume fires no spurious abort/finalize. The parked-interaction term is deliberately
   * absent here: a session switch replaces a parked session instead of fabricating an abort for it.
   */
  stopIfActive(reason = "session-switch"): void {
    // Foreground only: a detached background seat is not part of this run, so it must not turn a
    // plain `/new` or `/resume` into a fabricated abort + finalize. The session-switch transaction
    // ends background work separately (`resetBackgroundWork` → `abortDetached`).
    const registeredPrefork = peekTaskPreforkCoordinator(this.managed)?.foregroundSize ?? 0;
    if (!this.isPumpLive() && registeredPrefork === 0) return;
    // A queued wake is not a run: do not fabricate an aborted turn for the session being left.
    if (this.cancelQueuedWake()) return;
    // A switch is a teardown, not a user cancel: it restores the compaction phase it replaced
    // instead of relying on `interrupt` (which may keep an existing terminal verdict).
    this.interruptCurrentRun(reason, { userCancel: false });
  }

  /**
   * Release the pump-admission depth for a run that was invalidated from OUTSIDE this controller.
   *
   * `interruptCurrentRun` is the single owner of "invalidate the token AND reset the depth"; a host
   * that calls `ManagedAgent.abort()` directly used to get only the first half. The stale pump's
   * `finally` skips its decrement (its token is no longer current), so `pumpDepth` stayed > 0 for
   * the life of the agent: `isPumpLive()` true, every later message parked in the steer queue that
   * only a pump drains, and `/compact` / `/clone` refused as "agent is running", recoverable only by
   * an Esc that also discards the user's queued input. Idempotent by construction (assignment, and
   * the stale pump cannot double-count), so the existing owner can keep calling it.
   *
   * `pumpBaselines` is released here too, because they belong to the same invalidated run. The one
   * consumer that must still SEE them is `interruptCurrentRun`, which therefore snapshots them
   * BEFORE calling `abort()` — that order is the invariant (a read after the abort saw `null` and
   * silently demoted the most common turn ending, a user abort, to the status-only finalize).
   *
   * A pump that is QUEUED but has not started is not covered (`runPending()` still reports true).
   * That is the narrow residual of a direct external abort; the in-repo callers are the destroy path
   * (already `destroyed`, so the pump early-returns) and the no-chat fallback in session dispatch.
   */
  releaseRunBookkeeping(): void {
    this.pumpBaselines = null;
    this.pumpDepth = 0;
    // Detach a superseded pump from the serial chain: it stops at its next currency check, but a
    // tool that ignores abort could otherwise keep the NEW session's pumps queued behind it forever.
    // Its captured token is already invalid, so its `finally` skips every shared write.
    if (this.currentToken !== null && !this.currentToken.isCurrent) {
      this.currentToken = null;
      this.runChain = Promise.resolve();
    }
  }

  /**
   * Deny every pending approval and refresh the derived count.
   *
   * The turn that asked is gone (Esc, teardown, a stream failure), so the question must not outlive
   * it: a `pending` row keeps the prompt in `interactions.approvals`, and the next input parks on a
   * question nobody is asking any more. One method, because the transcript write and the retained
   * count have to agree — the count is a recomputation from the transcript, like every other writer.
   */
  denyPendingApprovals(reason: string): void {
    this.approvalDecisions.denyPendingApprovals(reason);
    this.managed.setPendingApprovalCount(countPendingToolApprovals(this.channel.getMessages()));
  }

  /**
   * Abort the in-flight pump, cancel incomplete tools, and finalize the aborted turn.
   * Invalidates the run token so the old pump exits without double-finalizing.
   */
  private interruptCurrentRun(reason: string, options: { keepQueue?: boolean; userCancel?: boolean } = {}): void {
    // Snapshot BEFORE `advanceLifecycleEpoch()` clears `pendingRunEpoch`: a pump that is QUEUED but
    // has not started still has no run of its own. Aborting the coordinator's controller there
    // would reach the PREVIOUS completed turn's controller — whose signal is still held by
    // finalize-time memory extraction — and cancel work the user did not stop.
    const queuedOnly = this.pumpDepth === 0 && this.runPending();
    // A plain abort DROPS pending input (the footer hint says so); force-submit interrupts the run to send
    // something NOW, which must not discard what the user queued before it — that is the `keepQueue` case,
    // and the cleared snapshot would otherwise be thrown away.
    if (!options.keepQueue) this.clearQueuedMessages();
    this.advanceLifecycleEpoch();
    // Abort BEFORE recording the new status. `abortManagedAgentRun` emits `agent:abort` only when
    // the agent is still in an active status — that is its "a run was actually interrupted" test —
    // so flipping the status first made the Esc path (the main cancel path) silent while parked
    // agents, which `onUserCancel` does not touch, still reported. The exact inverse of the intent:
    // the log bridge never wrote its abort row and `agent:abort` observers (memory selection
    // discard) never ran on a real cancel.
    // Snapshot the pump's baselines BEFORE the abort. `abort()` releases the run's bookkeeping —
    // including these — and this method is the only consumer that still needs them (the invalidated
    // pump skips its own outcome path, so this is what keeps an Esc a first-class turn outcome with
    // its `turn:summary`). Reading them after the abort was the regression.
    const baselines = this.pumpBaselines;
    this.managed.abort(reason, { userCancel: options.userCancel ?? true, skipSignalAbort: queuedOnly });
    this.managed.statusController.onUserCancel();
    // The same idempotent helper the host-facing `abort()` calls (the call above already ran it):
    // token invalidation and the depth reset cannot split, whether the stop starts here or in
    // `ManagedAgent.abort()`. Keeping the local call means a future refactor of `abort()` cannot
    // silently drop the reset for this path. The stale pump's `finally` skips its decrement because
    // its captured token is no longer current, so a subsequent sendMessage/forceSubmit is neither
    // deferred by the stale pump's queue logic nor desynchronized by its unwinding decrement.
    this.managed.run.invalidateCurrentRun();
    this.releaseRunBookkeeping();
    // Immediately clear loading tool rows; stream teardown may still finalize later. A pending
    // `ask_user` is preserved: it is a question addressed to the user, not work this abort owns,
    // and cancelling it here would make the park below a no-op (and discard the question).
    // A switch/teardown is not an operator stop: the rows get the session-end text.
    this.applyCancelledIncompleteTools(true, {
      cause: "abort",
      ...(options.userCancel === false ? { reason: SESSION_END_CANCELLED_MESSAGE } : {}),
    });
    // An approval prompt is a question the interrupted turn no longer has. Leaving it pending
    // kept the part in `interactions.approvals` while the run was over: the next input was
    // admitted against a status that said `aborted`, then parked on the old question forever.
    // Deny here (channel write + table + derived count) so the turn ends with no unanswered
    // interaction. A session switch / teardown is not an operator cancel: it gets the session-end
    // text, so the transcript does not claim the user rejected a prompt they never saw.
    this.denyPendingApprovals(options.userCancel === false ? SESSION_END_CANCELLED_MESSAGE : TOOL_CANCELLED_MESSAGE);
    // Turn finalize here: the invalidated token makes the in-flight pump skip its outcome path.
    // When this run actually had a pump, go through the SAME finalizer the pump uses — the abort
    // is then a first-class turn outcome (status + `finalizeRun` + one `turn:summary`), not a
    // separate hand-rolled sequence. A parked turn has no baselines (its pump ended as `waiting`),
    // so it keeps the status-only finalize.
    //
    // A run that ALREADY failed (the pump is between phases, e.g. awaiting the command-safety
    // check) keeps `error`: `onUserCancel` was a no-op there, and reporting `aborted` would hide
    // the stream failure and contradict `agent:stream-error`. `deriveCancelVerdict` reads the AXIS:
    // a failed run parked on `ask_user` PROJECTS as `awaiting_user`, so the old
    // `getStatus() === "error"` test called it a cancel.
    const kind = deriveCancelVerdict(this.managed.getAgentState());
    if (baselines) {
      this.pumpBaselines = null;
      this.managed.runFinalizer.finalizeChat({
        kind,
        messages: this.channel.getMessages(),
        waitingForUser: false,
        phases: baselines.phases,
        turnStartedAt: baselines.startedAt,
        usageBefore: baselines.usage,
        costBefore: baselines.cost,
        toolCallsBefore: baselines.toolCalls,
        // `finalizeChat` owns the persist (one snapshot, not two).
        persist: () => this.persistMessages("pump-complete"),
      });
    } else {
      // No pump: persist the cancelled tools before the status-only finalize.
      this.persistMessages("pump-complete");
      this.managed.finalizeRun(kind);
    }
    // A pending `ask_user` is re-asserted by `finalizeManagedAgentRun` after the status finalize.
  }

  /** How steering messages are drained at each drain point. */
  setSteeringMode(mode: QueueMode): void {
    this.steeringQueue.mode = mode;
  }

  getSteeringMode(): QueueMode {
    return this.steeringQueue.mode;
  }

  /** How follow-up messages are drained when the agent would stop. */
  setFollowUpMode(mode: QueueMode): void {
    this.followUpQueue.mode = mode;
  }

  getFollowUpMode(): QueueMode {
    return this.followUpQueue.mode;
  }

  getQueuedMessages(): QueuedMessagesSnapshot {
    return {
      steer: [...this.steeringQueue.peekAll()],
      followUp: [...this.followUpQueue.peekAll()],
    };
  }

  /**
   * Take back the most recently queued message, or null when nothing is queued.
   *
   * The queue is otherwise a one-way door: a queued message can only be waited for or dropped with the
   * whole queue (`Esc`). Follow-up first, because that is the queue Enter fills and its tail is the last
   * message written; steer is only enqueued programmatically on the CLI, so it is the fallback.
   */
  popQueuedMessage(): { kind: "steer" | "followUp"; content: QueuedMessageContent } | null {
    const followUp = this.followUpQueue.popLast();
    if (followUp !== undefined) {
      this.notifyQueueListeners();
      return { kind: "followUp", content: followUp };
    }
    const steer = this.steeringQueue.popLast();
    if (steer !== undefined) {
      this.notifyQueueListeners();
      return { kind: "steer", content: steer };
    }
    return null;
  }

  clearQueuedMessages(): QueuedMessagesSnapshot {
    const snapshot = {
      steer: this.steeringQueue.clear(),
      followUp: this.followUpQueue.clear(),
    };
    this.notifyQueueListeners();
    return snapshot;
  }

  /**
   * Restore a queue snapshot taken before a failed session switch.
   *
   * The unload half clears the queue; a load that never commits leaves the user on the same
   * conversation, so dropping its queued input would lose work for a switch that did not happen.
   * Restored items go before anything admitted during the recovery.
   */
  restoreQueuedMessages(snapshot: QueuedMessagesSnapshot): void {
    if (snapshot.steer.length === 0 && snapshot.followUp.length === 0) return;
    this.steeringQueue.restore(snapshot.steer);
    this.followUpQueue.restore(snapshot.followUp);
    this.notifyQueueListeners();
  }

  /**
   * Release input that queued while a manual `/compact` held the agent.
   *
   * A manual compaction runs with no pump (`pumpDepth === 0`), so `shouldDeferMidRunQueue` now
   * queues the user's message instead of starting a second turn over a half-finished compaction.
   * Nothing would ever drain that queue — the queue drains inside a pump — so the compaction's
   * completion has to hand the message over and start the turn it was always meant to start.
   *
   * A CANCELLED compaction is a different outcome: `stop()` clears the queue first (Esc aborts and
   * drops pending input, exactly as it does for a run), so this is a no-op there.
   */
  resumeAfterCompaction(): void {
    // Distinct from the ordinary idle drain: this release belongs to a manual `/compact` finishing,
    // which is what makes the admission traceable.
    this.releaseQueuedInputIfIdle("compaction-release");
  }

  /**
   * Release input that a FAILED session switch restored to the queue.
   *
   * Explicit entry with its own admission source (`session-recovery`), so a recovered queue is not
   * traced as a compaction release. The session lifecycle calls this after the switch transaction
   * lock is released.
   */
  releaseRestoredQueue(): void {
    this.releaseQueuedInputIfIdle("session-recovery");
  }

  /**
   * Hand queued input over and start the turn it was written for, when nothing else owns the agent.
   *
   * Two callers, one rule: the compaction's completion, and the enqueue itself. The second is not
   * redundant anymore — admission is awaited (`prompt:submit` runs a shell command), so a message can
   * be queued AFTER the compaction it was typed during has already finished, and its `finally` has
   * nothing left to release. Without this, that message sat in the queue until the user typed again.
   */
  private releaseQueuedInputIfIdle(source: RunSource = "queue-drain"): void {
    // A switch is unload → load: the queues belong to the session being left and are cleared by
    // the unload half, so there is nothing to release into the target.
    if (this.dropIfSwitching("release-queued")) return;
    // The SAME admission rule the queue itself was filled by, not a hand-rolled subset of it. A
    // narrower guard ("no pump, no transcript interaction") released input into a run parked on an
    // approval whose interaction is not in the transcript yet — the pump then broke on the wait
    // immediately and the message sat unanswered behind a turn nobody could finish.
    if (shouldDeferMidRunQueue({ pumpDepth: this.pumpDepth, status: this.managed.getStatus() })) return;
    // The queue rule above is status-derived; a pump that is queued or an interaction already in the
    // transcript is not visible through the projection in every window, so keep both checks too.
    if (this.isPumpLive() || hasPendingInteraction(this.channel.getMessages(), this.classifyClientTool)) return;
    // A late `compact()` finally (its lease superseded by a NEW compaction) must not drain input
    // that belongs to the new compaction's turn into a pump beside its summarizer. The lease, not
    // the status projection, is the authority here.
    if (this.managed.compactions.isRunning()) return;
    if (!this.hasQueuedMessages()) return;
    if (this.drainQueuedInputIntoChannel()) this.admitRunDetached({ source, turn: "prompt" });
  }

  /**
   * Queue a mid-run correction. Delivered after the current assistant turn / tool batch.
   * When idle, behaves like {@link sendMessage}.
   *
   * NOTE: This is no longer the default Enter keybinding. The default Enter
   * (while running) now calls {@link followUp} — it queues the message for
   * after the agent would naturally stop, then starts a new LLM turn.
   * Option+Enter calls {@link forceSubmit} — it aborts the current run,
   * cancels incomplete tools, injects the message, and starts a new pump.
   * `steer` is kept for programmatic use where you want the message to be
   * delivered within the same turn (before the next LLM call).
   */
  async steer(content: QueuedMessageContent, options: { receipt?: PromptRefusalReceipt } = {}): Promise<boolean> {
    this.promptRefusal = undefined;
    // Same integrity rule as follow-up / force-submit: a forged checkpoint marker would make the
    // next compaction treat a user message as the summary of the window.
    const reserved = admitUserInput(content);
    if (reserved !== null) {
      this.promptRefusal = reserved;
      if (options.receipt) options.receipt.refusal = reserved;
      return false;
    }
    // The message belongs to the transcript that is being replaced. Do not queue it: the unload
    // half clears the queues, and re-targeting it at the session the user has not seen yet would
    // deliver input they wrote about the old conversation.
    if (this.dropIfSwitching("steer")) return false;
    if (!this.shouldDeferQueue()) {
      // Await the direct-send path (without waiting for the turn): `sendMessage` runs the same
      // admission gate, so a refusal must reach the caller instead of being discarded by `void`.
      // The receipt travels with it so concurrent commands never fall back to a shared slot.
      return (
        (await this.sendMessage(content, {
          awaitTurn: false,
          ...(options.receipt ? { receipt: options.receipt } : {}),
        })) !== "dropped"
      );
    }
    // Admission happens BEFORE the queue, not at the drain: the drain runs synchronously (it is
    // reached from the pump's continuation phase and from finalize), so it cannot await a hook, and
    // "queued" is not "written to the transcript" anyway. Gating here is what makes the veto cover
    // every path into the transcript with one rule instead of three.
    const epoch = this.managed.captureEpoch();
    const refusal = await this.admitPrompt(content);
    if (refusal !== null) {
      if (options.receipt) options.receipt.refusal = refusal;
      return false;
    }
    // The gate awaited a shell command; a switch OR teardown that started in that window owns the
    // state now. A destroyed agent must not enqueue input for a queue nothing can drain. The
    // captured epoch — not the instantaneous switch flag — also covers a switch that started AND
    // completed while the hook ran.
    if (this.managed.isDestroyed()) return false;
    if (this.dropIfStale(epoch, "steer")) return false;
    this.steeringQueue.enqueue(content);
    this.notifyQueueListeners();
    // The gate may have outlived the reason we deferred (a compaction that ended while the hook ran).
    this.releaseQueuedInputIfIdle();
    return true;
  }

  /**
   * Queue a message for after the agent would otherwise stop.
   * When idle, behaves like {@link sendMessage}.
   *
   * This is the default Enter keybinding while the agent is running:
   * the message is delivered only after the current turn completes, then
   * starts a new LLM turn.
   */
  async followUp(content: QueuedMessageContent, options: { receipt?: PromptRefusalReceipt } = {}): Promise<boolean> {
    this.promptRefusal = undefined;
    // Reject forged compaction markers before they can be queued or land on
    // the channel (marker matching drives compaction checkpoint detection).
    const reserved = admitUserInput(content);
    if (reserved !== null) {
      this.promptRefusal = reserved;
      if (options.receipt) options.receipt.refusal = reserved;
      return false;
    }
    // Same policy as `steer`: input offered mid-switch is dropped, not queued for a transcript
    // the unload half is about to clear.
    if (this.dropIfSwitching("follow-up")) return false;
    if (!this.shouldDeferQueue()) {
      // Same rule as `steer`: the idle path is a direct send and its gate verdict is the receipt.
      return (
        (await this.sendMessage(content, {
          awaitTurn: false,
          ...(options.receipt ? { receipt: options.receipt } : {}),
        })) !== "dropped"
      );
    }
    // Same admission rule as `steer` (see the note there): the queue is not the transcript, and the
    // drain that releases it cannot await a hook.
    const epoch = this.managed.captureEpoch();
    const refusal = await this.admitPrompt(content);
    if (refusal !== null) {
      if (options.receipt) options.receipt.refusal = refusal;
      return false;
    }
    if (this.managed.isDestroyed()) return false;
    if (this.dropIfStale(epoch, "follow-up")) return false;
    this.enqueueFollowUp(content);
    // Same handover as `steer`: the awaited gate can outlive the compaction it was queued during.
    this.releaseQueuedInputIfIdle();
    return true;
  }

  /**
   * Queue an ALREADY-ADMITTED follow-up (the caller ran the `prompt:submit` gate).
   *
   * Used by `forceSubmit`, which gates once before deciding to interrupt or queue — calling
   * `followUp` there would run the hook a second time. The caller releases the queue when idle.
   */
  private enqueueFollowUp(content: QueuedMessageContent): void {
    this.followUpQueue.enqueue(content);
    this.notifyQueueListeners();
  }

  /**
   * Force-submit: abort the current run, cancel incomplete tools, finalize the
   * aborted turn, inject the message, and start a new pump immediately.
   *
   * After the interrupt: a client question survives the abort by design, so the message is QUEUED
   * instead of written into the transcript (the pump would break on the question immediately and the
   * caller would be told a message was sent that the model never saw).
   *
   * This is the Option/Ctrl+Enter keybinding while the agent is running.
   *
   * Anything already queued is KEPT and delivered after this message, in the order it was written — the
   * interrupt stops the run, not the user's other input. Exception: in the two QUEUE cases above
   * (manual compact, pending question) nothing is interrupted, so the message joins the FIFO behind
   * whatever was already queued.
   */
  async forceSubmit(
    content: string | ContentPart[],
    options: { receipt?: PromptRefusalReceipt } = {}
  ): Promise<boolean> {
    const reserved = admitUserInput(content);
    if (reserved !== null) {
      this.promptRefusal = reserved;
      if (options.receipt) options.receipt.refusal = reserved;
      return false;
    }
    // Clear before any early return: a switch rejection must not consume a previous refusal reason.
    this.promptRefusal = undefined;
    // A switch is unload → load. The message is about the session being left, so it is dropped
    // here — queueing it would either be cleared by the unload or delivered to a transcript the
    // user has not seen yet.
    if (this.dropIfSwitching("force-submit")) return false;
    // A manual `/compact` is work in flight with NO pump, so there is nothing to interrupt: the
    // message would start a pump beside the summarizer, appending the checkpoint inside a
    // half-finished turn and resetting the window usage the new turn is accumulating. Queue it —
    // `resumeAfterCompaction()` releases exactly like a follow-up when the compaction ends.
    //
    // `ownsManual()`, not `isRunning()`: auto/reactive compaction runs INSIDE a live pump, and
    // there the interrupt is exactly what the user asked for (`isRunActive()` below handles it).
    if (this.managed.compactions.ownsManual()) {
      // Awaited: `followUp` now runs the `prompt:submit` gate, so the receipt must reflect it.
      return this.followUp(content, options);
    }
    // Gate the NEW message before the interrupt: a refusal must not also abort the run the user is
    // watching (and the app restores the text). The degrade path above gates too — it awaits
    // `followUp`, which admits before queueing.
    const epoch = this.managed.captureEpoch();
    const refusal = await this.admitPrompt(content);
    if (refusal !== null) {
      if (options.receipt) options.receipt.refusal = refusal;
      return false;
    }
    // The gate awaits a shell command; a switch that started (or completed) in that window owns
    // the transcript now. Same rule as the pre-await `dropIfSwitching` the check below already
    // enforced, plus the two states that can have changed while waiting: a manual `/compact` may
    // now own the agent, or the agent may have been destroyed. Queueing the already-admitted message
    // keeps it from starting a pump beside the summarizer and avoids running the hook twice.
    if (this.managed.isDestroyed()) return false;
    if (this.dropIfStale(epoch, "force-submit")) return false;
    if (this.managed.compactions.ownsManual()) {
      this.enqueueFollowUp(content);
      return true;
    }
    // Only a live run is interrupted. On an idle agent `interruptCurrentRun` emitted `agent:abort`
    // and finalized an "aborted" turn that never existed (`agent:stop` with no `turn:start`), which
    // inflates any consumer that counts runs by `agent:stop`.
    //
    // Interrupt after the gate, then decide where the message goes: an approval wait is denied here
    // (that is what force-submit means), while a client question is preserved by design.
    if (this.isRunActive() || this.managed.run.isCurrentRunValid()) {
      this.interruptCurrentRun("force-submit", { keepQueue: true });
    }
    // Still parked on a question because the abort deliberately keeps it answerable: writing the
    // message now would show it in the transcript with no pump able to send it. Queue it as a
    // follow-up — it is released when the question is answered.
    if (hasPendingAskUser(this.channel.getMessages(), this.classifyClientTool)) {
      // Already admitted above; re-running `followUp` would run the hook twice.
      this.enqueueFollowUp(content);
      // NO `releaseQueuedInputIfIdle()` here. The pending question owns the release — answering it
      // resumes the pump and drains the queue. Releasing on "looks idle" relies on the parked
      // projection already being current; if that assertion ever lands later, this would push the
      // message into a pump that immediately breaks on the question and leaves it unanswered
      // (`validate-managed-agent-state` case 8).
      return true;
    }
    this.channel.addUserMessage(content);
    this.persistMessages("user-message");
    this.managed.statusController.reconcileWithPolicy(this.channel.getMessages(), "during-run");
    this.admitRunDetached({ source: "force-submit", turn: "prompt" });
    return true;
  }

  /**
   * @param options.awaitTurn - When `false`, resolve as soon as the pump is ENQUEUED. Protocol
   *   dispatch uses this: a command's receipt means "accepted", not "the run ended". Defaults to
   *   `true`, which the internal pump-driving callers and the validators rely on.
   */
  async sendMessage(
    content: string | ContentPart[],
    options: { awaitTurn?: boolean; receipt?: PromptRefusalReceipt } = {}
  ): Promise<SendMessageOutcome> {
    // Clear before any early return, same rule as `forceSubmit`; the reserved-input rules then
    // report a refusal through the same channel a `prompt:submit` veto uses.
    this.promptRefusal = undefined;
    // User-authored text must not forge compaction checkpoint markers (see
    // assertNotCompactionSummaryInput in agent/compaction) or a synthetic `<ctx>` block.
    const reserved = admitUserInput(content);
    if (reserved !== null) {
      this.promptRefusal = reserved;
      if (options.receipt) options.receipt.refusal = reserved;
      return "dropped";
    }
    if (this.managed.isDestroyed()) return "dropped";
    // A stale QUESTION with no transcript backing must not swallow the input into a queue nothing
    // will drain. Scoped to `question`: an approval wait is set from the engine batch and the part
    // may not be in the transcript yet, so clearing that here would race the approval request.
    this.managed.statusController.clearUnbackedWait("question", { livePump: this.pumpDepth > 0 });
    // A resume/new is unload → load. Input offered inside that window belongs to neither session:
    // writing it would target the one being left, and replaying it into the target would attach a
    // message to a transcript the user has not seen yet. Report the refusal — a host that only
    // sees `ok` would clear the user's input on a message nothing accepted.
    if (this.dropIfSwitching("send")) return "dropped";
    if (this.shouldDeferQueue()) {
      // `steer` now runs the admission gate, so a refusal reported here is the same one a direct
      // send would report — the message never reaches the queue.
      if (!(await this.steer(content, options))) return "dropped";
      return "queued";
    }
    // Gate the incoming message BEFORE draining the older queue: a refusal must not leave those
    // already-accepted messages in the transcript with no pump to answer them.
    const epoch = this.managed.captureEpoch();
    const refusal = await this.admitPrompt(content);
    if (refusal !== null) {
      if (options.receipt) options.receipt.refusal = refusal;
      return "dropped";
    }
    // The gate awaits a shell command; a switch that started (or completed) in that window owns
    // the transcript now.
    if (this.managed.isDestroyed()) return "dropped";
    if (this.dropIfStale(epoch, "send")) return "dropped";
    // A background completion / compaction can become active while the hook ran. The message was
    // already admitted, so queue it directly as a follow-up for that owner to release instead of
    // starting a pump beside it (which could drop the message after a wake reply or write a
    // checkpoint beside a manual compact). `enqueueFollowUp` skips the hook by design.
    if (this.shouldDeferQueue()) {
      this.enqueueFollowUp(content);
      return "queued";
    }
    // Only strips truncated/invalid leftover tools — never approval-responded / valid queues.
    // Settle them BEFORE releasing queued user text, or the message lands ahead of the tool result
    // it was written after.
    this.applyCancelledIncompleteTools(false, { cause: "pre-send" });
    // A turn can end with input still queued: a stream error skips the continuation drain, and the
    // next `send` used to append its own message first. Deliver the older queue before this new
    // message so the model sees the user's messages in the order they were written (and so nothing
    // stays stranded behind a turn that already ended).
    while (this.hasQueuedMessages()) {
      if (!this.drainSteerIntoChannel() && !this.drainFollowUpIntoChannel()) break;
    }
    this.channel.addUserMessage(content);
    this.persistMessages("user-message");
    if (options.awaitTurn === false) this.admitRunDetached({ source: "prompt", turn: "prompt" });
    else await this.admitRun({ source: "prompt", turn: "prompt" });
    return "sent";
  }

  async respondToToolApproval(
    approvalId: string,
    approved: boolean,
    reason?: string
  ): Promise<"recorded" | "not-pending" | "switching"> {
    // The pending question belongs to the turn being unloaded. Answering it now would settle a
    // tool row in the leaving transcript (and could start a pump after the target is adopted).
    if (this.dropIfSwitching("respond-approval")) return "switching";
    return (await this.approvalDecisions.respondToToolApproval(approvalId, approved, reason))
      ? "recorded"
      : "not-pending";
  }

  /**
   * Start a turn for a background completion that landed while no run was in flight.
   *
   * The notification is a one-shot push from `background-middleware`, injected at the next model
   * call — which an idle session never makes, so the result would wait for the user to type. This
   * supplies the missing reason to start a turn; delivery still happens in the middleware.
   *
   * @returns whether a pump was enqueued.
   */
  wakeForBackgroundCompletion(cause: BackgroundWakeCause = "job"): boolean {
    // A destroyed agent has no session to wake: `destroyAgent` marks it before the (slow)
    // extension teardown, and a background unit finishing inside that window used to start a real
    // paid turn on a dead transcript.
    if (this.managed.isDestroyed()) return false;
    // A switch is replacing the transcript; the completion is delivered on the next turn.
    if (this.managed.isSessionSwitching()) return false;
    // A live pump delivers the notification at its next model call (the old behavior), and a
    // session parked on the user — approval / `ask_user` — must not be resumed behind their back.
    if (this.shouldDeferQueue()) return false;
    // Explicit allowlist, not "anything that is not parked". A run the user ABORTED or that ended in
    // ERROR is deliberately left alone: they just stopped it (or it failed), and a background job
    // finishing is not a reason to start talking again. `compacting` is excluded by the same set.
    // Derived predicate, not a local list: a new terminal reason or wait kind must not silently
    // change what a background job can start (see `isWakeableStatus`).
    if (!isWakeableStatus(this.managed.getStatus())) return false;
    // `ready` is review — the user is reading the plan. `planning` has no approved plan yet, so a
    // promptless turn there could author one. `executing` / `retro` stay wakeable: that plan was
    // approved, and the mode already auto-approves its tools.
    const planPhase = this.managed.getModeState().snapshot().planPhase;
    if (planPhase === "ready" || planPhase === "planning") return false;
    // A wake is a new turn with no prompt: `startsNewTurn` gives it a run id and turn boundaries
    // even though the channel's last message is an assistant message. The cause is recorded here,
    // where the turn is actually decided, so a refused wake cannot mislabel the next one.
    this.managed.setPendingWakeCause(cause);
    this.admitRunDetached({ source: "wake", turn: "promptless" });
    return true;
  }

  /**
   * Authorize every pending tool approval (auto / plan execution / command policy), then resume.
   *
   * A pending approval is a QUESTION, and turning on auto mode (or entering plan execution, which
   * auto-approves) has usually answered it. Leaving it pending is not neutral: the pump is parked on
   * it, so the session looks like it is running auto mode while nothing runs. The TUI used to answer
   * these from its `/mode` command — a host-side workaround that the protocol hosts (ACP, remote
   * sessions) never had, which is why switching to auto mid-approval did nothing there.
   *
   * The decision still goes through `authorizeToolCall`: explicit denials (including a hard-policy
   * deny) still win; prompt-only asks are bypassed in auto / plan-execution mode. The enqueue only
   * happens when something was recorded. One channel write per decision with the approval table
   * kept in step, then ONE pump enqueue: `admitRun` joins, so N decisions do not schedule N pumps.
   */
  async authorizeAndResume(): Promise<void> {
    // Same policy as a single answer: the pending set belongs to the turn being unloaded.
    if (this.dropIfSwitching("authorize-approvals")) return;
    await this.approvalDecisions.authorizeAndResume();
  }

  async addToolResult(
    toolCallId: string,
    output: Record<string, unknown>,
    options: { awaitTurn?: boolean } = {}
  ): Promise<"accepted" | "switching" | "rejected"> {
    // A client-tool answer (`ask_user`) belongs to the question the leaving turn asked.
    if (this.dropIfSwitching("add-tool-result")) return "switching";
    // This command is reachable from the session control plane (`POST /api/agent/:id/command`), so
    // it must prove the answer belongs here before writing: a client tool, still unanswered. Without
    // the check any connected client could overwrite an executed `write_file`/`run_command` result
    // (channel + disk + model wire) or fabricate one for a tool that is still awaiting approval —
    // `hasDeferredToolExecution` treats `output !== undefined` as settled, so the pump would skip
    // the real execution.
    // The LAST part carrying this id is the live call: provider ids are request-scoped and reused
    // (`call_0`), so a first-match lookup answered about the oldest one — the second `ask_user` in a
    // session looked already answered and could never be answered at all.
    const part = findLastToolCallPart(this.channel.getMessages(), toolCallId);
    // Settled by STATE, not by `output !== undefined`: an answer of `undefined` still completes the
    // part, so the old test let the same call be answered repeatedly.
    const answered = part ? isSettledToolCallPart(part) || part.output !== undefined : false;
    const missingOutput = output === undefined || output === null;
    if (!part || !this.classifyClientTool(part.name) || answered || missingOutput) {
      const why = !part
        ? `unknown tool call ${toolCallId}`
        : answered
          ? `the call is already answered ("${part.name}")`
          : missingOutput
            ? `the result for "${part.name}" is empty`
            : `only client tools accept host results ("${part.name}")`;
      this.managed.emitEvent("session:diagnostic", {
        area: "tool",
        level: "warn",
        message: `Ignored a tool result: ${why}.`,
        details: { toolCallId, ...(part?.name ? { toolName: part.name } : {}) },
      });
      return "rejected";
    }
    const schemaError = this.managed.validateClientToolResult?.(part.name, output);
    if (schemaError && !schemaError.ok) {
      // Server tools get this check from the engine's structured-output gate; a client tool's
      // result comes from the host, so this is the only place it can be validated.
      this.managed.emitEvent("session:diagnostic", {
        area: "tool",
        level: "warn",
        message: `Ignored a tool result: "${part.name}" does not match its output schema (${schemaError.error}).`,
        details: { toolCallId, toolName: part.name },
      });
      return "rejected";
    }
    this.channel.addToolResult(toolCallId, output);
    // A client tool has no server-side `agent:tool-end`; this is the only place the answer exists.
    this.managed.emitEvent("agent:client-tool-result", {
      tool_call_id: toolCallId,
      tool_name: part.name,
      output,
    });
    // The client tool's result IS the end of the wait — but only when it was the LAST pending one
    // (a host could settle a different tool while an `ask_user` is still open). Clearing it here
    // rather than in each host is what lets the resumed pump leave `awaiting_user`; see
    // `prepareRunPhase`.
    if (!hasPendingAskUser(this.channel.getMessages(), this.classifyClientTool))
      this.managed.setClientToolWaiting(false);
    // The answer is durable state, not just a channel write: without this the process could die
    // between the answer and the resumed pump's persist, leaving an unanswered `ask_user` on disk
    // while the host already reported the answer sent.
    //
    // `client-tool-result`, not `user-message`: the `session:persist` audit row would otherwise
    // report "the user typed something" for a fact `agent:client-tool-result` already names.
    this.persistMessages("client-tool-result");
    // Answering a client tool RESUMES the parked turn: it is the next pump of the same prompt, so
    // it must not reset the turn's tool-phase budget (the per-run ceiling is not per-interaction).
    const intent = { source: "client-tool" as const, turn: "continue" as const };
    if (options.awaitTurn === false) this.admitRunDetached(intent);
    else await this.admitRun(intent);
    return "accepted";
  }

  /**
   * Drop an interaction that arrived during a session switch (unload → load).
   *
   * `pendingSwitches` covers the whole transaction, including a second switch queued behind the
   * first. Input offered there belongs to neither session: the leaving transcript is being
   * replaced, and the target has not been shown to the user. Returns `true` when the caller must
   * stop. Logged once per operation so a silently missing message is diagnosable.
   */
  private reportDropDuringSwitch(operation: string): boolean {
    this.managed.emitDiagnostic("session", "Dropped interaction during session switch", {
      level: "debug",
      data: { operation },
    });
    return true;
  }

  private dropIfSwitching(operation: string): boolean {
    if (!this.managed.isSessionSwitching()) return false;
    return this.reportDropDuringSwitch(operation);
  }

  /**
   * The post-await form of {@link dropIfSwitching}: a switch that started AND completed while an
   * awaited hook ran leaves the instantaneous flag false, so the captured epoch is the verdict.
   */
  private dropIfStale(epoch: Epoch, operation: string): boolean {
    if (epoch.isStable()) return false;
    return this.reportDropDuringSwitch(operation);
  }

  private shouldDeferQueue(): boolean {
    const activity = this.activity();
    // A manual `/compact` owns the agent with NO pump and must be honoured before the stale-token
    // shortcut below, or a message typed while the aborted pump unwinds opens a turn beside the
    // summarizer. The LEASE is the ownership fact, the projection is the fallback.
    if (activity.compaction || activity.compactionProjection) return true;
    // A PARKED run stays parked regardless of a stale token: input queues and releases with the
    // answer, instead of starting a pump that immediately breaks on the pending question.
    if (activity.parked) return true;
    // A stale (interrupted/superseded) pump still unwinding must not swallow new input into the
    // queues — new submissions execute immediately.
    if (activity.stalePump) return false;
    // `queuedPump` closes the same-tick window `pumpDepth` misses: a pump is queued but has not
    // started, so the message belongs to that pump rather than a second one that finds nothing.
    return activity.queuedPump || shouldDeferMidRunQueue({ pumpDepth: this.pumpDepth, status: activity.status });
  }

  private notifyQueueListeners(): void {
    const snapshot = this.getQueuedMessages();
    // Single notification path: the session `queues` projection on the unified
    // bus (the domain Emitter was removed — see unified-agent-event-bus).
    this.eventBus?.emit("session:queues", snapshot);
  }

  /**
   * Whether a pump is queued on {@link runChain} but has not started yet.
   *
   * `pumpDepth` alone cannot answer "will a pump start?": it increments only once
   * the pump begins, so two state changes in the same tick both see 0, each
   * enqueue a pump, and the second finds nothing left to do — status is no longer
   * waiting and tools are done — yet still executes a model turn, producing a reply
   * nobody asked for. Counting the pending chain closes that window.
   */
  private runPending(): boolean {
    return this.pendingRunEpoch === this.lifecycleEpoch;
  }

  /**
   * Admit ONE root run — the single entry every producer funnels through.
   *
   * A pump is scheduled unless one is already queued; the queued pump re-reads the channel, so a
   * change made after scheduling (an approval response, a tool result) is handled by that run
   * rather than needing a second one. {@link RunIntent} is the only thing a caller declares — the
   * pump flags (`pendingContinuesTurn` / `pendingStartsNewTurn`) are derived here, never at a
   * production call site. This is the root-side counterpart of `runSubagent`: "where does a turn
   * begin" has one answer per chain.
   */
  private admitRun(intent: RunIntent): Promise<void> {
    // A continuation is recorded BEFORE the join (the pump that will do the work may already be
    // scheduled, and it must keep the turn's budget); the promptless mark is recorded only by the
    // call that SCHEDULES the pump, so a joining wake cannot make a user pump look promptless.
    if (intent.turn === "continue") this.pendingContinuesTurn = true;
    if (this.managed.isDestroyed()) return Promise.resolve();
    if (this.runPending()) return this.runChain;
    // Only the call that SCHEDULES the pump marks its intent. A wake joining an already-queued user
    // pump must not make that pump look promptless to `stop()`.
    const startsNewTurn = intent.turn === "promptless";
    if (startsNewTurn) this.pendingStartsNewTurn = true;
    const epoch = this.lifecycleEpoch;
    this.pendingRunEpoch = epoch;
    const run = () => {
      // Only the slot owner may clear it. A callback from an older epoch can run
      // after a clear + new enqueue; decrementing a shared counter here made that
      // stale callback consume the NEW pump's slot and let a third pump start.
      if (this.pendingRunEpoch === epoch) this.pendingRunEpoch = null;
      if (epoch !== this.lifecycleEpoch || this.managed.isDestroyed()) return;
      return this.pumpToolPhases({ startsNewTurn });
    };
    this.runChain = this.runChain.then(run, run);
    // A rejection here must never escape as an unhandled rejection: the host process guard turns
    // one into `exit(1)`, so an admission fault (a legacy message the transcript scan cannot read)
    // would take the whole CLI/ACP process down instead of failing one turn. `admitRunDetached()`
    // callers are the common case, and `void` does not mean "no handler".
    //
    // Reported as a real failed turn, not a diagnostic row: `session:diagnostic` has no session
    // channel, so ACP/remote hosts would see a user message hang unanswered with no signal at all.
    // Epoch-checked so a rejection that lands after a session switch is not filed under the target.
    //
    // Never over a live interaction or an existing failure verdict: the pump's `finally` can reject
    // AFTER the turn parked on `ask_user`, and setting `error` there would contradict the pending
    // question — input is then admitted against `error` and the next pump breaks on the interaction.
    // A rejection after a COMPLETED turn is still reported (it is indistinguishable from an
    // admission failure for the next turn), but it cannot reopen a turn boundary.
    this.runChain = this.runChain.catch((error) => {
      if (this.lifecycleEpoch !== epoch || this.managed.isDestroyed()) return;
      if (hasPendingInteraction(this.channel.getMessages(), this.classifyClientTool)) return;
      const status = this.managed.getStatus();
      if (isParkedStatus(status) || isTerminalStatus(status)) return;
      const normalized = toError(error);
      this.managed.setError(normalized.message);
      this.managed.statusController.onRunError(normalized.message, normalized.stack);
    });
    return this.runChain;
  }

  /**
   * Fire an admitted run without waiting for the turn to finish — the "command accepted" variant.
   *
   * A command's receipt means "accepted", not "the run ended". Awaiting the pump made `send` and
   * `addToolResult` hang for the whole agent loop — a `--remote-session` client behind the ~300s
   * HTTP header timeout then reported a failure for a message the agent was already answering, and
   * a host that retries on failure duplicated it. The pump owns its own failure path
   * (`agent:stream-error` + terminal finalize), so its rejection is not the command's to report;
   * the catch only prevents an unhandled rejection.
   */
  private admitRunDetached(intent: RunIntent): void {
    void this.admitRun(intent).catch(() => undefined);
  }

  /**
   * `prompt:submit` — the veto a config hook gets over a user message, before it reaches the
   * transcript.
   *
   * Returns a refusal reason, or `null` to admit. Failure is FAIL-OPEN by contract
   * (`agent/extension/prompt-submit-hook.ts`): a hook that crashed must not swallow what a human typed,
   * and unlike a tool call nothing can replay it — the row would never exist.
   *
   * Coverage: every path into the transcript — `sendMessage`, `forceSubmit`, and the steer /
   * follow-up queues (admitted at ENQUEUE, because the drain that releases them is synchronous and a
   * queued message is not yet a transcript row). There is no ungated way in.
   */
  private async admitPrompt(content: string | ContentPart[]): Promise<string | null> {
    this.promptRefusal = undefined;
    let verdict: PromptSubmitVerdict;
    try {
      verdict = await this.managed.runPromptSubmitHook({ prompt: queuedContentText(content) });
    } catch (error) {
      // Fail OPEN by contract: a broken hook surface must not swallow the user's message.
      this.managed.emitDiagnostic?.("session", `prompt hook failed; admitting (${toError(error).message})`, {
        level: "warn",
      });
      return null;
    }
    if (!verdict.skip) return null;
    const reason = verdict.reason ?? "A prompt:submit hook refused this message.";
    this.promptRefusal = reason;
    // Diagnostic only — deliberately NOT `setError`. The refusal is a fact about one MESSAGE, and
    // `error` is also the verdict source (`AgentStatusController.onRunFinish` settles `error` when
    // it is non-empty, and `reconcileAfterRun` / `forceDetachedTerminal` / the finalizer read it).
    // Writing it here let a hook that vetoed a mid-run steer turn a healthy in-flight turn into a
    // failed one — the tool rows parked beside it were then settled as "run interrupted" and the
    // model's answer was discarded. The per-call `receipt` names the refusal to the command plane;
    // `this.promptRefusal` stays as the legacy one-shot read for direct controller callers.
    this.managed.emitDiagnostic?.("session", `prompt blocked: ${reason}`);
    return reason;
  }

  /**
   * The reason the most recent direct admission was refused, consumed once.
   *
   * Legacy read for direct controller callers/tests; the session command plane uses the per-call
   * `PromptRefusalReceipt` so concurrent commands cannot read each other's verdict.
   */
  consumePromptRefusal(): string | undefined {
    const reason = this.promptRefusal;
    this.promptRefusal = undefined;
    return reason;
  }

  private drainSteerIntoChannel(): boolean {
    const items = this.steeringQueue.drain();
    if (items.length === 0) return false;
    for (const content of items) {
      this.channel.addUserMessage(content);
    }
    this.notifyQueueListeners();
    this.persistMessages("user-message");
    this.emitQueuedPromptRows(items);
    return true;
  }

  private drainFollowUpIntoChannel(): boolean {
    const items = this.followUpQueue.drain();
    if (items.length === 0) return false;
    for (const content of items) {
      this.channel.addUserMessage(content);
    }
    this.notifyQueueListeners();
    this.persistMessages("user-message");
    this.emitQueuedPromptRows(items);
    return true;
  }

  /**
   * Release queued input after a settled turn that will not chain a pump (error / settled-waiting).
   * Skips a pending interaction so a question/approval owning the resume is not bypassed.
   */
  private drainQueuedInputAfterTurnEnd(): void {
    if (hasPendingInteraction(this.channel.getMessages(), this.classifyClientTool)) return;
    if (this.drainQueuedInputIntoChannel()) {
      this.admitRunDetached({ source: "queue-drain", turn: "prompt" });
    }
  }

  /**
   * Release queued input into the channel, recording its `prompt:submit` rows exactly once.
   *
   * Returns whether anything moved. The drain writes one row per released message itself, and
   * `prepareForRun` would write a second "user" row for the same message (the drained message IS the
   * last user text), so `markNextPreparePromptRowsEmitted` must travel WITH the drain — never be
   * separate. Three hand-paired copies is how one call site eventually forgets and silently
   * duplicates a prompt row.
   */
  private drainQueuedInputIntoChannel(): boolean {
    if (!this.drainSteerIntoChannel() && !this.drainFollowUpIntoChannel()) return false;
    this.managed.markNextPreparePromptRowsEmitted();
    return true;
  }

  /**
   * Record each released queued message as a prompt.
   *
   * The drain appends to the transcript directly (no `send`), so the run lifecycle's
   * `prompt:submit` — which fires once per turn — never saw it. One row per message, because a
   * steer batch can carry several.
   */
  private emitQueuedPromptRows(items: QueuedMessageContent[]): void {
    for (const content of items) {
      const text = queuedContentText(content);
      if (!text) continue;
      this.managed.emitEvent("prompt:submit", {
        prompt: text,
        contextMessageCount: this.channel.getMessages().length,
        source: "queued",
      });
    }
  }

  private hasQueuedMessages(): boolean {
    return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
  }

  private shouldKeepPumping(messages: UIMessage[]): boolean {
    return shouldContinueAgentPump(messages, this.classifyClientTool) || this.hasQueuedMessages();
  }

  /**
   * After tools finish (or when idle between turns): inject steer before the next LLM call.
   * Follow-up only when the agent would otherwise stop.
   * Returns false when the pump should exit.
   */
  private prepareContinuationPhase(messages: UIMessage[]): { continue: boolean; messages: UIMessage[] } {
    if (needsToolPhaseContinue(messages, this.classifyClientTool)) {
      // Still executing / resuming tools — do not inject user messages yet.
      this.managed.markNextPrepareAsContinuation();
      return { continue: true, messages };
    }

    const steered = this.drainSteerIntoChannel();
    let current = this.channel.getMessages();

    if (steered || needsAgentResponseAfterTools(current, this.classifyClientTool)) {
      this.managed.markNextPrepareAsContinuation();
      if (steered) this.managed.markNextPrepareAsPromptContinuation();
      return { continue: true, messages: current };
    }

    const followed = this.drainFollowUpIntoChannel();
    if (!followed) {
      return { continue: false, messages: current };
    }
    current = this.channel.getMessages();
    // A follow-up drained inside this pump stays a continuation for run/budget/baseline
    // consistency (the queued `prompt:submit` row already carries this run's id), but it is a NEW
    // user prompt: prepareForRun must still refresh extension hooks/context providers. It already
    // wrote its prompt row during the drain, so suppress only the duplicate row.
    this.managed.markNextPrepareAsContinuation();
    this.managed.markNextPrepareAsPromptContinuation();
    this.managed.markNextPreparePromptRowsEmitted();
    return { continue: true, messages: current };
  }

  private async pumpToolPhases(options: { startsNewTurn?: boolean } = {}): Promise<void> {
    const turnStart = Date.now();
    if (this.managed.isDestroyed()) return;

    // Defaults, because the baselines below now live inside the guard: if one throws before it
    // assigns, the catch still finalizes with a zero baseline instead of skipping the turn.
    let usageAtStart: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    } = { inputTokens: 0, outputTokens: 0 };
    let costAtStart = 0;
    let toolCallsAtStart = 0;
    let hasError = false;
    let toolPhases = 0;
    let finalized = false;
    // Owned by the guard: admission is failable too, and it used to sit OUTSIDE the try — a throw
    // there reached only `admitRun`'s catch, which sets an error and finalizes nothing. The
    // user message was already persisted, so the transcript kept half a run with no `agent:stop` and
    // no `turn:summary`. `null` means "no run began", which the catch still finalizes.
    let token: RunToken | null = null;

    // Everything that can throw belongs INSIDE the guard — including admission, the depth
    // bookkeeping and the `turn:summary` baselines, not just the phases. A throw from the setup below
    // used to skip the `finally` entirely — `pumpDepth` stuck above 0, the token still valid, every
    // later message queued with nothing to drain it — and surfaced as an unhandled rejection from
    // `admitRun` (which callers fire with `void`). The catch then finalizes as `error`.
    try {
      // A chain pump continues the SAME prompt: each `chat()` gets a fresh `maxIterations`
      // allowance, but the TURN's tool-phase budget must not reset. Read (and clear) the mark before the admission check below, which can
      // return — a refused chain pump must not leave the mark for the next real turn.
      const chained = this.pendingContinuesTurn;
      this.pendingContinuesTurn = false;
      // The queued-pump intent dies when the pump it described actually starts (or is refused).
      this.pendingStartsNewTurn = false;
      if (!chained) {
        this.turnPhases = 0;
        // A new turn's provider call ids are not the previous turn's. Provider ids are
        // request-scoped and reused (`call_0`), and the ledger is only cleared at the middleware's
        // phase boundaries — an Esc on a turn parked on an approval reaches none of them, so the
        // next turn's first call would inherit that turn's `skip`/`modifiedArgs` (a hook that
        // denied `write_file` would deny the new `read_file`, and `modifiedArgs` would rewrite a
        // DIFFERENT tool's arguments). A CHAINED pump must NOT clear: it resumes a call whose gate
        // already produced an outcome, and dropping it re-runs the hook at execution time.
        this.managed.clearToolBeforeHooks();
      }

      // Admission. A pump queued while another one was live can arrive AFTER that pump finished the
      // turn — an approval answered during `applyCommandSafetyPolicy` (an awaited CoreEnv call), or
      // an auto-mode batch landing late. Starting it anyway flips `completed` back to `running` and
      // spends a whole model call re-asking a transcript that already has its answer.
      //
      // Skip only a SETTLED transcript: one that ends in the model's reply. Everything that
      // legitimately continues passes — a new user message (the transcript ends with it), a settled
      // tool turn with no reply or a deferred/answered tool (`shouldKeepPumping`), any queued input
      // (`hasQueuedMessages`), and a wake (no prompt, so it passes by flag).
      const transcript = this.channel.getMessages();
      const settled = transcript.at(-1)?.role === "assistant";
      if (!options.startsNewTurn && settled && !this.shouldKeepPumping(transcript)) return;
      const epoch = this.lifecycleEpoch;
      // Local const for the body: keeps TS narrowing across the awaits, while the outer `token`
      // stays nullable for the catch/finally.
      const runToken = this.managed.run.beginRun();
      token = runToken;
      this.currentToken = runToken;
      this.pumpDepth += 1;
      // Baselines for `turn:summary`: the summary reports THIS pump's work, not the session totals.
      usageAtStart = this.managed.usage.snapshotTotal();
      costAtStart = this.managed.usage.getTotalCostUsd();
      toolCallsAtStart = countToolCalls(this.channel.getMessages());
      this.pumpBaselines = {
        startedAt: turnStart,
        usage: usageAtStart,
        cost: costAtStart,
        toolCalls: toolCallsAtStart,
        phases: 0,
      };

      this.managed.resetTurnLifecycle();
      // The TURN boundary for wire overrides: a widened multimodal strip must survive every tool
      // phase of this turn, but not cross into the next one (`runStreamWithRecovery` only clears the
      // attempt-scoped half). A `chained` pump CONTINUES the same turn (an approval / `ask_user`
      // answer, or a phase-budget continuation), so it must not clear the widened set — doing so made
      // the next phase re-send the media that had just been rejected.
      if (!chained) this.managed.run.resetWireOverrideForTurn();
      this.managed.clearPrepareAsContinuation();
      // A stale wake mark must not survive a pump that ends before its first model call.
      this.managed.clearPrepareAsNewTurn();
      this.managed.setError("");
      // Safe: skips approval-responded and valid input-complete (needed for `y` / tool-phase).
      this.applyCancelledIncompleteTools(false, { cause: "pump-start" });
      this.managed.statusController.prepareRunPhase(this.channel.getMessages());

      // The TURN's remaining budget, not the per-pump cap: a chain pump continues the prompt the
      // previous pump already spent phases on (see the cap check in the `keepPumping` branch).
      const phaseBudget = Math.max(0, MAX_TURN_TOOL_PHASES - this.turnPhases);
      for (let toolPhase = 0; toolPhase < phaseBudget; toolPhase++) {
        if (hasError) break;
        if (!runToken.isCurrent || epoch !== this.lifecycleEpoch) return;

        // Repair a settled background task whose part the previous phase's batched tool result
        // overwrote. This is the one boundary that is always after that write and always before the
        // next wire projection, so the model never sees the `running` handle for a finished run.
        reconcileSettledTaskParts(this.managed);

        let currentMessages = this.channel.getMessages();
        if (hasPendingInteraction(currentMessages, this.classifyClientTool)) break;

        if (toolPhase > 0) {
          const prepared = this.prepareContinuationPhase(currentMessages);
          if (!prepared.continue) break;
          currentMessages = prepared.messages;
        } else if (
          this.hasQueuedMessages() &&
          // Re-read, not the admission snapshot: the transcript may have settled differently while
          // the pending interaction above was resolved.
          currentMessages.at(-1)?.role === "assistant" &&
          // A settled TOOL turn is not a stopping point: its tools still have to run, and injecting
          // user text now would put it before the tool result. `prepareContinuationPhase` owns that
          // ordering from phase 1 on.
          !needsToolPhaseContinue(currentMessages, this.classifyClientTool)
        ) {
          // A chain pump admitted only because input was queued must deliver it BEFORE the first
          // model call. Previously phase 0 re-sent the settled transcript, the model answered a
          // question nobody asked, and only phase 1 drained the queue — one wasted call per chain.
          // Mirror `prepareContinuationPhase`'s policy (steer wins; follow-up only when no steer)
          // without marking a continuation: the turn now has a real prompt.
          this.drainQueuedInputIntoChannel();
          this.managed.clearPrepareAsNewTurn();
          currentMessages = this.channel.getMessages();
        } else if (options.startsNewTurn) {
          // Set at the last moment: a pump that stops on a pending interaction never reaches its
          // first model call, and the mark must not leak into the resume pump.
          this.managed.markNextPrepareAsNewTurn();
        }

        await this.executeStream(currentMessages, runToken);
        toolPhases = toolPhase + 1;
        if (this.pumpBaselines) this.pumpBaselines.phases = toolPhases;
        if (epoch !== this.lifecycleEpoch) return;
        this.emitToolPhase(toolPhase + 1);
        if (this.managed.getStatus() === "error") {
          hasError = true;
        }
        if (!runToken.isCurrent) {
          // Stream may have finalized truncated tool args after Esc — cancel again, but keep a
          // pending `ask_user` answerable (same rule as `interruptCurrentRun`).
          this.applyCancelledIncompleteTools(true, { cause: "abort" });
          this.persistMessages("pump-complete");
          return;
        }

        this.syncPlanModeFromMessages();

        // One authorization pass: auto/plan auto-approval, declarative requirements and
        // command-safety analysis are stages of the same decision.
        await this.approvalDecisions.authorizePendingApprovals();

        const after = this.channel.getMessages();
        if (hasPendingInteraction(after, this.classifyClientTool)) break;
        if (!this.shouldKeepPumping(after)) break;
      }

      // Accrue before the decision below: the `keepPumping` branch is what asks whether the turn
      // has any budget left, and it must see the phases this pump just spent. Inside the currency
      // check: an interrupted pump breaks out of the loop after `interruptCurrentRun` already zeroed
      // the counter for the turn it abandoned, so accruing outside would hand the abandoned turn's
      // phases to the CONTINUATION pump (which deliberately does not reset `turnPhases`).
      if (runToken.isCurrent) {
        this.turnPhases += toolPhases;
        this.syncPlanModeFromMessages();
        let messages = this.channel.getMessages();
        let waitingForUser = hasPendingInteraction(messages, this.classifyClientTool);
        let keepPumping = !waitingForUser && this.shouldKeepPumping(messages);
        // Prefer status already set by executeStream (error/abort) over message-derived waits.
        let outcomeKind = this.managed.runFinalizer.deriveChatOutcome({ hasError, waitingForUser });

        // The TURN's phase budget, across the chain. Without a ceiling a degenerate response
        // (a batch whose calls never settle, a stream that ends before its tools) handed off
        // forever, each pump with a full `maxIterations` allowance, so one prompt could spend an
        // unbounded number of model calls while every surface reported a fresh 1/max. Treated as a
        // FAILED turn and left to the shared tail below: that is what denies pending approvals,
        // settles the held tool calls and drains queued follow-ups. A hand-rolled `finalizeChat`
        // here skipped all three, leaving exactly the spinning rows this branch exists to stop.
        if (keepPumping && outcomeKind === "finished" && this.turnPhases >= MAX_TURN_TOOL_PHASES) {
          this.managed.setError(TURN_PHASE_BUDGET_MESSAGE);
          this.managed.emitEvent("session:diagnostic", {
            area: "session",
            level: "warn",
            message: TURN_PHASE_BUDGET_MESSAGE,
            details: { phases: this.turnPhases, budget: MAX_TURN_TOOL_PHASES },
          });
          keepPumping = false;
          outcomeKind = "error";
        }

        // A terminal turn has no unanswered questions. `deriveChatOutcome` ranks error above
        // waiting, so a stream that asked for approval and THEN failed used to end as `error`
        // with the approval still pending: the next user turn was admitted, saw a pending
        // approval, and returned from prepareRunPhase without ever calling the model — the
        // session looked dead until the stale prompt was answered or Esc was pressed.
        if (outcomeKind === "error" || outcomeKind === "aborted") {
          this.approvalDecisions.denyPendingApprovals(
            outcomeKind === "aborted" ? TOOL_CANCELLED_MESSAGE : TOOL_APPROVAL_ABANDONED_MESSAGE
          );
          messages = this.channel.getMessages();
          waitingForUser = hasPendingInteraction(messages, this.classifyClientTool);
        }

        // The stream ended while the tools/model still need work (an early end, not the budget —
        // that path cleared `keepPumping` above): chain another pump without finalizing the turn
        // (avoids stale "running" + trapped queues).
        if (keepPumping && outcomeKind === "finished") {
          this.managed.statusController.reconcileWithPolicy(messages, "during-run");
          this.persistMessages("pump-complete");
          this.admitRunDetached({ source: "chain", turn: "continue" });
          return;
        }

        // A settled turn cannot still be waiting on a tool the engine never ran. TanStack parks a
        // whole batch on its approval-gated call and holds every plain call beside it; when the
        // approval is answered (or the run ends before it) a held call can be left `input-complete`
        // with no result — no error, no output, so its row spins forever and the wire carries an
        // unanswered call. `waitingForUser === false` proves no later phase can produce that
        // result, so settle it: the model sees a cancelled result and can retry, and the UI stops
        // loading. A parked turn keeps its calls (the resume still owes them).
        //
        // This is not only a `finished` rule: an `error`/`aborted` turn has no later phase either,
        // and leaving a valid `input-complete` call behind meant the NEXT user turn continued that
        // tool phase — executing the failed turn's arguments (possibly a write).
        //
        // An `error` outcome is a failed run, not an operator stop: the held calls were never run
        // and nobody cancelled them, so they take the run-ended notice. `aborted` keeps the cancel
        // text (a user stop or a session switch ended the turn).
        // `settledWaiting` (a waiting verdict whose transcript has no pending interaction any more)
        // is finalized as `finished` below, so it is a settled turn too: leaving its held calls
        // behind let the next turn execute them. Only a real park (`waitingForUser`) keeps them.
        if (!waitingForUser) {
          this.applyCancelledIncompleteTools(true, {
            cause: "turn-end",
            ...(outcomeKind === "error" || outcomeKind === "waiting"
              ? { interrupted: true, reason: TOOL_RUN_ENDED_MESSAGE }
              : {}),
          });
          messages = this.channel.getMessages();
        }

        const effectiveKind = this.managed.runFinalizer.finalizeChat({
          kind: outcomeKind,
          messages,
          waitingForUser,
          phases: toolPhases,
          turnStartedAt: turnStart,
          usageBefore: usageAtStart,
          costBefore: costAtStart,
          toolCallsBefore: toolCallsAtStart,
          persist: () => this.persistMessages("pump-complete"),
        });
        finalized = true;

        // A queued follow-up written during a FAILED run (or a settled-waiting turn finalized as
        // finished) must not wait for the user to type again. The pump ended, and nothing else
        // drains the queue: `wakeForBackgroundCompletion` deliberately leaves an errored run alone,
        // and `interruptCurrentRun` (the abort path) clears its queue instead. Deliver each message
        // once; if the next run fails too the queue is already empty, so this cannot loop.
        const settledFailureLike = effectiveKind === "error" || (outcomeKind === "waiting" && !waitingForUser);
        if (settledFailureLike) this.drainQueuedInputAfterTurnEnd();
      }
    } catch (error) {
      // The loop's steps are not all pure bookkeeping: `applyCommandSafetyPolicy` awaits the
      // command analyzer over CoreEnv (a live HTTP call on a remote workspace), and
      // `syncPlanModeFromMessages` touches the plan controller. Letting a throw escape left
      // the turn unfinalized — status stuck at `running`, tool rows half-open, and an
      // unhandled rejection that the host's process guard turns into `exit(1)`. Finalize as
      // an error instead; a broken auxiliary step must not take the process with it.
      const normalized = toError(error);
      const message = normalized.message;
      // `token === null` = admission threw before any run began. There is no turn to close: a
      // `finalizeChat` here would report the session-lifetime baselines (usage/cost/toolCalls are
      // still zero) as this turn's summary, and emit a turn boundary that never opened. Surface the
      // failure as a status/error row only; the user message is already persisted.
      if (!finalized && (token === null || token.isCurrent)) {
        try {
          this.managed.setError(message);
          // One row: `onRunError` already emits `agent:stream-error`. The separate emit above it
          // produced two identical "Stream error: …" entries for one failure.
          this.managed.statusController.onRunError(message, normalized.stack);
          if (token !== null) {
            // Same terminal rule as the normal path: an error is not a wait, and it is not a user
            // cancellation either — this catch is an internal/stream failure.
            this.approvalDecisions.denyPendingApprovals(TOOL_APPROVAL_ABANDONED_MESSAGE);
            // …and it owes no tool result either. Without this the catch path finalized with a held
            // `input-complete` call still on the wire, so the next turn executed it. A pending
            // `ask_user` is the exception, exactly as on the normal path: the failure did not answer
            // the user's question, and cancelling it would make the session unanswerable.
            const stillWaiting = hasPendingInteraction(this.channel.getMessages(), this.classifyClientTool);
            if (!stillWaiting) {
              this.applyCancelledIncompleteTools(true, {
                cause: "stream-error",
                interrupted: true,
                reason: TOOL_RUN_ENDED_MESSAGE,
              });
            }
            this.managed.runFinalizer.finalizeChat({
              kind: "error",
              messages: this.channel.getMessages(),
              waitingForUser: stillWaiting,
              phases: toolPhases,
              turnStartedAt: turnStart,
              usageBefore: usageAtStart,
              costBefore: costAtStart,
              toolCallsBefore: toolCallsAtStart,
              persist: () => this.persistMessages("pump-complete"),
            });
            // Same handoff as the normal error tail: a queued follow-up must not wait for the user
            // to type again after an internal failure. Without it the message sat in the queue while
            // the session showed `error` (not wakeable) until another input arrived.
            if (!stillWaiting) this.drainQueuedInputAfterTurnEnd();
          }
        } catch {
          // Teardown is already failing; one more failure must not escape the pump.
        }
      }
    } finally {
      // A non-current (interrupted/superseded) pump must not decrement: the
      // interrupt owner already reset depth to 0, and the decrement would
      // otherwise steal depth from a newer pump. No Math.max guard needed.
      if (token !== null && token.isCurrent) {
        // Only the CURRENT pump may release the baselines: an interrupted pump already handed them
        // to `finalizeChat` (or cleared them), and a superseded one must not clear a newer pump's.
        this.pumpBaselines = null;
        this.pumpDepth -= 1;
        // The turn is over: no run is current any more. Without this the token stayed valid
        // after a normal completion, so `forceSubmit`'s `isCurrentRunValid()` fallback treated
        // an idle agent as running and aborted the settled turn's controller (cancelling the
        // finalize-time memory extraction it was still using).
        this.managed.run.invalidateCurrentRun();
        // A background job that finished between this pump's last `onConfig` and here had no model
        // call left to ride along with, and the registry's notification was refused ("a live pump
        // delivers it"). Re-check now that the pump is gone; the wake is refused again if the turn
        // ended parked on the user (`waiting` / `awaiting_user`), where delivery belongs to the
        // resume pump. No facade yet ⇒ nothing running ⇒ the check is a no-op.
        void this.managed.wakeForBackgroundWork();
      }
      // Forget the token this pump began. `shouldDeferQueue` reads a stale token as "a pump is
      // still unwinding" and short-circuits before the queued-pump / `compacting` / `waiting`
      // checks — correct only until this pump exits. Leaving the field set made that shortcut
      // permanent after the first turn, so a message typed during a later manual `/compact`
      // opened a turn beside the summarizer. Identity-checked: a newer pump may already own it.
      if (this.currentToken === token) this.currentToken = null;
    }
  }

  private async executeStream(messages: UIMessage[], token: RunToken): Promise<void> {
    // A run can outlive the session it belongs to: a session switch `stop()`s the pump, but a tool
    // that ignores the abort signal (extension/MCP) resolves later, after the target transcript has
    // been adopted into this same channel. `token.isCurrent` alone cannot cover that window — the
    // abandoned stream's own `onAbort` fires before this method checks anything — so capture the
    // generation BEFORE the span and re-check it on every terminal write.
    //
    // Generation only, deliberately NOT `isSessionSwitching`: a switch is "admitted" before it
    // stops the run (`resumeInner` drains persists first), and in that window this run is still the
    // live one. Treating the admission as staleness swallowed a real stream error (no `error`
    // status, no `agent:stream-error`, turn persisted as `finished`). The generation moves at the
    // COMMIT, which is exactly when writing here would hit the target transcript.
    const epoch = this.managed.captureEpoch();
    const isStaleSession = (): boolean => !epoch.isCurrent();
    const settleInterruptedFallback = (interrupted: boolean): void => {
      if (isStaleSession()) return;
      // Record the batch shape before the rows are settled: an abort of a degenerate response is
      // exactly the case whose cause must be attributable from the log.
      this.reportMalformedToolBatch(this.channel.getMessages());
      // `applyCancelledIncompleteTools` preserves a pending `ask_user` by default — the single
      // rule. This fallback used to pass no option and consequently undid the park the Esc path had
      // just established (status `awaiting_user` with no pending interaction, so every later
      // message was deferred to a pump that never started and Esc became a no-op).
      //
      // `interrupted` is for an abort-SHAPED failure (see `onAbortError`): the turn failed, so the
      // rows were not work the user cancelled and must not be labelled that way.
      this.applyCancelledIncompleteTools(true, {
        cause: "abort",
        ...(interrupted ? { interrupted: true, reason: TOOL_RUN_ENDED_MESSAGE } : {}),
      });
    };
    const applyAbortFallback = (): void => settleInterruptedFallback(false);
    // AbortController is created inside prepareForRun (via runAgentStream) and wired
    // directly into TanStack chat. Do not create a second controller here — that used
    // to leave ManagedAgent.abort() aborting a controller chat was not listening to.
    // Outcome finalization (path: "chat") stays in pumpToolPhases after the full loop.
    const result = await runManagedSpan({
      manager: this.manager,
      agentId: this.managed.id,
      messages,
      channel: this.channel,
      flagEmptyStream: true,
      abortErrorAsCancel: false,
      // Stop writing the moment this run stops being the current one. Without it an abort that
      // landed while a tool was still resolving let the stream keep appending to the channel AFTER
      // `finalizeChat` persisted the turn — rows the session file never received.
      isStale: () => !token.isCurrent,
      onAbort: applyAbortFallback,
      onAbortError: (message, error) => {
        if (isStaleSession() || !token.isCurrent || this.managed.getStatus() === "aborted") return;
        // Abort-shaped does NOT mean the user aborted: `isAbortedNow` already ruled out our
        // signal/status, so this turn failed and must finalize as `error` (no memory extraction).
        // The rows follow the same verdict: run-ended notice, never `Cancelled by user.`.
        this.managed.statusController.onExternalError(message, error?.stack);
        settleInterruptedFallback(true);
      },
      onEmpty: (message) => {
        if (isStaleSession() || !token.isCurrent || this.managed.getStatus() === "error") return;
        this.managed.statusController.onRunError(message);
      },
      onError: (message) => {
        // The one writer of a failed turn: `status-middleware` has no `onError` on purpose (the
        // engine's terminal hook runs while the stream unwinds, i.e. BEFORE the recovery loop decides
        // whether to retry, so a settle there reported a recovered attempt as failed). This handler
        // only ever sees a failure recovery gave up on. The guard below keeps a superseded or
        // already-settled run from being relabelled (`aborted`/`error` are terminal).
        if (
          isStaleSession() ||
          !token.isCurrent ||
          this.managed.getStatus() === "aborted" ||
          this.managed.getStatus() === "error"
        ) {
          return;
        }
        // Surface stream failures in status + `agent:stream-error` (not silent Completed). The event
        // is the single record: its log rule writes the error row, so logging here duplicated it.
        this.managed.statusController.onRunError(message);
      },
    });

    // The switch committed while this stream was unwinding: the transcript on the channel now
    // belongs to the target session, so neither the cancel marker nor status work here applies.
    if (isStaleSession()) return;
    if (!token.isCurrent || this.managed.getStatus() === "aborted") {
      applyAbortFallback();
      return;
    }
    if (result.aborted) return; // onAbort already applied the framework fallback
    // Record a degenerate response's shape on every surviving path (the abort path already did it
    // inside `applyAbortFallback`; a stale session must not write into the target).
    this.reportMalformedToolBatch(result.messages);
    if (result.errorMessage) {
      // onError / onAbortError / onEmpty already set the status and logged the fault. Reconciling
      // here would let a pending approval turn an empty-stream error back into `waiting`.
      // A truncated/stalled response still owes its rows a settlement — as an interruption, never
      // as a cancellation: the turn is ending as a failure no operator chose.
      if (result.truncated || result.stalled) {
        this.applyCancelledIncompleteTools(true, {
          cause: "stream-error",
          interrupted: true,
          reason: TOOL_RUN_ENDED_MESSAGE,
        });
      }
      return;
    }

    this.managed.statusController.reconcileWithPolicy(result.messages, "during-run");
  }

  /**
   * Emit one diagnostic when a response's tool-call batch looks malformed.
   *
   * A vendor-side placeholder response (dozens of `TOOL_CALL_START`s with no argument bytes, or one
   * tool repeated far past what a turn needs) is invisible in the transcript once settled: the rows
   * look like ordinary failures. The batch's size and names are the evidence an operator needs, and
   * they are recorded without any arguments.
   */
  private reportMalformedToolBatch(messages: UIMessage[]): void {
    const shape = describeToolCallBatch(messages, this.requiresArgumentsLookup());
    if (!shape.malformed) return;
    const key = shape.messageId;
    if (key) {
      if (this.reportedMalformedBatches.has(key)) return;
      this.reportedMalformedBatches.add(key);
      // Bounded: one entry per malformed response for the life of the controller.
      if (this.reportedMalformedBatches.size > 64) {
        const oldest = this.reportedMalformedBatches.values().next().value;
        if (oldest !== undefined) this.reportedMalformedBatches.delete(oldest);
      }
    }
    const names = shape.names.slice(0, 8).join(", ");
    const more = shape.names.length > 8 ? ", …" : "";
    this.managed.emitDiagnostic(
      "stream",
      `Malformed tool-call batch: ${shape.toolCalls} starts, ${shape.emptyArgs} with no arguments` +
        `${shape.repeated ? ", repeated tool names" : ""}${names ? ` (${names}${more})` : ""}`,
      { level: "warn", data: { toolCalls: shape.toolCalls, emptyArgs: shape.emptyArgs } }
    );
  }

  /**
   * Mark aborted/truncated tool calls so they stop loading and are not resumed
   * by the next pump. When {@link includeInFlight} (abort paths only), also
   * finalizes currently-executing tools as `complete` + user-cancel — this is the
   * framework fallback that lets extension/MCP tools benefit automatically even
   * if their execute never resolved before the run was torn down.
   */
  private applyCancelledIncompleteTools(
    includeInFlight = false,
    // ONE rule, defaulting on: a pending `ask_user` is a question addressed to the user, not work
    // this cleanup owns. The option existed because the abort fallback and `interruptCurrentRun`
    // disagreed, and the fallback silently undid the park the Esc path had just established. A
    // caller that genuinely wants to withdraw the question must say so explicitly.
    options: {
      preservePendingAskUser?: boolean;
      cause?: ToolSettleCause;
      /** Text written for the cancelled group (default: user cancel). */
      reason?: string;
      /** The run failed; settle the remainder with the interruption marker, not a cancel. */
      interrupted?: boolean;
    } = {}
  ): void {
    const current = this.channel.getMessages();
    const requiresArguments = this.requiresArgumentsLookup();
    const hasCancellable =
      hasTruncatedToolCalls(current, requiresArguments) ||
      hasCancellableIncompleteToolCalls(current, requiresArguments) ||
      (includeInFlight && hasInFlightToolCalls(current, requiresArguments));
    if (!hasCancellable) {
      // An abort before the first content/tool chunk can leave an empty assistant shell even though
      // there is nothing to settle. The caller persists right after this, so strip it here (only on
      // an actual change) instead of leaving a spinning row on disk. Later at pump-start there is no
      // materialized assistant message yet, so this cannot remove a live row.
      const cleaned = stripEmptyAssistantShells(current);
      if (cleaned.length !== current.length) this.channel.setMessages(cleaned);
      return;
    }
    // The settle itself reports which calls it changed: a second predicate copy here would decide
    // against the pre-mutation snapshot and drift from the settlement helper (it already had — the
    // abort path settled truncated calls the collector filtered out). These calls never produce
    // `agent:tool-end`/`agent:tool-error`, so this is the only timeline row that can explain a row
    // that stopped loading — and the two groups are reported separately, because a truncated
    // upstream response is NOT work the user cancelled.
    const settled = settleChatToolCalls(current, {
      reason: options.reason ?? TOOL_CANCELLED_MESSAGE,
      includeInFlight,
      requiresArguments,
      isClientTool: this.classifyClientTool,
      ...(options.interrupted ? { interrupted: true } : {}),
      ...((options.preservePendingAskUser ?? true) ? { preservePendingAskUser: true } : {}),
    });
    const toRef = (part: { id: string; name?: string }): ToolCallRef =>
      part.name ? { id: part.id, name: part.name } : { id: part.id };
    const calls = settled.cancelled.map(toRef);
    const truncatedCalls = settled.truncated.map(toRef);
    const cleaned = stripEmptyAssistantShells(settled.messages);
    this.channel.setMessages(cleaned);
    if (calls.length > 0 || truncatedCalls.length > 0) {
      this.managed.emitEvent("tool:settle", {
        cause: options.cause ?? "engine",
        includeInFlight,
        calls,
        count: calls.length,
        truncatedCalls,
        truncatedCount: truncatedCalls.length,
      });
    }
  }

  /**
   * Whether a tool's schema requires an input property, for `{}` truncation.
   *
   * Read from the live tool record (the registered definition, not a name table) through the same
   * `inputSchema` the runner sends to the provider. `undefined` when the schema cannot be asked, so
   * `{}` stays a valid call instead of being guessed at.
   */
  private requiresArgumentsLookup(): (toolName: string) => boolean | undefined {
    return (toolName) => toolSchemaRequiresArguments(this.managed.toolService.getToolsRecord()[toolName]?.inputSchema);
  }

  /**
   * Record one model tool phase's decision set.
   *
   * The log used to prove a call did NOT run (no `agent:tool-start`) but never say why. `held` is
   * TanStack's parked-sibling set (the plain calls beside an approval gate), `needsApproval` the
   * gate itself, `needsClient` a host-executed tool. Emitted only for phases that actually carried
   * calls, so a text-only turn adds no row.
   */
  private emitToolPhase(phase: number): void {
    // The LAST tool-bearing assistant, not simply the last assistant: a `chat()` that executes
    // pending tools and then asks the model for the reply ends with a text-only assistant message,
    // so "last assistant" would describe the wrong (empty) phase. Walk backward without copying the
    // transcript (`[...].reverse()` is O(n) on every phase).
    const messages = this.channel.getMessages();
    let assistant: UIMessage | undefined;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.role === "assistant" && message.parts.some(isToolCallPart)) {
        assistant = message;
        break;
      }
    }
    if (!assistant) return;
    const pending: ToolCallRef[] = [];
    const executed: ToolCallRef[] = [];
    const held: ToolCallRef[] = [];
    const approved: ToolCallRef[] = [];
    const needsApproval: ToolCallRef[] = [];
    const needsClient: ToolCallRef[] = [];
    for (const part of assistant.parts) {
      if (!isToolCallPart(part)) continue;
      const ref: ToolCallRef = part.name ? { id: part.id, name: part.name } : { id: part.id };
      if (part.output !== undefined || isSettledToolCallPart(part)) {
        executed.push(ref);
        continue;
      }
      pending.push(ref);
      if (part.approval?.needsApproval === true) {
        if (part.approval.approved === undefined) needsApproval.push(ref);
        else if (part.approval.approved === true) approved.push(ref);
        // A denied gate stays in `pending` only; the approval-resolved row carries the refusal.
        continue;
      }
      if (this.classifyClientTool(part.name) && part.state === "input-complete" && hasValidToolArguments(part)) {
        needsClient.push(ref);
        continue;
      }
      // A plain server call with complete args and no result is what the engine parks in its
      // `held` list while a sibling waits for approval. (A `task` here may already be running via
      // the eager pre-fork; it is still "no result yet", which is what this bucket names.)
      if (part.state === "input-complete" && hasValidToolArguments(part)) held.push(ref);
    }
    if (pending.length + executed.length === 0) return;
    // Assistant identity prefixes the signature: provider tool-call ids are request-scoped and
    // reused (`call_0`), so ids alone would suppress a LATER turn's identical-looking phase.
    const signature = [assistant.id, pending, executed, held, approved, needsApproval, needsClient]
      .map((value) => (typeof value === "string" ? value : value.map((ref) => ref.id).join(",")))
      .join("|");
    // A phase that executed pending tools and then produced the final text reports the SAME
    // assistant/call set; emitting again would print a duplicate row, not a second decision.
    if (signature === this.lastToolPhaseSignature) return;
    this.lastToolPhaseSignature = signature;
    this.managed.emitEvent("tool:phase", {
      phase,
      pending,
      pendingCount: pending.length,
      executed,
      executedCount: executed.length,
      held,
      heldCount: held.length,
      approved,
      approvedCount: approved.length,
      needsApproval,
      needsApprovalCount: needsApproval.length,
      needsClient,
      needsClientCount: needsClient.length,
    });
  }

  private persistMessages(reason: SessionSaveReason): void {
    const messages = this.channel.getMessages();
    if (messages.length > 0) {
      this.managed.maybeSaveSessionUIMessages(messages, reason);
    }
  }

  /** Extract ## Plan / [DONE:n] from the latest assistant text while plan mode is active. */
  private syncPlanModeFromMessages(): void {
    if (this.managed.getModeState().snapshot().planPhase === "off") return;
    const text = extractAssistantText(this.channel.getMessages());
    if (text) this.managed.planMode.onAssistantText(text);
  }
}
