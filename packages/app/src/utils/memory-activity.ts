/**
 * Memory activity → one segment of the footer's status line.
 *
 * The memory work a session does has no row of its own and no status of its own: selection runs a
 * side completion BEFORE the turn's first model call (the status still reads `thinking`), and
 * extraction runs AFTER the turn finalized (the status already reads `completed`). Both are seconds
 * of work with nothing to watch, so the only place a user can see them is the footer — fed by the
 * `memory:*` events core projects onto the `lifecycle` channel and merged into the run status
 * (`composeFooterStatusLine`), since both answer "what is the agent doing right now?".
 *
 * Pure on purpose: the reducer and the label are asserted without a terminal
 * (`test/memory-activity.test.mjs`), and the hook only wires the session subscription and the
 * linger timer to them.
 */

import type { AgentStatusDisplay, StatusTone } from "./agent-status.js";
import type { AgentEvent } from "@codent/core";

// ============================================================================
// Types
// ============================================================================

/** Memory work that can be in flight. */
export type MemoryWorkingKind = "recall" | "save" | "consolidate";

/** A settled outcome, shown for {@link MEMORY_ACTIVITY_LINGER_MS} and then dropped. */
export type MemoryNote =
  { kind: "recall"; count: number } | { kind: "saved"; count: number } | { kind: "failed"; stage: "recall" | "save" };

export interface MemoryActivityState {
  /** In-flight memory work, or null when nothing is running. */
  working: MemoryWorkingKind | null;
  /** Last settled outcome of the turn, already cleared once its linger window elapsed. */
  note: MemoryNote | null;
}

/** How a state paints: the label (icon included), the theme tone, and whether it animates. */
export interface MemoryActivityDisplay {
  text: string;
  tone: "primary" | "success" | "danger";
  /** True while work is in flight — the line renders those through the shared `Spinner`. */
  spinning: boolean;
}

// ============================================================================
// Constants
// ============================================================================

/**
 * How long a settled outcome stays on screen.
 *
 * Long enough to be read after looking away from the transcript (the "2 recalled" that explains
 * why this turn knows something), short enough that it never becomes a permanent counter — the
 * status line reports an EVENT, and an event that never goes away reads as state.
 */
export const MEMORY_ACTIVITY_LINGER_MS = 4000;

/** One glyph for every memory state: this segment answers "is memory working?", not "which tool?". */
export const MEMORY_ACTIVITY_ICON = "🧠";

// ============================================================================
// Reducer
// ============================================================================

export function emptyMemoryActivity(): MemoryActivityState {
  return { working: null, note: null };
}

/**
 * Fold one lifecycle event into the memory state.
 *
 * Returns the SAME reference for anything that is not memory activity — the footer re-renders from
 * this, and a new object per tool call / message boundary would repaint the whole context bar. The
 * `lifecycle` channel is shared with every other one-shot agent fact, so this is the common case,
 * not the edge case.
 */
export function reduceMemoryActivity(state: MemoryActivityState, event: AgentEvent): MemoryActivityState {
  switch (event.type) {
    case "memory:prefetch": {
      const { status, count } = event.payload;
      if (status === "start") return { ...state, working: "recall" };
      if (status === "selected") {
        const selected = typeof count === "number" ? count : 0;
        return { working: null, note: selected > 0 ? { kind: "recall", count: selected } : null };
      }
      if (status === "error") return { working: null, note: { kind: "failed", stage: "recall" } };
      // `empty` / `aborted` / `skip-*`: the query ran (or was skipped) and selected nothing. There
      // is nothing to report — clear the spinner, leave any previous note to expire on its own.
      return clearWorking(state);
    }
    case "memory:extract": {
      const { status, count } = event.payload;
      // `queued` means another extraction is already running and this turn's request is waiting:
      // the work is in flight either way.
      if (status === "start" || status === "queued") return { ...state, working: "save" };
      if (status === "complete")
        return { working: null, note: { kind: "saved", count: typeof count === "number" ? count : 0 } };
      if (status === "error") return { working: null, note: { kind: "failed", stage: "save" } };
      // `empty` / `skip-short` / `skip-no-adapter`.
      return clearWorking(state);
    }
    case "memory:consolidate": {
      // Consolidation merges and evicts rather than adding anything, so it has no count worth
      // showing: the mark reports "working" and then simply stops. The before/after numbers are in
      // the log.
      if (event.payload.status === "start") return { ...state, working: "consolidate" };
      return clearWorking(state);
    }
    default:
      return state;
  }
}

