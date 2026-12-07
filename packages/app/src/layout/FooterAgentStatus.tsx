import { Text } from "ink";

import { Spinner } from "../components/Spinner.js";
import { useMemoryActivity } from "../hooks/use-memory-activity.js";
import { COLORS } from "../theme/colors.js";
import { resolveAgentStatusDisplay } from "../utils/agent-status.js";
import { composeStatusLineText, describeMemoryMark } from "../utils/memory-activity.js";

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
 * The footer's status cluster: what the run is doing, prefixed with a `🧠` mark while memory works
 * (`🧠 ⠋ Running...`) — red when the last memory stage failed.
 *
 * The mark is one glyph and no text: memory selection runs ahead of the first model call and
 * extraction runs after the turn was reported completed, so the only thing the run status cannot
 * say is that memory is busy — or that it lost a write, which is why the failure keeps the glyph and
 * only changes its colour. The counts stay in `.agents/logs/agent.log`.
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
  const mark = describeMemoryMark(useMemoryActivity());
  const display = resolveAgentStatusDisplay({ status, error: error ?? "", lastRunDurationMs, retry });
  // A live retry owns the line (`RetryStatus` renders it), and an empty error message draws nothing.
  if (!display) return null;

  const text = composeStatusLineText(display, mark);

  // The in-flight form goes through the shared `Spinner`: a side query is seconds of work with no
  // transcript row, and a static label reads as a stuck line rather than as progress. (The gradient
  // owns every colour on that line, so a red mark is only visible on a settled status — which is
  // where a memory write fails anyway: extraction runs after the turn reported completed.)
  if (display.spinning) return <Spinner text={text} />;

  return (
    <Text color={toneColor(display.tone)} dimColor={display.dim} bold={display.bold} wrap="truncate-end">
      {/* Nested, so only the glyph takes the memory tone — the status keeps its own. */}
      {mark ? <Text color={toneColor(mark.tone)}>{mark.text}</Text> : null}
      {display.text}
    </Text>
  );
};
