/**
 * Explore task result projection.
 *
 * The managed-span helper owns the stream/abort/error span; this module owns what a *task* does with
 * the resulting messages: detached finalization, stop notices, run statistics, the progress-summary
 * fallback, usage aggregation, and the parent lifecycle index. Keeping it out of `run-subagent`
 * leaves the runner as spawn + span + cleanup.
 */

import { reportedRunTokens } from "../../runtime-types/token-usage.js";
import { extractAssistantText } from "../stream/extract-assistant-text.js";
import { agentStreamKey } from "../stream-hub";

import { isProgressSummaryEligible, summarizeProgress, type SummarizerSpawn } from "./progress-summary.js";
import { deriveSubagentRunStats, hasBeginSummaryCall } from "./run-stats.js";
import { EMPTY_SUMMARY, truncateSummary } from "./subagent-output.js";
import {
  applySubagentFailureNotice,
  applySubagentStopNotice,
  resolveSubagentStopReason,
} from "./subagent-stop-reason.js";

import type { SubagentStopReason } from "./subagent-stop-reason.js";
import type { TaskRunTerminalPhase } from "./task-run-state.js";
import type { SubagentResult } from "./types.js";
import type { AgentProfileId } from "../../runtime-types/agent-profile.js";
import type { Epoch } from "../../runtime-types/epoch.js";
import type { AgentManager, ManagedAgent } from "../../runtime-types/hosts.js";
import type { AgentUIChannel } from "../ui/ui-channel.js";
import type { UIMessage } from "@tanstack/ai";

export interface FinalizeSubagentTaskInput {
  subagentId: string;
  profile: AgentProfileId;
  parentAgentId: string;
  parentTaskToolCallId?: string;
  prompt: string;
  previewMessages: UIMessage[];
  output: string;
  aborted: boolean;
  failed: boolean;
  errorMessage?: string;
  finishReason: string | null;
  /**
   * Step-budget verdict from the terminal chunk (`@tanstack/ai` >= 1.3 stamps this only as `true`;
   * absence means the engine reported no early stop).
   */
  loopStopped?: boolean;
  maxIterations: number;
  /** Character budget for the returned summary; `SUBAGENT_NO_TRUNCATE` keeps it whole. */
  maxOutputLength: number;
  runStartedAt: number;
  /** Caller abort reason (pre-fork parent run); the child's own reason is read as a fallback. */
  abortReason?: unknown;
  subagentManaged: ManagedAgent;
  parentManaged: ManagedAgent;
  /** Session/run identity captured when this child was spawned; stale results are not booked. */
  parentEpoch: Epoch;
  /** Parent run id captured at spawn (null when none) for post-turn persistence attribution. */
  parentRunId?: string | null;
  manager: AgentManager;
  aggregateUsageToParent: boolean;
  customTools: boolean;
  channel: AgentUIChannel;
  /** Hub generation captured at run start; stale progress-summary writes are ignored. */
  summaryGeneration?: number;
  /** Run abort signal; stops an in-flight progress-summary after a session switch. */
  abortSignal?: AbortSignal;
  enterPhase: (phase: TaskRunTerminalPhase) => void;
  /** Whether this child still owns the parent task call (reused tool-call ids replace state). */
  isCurrentTask?: () => boolean;
  spawn: SummarizerSpawn;
}

