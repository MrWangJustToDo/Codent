/**
 * Validates the footer's run-status wording: what each status says, its tone, and which ones a live
 * retry silences.
 *
 * Why it needs a test: the status line is the only place any of it is visible, and two of its rules
 * are decisions rather than formatting —
 *
 *   1. a live retry owns the line, so the status mark steps aside (except `reactive_compact`, which
 *      compacts *inside* the run);
 *   2. each status keeps its own weight/tone, so a theme switch and a terminal outcome both read
 *      right without a terminal.
 *
 * The memory mark that prefixes this text is asserted next door (`memory-activity.test.mjs`).
 *
 * Run: node packages/app/test/footer-status-line.test.mjs
 */
import assert from "node:assert/strict";

import { resolveAgentStatusDisplay } from "../dist/utils/agent-status.mjs";

const { formatDuration } = await import("@codent/core");

const status = (overrides) =>
  resolveAgentStatusDisplay({ status: "idle", error: "", lastRunDurationMs: 0, ...overrides });

const retry = (strategy) => ({ attempt: 1, maxAttempts: 3, strategy, startedAt: 0 });

// ============================================================================
// Wording and tone per status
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
// …but an error whose text was already cleared draws nothing. That is a real ordering, not a
// defensive case: a thrown failure settles the attempt as `error` and the recovery layer clears the
// text before the retry replaces it, so the footer saw a danger-coloured empty box (i.e. a blank line)
// for the length of the backoff.
assert.equal(status({ status: "error", error: "" }), null, "an error with no message draws no mark");
assert.equal(status({ status: "error", error: "   " }), null, "whitespace is not a message");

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

console.log("footer-status-line: ok");
