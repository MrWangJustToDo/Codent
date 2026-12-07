/**
 * Validates the footer's status line: the run-status wording, and the merge that puts memory
 * activity on the same line.
 *
 * Why it needs a test: the line is the only place either of them is visible, and three of its rules
 * are decisions rather than formatting —
 *
 *   1. a live retry owns the line, so the run status steps aside (except `reactive_compact`);
 *   2. memory work joins the SAME line, and ONE spinner covers either side being in flight (two
 *      spinners side by side read as two competing activities);
 *   3. a settled memory note keeps its own tone beside the run status, so a failed write stays red
 *      next to a green `Completed`.
 *
 * Run: node packages/app/test/footer-status-line.test.mjs
 */
import assert from "node:assert/strict";

import { resolveAgentStatusDisplay } from "../dist/utils/agent-status.mjs";
import { MEMORY_ACTIVITY_ICON, composeFooterStatusLine } from "../dist/utils/memory-activity.mjs";

const { formatDuration } = await import("@codent/core");

const status = (overrides) =>
  resolveAgentStatusDisplay({ status: "idle", error: "", lastRunDurationMs: 0, ...overrides });

const retry = (strategy) => ({ attempt: 1, maxAttempts: 3, strategy, startedAt: 0 });

// ============================================================================
// Run status wording
// ============================================================================
assert.deepEqual(status({ status: "running" }), { text: "Running...", tone: "primary", spinning: true });
assert.deepEqual(status({ status: "thinking" }), { text: "Thinking...", tone: "primary", spinning: true });
assert.deepEqual(status({ status: "responding" }), { text: "Responding...", tone: "primary", spinning: true });
assert.deepEqual(status({ status: "compacting" }), { text: "Compacting...", tone: "primary", spinning: true });
assert.deepEqual(status({ status: "waiting" }), { text: "Waiting", tone: "warning", bold: true, spinning: false });
assert.deepEqual(status({ status: "awaiting_user" }), {
  text: "Waiting",
  tone: "primary",
  bold: true,
  spinning: false,
});
assert.deepEqual(status({ status: "aborted" }), { text: "Aborted", tone: "muted", dim: true, spinning: false });
assert.deepEqual(status({ status: "idle" }), { text: "Ready", tone: "muted", dim: true, spinning: false });

// `Completed` names the duration only when there is one to name.
assert.deepEqual(status({ status: "completed", lastRunDurationMs: 1200 }), {
  text: `Completed in ${formatDuration(1200)}`,
  tone: "success",
  spinning: false,
});
assert.deepEqual(status({ status: "completed" }), { text: "Completed", tone: "success", spinning: false });

// The error status carries the message itself — the transcript's row may be scrolled away.
assert.deepEqual(status({ status: "error", error: "rate limited", lastRunDurationMs: 900 }), {
  text: "rate limited",
  tone: "danger",
  spinning: false,
});

// ============================================================================
// A live retry owns the line
// ============================================================================
for (const strategy of ["transient", "capability", "max_tokens"]) {
  for (const active of ["running", "thinking", "responding"]) {
    assert.equal(status({ status: active, retry: retry(strategy) }), null, `a ${strategy} retry silences ${active}`);
  }
}
// A reactive-compact retry IS the running status: compaction happens inside the run, so silencing
// the mark would leave only the backoff text on the line.
assert.equal(status({ status: "running", retry: retry("reactive_compact") })?.text, "Running...");
// Every other status is unaffected by a retry being present (`RetryStatus` renders beside it).
assert.equal(status({ status: "compacting", retry: retry("transient") })?.text, "Compacting...");
assert.equal(status({ status: "completed", retry: retry("transient") })?.text.startsWith("Completed"), true);

// ============================================================================
// Merging memory into the line
// ============================================================================
// Nothing to say on either side.
assert.equal(composeFooterStatusLine(null, null), null);

// Status only — the merged line is the status line, unchanged.
const runningLine = composeFooterStatusLine(status({ status: "running" }), null);
assert.deepEqual(runningLine, {
  segments: [{ text: "Running...", tone: "primary" }],
  spinning: true,
  text: "Running...",
});

// Memory only — a retry silenced the status, but memory work is still worth showing.
const memoryOnly = composeFooterStatusLine(null, {
  text: `${MEMORY_ACTIVITY_ICON} Recalling…`,
  tone: "primary",
  spinning: true,
});
assert.deepEqual(memoryOnly, {
  segments: [{ text: `${MEMORY_ACTIVITY_ICON} Recalling…`, tone: "primary" }],
  spinning: true,
  text: `${MEMORY_ACTIVITY_ICON} Recalling…`,
});

// Both in flight → ONE line, ONE spinner, joined by the separator.
const merged = composeFooterStatusLine(status({ status: "running" }), {
  text: `${MEMORY_ACTIVITY_ICON} Recalling…`,
  tone: "primary",
  spinning: true,
});
assert.equal(merged.text, `Running... · ${MEMORY_ACTIVITY_ICON} Recalling…`);
assert.equal(merged.spinning, true, "one spinner covers both sides");
assert.equal(merged.segments.length, 2, "one spinner, not one per segment");

// Completed + a settled note → static line, each segment keeps its own tone.
const settled = composeFooterStatusLine(status({ status: "completed", lastRunDurationMs: 1200 }), {
  text: `${MEMORY_ACTIVITY_ICON} 2 recalled`,
  tone: "success",
  spinning: false,
});
assert.equal(settled.text, `Completed in ${formatDuration(1200)} · ${MEMORY_ACTIVITY_ICON} 2 recalled`);
assert.equal(settled.spinning, false);
assert.deepEqual(
  settled.segments.map((segment) => segment.tone),
  ["success", "success"]
);

// A failed write stays red beside a green `Completed` (tone is per segment, not per line).
const failedWrite = composeFooterStatusLine(status({ status: "completed" }), {
  text: `${MEMORY_ACTIVITY_ICON} Save failed`,
  tone: "danger",
  spinning: false,
});
assert.deepEqual(
  failedWrite.segments.map((segment) => segment.tone),
  ["success", "danger"]
);

// A settled note beside a status that still needs the user's attention does not start a spinner.
const waitingWithNote = composeFooterStatusLine(status({ status: "waiting" }), {
  text: `${MEMORY_ACTIVITY_ICON} 1 saved`,
  tone: "success",
  spinning: false,
});
assert.equal(waitingWithNote.spinning, false);
assert.equal(waitingWithNote.segments[0].bold, true, "the status keeps its own weight");

// An `error` status with an empty message draws no status segment, so a memory note does not get a
// leading separator.
const emptyError = composeFooterStatusLine(status({ status: "error", error: "" }), {
  text: `${MEMORY_ACTIVITY_ICON} 2 recalled`,
  tone: "success",
  spinning: false,
});
assert.equal(emptyError.text, `${MEMORY_ACTIVITY_ICON} 2 recalled`);
assert.equal(composeFooterStatusLine(status({ status: "error", error: "" }), null), null);

console.log("footer-status-line: ok");
