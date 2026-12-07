import { Box, Text } from "ink";
import { useEffect, useState } from "react";
import { toRaw } from "reactivity-store";

import { Spinner } from "../components/Spinner.js";
import { useAgent } from "../hooks/use-agent.js";
import { useRetryTicker } from "../hooks/use-retry-ticker.js";
import { useSize } from "../hooks/use-size.js";
import { useUserInput } from "../hooks/use-user-input.js";
import { COLORS } from "../theme/colors.js";
import { approvalKeysHint, busyQueueHint, freeformSubmitHint, selectListHint } from "../utils/keyboard-labels.js";
import { formatRetryStatus } from "../utils/retry-status.js";

import { FooterAgentStatus } from "./FooterAgentStatus.js";

import type { AgentRetryState, AgentStatus } from "@codent/core";

/**
 * Live LLM-retry visibility — single compact line (attempt counts + wait). The ticker
 * turns the scheduled backoff into a real countdown and flips the line to its in-flight
 * marker once the wait elapses, so "counting down" never reads as "request pending".
 */
const RetryStatus = ({ retry }: { retry: AgentRetryState }) => {
  const now = useRetryTicker(retry);
  return <Spinner text={formatRetryStatus(retry, now)} />;
};

/**
 * Context info bar above the input — shows status, shortcuts, queue counts and
 * inline errors. Subscribes to the session `state` channel so duration / retry /
 * error from the live snapshot stay fresh.
 *
 * The run status and the memory activity are ONE line (see `FooterAgentStatus`): memory work
 * overlaps the run status in time, so two marks side by side would read as two activities.
 */
export const FooterContextBar = ({
  status,
  isPendingApproval,
  showFreeformInput,
  showSelectList,
  isMultiSelect,
  cursorOnFreeform,
  isAgentBusy,
  steerCount,
  followUpCount,
  queuePreview,
  saveError,
}: {
  status: AgentStatus;
  isPendingApproval: boolean;
  showFreeformInput: boolean;
  showSelectList: boolean;
  isMultiSelect: boolean;
  cursorOnFreeform: boolean;
  isAgentBusy: boolean;
  steerCount: number;
  followUpCount: number;
  /** Head of the queue (see `utils/queue-preview`), or null when nothing is queued. */
  queuePreview?: string | null;
  saveError?: string;
}) => {
  // Prefer session snapshot for duration / error (no ManagedAgent).
  const session = toRaw(useAgent((s) => s.session));
  const [agentTick, setAgentTick] = useState(0);
  useEffect(() => {
    if (!session) return;
    return session.subscribe(
      () => {
        setAgentTick((n) => n + 1);
      },
      { channels: ["state"] }
    );
  }, [session]);
  const snap = agentTick >= 0 ? session?.getSnapshot() : undefined;
  const lastRunDurationMs = snap?.lastStreamDurationMs || 0;
  const _error = snap?.error || "";
  const retry = snap?.retry;

  // The queued line shares this row with the status text and must stay on ONE line: shrink the
  // preview to the room left instead of letting the row overflow / wrap.
  const screenWidth = useSize((s) => s.state.screenWidth);
  const queuePreviewMax = screenWidth > 0 ? Math.max(12, screenWidth - 52) : 28;

  const inputError = useUserInput((s) => s.inputError);
  const inputFeedback = useUserInput((s) => s.inputFeedback);

  const error = _error || inputError;

  const showSaveError = saveError && status !== "error" && status !== "aborted" && status !== "completed";

  return (
    <Box flexDirection="column" paddingX={1} gap={0}>
      <Box gap={2}>
        <Box gap={2} flexShrink={0} height={1}>
          {/* Run status + memory activity, one line. */}
          <FooterAgentStatus status={status} error={error} lastRunDurationMs={lastRunDurationMs} retry={retry} />

          {/* LLM retry visibility — attempt counts + triggering error. Hidden for
              terminal statuses and for the interactive pauses (a stale retry must
              never render over an approval prompt / ask_user question).

              `error` is deliberately NOT in that list: a failure that arrives as a THROWN error
              settles the attempt as `error` (and emits `agent:stream-error`) before the recovery
              layer decides to retry it — the engine's terminal hook runs while the iterator is
              unwinding, which is earlier than the decision. So "error status + live retry" is the
              ordinary ordering for that shape, and hiding the row there left the recovery
              invisible (the status line had already cleared its error text). */}
          {retry &&
            status !== "aborted" &&
            status !== "completed" &&
            status !== "idle" &&
            status !== "waiting" &&
            status !== "awaiting_user" && <RetryStatus retry={retry} />}

          {inputFeedback && status !== "error" && (
            <Text
              color={
                inputFeedback.level === "error"
                  ? COLORS.danger
                  : inputFeedback.level === "success"
                    ? COLORS.success
                    : COLORS.primary
              }
              dimColor={inputFeedback.level === "info"}
              wrap="truncate-end"
            >
              {inputFeedback.message}
            </Text>
          )}

          {showSaveError && (
            <Text color={COLORS.warning} wrap="truncate-end">
              Save failed: {saveError}
            </Text>
          )}

          {/* Contextual shortcuts */}
          {isAgentBusy && !isPendingApproval && !showFreeformInput && !showSelectList && (
            <Text color={COLORS.muted} dimColor wrap="truncate-end">
              {busyQueueHint(steerCount, followUpCount, queuePreview, { previewMax: queuePreviewMax })}
            </Text>
          )}
          {(steerCount > 0 || followUpCount > 0) && !isAgentBusy && !isPendingApproval && (
            <Text color={COLORS.primary} dimColor wrap="truncate-end">
              {queuePreview
                ? `Queued (${steerCount + followUpCount}): "${queuePreview}"`
                : `Queued: ${steerCount > 0 ? `${steerCount} steer` : ""}${
                    steerCount > 0 && followUpCount > 0 ? ", " : ""
                  }${followUpCount > 0 ? `${followUpCount} follow-up` : ""}`}
            </Text>
          )}
          {isPendingApproval && !showFreeformInput && (
            <Text color={COLORS.warning} dimColor>
              {approvalKeysHint()}
            </Text>
          )}
          {showFreeformInput && (
            <Text color={COLORS.warning} dimColor>
              {freeformSubmitHint()}
            </Text>
          )}
          {showSelectList && (
            <Text color={COLORS.primary} dimColor>
              {selectListHint({ multiSelect: isMultiSelect, cursorOnFreeform })}
            </Text>
          )}
        </Box>
      </Box>
    </Box>
  );
};