function clearWorking(state: MemoryActivityState): MemoryActivityState {
  return state.working === null ? state : { ...state, working: null };
}

// ============================================================================
// Display
// ============================================================================

/** The label for a state, or null when the line must not draw the memory segment at all. */
export function describeMemoryActivity(state: MemoryActivityState): MemoryActivityDisplay | null {
  if (state.working === "recall") return inFlight("Recalling…");
  if (state.working === "save") return inFlight("Saving…");
  if (state.working === "consolidate") return inFlight("Consolidating…");

  const note = state.note;
  if (!note) return null;
  if (note.kind === "failed")
    return {
      text: `${MEMORY_ACTIVITY_ICON} ${note.stage === "recall" ? "Recall" : "Save"} failed`,
      tone: "danger",
      spinning: false,
    };
  if (note.kind === "saved")
    return { text: `${MEMORY_ACTIVITY_ICON} ${note.count} saved`, tone: "success", spinning: false };
  return { text: `${MEMORY_ACTIVITY_ICON} ${note.count} recalled`, tone: "success", spinning: false };
}

function inFlight(label: string): MemoryActivityDisplay {
  return { text: `${MEMORY_ACTIVITY_ICON} ${label}`, tone: "primary", spinning: true };
}

// ============================================================================
// Footer status line
// ============================================================================

/** One coloured piece of the footer's status line. */
export interface FooterStatusSegment {
  text: string;
  tone: StatusTone;
  dim?: boolean;
  bold?: boolean;
}

export interface FooterStatusLine {
  /** Render order: the run status first, then what memory is doing. */
  segments: FooterStatusSegment[];
  /** True when anything on the line is in flight. */
  spinning: boolean;
  /** `segments` joined — what `Spinner` gets, so ONE animation covers the whole line. */
  text: string;
}

/** Separator between the status mark and the memory mark. */
export const STATUS_SEGMENT_SEPARATOR = " · ";

/**
 * Merge memory activity into the agent's status line.
 *
 * They answer the same question — "what is the agent doing right now?" — and they overlap in time
 * (selection runs ahead of the first model call, extraction runs after the turn was reported
 * completed), so two side-by-side marks read as two competing activities. One line, one spinner:
 * the animation starts if EITHER side is in flight.
 *
 * Either side may be absent: no memory activity yields the plain status line, and a suppressed
 * status (a retry owns the line) still shows what memory is doing on its own.
 */
export function composeFooterStatusLine(
  status: AgentStatusDisplay | null,
  memory: MemoryActivityDisplay | null
): FooterStatusLine | null {
  const segments: FooterStatusSegment[] = [];
  // An empty status text is nothing to draw (the `error` status can carry an empty message); a
  // leading separator in front of the memory mark would read as a rendering bug.
  if (status && status.text) {
    segments.push({
      text: status.text,
      tone: status.tone,
      ...(status.dim ? { dim: true } : {}),
      ...(status.bold ? { bold: true } : {}),
    });
  }
  // A settled note keeps its own tone (a failed write is red even beside a green `Completed`).
  if (memory) segments.push({ text: memory.text, tone: memory.tone });
  if (segments.length === 0) return null;

  return {
    segments,
    spinning: status?.spinning === true || memory?.spinning === true,
    text: segments.map((segment) => segment.text).join(STATUS_SEGMENT_SEPARATOR),
  };
}
