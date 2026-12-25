/**
 * Validates the footer's memory mark state machine.
 *
 * Why it needs a test: the mark shows work that has no transcript row and no agent status of its
 * own — selection runs before the turn's first model call, extraction after the turn finalized — so
 * the only thing that can be wrong is invisible. Four behaviours are asserted here:
 *
 *   1. which `memory:*` statuses put the glyph up, and which take it down;
 *   2. that a FAILED stage keeps the glyph and only changes its tone (a lost write is the one thing
 *      the run status cannot report), and that the next memory activity clears it;
 *   3. that the mark is a PREFIX in front of the run status, and that nothing is drawn without it;
 *   4. that every OTHER lifecycle event returns the state by reference — the context bar re-renders
 *      from this reducer, and a fresh object per tool call would repaint the whole footer.
 *
 * Run: node packages/app/test/memory-activity.test.mjs
 */
import assert from "node:assert/strict";

import {
  MEMORY_ACTIVITY_ICON,
  composeStatusLineText,
  describeMemoryMark,
  emptyMemoryActivity,
  reduceMemoryActivity,
} from "../dist/utils/memory-activity.mjs";

/** A lifecycle frame as it arrives from the `lifecycle` channel. */
const frame = (type, payload) => ({ type, payload, ts: 0, agentId: "agent-1" });

/** Fold a list of frames over the empty state. */
const fold = (...events) => events.reduce(reduceMemoryActivity, emptyMemoryActivity());

/** The mark as text, or null — what the status line is prefixed with. */
const markText = (state) => describeMemoryMark(state)?.text ?? null;
const markTone = (state) => describeMemoryMark(state)?.tone ?? null;

// ============================================================================
// Empty state: no mark
// ============================================================================
assert.equal(markText(emptyMemoryActivity()), null, "an idle session draws no mark");
assert.equal(composeStatusLineText({ text: "Ready" }, describeMemoryMark(emptyMemoryActivity())), "Ready");

// ============================================================================
// Selection: `start` puts the mark up, every outcome takes it down
// ============================================================================
const recalling = fold(frame("memory:prefetch", { status: "start" }));
assert.equal(recalling.working, "recall", "the start status is the in-flight stage");
assert.equal(markText(recalling), `${MEMORY_ACTIVITY_ICON} `, "the in-flight mark is the bare glyph");
assert.equal(markTone(recalling), "primary");
assert.equal(
  composeStatusLineText({ text: "Running..." }, describeMemoryMark(recalling)),
  `${MEMORY_ACTIVITY_ICON} Running...`,
  "the mark goes in FRONT of the run status"
);

const recalled = reduceMemoryActivity(recalling, frame("memory:prefetch", { status: "selected", count: 2 }));
assert.equal(recalled.working, null, "the outcome ends the mark");
assert.equal(markText(recalled), null, "no count is shown — the number lives in the log");

// Nothing selected, skipped, aborted: all end the mark and say nothing else.
for (const status of ["empty", "aborted", "skip-no-query", "skip-budget", "skip-no-manager"]) {
  assert.equal(markText(reduceMemoryActivity(recalling, frame("memory:prefetch", { status }))), null, `"${status}"`);
}

// ============================================================================
// A failure keeps the glyph, in the danger tone
// ============================================================================
const recallFailed = reduceMemoryActivity(recalling, frame("memory:prefetch", { status: "error", error: "boom" }));
assert.deepEqual(recallFailed, { working: null, failed: true }, "a failed stage is not in flight, it is failed");
assert.equal(markTone(recallFailed), "danger", "the failure is the one thing the colour says");
assert.equal(
  composeStatusLineText({ text: "Completed in 1.2s" }, describeMemoryMark(recallFailed)),
  `${MEMORY_ACTIVITY_ICON} Completed in 1.2s`,
  "a failed write is still visible next to a green `Completed`"
);

// The next memory activity settles it: a retry restores the primary tone, a later success clears it.
assert.equal(markTone(reduceMemoryActivity(recallFailed, frame("memory:prefetch", { status: "start" }))), "primary");
assert.equal(
  markText(reduceMemoryActivity(recallFailed, frame("memory:prefetch", { status: "selected", count: 1 }))),
  null,
  "a successful recall clears the stale red"
);
assert.equal(
  markText(reduceMemoryActivity(recallFailed, frame("memory:extract", { status: "start" }))),
  `${MEMORY_ACTIVITY_ICON} `,
  "a later extraction draws its own mark"
);
assert.equal(
  markText(reduceMemoryActivity(recallFailed, frame("memory:extract", { status: "skip-short", count: 3 }))),
  null,
  "and a skipped one still clears the failure"
);

// ============================================================================
// Extraction: start / queued in flight, error failed, everything else off
// ============================================================================
const saving = fold(frame("memory:extract", { status: "start" }));
assert.equal(saving.working, "save", "extraction is its own in-flight stage");
assert.equal(markTone(saving), "primary");

assert.equal(
  fold(frame("memory:extract", { status: "queued" })).working,
  "save",
  "a queued extraction means the previous one is still running"
);

assert.deepEqual(
  reduceMemoryActivity(saving, frame("memory:extract", { status: "error", error: "no files" })),
  { working: null, failed: true },
  "the extract path also reports consolidation failures, so this covers both stages"
);

for (const status of ["complete", "empty", "skip-short", "skip-no-adapter"]) {
  const settled = reduceMemoryActivity(saving, frame("memory:extract", { status, count: 1 }));
  assert.equal(settled.working, null, `"${status}" ends the mark`);
  assert.equal(settled.failed, false, `"${status}" is not a failure`);
}

// ============================================================================
// Consolidation: in flight only (a failure surfaces through memory:extract)
// ============================================================================
const consolidating = fold(frame("memory:consolidate", { status: "start" }));
assert.equal(consolidating.working, "consolidate");
assert.equal(
  reduceMemoryActivity(consolidating, frame("memory:consolidate", { status: "complete", before: 25, after: 9 }))
    .working,
  null
);

// A recall cancelled by Esc may not produce `memory:prefetch { status: "aborted" }`: the run epoch is
// invalidated first, so the helper correctly suppresses the stale outcome. The lifecycle abort is the
// fallback that clears only the selection mark.
assert.equal(
  markText(reduceMemoryActivity(recalling, frame("agent:abort", { cause: "user-cancelled" }))),
  null,
  "an agent abort clears an in-flight memory selection"
);
assert.equal(
  reduceMemoryActivity(saving, frame("agent:abort", { cause: "user-cancelled" })),
  saving,
  "an agent abort does not hide post-turn extraction activity"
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

// A terminal status that changes nothing must not allocate either.
for (const [type, payload] of [
  ["memory:prefetch", { status: "empty" }],
  ["memory:extract", { status: "complete", count: 0 }],
  ["memory:consolidate", { status: "skip", count: 3 }],
]) {
  assert.equal(reduceMemoryActivity(idle, frame(type, payload)), idle, `"${type}" is a no-op when idle`);
}

// In-flight work IS a new object; work that is already settled is not.
const working = fold(frame("memory:prefetch", { status: "start" }));
assert.notEqual(working, idle, "going in flight allocates");
assert.deepEqual(working, { working: "recall", failed: false }, "the state carries the stage and the failure flag");
assert.equal(
  reduceMemoryActivity(working, frame("memory:prefetch", { status: "start" })),
  working,
  "a repeat start does not allocate"
);
assert.equal(
  reduceMemoryActivity(recallFailed, frame("memory:prefetch", { status: "error", error: "boom" })),
  recallFailed,
  "a repeat failure does not allocate"
);

console.log("memory-activity validation passed");
