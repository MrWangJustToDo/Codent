/**
 * Memory activity → one glyph in front of the footer's status line.
 *
 * The memory work a session does has no row of its own and no status of its own: selection runs a
 * side completion BEFORE the turn's first model call (the status still reads `thinking`), and
 * extraction runs AFTER the turn finalized (the status already reads `completed`). Both are seconds
 * of work with nothing to watch, so the footer prefixes the run status with `🧠` while one of them
 * is running — `🧠 ⠋ Running...` — and drops it the moment they end.
 *
 * Nothing else: no label, no count, no second spinner, no timer. The question this answers is only
 * "is memory doing something right now?", the run status already owns the line, and the numbers
 * (`2 recalled`, `1 saved`) are in `.agents/logs/agent.log`.
 *
 * The ONE thing the colour adds is a failure: a stage that ended in an error leaves the glyph red
 * (instead of taking it away), because a silently lost write is the failure a user would otherwise
 * never learn about. It stays red until memory does something else — the next recall/start or any
 * other stage outcome — so it covers the turn the failure belongs to instead of becoming permanent.
 *
 * Pure on purpose: the reducer, the mark and the prefix rule are asserted without a terminal
 * (`test/memory-activity.test.mjs`), and the hook only wires the session subscription to them.
 */

import type { AgentEvent } from "@codent/core";

/** Memory work that can be in flight. */
export type MemoryWorkingKind = "recall" | "save" | "consolidate";

export interface MemoryActivityState {
  /** In-flight memory work, or null when nothing is running. */
  working: MemoryWorkingKind | null;
  /** A stage ended in an error and nothing has settled the mark since — the glyph stays red. */
  failed: boolean;
}

/** How the mark paints: the glyph plus its trailing space, and its tone. */
export interface MemoryMark {
  text: string;
  tone: "primary" | "danger";
}

/** One glyph for every memory stage and outcome: it answers "is memory working?", not "which stage?". */
export const MEMORY_ACTIVITY_ICON = "🧠";

export function emptyMemoryActivity(): MemoryActivityState {
  return { working: null, failed: false };
}

/**
 * Fold one lifecycle event into the memory state.
 *
 * Returns the SAME reference for anything that is not memory activity — the footer re-renders from
 * this, and a new object per tool call / message boundary would repaint the whole context bar. The
 * `lifecycle` channel is shared with every other one-shot agent fact, so this is the common case,
 * not the edge case. A terminal status that changes nothing is reference-identical too.
 */
export function reduceMemoryActivity(state: MemoryActivityState, event: AgentEvent): MemoryActivityState {
  switch (event.type) {
    case "memory:prefetch": {
      // `start` is the only status that means "selecting". `error` is the only outcome that leaves
      // the mark up (red); `selected` / `empty` / `aborted` / `skip-*` end it and clear a previous
      // failure — memory just answered, so the red glyph is stale.
      const status = event.payload.status;
      if (status === "start") return settle(state, "recall", false);
      return settle(state, null, status === "error");
    }
    case "memory:extract": {
      // `queued` means another extraction is already running and this turn's request is waiting:
      // the work is in flight either way. A consolidation failure also surfaces here (the extract
      // path owns the try block), so this is the only error status that covers both stages.
      const status = event.payload.status;
      if (status === "start" || status === "queued") return settle(state, "save", false);
      return settle(state, null, status === "error");
    }
    case "memory:consolidate": {
      // No error status of its own: consolidation runs inside the extraction path, which reports
      // its failures as `memory:extract` errors.
      return event.payload.status === "start" ? settle(state, "consolidate", false) : settle(state, null, false);
    }
    case "agent:abort": {
      // Cancelling during the prefetch invalidates the run epoch before the memory helper can emit
      // its `aborted` outcome. Clear only recall here: extraction/consolidation intentionally belong
      // to the completed turn and may continue after a later run is aborted.
      return state.working === "recall" ? settle(state, null, false) : state;
    }
    default:
      return state;
  }
}

/** One allocation point: the state is rebuilt only when a field actually changes. */
function settle(state: MemoryActivityState, working: MemoryWorkingKind | null, failed: boolean): MemoryActivityState {
  return state.working === working && state.failed === failed ? state : { working, failed };
}

/**
 * The mark to draw, or null when memory is neither working nor recently failed.
 *
 * Red is not a stage and not a lifetime: it reports that the last thing memory tried did not work,
 * which is exactly the case the footer cannot express any other way (the turn reports `Completed`
 * whether or not memory managed to write).
 */
export function describeMemoryMark(state: MemoryActivityState): MemoryMark | null {
  if (state.working !== null) return { text: `${MEMORY_ACTIVITY_ICON} `, tone: "primary" };
  if (state.failed) return { text: `${MEMORY_ACTIVITY_ICON} `, tone: "danger" };
  return null;
}

/**
 * The status line's text: the mark in front of the run status.
 *
 * The mark goes FIRST because the status mark is the one the user reads at a glance (it may be an
 * animating spinner), and a trailing glyph after `Responding...` reads as part of that word.
 */
export function composeStatusLineText(status: { text: string }, mark: MemoryMark | null): string {
  return mark ? `${mark.text}${status.text}` : status.text;
}