/** Apply the task-result projection after the managed span has completed. */
export async function finalizeSubagentTask(input: FinalizeSubagentTaskInput): Promise<SubagentResult> {
  const {
    subagentId,
    profile,
    parentAgentId,
    parentTaskToolCallId,
    prompt,
    previewMessages,
    output,
    aborted,
    failed,
    errorMessage,
    finishReason,
    loopStopped,
    maxIterations,
    maxOutputLength,
    runStartedAt,
    abortReason,
    subagentManaged,
    parentManaged,
    parentEpoch,
    parentRunId,
    manager,
    aggregateUsageToParent,
    customTools,
    channel,
    summaryGeneration,
    abortSignal,
    enterPhase,
    isCurrentTask,
    spawn,
  } = input;
  const taskCurrent = (): boolean => isCurrentTask?.() !== false;

  if (failed) {
    try {
      channel.failRun(errorMessage);
    } catch {
      // panel cleanup must never mask the terminal outcome
    }
  }

  const stopReason: SubagentStopReason = resolveSubagentStopReason({
    aborted,
    reason: abortReason ?? subagentManaged.getAbortSignal()?.reason,
  });
  const outcomeKind = aborted ? "aborted" : failed ? "error" : "finished";
  // Read the engine's own turn count BEFORE finalizing: `finalizeDetached` clears the retained
  // iteration progress, so reading it afterwards always returned 0 and the stats fell back to the
  // message-derived count — which undercounts a final text-only turn and can hide a budget cutoff.
  const observedIterations = subagentManaged.readIteration();
  // Capture the child run id before `finalizeDetached` clears it in a microtask. The optional
  // progress-summary await below lets that microtask run, so terminal events emitted afterwards
  // would otherwise lose the run they belong to.
  const subagentRunId = subagentManaged.getCurrentRunId();
  subagentManaged.runFinalizer.finalizeDetached({
    kind: outcomeKind,
    messages: previewMessages,
    ...(failed && errorMessage ? { errorMessage } : {}),
  });

  const noticed = aborted
    ? applySubagentStopNotice(output, stopReason)
    : failed
      ? applySubagentFailureNotice(output, errorMessage)
      : output;
  let { summary: finalOutput, truncated } = truncateSummary(noticed, maxOutputLength);

  const runStats = deriveSubagentRunStats({
    messages: previewMessages,
    maxIterations,
    finishReason,
    ...(loopStopped !== undefined ? { loopStopped } : {}),
    output: finalOutput,
    aborted,
    status: subagentManaged.getStatus(),
    observedIterations,
  });
  const statusFlags = {
    iterations: runStats.iterations,
    maxIterations: runStats.maxIterations,
    reachedLimit: runStats.reachedLimit,
    incomplete: runStats.incomplete,
  };

  const taskStream = Boolean(parentTaskToolCallId && parentManaged.getStreamHub());
  const summaryCurrent = !taskStream || parentManaged.getStreamHub().isCurrentGeneration(summaryGeneration);

  if (
    summaryCurrent &&
    taskCurrent() &&
    !customTools &&
    isProgressSummaryEligible(
      statusFlags.incomplete,
      statusFlags.reachedLimit,
      finalOutput,
      hasBeginSummaryCall(previewMessages),
      failed
    )
  ) {
    // The fallback salvages failed runs as well as budget cutoffs. Its existence is not
    // evidence of a limit: preserve the cause that made this run incomplete.
    enterPhase(failed ? "error" : "limit");
    const hub = taskStream ? parentManaged.getStreamHub() : undefined;
    if (hub && parentTaskToolCallId) {
      hub.reset({
        source: "task",
        toolCallId: parentTaskToolCallId,
        ...(summaryGeneration !== undefined ? { generation: summaryGeneration } : {}),
      });
    }
    const summaryKey = parentTaskToolCallId ? agentStreamKey("task", parentTaskToolCallId) : "";
    const onDelta =
      hub && parentTaskToolCallId
        ? (delta: string) => {
            hub.append(summaryKey, delta, {
              ...(summaryGeneration !== undefined ? { generation: summaryGeneration } : {}),
            });
          }
        : undefined;
    const progressSummary = await summarizeProgress(
      previewMessages,
      parentAgentId,
      manager,
      spawn,
      prompt,
      onDelta ? { onDelta } : undefined,
      (error) =>
        subagentManaged.emitEvent(
          "subagent:progress-summary-error",
          {
            subagentId,
            parentAgentId,
            ...(parentTaskToolCallId ? { parentTaskToolCallId } : {}),
            error,
          },
          { parentId: parentAgentId, ...(subagentRunId ? { runId: subagentRunId } : {}) }
        ),
      abortSignal
    );
    // A session switch can land while the summarizer is running. Do not write the old task's
    // report into the new transcript or count its usage there.
    const progressCurrent =
      (!taskStream || parentManaged.getStreamHub().isCurrentGeneration(summaryGeneration)) && taskCurrent();
    if (hub && parentTaskToolCallId && progressCurrent) {
      hub.end(summaryKey, summaryGeneration);
    }
    if (progressSummary && progressCurrent) {
      const truncatedResult = truncateSummary(progressSummary, maxOutputLength);
      finalOutput = truncatedResult.summary;
      truncated = truncatedResult.truncated;
    }
  }

  const usage = subagentManaged.usage.getTotal();
  const billedInputTokens = subagentManaged.usage.getBilledInputTokens();
  const durationMs = Math.max(0, Date.now() - runStartedAt);
  // Two different questions: the parent epoch answers "same session" (a background task may
  // settle after a switch), the hub generation answers "same task stream" (a re-opened preview).
  const usageCurrent =
    parentEpoch.isCurrent() && (!taskStream || parentManaged.getStreamHub().isCurrentGeneration(summaryGeneration));

  if (aggregateUsageToParent && usageCurrent) {
    // The child's billed-prompt sum travels with its totals: the parent cannot recover it from the
    // aggregate (the same reason `restoreTotals` takes it explicitly).
    parentManaged.usage.addTotalWithCost(
      usage,
      subagentManaged.usage.getTotalCostUsd(),
      subagentManaged.usage.getBilledInputTokens()
    );
    // A background task can settle while no turn will persist it (wake is refused for aborted /
    // error / planning). Write the state now so the cost is not lost until the user types.
    parentManaged.persistSession({ runId: parentRunId ?? null });
  }

  // Run facts every terminal branch carries: a failed or cancelled child spent the same tokens and
  // wall-clock as a completed one, and the log's cost reconciliation sums these rows.
  const runFacts = {
    iterations: statusFlags.iterations,
    maxIterations: statusFlags.maxIterations,
    durationMs,
    // Flat, and the ONLY copy: a nested `usage` object was carried alongside these three fields and
    // summarized to `usageBytes` + a 200-char preview by the log, so every reader with a numeric
    // question already used the flat form. `totalTokens` comes from the one helper so the event and
    // the `task` result cannot disagree (`usage.totalTokens` omits the cached prompt).
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    totalTokens: reportedRunTokens(usage, billedInputTokens),
    costUsd: subagentManaged.usage.getTotalCostUsd(),
  };

  subagentManaged.emitEvent(
    aborted || failed ? "subagent:error" : "subagent:completed",
    failed
      ? { subagentId, parentTaskToolCallId, error: errorMessage, ...runFacts }
      : aborted
        ? {
            cancelled: true,
            stopReason,
            subagentId,
            parentTaskToolCallId,
            error: finalOutput,
            ...runFacts,
          }
        : {
            subagentId,
            parentTaskToolCallId,
            summary: finalOutput,
            ...runFacts,
          },
    { parentId: parentAgentId, ...(subagentRunId ? { runId: subagentRunId } : {}) }
  );

  return {
    subagentId,
    profile,
    output: finalOutput,
    truncated,
    iterations: statusFlags.iterations,
    maxIterations: statusFlags.maxIterations,
    durationMs,
    usage: {
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      totalTokens: reportedRunTokens(usage, billedInputTokens),
      billedInputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    },
    reachedLimit: statusFlags.reachedLimit,
    incomplete: statusFlags.incomplete,
    aborted,
    ...(aborted ? { stopReason } : {}),
  };
}

/** Extract the assistant summary from a child channel. */
export function subagentPreviewOutput(messages: UIMessage[]): string {
  return extractAssistantText(messages, { omitCommentary: true }) || EMPTY_SUMMARY;
}
