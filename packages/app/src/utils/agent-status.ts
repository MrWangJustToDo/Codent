import { isBusyStatus } from "@codent/core";

import { formatDuration } from "./format.js";

import type { AgentRetryState, AgentStatus } from "@codent/core";

/**
 * Whether the agent is actively working rather than idle, paused or waiting on the user.
 *
 * Delegates to core's derived `isBusyStatus` (not `isActiveStatus`: `waiting` / `awaiting_user`
 * keep the session active but are waits, not work). It used to be a fourth hand-written copy of the
 * same four-value subset, shared by the footer's status row and the workspace panel title.
 */
export function isAgentBusyStatus(status: AgentStatus): boolean {
  return isBusyStatus(status);
}

/** What an activity mark says: work in progress, or a pause that is asking the user for something. */
export type AgentActivityKind = "busy" | "approval" | "question";

/** A marker a view outside the chat can render for the current status. */
export interface AgentActivity {
  kind: AgentActivityKind;
  /** Lower-case label, e.g. `running` / `awaiting approval`. */
  label: string;
}

/**
 * Activity to advertise outside the chat view, or `null` when there is nothing to say.
 *
 * The workspace panel is an alternate screen, so it covers the footer — the only other place
 * agent status is rendered. That makes the WAITS part of this contract, not a footnote: `waiting`
 * is a tool call parked on approve/deny and `awaiting_user` is an `ask_user` question. Both mean
 * the agent needs the user, which is precisely when a user browsing files must not have to guess.
 * (The label used to cover the busy set only, so an agent blocked on an approval read as idle for
 * as long as the run stayed parked.)
 *
 * Terminal statuses (`completed` / `error` / `aborted`) stay silent on purpose: this bar answers
 * "is anything happening right now?", and the outcome of the last turn belongs to the footer and
 * the transcript. The switch is exhaustive with no `default`, so a new `AgentStatus` member fails
 * to compile here instead of silently rendering nothing.
 */
export function agentActivity(status: AgentStatus): AgentActivity | null {
  switch (status) {
    case "running":
      return { kind: "busy", label: "running" };
    case "thinking":
      return { kind: "busy", label: "thinking" };
    case "responding":
      return { kind: "busy", label: "responding" };
    case "compacting":
      return { kind: "busy", label: "compacting" };
    case "waiting":
      return { kind: "approval", label: "awaiting approval" };
    case "awaiting_user":
      return { kind: "question", label: "awaiting answer" };
    case "idle":
    case "completed":
    case "error":
    case "aborted":
      return null;
  }
}

// ============================================================================
// Footer status line
// ============================================================================

/** Semantic tone of one status segment; the render layer maps it to the palette AT RENDER TIME. */
export type StatusTone = "success" | "warning" | "danger" | "primary" | "muted";

/** One run-status mark, as the footer's status line draws it. */
export interface AgentStatusDisplay {
  text: string;
  tone: StatusTone;
  /** The mark itself is in flight — the line renders through the shared `Spinner`. */
  spinning: boolean;
  dim?: boolean;
  bold?: boolean;
}

export interface AgentStatusDisplayInput {
  status: AgentStatus;
  /** Last error text (session error, falling back to the input error). */
  error: string;
  /** Duration of the last stream; `0` when there is none to report. */
  lastRunDurationMs: number;
  /** A recoverable LLM failure is being retried (see `AgentRetryState`). */
  retry?: AgentRetryState | null;
}

/**
 * What the footer's status cluster says for the current agent status, or `null` when the line is
 * deliberately silent.
 *
 * `null` has three causes, and only one of them is "nothing is happening right now":
 *
 *   1. a live retry owns the line — `RetryStatus` renders its own spinner and countdown there, and
 *      two spinners side by side read as two competing activities. The status mark steps aside,
 *      EXCEPT for a `reactive_compact` retry: that one compacts *inside* the run, and hiding the
 *      mark left the line with only backoff text while the agent was still running;
 *   2. an `error` with no message — the retry paths clear the error text *before* the attempt is
 *      replaced, so an `error` status with an empty message is a real, if brief, state. Drawing a
 *      danger-coloured empty box left the footer looking blank; and
 *   3. nothing to do (`idle` renders "Ready" instead — this case never fires for it).
 *
 * The switch is exhaustive with no `default`, so a new `AgentStatus` member fails to compile here
 * instead of silently rendering nothing (the same rule as {@link agentActivity}).
 */
export function resolveAgentStatusDisplay(input: AgentStatusDisplayInput): AgentStatusDisplay | null {
  const { status, error, lastRunDurationMs, retry } = input;
  const retryOwnsLine = retry !== undefined && retry !== null && retry.strategy !== "reactive_compact";

  switch (status) {
    case "running":
      return retryOwnsLine ? null : { text: "Running...", tone: "primary", spinning: true };
    case "thinking":
      return retryOwnsLine ? null : { text: "Thinking...", tone: "primary", spinning: true };
    case "responding":
      return retryOwnsLine ? null : { text: "Responding...", tone: "primary", spinning: true };
    case "compacting":
      return { text: "Compacting...", tone: "primary", spinning: true };
    case "awaiting_user":
      return { text: "Waiting", tone: "primary", bold: true, spinning: false };
    case "waiting":
      return { text: "Waiting", tone: "warning", bold: true, spinning: false };
    case "completed":
      return {
        text: `Completed${lastRunDurationMs > 0 ? ` in ${formatDuration(lastRunDurationMs)}` : ""}`,
        tone: "success",
        spinning: false,
      };
    case "aborted":
      return { text: "Aborted", tone: "muted", dim: true, spinning: false };
    case "idle":
      return { text: "Ready", tone: "muted", dim: true, spinning: false };
    case "error":
      // The error status carries the message itself — the transcript's row may be scrolled away.
      // An empty message draws NOTHING: `error` with the text already cleared is the ordinary
      // ordering while a retry is being prepared (see the framework's attempt-recovery seam), and a
      // danger-coloured empty box read as "the footer is broken".
      return error.trim() ? { text: error, tone: "danger", spinning: false } : null;
  }
}
