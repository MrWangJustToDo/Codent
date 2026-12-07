import { Text } from "ink";

import { Spinner } from "../components/Spinner.js";
import { useMemoryActivity } from "../hooks/use-memory-activity.js";
import { COLORS } from "../theme/colors.js";
import { resolveAgentStatusDisplay } from "../utils/agent-status.js";
import { STATUS_SEGMENT_SEPARATOR, composeFooterStatusLine, describeMemoryActivity } from "../utils/memory-activity.js";

import type { StatusTone } from "../utils/agent-status.js";
import type { AgentRetryState, AgentStatus } from "@codent/core";

/** Tone → palette, resolved at RENDER time (a module-level map would freeze the active theme). */
function toneColor(tone: StatusTone): string {
  switch (tone) {
    case "success":
      return COLORS.success;
    case "warning":
      return COLORS.warning;
    case "danger":
      return COLORS.danger;
    case "primary":
      return COLORS.primary;
    case "muted":
      return COLORS.muted;
  }
}

/**
 * The footer's status cluster: what the run is doing, with memory activity merged into the same
 * line (`⠋ Running... · 🧠 Recalling…`, `Completed in 1.2s · 🧠 2 recalled`).
 *
 * One line rather than two marks because both answer "what is the agent doing right now?", and the
 * two overlap in time — memory selection runs ahead of the first model call, extraction runs after
 * the turn was already reported completed. A single `Spinner` covers either side being in flight;
 * two spinners side by side read as two competing activities. (During a live LLM retry the retry
 * mark owns the line and memory animates beside it — both really are running there, unlike a
 * finished run with work still going on.)
 */
export const FooterAgentStatus = ({
  status,
  error,
  lastRunDurationMs,
  retry,
}: {
  status: AgentStatus;
  /** Last error text (session error or the input's own error); `null`/empty renders no mark. */
  error: string | null;
  lastRunDurationMs: number;
  retry?: AgentRetryState | null;
}) => {
  const line = composeFooterStatusLine(
    resolveAgentStatusDisplay({ status, error: error ?? "", lastRunDurationMs, retry }),
    describeMemoryActivity(useMemoryActivity())
  );
  if (!line) return null;

  // The in-flight form goes through the shared `Spinner`: a side query is seconds of work with no
  // transcript row, and a static label reads as a stuck line rather than as progress. One node
  // rather than a row of them keeps the `truncate-end` guarantee for the settle line, and the
  // trade-off is deliberate: while anything is in flight the whole line wears the spinner's
  // gradient, so `Completed` is no longer green for the seconds memory is still writing — the
  // animation is the truer signal there (the turn is not finished).
  if (line.spinning) return <Spinner text={line.text} />;

  return (
    <Text wrap="truncate-end">
      {line.segments.map((segment, index) => (
        <Text key={index} color={toneColor(segment.tone)} dimColor={segment.dim} bold={segment.bold}>
          {index === 0 ? segment.text : `${STATUS_SEGMENT_SEPARATOR}${segment.text}`}
        </Text>
      ))}
    </Text>
  );
};
