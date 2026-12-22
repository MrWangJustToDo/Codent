/**
 * Explore/internal task adapter — spawns and executes context-isolated subagents through the
 * shared managed span. Task-result projection and progress-summary remain explore concerns;
 * the helper owns the managed stream span.
 */

import { modelMessagesToUIMessages } from "@tanstack/ai";

import { isSettledCompletion } from "../../runtime-types/agent-state.js";
import { generateId } from "../../utils/generate-id.js";
import { ensureUIChannel } from "../run/run-agent-skeleton.js";
import { runManagedSpan } from "../run/run-span.js";
import { stripEmptyAssistantShells } from "../stream/empty-assistant-shell.js";
import { settleChatToolCalls, toolSchemaRequiresArguments } from "../stream/incomplete-tool-calls.js";
import { agentStreamKey } from "../stream-hub";
import { clientToolClassifier } from "../tools/catalog/tool-names.js";

import { BEGIN_SUMMARY_TOOL_NAME } from "./begin-summary-tool.js";
import { buildExploreSystemPrompt } from "./explore-prompt.js";
import { captureStreamFinishReason } from "./run-stats.js";
import { EMPTY_SUMMARY } from "./subagent-output.js";
import { beginTaskRun, enterTaskPhase, getTaskRunState } from "./subagent-runs.js";
import { resolveSubagentStopReason, subagentStopNotice } from "./subagent-stop-reason.js";
import { finalizeSubagentTask, subagentPreviewOutput } from "./task-result.js";
import { SUBAGENT_DEFAULT_MAX_ITERATIONS } from "./types.js";

import type { TaskRunTerminalPhase } from "./task-run-state.js";
import type { SubagentConfig, SubagentResult, SubagentRunDeps } from "./types.js";
import type { AgentProfileId } from "../../runtime-types/agent-profile.js";
import type { AgentManager } from "../../runtime-types/hosts.js";
import type { ModelMessage, StreamChunk, UIMessage as TanStackUIMessage, UIMessage } from "@tanstack/ai";

/**
 * Runs a subagent with fresh context to complete a delegated task.
 */
export async function runSubagent(config: SubagentConfig, deps: SubagentRunDeps): Promise<SubagentResult> {
  return executeSubagentRun(config, deps.manager);
}

/**
 * Result for an abort that landed before the child could start (or just after spawn).
 *
 * The stop reason comes from the SIGNAL, not a constant: this branch is only reached once the caller
 * already inspected `abortSignal.reason` (`retainsAbortedPreview`), so hard-coding `parent-run` wrote
 * "[Task stopped with its parent run.]" for a user Esc and for a destroy — the exact misattribution
 * `subagent-stop-reason.ts` exists to end, and it went into the parent model's context.
 */
function abortedBeforeStartResult(
  subagentId: string,
  profile: AgentProfileId,
  maxIterations: number,
  reason: unknown
): SubagentResult {
  const stopReason = resolveSubagentStopReason({ aborted: true, reason });
  return {
    subagentId,
    profile,
    output: subagentStopNotice(stopReason),
    truncated: false,
    iterations: 0,
    maxIterations,
    durationMs: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, billedInputTokens: 0 },
    reachedLimit: false,
    incomplete: false,
    aborted: true,
    stopReason,
  };
}

/** A user cancel keeps the task preview; lifecycle/session aborts discard a just-spawned child. */
function retainsAbortedPreview(reason: unknown): boolean {
  return reason === "user-cancelled" || reason === "user";
}

