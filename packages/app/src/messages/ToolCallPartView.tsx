import { BUILTIN_TOOL_NAMES } from "@codent/core";
import { Box, Text } from "ink";
import { memo } from "react";

import { HalfLinePaddedBox } from "../components/HalfLinePaddedBox.js";
import { useTranscriptDisplayMode } from "../context/transcript-display-context.js";
import { useSize } from "../hooks";
import { useSummaryStream } from "../hooks/use-summary-stream.js";
import { useTask } from "../hooks/use-task.js";
import { useToolElapsed } from "../hooks/use-tool-elapsed.js";
import { BG, COLORS } from "../theme/colors.js";
import { formatUsageBrief, resolvePromptTokens } from "../utils/format-usage.js";
import {
  buildToolHeader,
  clampHeaderInput,
  DURATION_THRESHOLD_MS,
  formatDuration,
  formatToolInput,
  getDurationMs,
  getInlineSummary,
  getToolCallColor,
  isBudgetCutoffTaskPhase,
  LIVE_DURATION_THRESHOLD_MS,
} from "../utils/format.js";
import { isTaskRowLive } from "../utils/task-subagent.js";
import {
  getUiToolState,
  isCancelledToolCall,
  isInterruptedToolOutput,
  isToolExecuting,
  parseToolInput,
} from "../utils/tool-part.js";
import { isBuiltinTool } from "../utils/tool-presentation.js";

import { StreamingOutputView } from "./StreamingOutputView.js";
import { SummaryStreamView } from "./SummaryStreamView.js";
import { formatTaskTurns } from "./task-turns.js";
import { ToolInputView } from "./ToolInputView.js";
import { ToolOutputView } from "./ToolOutputView.js";
import { ToolStatusIcon } from "./ToolStatusIcon.js";

import type { TaskTurnCounts } from "./task-turns.js";
import type { TokenUsage } from "@codent/core";
import type { ToolCallPart } from "@tanstack/ai";

/**
 * Token fields the task row reads. `billedInputTokens` is the cache-aware prompt a
 * completed task carries on its frozen tool output; the cache fields are only present
 * on the live Session fallback.
 */
