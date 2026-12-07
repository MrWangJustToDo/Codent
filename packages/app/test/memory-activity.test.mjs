/**
 * Validates the footer's memory mark state machine.
 *
 * Why it needs a test: the mark shows work that has no transcript row and no agent status of its
 * own — selection runs before the turn's first model call, extraction after the turn finalized — so
 * the only thing that can be wrong is invisible. Three behaviours are asserted here:
 *
 *   1. which `memory:*` statuses put the mark on the line, and which take it off;
 *   2. that the mark is a PREFIX in front of the run status, and that nothing is drawn without it;
 *   3. that every OTHER lifecycle event returns the state by reference — the context bar re-renders
 *      from this reducer, and a fresh object per tool call would repaint the whole footer.
 *
 * Run: node packages/app/test/memory-activity.test.mjs
 */
import assert from "node:assert/strict";

import {
  MEMORY_ACTIVITY_ICON,
  composeStatusLineText,
  emptyMemoryActivity,
  isMemoryActive,
  reduceMemoryActivity,
} from "../dist/utils/memory-activity.mjs";

/** A lifecycle frame as it arrives from the `lifecycle` channel. */
const frame = (type, payload) => ({ type, payload, ts: 0, agentId: "agent-1" });

/** Fold a list of frames over the empty state. */
const fold = (...events) => events.reduce(reduceMemoryActivity, emptyMemoryActivity());

// ============================================================================
// Empty state: no mark
// ============================================================================
assert.equal(isMemoryActive(emptyMemoryActivity()), false, "an idle session draws no mark");
assert.equal(composeStatusLineText({ text: "Ready" }, false), "Ready", "no mark, no separator");

// ============================================================================
// Selection: `start` puts the mark up, every outcome takes it down
// ============================================================================
const recalling = fold(frame("memory:prefetch", { status: "start" }));
assert.equal(recalling.working, "recall", "the start status is the in-flight stage");
assert.equal(isMemoryActive(recalling), true);
assert.equal(
  composeStatusLineText({ text: "Running..." }, isMemoryActive(recalling)),
  `${MEMORY_ACTIVITY_ICON} Running...`,
  "the mark goes in FRONT of the run status"
);

const recalled = reduceMemoryActivity(recalling, frame("memory:prefetch", { status: "selected", count: 2 }));
assert.equal(recalled.working, null, "the outcome ends the mark");
assert.equal(isMemoryActive(recalled), false, "no count is shown — the number lives in the log");

// Nothing selected, skipped, aborted, failed: all end the mark and say nothing else.
for (const status of ["empty", "aborted", "error", "skip-no-query", "skip-budget", "skip-no-manager"]) {
  const cleared = reduceMemoryActivity(recalling, frame("memory:prefetch", { status }));
  assert.equal(cleared.working, null, `"${status}" ends the mark`);
}

// ============================================================================
// Extraction: start / queued in flight, everything else off
// ============================================================================
const saving = fold(frame("memory:extract", { status: "start" }));
assert.equal(saving.working, "save", "extraction is its own in-flight stage");
assert.equal(isMemoryActive(saving), true);

assert.equal(
  fold(frame("memory:extract", { status: "queued" })).working,
  "save",
  "a queued extraction means the previous one is still running"
);

for (const status of ["complete", "empty", "error", "skip-short", "skip-no-adapter"]) {
  const cleared = reduceMemoryActivity(saving, frame("memory:extract", { status, count: 1 }));
  assert.equal(cleared.working, null, `"${status}" ends the mark`);
}

// ============================================================================
// Consolidation: in flight only
// ============================================================================
const consolidating = fold(frame("memory:consolidate", { status: "start" }));
assert.equal(consolidating.working, "consolidate");
assert.equal(
  reduceMemoryActivity(consolidating, frame("memory:consolidate", { status: "complete", before: 25, after: 9 }))
    .working,
  null
);

// ============================================================================
// Everything else is reference-identical (no repaint)
// ============================================================================
// The `lifecycle` channel carries tool starts/ends, message boundaries, compaction outcomes… The
// mark must ignore all of them WITHOUT allocating, or the footer repaints several times a turn.
const idle = emptyMemoryActivity();
for (const [type, payload] of [
  ["agent:tool-start", { tool_call_id: "c1", tool_name: "read_file" }],
  ["agent:tool-end", { tool_call_id: "c1" }],
  ["turn:end", {}],
  ["compaction:auto-complete", {}],
]) {
  assert.equal(reduceMemoryActivity(idle, frame(type, payload)), idle, `"${type}" leaves the state untouched`);
}

// A terminal status that finds nothing in flight must not allocate a fresh object either: the
// reducer used to rebuild `{ working: null }` per event.
for (const [type, payload] of [
  ["memory:prefetch", { status: "empty" }],
  ["memory:extract", { status: "complete", count: 0 }],
  ["memory:consolidate", { status: "complete", before: 3, after: 3 }],
]) {
  assert.equal(reduceMemoryActivity(idle, frame(type, payload)), idle, `"${type}" is a no-op when idle`);
}

// In-flight work IS a new object; a repeat of the stage already in flight is not.
const working = fold(frame("memory:prefetch", { status: "start" }));
assert.notEqual(working, idle, "going in flight allocates");
assert.deepEqual(working, { working: "recall" }, "the state carries the stage and nothing else");
assert.equal(
  reduceMemoryActivity(working, frame("memory:prefetch", { status: "start" })),
  working,
  "a repeat start does not allocate"
);

console.log("memory-activity validation passed");