async function executeSubagentRun(config: SubagentConfig, manager: AgentManager): Promise<SubagentResult> {
  const {
    subagentId: customId,
    profile: profileId,
    prompt,
    description = "subtask",
    parentAgentId,
    parentTaskToolCallId,
    systemPrompt: customSystemPrompt,
    tools: customTools,
    maxIterations = SUBAGENT_DEFAULT_MAX_ITERATIONS,
    maxOutputLength,
    abortSignal,
    autoDestroy = true,
    aggregateUsageToParent = true,
    initialMessages,
    compactSummaryStream,
  } = config;

  // Required at the type level; a JS/embedded caller can still omit it. Fail before spawning a
  // child instead of producing a broken summary after the run.
  if (typeof maxOutputLength !== "number" || Number.isNaN(maxOutputLength) || maxOutputLength < 0) {
    throw new Error(`runSubagent: maxOutputLength is required (got ${String(maxOutputLength)})`);
  }

  const effectiveProfileId = profileId ?? "explore";
  // A task row is a property of the caller's tool call, not a separate policy: internal
  // workers never project, and a non-internal child with a parent task id does.
  const projectsToTask = effectiveProfileId !== "internal" && Boolean(parentTaskToolCallId);
  const taskCallId = projectsToTask ? parentTaskToolCallId : undefined;
  const subagentId = customId ?? generateId("subagent", { exists: (id) => manager.getAgent(id) != null });
  const systemPrompt = customSystemPrompt ?? buildExploreSystemPrompt(maxIterations);

  const parentManaged = manager.getAgent(parentAgentId);
  if (!parentManaged) {
    throw new Error(`Parent agent not found: ${parentAgentId}`);
  }
  // Capture the hub generation before spawning: a session switch during spawn must make this
  // producer stale, not let it adopt the new session's generation.
  const summaryGeneration = parentManaged.getStreamHub().getGeneration();
  // Same rule for the session identity: a background child can settle after the parent switched,
  // and its usage must not be booked to (or its part written into) the target session.
  const parentEpoch = parentManaged.captureEpoch();
  const parentRunId = parentManaged.getCurrentRunId();
  if (abortSignal?.aborted) {
    return abortedBeforeStartResult(subagentId, effectiveProfileId, maxIterations, abortSignal.reason);
  }

  const subagent = await manager.spawnSubagent(
    parentAgentId,
    {
      name: `subagent-${description}`,
      profileId: effectiveProfileId,
      systemPrompt,
      maxIterations,
      ...(customTools !== undefined ? { subagentTools: customTools } : {}),
    },
    // The id is core's to assign (`subagent_…`) — passed as the internal channel, not as config.
    subagentId,
    // Stamp the parent task call id on the child's log scope at construction time, before
    // build-time diagnostics (`setModelInfo`, extension activation) are emitted.
    taskCallId ? { taskCallId } : {}
  );

  // If the abort landed OR the parent's session moved on while spawnSubagent was awaiting, the
  // child already exists. A user cancel keeps the task preview; a session switch / lifecycle abort
  // discards the just-spawned child, because it would otherwise survive into the new session's
  // subtask catalog and emit its lifecycle events with the new session scope.
  const epochStale = !parentEpoch.isCurrent();
  const userCancelPreview = abortSignal?.aborted && retainsAbortedPreview(abortSignal.reason);
  if (epochStale || (abortSignal?.aborted && !userCancelPreview)) {
    try {
      manager.destroyAgent(subagentId);
    } catch {
      // Cleanup must never mask the abort.
    }
    return abortedBeforeStartResult(
      subagentId,
      effectiveProfileId,
      maxIterations,
      abortSignal?.aborted ? abortSignal.reason : "session-switch"
    );
  }

  // link task to agent, for unstable input
  subagent.parentTaskId = taskCallId;
  subagent.log.setScope({
    profile: effectiveProfileId,
    agentId: subagent.id,
    ...(taskCallId ? { taskCallId } : {}),
  });

  // Task-level phase machine: authoritative running → summary transitions. The child id is the
  // ownership token: a reused tool-call id replaces the previous invocation's state instead of
  // inheriting its terminal phase / spawn run id. A child whose session moved on while spawn was
  // awaiting must not register a stale task state into the new session's registry.
  const taskState =
    taskCallId && parentEpoch.isCurrent() ? beginTaskRun(parentManaged, taskCallId, subagentId) : undefined;

  const subagentManaged = manager.getAgent(subagentId);
  if (!subagentManaged) {
    throw new Error(`Subagent not found: ${subagentId}`);
  }
  // A child run is its own run for timeline slicing: the envelope resolver reads `runId` from the
  // child agent. The old seam stamped every entry while the PARENT's run was set; the convergence
  // removed that state, and without this the child's rows have no `run` at all.
  subagentManaged.setCurrentRunId(generateId("run"));

  // Any throw after spawn (stream failure, finalize error, summarizer crash) must
  // not leave the subagent registered when autoDestroy was requested.
  let subagentRunCompleted = false;
  const runStartedAt = Date.now();
  try {
    const messages: ModelMessage[] = [...(initialMessages ?? []), { role: "user", content: prompt }];

    const userUIMessage: TanStackUIMessage = {
      id: generateId("msg"),
      role: "user",
      parts: [{ type: "text", content: prompt }],
      createdAt: new Date(),
    };

    // Always attach a channel (durable message SoT). The parent-row projection is selected by
    // `taskCallId`, not by a separate UI policy.
    // Context injection is handled by the shared turn-context middleware (subagent kind
    // whitelist: current_date / git_status / project_instructions) — no manual seed here.
    // Internal callers (compaction) hand over a ModelMessage history; seed the channel with its
    // UI form so the compaction middleware's channel projection does not discard it.
    const channel = ensureUIChannel(subagentManaged, {
      initialMessages: [...(initialMessages?.length ? modelMessagesToUIMessages(initialMessages) : []), userUIMessage],
    });

    const summaryHub = projectsToTask || compactSummaryStream ? parentManaged.getStreamHub() : undefined;
    const compactId = compactSummaryStream?.compactId;
    const compactLabel = compactSummaryStream?.label;
    const compactEpoch = compactSummaryStream?.epoch;

    const isCurrentTask = (): boolean =>
      !taskCallId ||
      (taskState !== undefined && parentEpoch.isCurrent() && getTaskRunState(parentManaged, taskCallId) === taskState);

    /**
     * One-way running → terminal transition + telemetry (no-op once in that phase).
     * Ownership is checked through the registry: an old child whose tool-call id was reused by a
     * newer task can neither advance that task's phase nor emit its phase event.
     */
    const enterPhase = (phase: TaskRunTerminalPhase) => {
      if (!taskCallId || !taskState || !isCurrentTask()) return;
      if (
        enterTaskPhase(parentManaged, taskCallId, phase, {
          state: taskState,
          ownerId: subagentId,
          epoch: parentEpoch,
        })
      ) {
        subagent.emitEvent(
          "subagent:phase",
          { subagentId, phase, parentTaskToolCallId: taskCallId },
          { parentId: parentAgentId }
        );
      }
    };
    /** `begin_summary` call site — the subagent is writing its own report. */
    const enterSummaryPhase = () => enterPhase("summary");

    subagent.emitEvent(
      "subagent:created",
      { subagentId, parentTaskToolCallId: taskCallId },
      { parentId: parentAgentId }
    );
    subagent.emitEvent(
      "subagent:started",
      { subagentId, description, parentTaskToolCallId: taskCallId },
      { parentId: parentAgentId }
    );

    subagentManaged.resetTurnLifecycle();

    let output = EMPTY_SUMMARY;
    let aborted = false;
    /** The run died (not a cancel). Terminal, reported as `incomplete` — never thrown. */
    let failed = false;
    let errorMessage: string | undefined;
    let finishReason: string | null = null;
    /** Engine verdict: `true` when it refused another model call; absent otherwise. */
    let loopStopped: boolean | undefined;
    let previewMessages: UIMessage[] = [];

    // Same-epoch follow-up pass: continue the banner with a phase separator
    // instead of resetting it (the channel skips its reset for same epochs).
    if (summaryHub && compactId && compactEpoch) {
      const key = agentStreamKey("compact", compactId);
      if (summaryHub.getSnapshot(key)?.epoch === compactEpoch) {
        summaryHub.append(key, compactLabel ? `\n\n[${compactLabel}]\n` : "\n\n", {
          epoch: compactEpoch,
          ...(summaryGeneration !== undefined ? { generation: summaryGeneration } : {}),
        });
      }
    }

    const result = await runManagedSpan({
      manager,
      agentId: subagentId,
      abortErrorAsCancel: true,
      // A cancelled child stops appending: the run is over, and the settle below replaces its
      // incomplete tool rows. (Root's `isStale` additionally guards a replaced transcript; a child's
      // preview is kept, so a CANCELLED signal is the whole condition here.)
      isStale: () => abortSignal?.aborted === true,
      messages,
      abortSignal,
      channel,
      ...(taskCallId ? { parentTaskToolCallId: taskCallId } : {}),
      summaryHub,
      compactId,
      compactLabel,
      compactEpoch,
      ...(summaryGeneration !== undefined ? { summaryGeneration } : {}),
      transformStream: (stream) =>
        captureStreamFinishReason(
          tapTextDeltas(
            tapBeginSummary(stream, taskCallId ? () => enterSummaryPhase() : undefined),
            config.onTextDelta
          ),
          (info) => {
            finishReason = info.finishReason;
            loopStopped = info.loopStopped;
          }
        ),
      // Outcome applied below — abort ends the stream without throwing, so we must
      // not hardcode `finished` (that would clobber `aborted` / skip cancel notice).
      onAbort: () => {
        // A hook that fires after the child already reached a settled completion (or a late
        // parent Esc) must not relabel a finished child as cancelled.
        const state = subagentManaged.getAgentState?.();
        const completed = state !== undefined && isSettledCompletion(state);
        if (!completed) aborted = true;
      },
      onError: (message) => {
        failed = true;
        errorMessage = message;
        subagentManaged.statusController.onRunError(message);
      },
    });

    previewMessages = result.messages;
    // The helper normalizes the shared abort/error classification. An abort OUTRANKS a captured
    // fault: an Esc that lands as the provider errors must read as a STOP, not a failure. The
    // caller's signal is checked too: a pre-spawn abort can terminate the stream without the
    // child's own RunCoordinator status flipping.
    // An abort that lands AFTER the child produced its final answer must not relabel the run: the
    // signal is the PARENT's, and this stream can finish just before an Esc reaches it. Only an
    // unfinished child (no `completed` verdict of its own) reads as cancelled.
    const childState = subagentManaged.getAgentState?.();
    const childCompleted = childState !== undefined && isSettledCompletion(childState);
    aborted = aborted || (result.aborted && !childCompleted) || (abortSignal?.aborted === true && !childCompleted);
    if (childCompleted) aborted = false;
    if (aborted) {
      failed = false;
      errorMessage = undefined;
      // Root settles its tool rows on every abort boundary (`applyCancelledIncompleteTools`); the
      // child had no equivalent, so its preview kept spinning until the session switch destroyed it.
      // One terminal settle on the child's own channel, with the same stop notice the task reports.
      // Same source `finalizeSubagentTask` reads: the caller's signal, else the child's own (a
      // serial fallback passes no caller signal, and the two notices must not disagree).
      const stopReason = resolveSubagentStopReason({
        aborted: true,
        reason: abortSignal?.reason ?? subagentManaged.getAbortSignal?.()?.reason,
      });
      const settled = settleChatToolCalls(channel.getMessages(), {
        reason: subagentStopNotice(stopReason),
        includeInFlight: true,
        requiresArguments: (name) => toolSchemaRequiresArguments(subagentManaged.getToolInputSchema?.(name)),
        isClientTool: clientToolClassifier(subagentManaged),
      });
      if (settled.cancelled.length > 0 || settled.truncated.length > 0) {
        channel.setMessages(stripEmptyAssistantShells(settled.messages));
        const toRef = (part: { id: string; name?: string }) =>
          part.name ? { id: part.id, name: part.name } : { id: part.id };
        subagentManaged.emitEvent("tool:settle", {
          cause: "abort",
          includeInFlight: true,
          calls: settled.cancelled.map(toRef),
          count: settled.cancelled.length,
          truncatedCalls: settled.truncated.map(toRef),
          truncatedCount: settled.truncated.length,
        });
      }
      previewMessages = channel.getMessages();
    }
    output = subagentPreviewOutput(previewMessages);

    const taskResult = await finalizeSubagentTask({
      subagentId,
      profile: effectiveProfileId,
      parentAgentId,
      ...(taskCallId ? { parentTaskToolCallId: taskCallId } : {}),
      prompt,
      previewMessages,
      output,
      aborted,
      failed,
      ...(errorMessage ? { errorMessage } : {}),
      finishReason,
      ...(loopStopped !== undefined ? { loopStopped } : {}),
      maxIterations,
      maxOutputLength,
      runStartedAt,
      ...(abortSignal?.reason !== undefined ? { abortReason: abortSignal.reason } : {}),
      subagentManaged,
      parentManaged,
      parentEpoch,
      ...(parentRunId !== null ? { parentRunId } : { parentRunId: null }),
      manager,
      aggregateUsageToParent,
      customTools: customTools !== undefined,
      ...(summaryGeneration !== undefined ? { summaryGeneration } : {}),
      ...(abortSignal ? { abortSignal } : {}),
      channel,
      enterPhase,
      isCurrentTask,
      spawn: runSubagent,
    });

    if (autoDestroy) {
      manager.destroyAgent(subagentId);
    }

    subagentRunCompleted = true;
    return taskResult;
  } finally {
    // The child is usually destroyed here (`autoDestroy`); clearing keeps a retained preview from
    // reporting the finished run as still current.
    subagentManaged.setCurrentRunId(null);
    if (!subagentRunCompleted && autoDestroy) {
      try {
        manager.destroyAgent(subagentId);
      } catch {
        // Cleanup must never mask the original failure.
      }
    }
  }
}

/**
 * Forward assistant text deltas to an observer while passing chunks through.
 * Used by the progress-summary fallback to mirror side-LLM output into the
 * task summary UI while it generates.
 */
async function* tapTextDeltas(
  stream: AsyncIterable<StreamChunk>,
  onTextDelta?: (delta: string) => void
): AsyncIterable<StreamChunk> {
  if (!onTextDelta) {
    yield* stream;
    return;
  }
  for await (const chunk of stream) {
    if (chunk.type === "TEXT_MESSAGE_CONTENT" && typeof chunk.delta === "string") {
      onTextDelta(chunk.delta);
    }
    yield chunk;
  }
}

/**
 * Flip the task phase machine to `summary` when the subagent calls
 * `begin_summary` — one-way, authoritative, no message re-scanning.
 */
async function* tapBeginSummary(
  stream: AsyncIterable<StreamChunk>,
  onBeginSummary?: () => void
): AsyncIterable<StreamChunk> {
  if (!onBeginSummary) {
    yield* stream;
    return;
  }
  for await (const chunk of stream) {
    if (chunk.type === "TOOL_CALL_START" && chunk.toolCallName === BEGIN_SUMMARY_TOOL_NAME) {
      onBeginSummary();
    }
    yield chunk;
  }
}