type TaskUsageLike = {
  inputTokens?: number;
  outputTokens?: number;
  billedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

function extractErrorText(part: ToolCallPart): string | null {
  const uiState = getUiToolState(part);
  if (uiState === "output-denied") {
    const approvalReason = (part.approval as { reason?: string } | undefined)?.reason;
    if (approvalReason) return approvalReason;

    const output = part.output;
    if (output && typeof output === "object" && "message" in output) {
      return String((output as { message?: unknown }).message ?? "Denied");
    }
    if (output && typeof output === "object" && "error" in output) {
      return String((output as { error?: unknown }).error ?? "Denied");
    }
    return "Denied";
  }
  if (uiState === "output-error") {
    const output = part.output;
    if (output && typeof output === "object" && "error" in output) {
      return String((output as { error?: unknown }).error);
    }
    return "Tool error";
  }
  return null;
}

export interface ToolCallPartViewProps {
  part: ToolCallPart;
  readOnly?: boolean;
  /** Throttle for live `run_command` / `task` stream UI updates (ms). Default: 100 for run_command, 0 for task. */
  streamingThrottleMs?: number;
}

const RUN_COMMAND_STREAM_THROTTLE_MS = 100;

/**
 * Rows a settled row's arguments may occupy.
 *
 * A running call shows its arguments verbatim — that is the text the user has to read to
 * know what is about to happen (and what they are approving). Once the call has an output
 * the arguments are history: the output block below already folds its own content, so a
 * wrapped command only inflated the row (the reported symptom), sometimes by a dozen lines
 * for a heredoc or a long pipeline. Two rows keep the command identifiable without letting
 * it own the transcript.
 */
const SETTLED_INPUT_MAX_LINES = 2;

/**
 * Columns the header's text column loses to its own chrome.
 *
 * Outer message container `paddingX={1}` (2) + this component's `paddingLeft={2}` (2) +
 * the status icon's fixed `width={2}` (2). Mirrors `ToolOutputView`'s `screenWidth - 4`, plus
 * the icon column that only the header has.
 */
const HEADER_CHROME_WIDTH = 6;

/** Render a tool invocation part — unified compact style for all tools */
export const ToolCallPartView = memo(({ part, streamingThrottleMs }: ToolCallPartViewProps) => {
  const displayMode = useTranscriptDisplayMode();
  const uiState = getUiToolState(part);
  const toolName = part.name;
  const toolCallId = part.id;
  const toolInput = parseToolInput(part);

  // Built-in-only rows (live command output, task preview). A shadowing extension tool has the
  // same name but not necessarily the same shape, so it falls through to the generic row.
  const isBuiltin = isBuiltinTool(toolName);
  const isRunCommand = isBuiltin && toolName === BUILTIN_TOOL_NAMES.runCommand;
  const isTask = isBuiltin && toolName === BUILTIN_TOOL_NAMES.task;
  const isExecuting = isToolExecuting(part);
  const screenWidth = useSize((s) => s.state.screenWidth);
  // Same box metrics as ToolOutputView: message container paddingX=1 + tool
  // column paddingLeft=2 → width compensates so the right edge aligns with
  // user message boxes (screenWidth - 2).
  const boxWidth = Math.max(screenWidth - 4, 1);
  const {
    phase: taskPhase,
    usage: taskUsage,
    agent: taskAgent,
    iteration: taskIteration,
  } = useTask({
    taskId: isTask ? part.id : "",
  });
  // A background task's call settles the instant it starts, so `isExecuting` alone would freeze the
  // clock and hide the preview on a row that is still working. One answer drives all three live
  // surfaces below — see `isTaskRowLive`.
  const taskRowLive =
    isTask &&
    isTaskRowLive({
      isExecuting,
      outputStatus: (part.output as { status?: string } | undefined)?.status ?? null,
      agent: taskAgent,
    });
  const liveElapsedMs = useToolElapsed(
    toolCallId,
    isTask ? Boolean(taskRowLive) : isExecuting,
    LIVE_DURATION_THRESHOLD_MS
  );
  // Authoritative per-task phase machine (running → summary | limit | error): the
  // `begin_summary` call and the progress-summary fallback both transition it, so
  // the panel view no longer depends on message inference.
  const showTaskSummaryStream = Boolean(taskRowLive) && taskPhase === "summary";
  const taskSummary = useSummaryStream({
    source: "task",
    toolCallId: isTask ? toolCallId : undefined,
    enabled: showTaskSummaryStream,
    maxLines: 5,
  });
  // `useTask` collapses core's phase onto tools/summary, but the row still needs
  // the live phase: a budget cutoff is NOT a natural finish, and only the live
  // value can say which one this was (the subagent's own status is `completed`
  // either way). Read it from the summary the parent handed down.
  const stoppedByLimit = isTask && isBudgetCutoffTaskPhase(taskAgent?.taskPhase);
  const taskFailed = isTask && taskAgent?.taskPhase === "error";
  // Subagent loop progress, e.g. `3/50`. Live while the task runs; after it settles the
  // frozen pair on the output keeps the row readable once the child session is gone
  // (a restore). See `formatTaskTurns`.
  const taskTurns = isTask
    ? formatTaskTurns(taskIteration, (part.output as TaskTurnCounts | undefined) ?? undefined)
    : null;

  const displayInput =
    toolInput === undefined || toolInput === null
      ? null
      : formatToolInput(toolInput, toolName, {
          compact: displayMode === "compact",
          // The line range belongs to a TEXT read; a finished image/PDF/directory result proves the
          // call had none, so a model that passed offset/limit anyway cannot make the row claim it
          // read "lines 1-1" of a PNG.
          output: part.output,
        }) || null;

  const hasOutput = uiState === "output-available" || uiState === "output-error" || uiState === "output-denied";
  const hasDenied = uiState === "output-denied";
  // A run the user cancelled — either cancel shape (framework `cancelled` marker or the
  // task tool's own `aborted`). Both settle to states that would otherwise read as failure
  // (run_command → output-error) or success (task → output-available); the row must say
  // "stopped" instead. See `isCancelledToolCall`. Only a settled output can carry the
  // marker, which is what `hasOutput` gates.
  const stoppedByCancel = hasOutput && isCancelledToolCall(part);
  // A call the upstream cut off (or the run failed under) never ran. It is not a tool failure and
  // not a success: the header says "interrupted" and the icon is neutral, so 143 placeholder rows
  // do not paint as 143 red crosses.
  const interrupted = hasOutput && isInterruptedToolOutput(part.output);
  const durationMs = hasOutput ? getDurationMs(part.output) : null;
  const showDuration = durationMs !== null && durationMs >= DURATION_THRESHOLD_MS;

  const errorText = interrupted ? null : extractErrorText(part);
  // The header summary travels with the part (core renders it at completion), so a host
  // without the tool registry still shows it; the local formatter is the fallback for
  // parts written before core started attaching the payload.
  // A cancel is name-independent (the same marker settles every interrupted call), so it is
  // checked before the built-in gate: the gate only suppresses NAME-KEYED built-in formatting.
  const cancelledSummary = isCancelledToolCall(part) ? "cancelled" : null;
  const inlineSummary = errorText
    ? null
    : ((part as { display?: { summary?: string } }).display?.summary ??
        (interrupted ? "interrupted" : null) ??
        cancelledSummary ??
        (isBuiltin ? getInlineSummary(part, toolName) : null)) ||
      null;
  const outputFailed = !interrupted && (part.output as { success?: boolean } | undefined)?.success === false;
  // Density compact: skip success one-liners; keep failure hints. A cut-off task
  // is treated as a failure hint: it must not read as a clean finish.
  const stateColor =
    errorText || outputFailed || stoppedByLimit || taskFailed ? COLORS.danger : getToolCallColor(uiState);
  // A user cancel is neither failure nor success: the header keeps its state color but the
  // row's parenthetical already says "cancelled" (via getInlineSummary), and the icon turns
  // the neutral warning glyph.
  const headerColor = stoppedByCancel || interrupted ? COLORS.warning : stateColor;

  // Compact display: errored/denied tools are handled by the compact projection
  // (errors fold into an activity summary count; denied rows are filtered). This
  // render-layer guard still covers the final (live streaming) message, which the
  // projection layer does not process.
  if (displayMode === "compact" && (uiState === "output-error" || uiState === "output-denied")) {
    return null;
  }

  const outputUsage =
    isTask && hasOutput && part.output && typeof part.output === "object" && "usage" in part.output
      ? (part.output as { usage?: TaskUsageLike }).usage
      : null;
  // Completed tasks: prefer frozen tool-output usage over live Session totals.
  // The frozen output carries the subagent's cache-aware `billedInputTokens`; the live
  // fallback carries the raw cache fields instead, which `formatUsageBrief` reads
  // through the same rule. Merging keeps `displayUsage` uniformly addressable.
  const displayUsage: TaskUsageLike | null =
    outputUsage != null
      ? outputUsage
      : taskUsage != null
        ? {
            inputTokens: taskUsage.inputTokens,
            outputTokens: taskUsage.outputTokens,
            cacheReadTokens: (taskUsage as TokenUsage).cacheReadTokens,
            cacheWriteTokens: (taskUsage as TokenUsage).cacheWriteTokens,
          }
        : null;

  const parenParts: string[] = [];
  if (inlineSummary) parenParts.push(inlineSummary);
  // Budget cutoff: the only signal that separates it from a clean finish while the
  // row is still live. `inlineSummary` carries the same word once core attaches the
  // completed payload — this covers the window before the part settles, and every
  // host that renders without the tool registry.
  if (stoppedByLimit && !inlineSummary) parenParts.push("limit reached");
  if (taskFailed && !inlineSummary) parenParts.push("error");
  if (taskTurns) parenParts.push(`${taskTurns} turns`);
  if (showDuration) {
    parenParts.push(formatDuration(durationMs!));
  } else if (liveElapsedMs != null) {
    parenParts.push(formatDuration(liveElapsedMs));
  }
  // A billing reading is whichever token is non-zero: `billedInputTokens` is the
  // cache-aware prompt, and a run can hold cost with only cache reads (exclusive
  // upstream) or only fresh input (inclusive).
  const hasBillableUsage =
    displayUsage != null &&
    resolvePromptTokens({
      inputTokens: displayUsage.inputTokens ?? 0,
      billedInputTokens: displayUsage.billedInputTokens,
      cacheReadTokens: displayUsage.cacheReadTokens,
      cacheWriteTokens: displayUsage.cacheWriteTokens,
    }) +
      (displayUsage.outputTokens ?? 0) >
      0;
  if (isTask && hasBillableUsage) {
    parenParts.push(
      formatUsageBrief({
        inputTokens: displayUsage.inputTokens ?? 0,
        outputTokens: displayUsage.outputTokens ?? 0,
        billedInputTokens: displayUsage.billedInputTokens,
        cacheReadTokens: displayUsage.cacheReadTokens,
        cacheWriteTokens: displayUsage.cacheWriteTokens,
      })
    );
  }
  const parenText = parenParts.length > 0 ? ` (${parenParts.join(", ")})` : "";
  // A settled row clamps its arguments; a live one (including a pending approval, whose
  // arguments are exactly what the user must review) keeps them verbatim. Keyed on the
  // OUTPUT, not on the static/dynamic region: a completed call inside the streaming tail is
  // just as much history as one above the boundary.
  const headerInput = hasOutput
    ? clampHeaderInput(
        displayInput,
        (input: string) => `${toolName} ${input}${parenText}`,
        boxWidth - HEADER_CHROME_WIDTH,
        SETTLED_INPUT_MAX_LINES
      )
    : displayInput;
  const headerText = buildToolHeader(toolName, headerInput, parenText, headerColor);

  return (
    <Box flexDirection="column" paddingLeft={2}>
      <Box flexDirection="row">
        <Box flexShrink={0} width={2}>
          <ToolStatusIcon
            state={hasOutput && taskFailed ? "output-error" : uiState}
            toolName={toolName}
            stoppedByLimit={stoppedByLimit}
            stoppedByCancel={stoppedByCancel}
            interrupted={interrupted}
          />
        </Box>
        <Text wrap="wrap">{headerText}</Text>
      </Box>

      <ToolInputView part={part} toolInput={toolInput} uiState={uiState} hasError={Boolean(errorText)} />

      {isRunCommand && isExecuting && (
        <StreamingOutputView
          toolCallId={toolCallId}
          enabled={isRunCommand && isExecuting}
          throttleMs={streamingThrottleMs ?? RUN_COMMAND_STREAM_THROTTLE_MS}
        />
      )}
      {showTaskSummaryStream && taskSummary.rows.length > 0 && (
        <HalfLinePaddedBox backgroundColor={BG.toolResult} width={boxWidth}>
          <SummaryStreamView rows={taskSummary.rows} height={5} />
        </HalfLinePaddedBox>
      )}

      {hasOutput && !taskRowLive && <ToolOutputView part={part} uiState={uiState} />}

      {hasDenied && errorText && (
        <Box paddingLeft={2}>
          <Text color={COLORS.danger} wrap="truncate-end">
            {errorText}
          </Text>
        </Box>
      )}
    </Box>
  );
});

ToolCallPartView.displayName = "ToolCallPartView";
