/**
 * Validates the footer's memory activity state machine.
 *
 * Why it needs a test: the mark shows work that has no transcript row and no agent status of its
 * own — selection runs before the turn's first model call, extraction after the turn finalized — so
 * the only thing that can be wrong is invisible. Three behaviours are asserted here:
 *
 *   1. which `memory:*` statuses are in-flight (the spinner) and which settle into a note;
 *   2. that a settled note reaches the user with a count, and that a failure says which stage died;
 *   3. that every OTHER lifecycle event returns the state by reference — the context bar re-renders
 *      from this reducer, and a fresh object per tool call would repaint the whole footer.
 *
 * Run: node packages/app/test/memory-activity.test.mjs
 */
import assert from "node:assert/strict";

import {
  MEMORY_ACTIVITY_ICON,
  MEMORY_ACTIVITY_LINGER_MS,
  describeMemoryActivity,
  emptyMemoryActivity,
  reduceMemoryActivity,
} from "../dist/utils/memory-activity.mjs";

/** A lifecycle frame as it arrives from the `lifecycle` channel. */
const frame = (type, payload) => ({ type, payload, ts: 0, agentId: "agent-1" });

// ============================================================================
// Empty state
// ============================================================================
assert.equal(describeMemoryActivity(emptyMemoryActivity()), null, "an idle session draws nothing");
assert.ok(MEMORY_ACTIVITY_LINGER_MS > 0, "a settled note has a linger window");

// ============================================================================
// Selection: start → in-flight, selected → count
// ============================================================================
const recalling = reduceMemoryActivity(emptyMemoryActivity(), frame("memory:prefetch", { status: "start" }));
assert.equal(recalling.working, "recall", "the start status puts the mark in flight");
assert.deepEqual(describeMemoryActivity(recalling), {
  text: `${MEMORY_ACTIVITY_ICON} Recalling…`,
  tone: "primary",
  spinning: true,
});

const recalled = reduceMemoryActivity(recalling, frame("memory:prefetch", { status: "selected", count: 2 }));
assert.equal(recalled.working, null, "the outcome ends the spinner");
assert.deepEqual(recalled.note, { kind: "recall", count: 2 });
assert.deepEqual(describeMemoryActivity(recalled), {
  text: `${MEMORY_ACTIVITY_ICON} 2 recalled`,
  tone: "success",
  spinning: false,
});

// A query that selected nothing is not news: the spinner ends, nothing replaces it.
for (const status of ["empty", "aborted", "skip-no-query", "skip-budget", "skip-no-manager"]) {
  const cleared = reduceMemoryActivity(recalling, frame("memory:prefetch", { status }));
  assert.equal(cleared.working, null, `"${status}" ends the spinner`);
  assert.equal(cleared.note, null, `"${status}" reports nothing to the user`);
}

// ============================================================================
// Extraction: start / queued → in-flight, complete → saved count
// ============================================================================
const saving = reduceMemoryActivity(recalled, frame("memory:extract", { status: "start" }));
assert.equal(saving.working, "save", "extraction runs its own stage label");
assert.equal(describeMemoryActivity(saving).spinning, true, "the in-flight stage outranks a lingering note");
assert.deepEqual(describeMemoryActivity(saving), {
  text: `${MEMORY_ACTIVITY_ICON} Saving…`,
  tone: "primary",
  spinning: true,
});

assert.equal(
  reduceMemoryActivity(emptyMemoryActivity(), frame("memory:extract", { status: "queued" })).working,
  "save",
  "a queued extraction means the previous one is still running"
);

const saved = reduceMemoryActivity(saving, frame("memory:extract", { status: "complete", count: 1 }));
assert.deepEqual(saved.note, { kind: "saved", count: 1 });
assert.deepEqual(describeMemoryActivity(saved), {
  text: `${MEMORY_ACTIVITY_ICON} 1 saved`,
  tone: "success",
  spinning: false,
});

// A turn too short to extract from, or a session with no provider, was never working.
assert.equal(
  reduceMemoryActivity(emptyMemoryActivity(), frame("memory:extract", { status: "skip-short", count: 3 })).working,
  null
);

// ============================================================================
// Consolidation: in flight only (its before/after numbers are log-level facts)
// ============================================================================
const consolidating = reduceMemoryActivity(emptyMemoryActivity(), frame("memory:consolidate", { status: "start" }));
assert.equal(consolidating.working, "consolidate");
assert.deepEqual(describeMemoryActivity(consolidating), {
  text: `${MEMORY_ACTIVITY_ICON} Consolidating…`,
  tone: "primary",
  spinning: true,
});
assert.equal(
  reduceMemoryActivity(consolidating, frame("memory:consolidate", { status: "complete", before: 25, after: 9 }))
    .working,
  null
);

// ============================================================================
// Failures name the stage that failed — "memory failed" alone is not actionable
// ============================================================================
for (const [type, stage] of [
  ["memory:prefetch", "recall"],
  ["memory:extract", "save"],
]) {
  const failed = reduceMemoryActivity(emptyMemoryActivity(), frame(type, { status: "error", error: "boom" }));
  assert.deepEqual(failed.note, { kind: "failed", stage });
  assert.deepEqual(describeMemoryActivity(failed), {
    text: `${MEMORY_ACTIVITY_ICON} ${stage === "recall" ? "Recall" : "Save"} failed`,
    tone: "danger",
    spinning: false,
  });
}

// ============================================================================
// Everything else is reference-identical (no repaint)
// ============================================================================
// The `lifecycle` channel carries tool starts/ends, message boundaries, compaction outcomes… The
// mark must ignore all of them WITHOUT allocating, or the footer repaints several times a turn.
const settled = reduceMemoryActivity(emptyMemoryActivity(), frame("memory:prefetch", { status: "selected", count: 3 }));
for (const [type, payload] of [
  ["agent:tool-start", { tool_call_id: "c1", tool_name: "read_file" }],
  ["agent:tool-end", { tool_call_id: "c1" }],
  ["turn:end", {}],
  ["compaction:auto-complete", {}],
]) {
  assert.equal(reduceMemoryActivity(settled, frame(type, payload)), settled, `"${type}" leaves the mark untouched`);
}

// A repeat terminal status must not restart the linger window by allocating a new state either.
const idle = clearToIdle();
assert.equal(reduceMemoryActivity(idle, frame("memory:prefetch", { status: "empty" })), idle);

function clearToIdle() {
  return reduceMemoryActivity(
    reduceMemoryActivity(emptyMemoryActivity(), frame("memory:prefetch", { status: "start" })),
    frame("memory:prefetch", { status: "empty" })
  );
}

console.log("memory-activity validation passed");
