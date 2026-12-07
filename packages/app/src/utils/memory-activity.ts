/**
 * Memory activity → one glyph in front of the footer's status line.
 *
 * The memory work a session does has no row of its own and no status of its own: selection runs a
 * side completion BEFORE the turn's first model call (the status still reads `thinking`), and
 * extraction runs AFTER the turn finalized (the status already reads `completed`). Both are seconds
 * of work with nothing to watch, so the footer prefixes the run status with `🧠` while one of them
 * is running — `🧠 ⠋ Running...` — and drops it the moment they end.
 *
 * Deliberately nothing else: no label, no count, no second spinner, no linger window. The question
 * this answers is only "is memory doing something right now?", the run status already owns the line,
 * and the numbers (`2 recalled`, `1 saved`, a failure and its stage) are in `.agents/logs/agent.log`.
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
}

/** One glyph for every memory stage: it answers "is memory working?", not "which stage?". */
export const MEMORY_ACTIVITY_ICON = "🧠";

export function emptyMemoryActivity(): MemoryActivityState {
  return { working: null };
}

/**
 * Fold one lifecycle event into the memory state.
 *
 * Returns the SAME reference for anything that is not memory WORK — the footer re-renders from this,
 * and a new object per tool call / message boundary would repaint the whole context bar. The
 * `lifecycle` channel is shared with every other one-shot agent fact, so this is the common case,
 * not the edge case. A terminal status that finds nothing in flight is reference-identical too.
 */
export function reduceMemoryActivity(state: MemoryActivityState, event: AgentEvent): MemoryActivityState {
  switch (event.type) {
    case "memory:prefetch": {
      // `start` is the only status that means "selecting"; `selected` / `empty` / `error` / `aborted`
      // / `skip-*` all end it, and none of them puts anything on the line.
      return event.payload.status === "start" ? setWorking(state, "recall") : clearWorking(state);
    }
    case "memory:extract": {
      // `queued` means another extraction is already running and this turn's request is waiting:
      // the work is in flight either way.
      const status = event.payload.status;
      return status === "start" || status === "queued" ? setWorking(state, "save") : clearWorking(state);
    }
    case "memory:consolidate": {
      return event.payload.status === "start" ? setWorking(state, "consolidate") : clearWorking(state);
    }
    default:
      return state;
  }
}

function setWorking(state: MemoryActivityState, working: MemoryWorkingKind): MemoryActivityState {
  return state.working === working ? state : { working };
}

function clearWorking(state: MemoryActivityState): MemoryActivityState {
  return state.working === null ? state : { working: null };
}

/** True while memory has work in flight — what decides whether the mark is drawn. */
export function isMemoryActive(state: MemoryActivityState): boolean {
  return state.working !== null;
}

/**
 * The status line's text: the memory mark in front of the run status while memory is working.
 *
 * The mark goes FIRST because the status mark is the one the user reads at a glance (it may be an
 * animating spinner), and a trailing glyph after `Responding...` reads as part of that word.
 */
export function composeStatusLineText(status: { text: string }, memoryActive: boolean): string {
  return memoryActive ? `${MEMORY_ACTIVITY_ICON} ${status.text}` : status.text;
}
