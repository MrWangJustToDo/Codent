/**
 * Validates unified status middleware approval transitions.
 *
 * Run: pnpm --filter @codent/core run validate:status-middleware
 */

import assert from "node:assert/strict";

import { AgentStatusController, createStatusMiddleware } from "../dist/dev.mjs";

let status = "running";
let pendingCount = 0;
const events = [];

const controller = new AgentStatusController({
  getStatus: () => status,
  setStatus: (next) => {
    status = next;
  },
  getError: () => "",
  setError: () => {},
  setPendingApprovalCount: (count) => {
    pendingCount = count;
  },
  emitEvent: (type, data) => {
    events.push({ type, data });
  },
});

const middleware = createStatusMiddleware({
  status: controller,
});

await middleware.onToolPhaseComplete?.(undefined, {
  toolCalls: [],
  results: [],
  needsApproval: [
    {
      toolCallId: "call-1",
      toolName: "run_command",
      input: { command: "ls" },
      approvalId: "approval_call-1",
    },
  ],
  needsClientExecution: [],
});

assert.equal(status, "waiting");
assert.equal(pendingCount, 1);
assert.equal(events.length, 1);
assert.equal(events[0].type, "agent:tool-approval-request");

await middleware.onBeforeToolCall?.(undefined, {
  toolCallId: "call-1",
  toolName: "run_command",
  input: {},
});

assert.equal(status, "running");
assert.equal(pendingCount, 0);

// ---------------------------------------------------------------------------
// The failure verdict is the PUMP's, not this middleware's
// ---------------------------------------------------------------------------
//
// Deliberately no `onError` hook: TanStack runs the terminal hooks while the iterator unwinds, which
// is EARLIER than the recovery loop's retry decision. A hook here therefore settled an attempt as
// failed for a failure that was then retried inside the same turn — measured on a thrown 429 and a
// thrown multimodal 403: the app showed `error` for the whole backoff, the log gained an
// `agent:stream-error` row for a turn that completed, and the live retry was hidden behind the
// (correct) rule that an error status wins the footer. Re-adding the hook is a decision, not a
// refactor: `runManagedSpan`'s `onError` (root pump) and `run-subagent`'s own `onError` are the two
// writers that run AFTER recovery gave up.
assert.equal(middleware.onError, undefined, "status middleware takes no failure verdict");

// The settle path it no longer owns still exists, exactly once: the pump calls the controller.
controller.onRunError("provider exploded");
assert.equal(status, "error", "the pump's onRunError is what records a failed turn");
assert.equal(events.at(-1)?.type, "agent:stream-error");
assert.equal(events.at(-1)?.data?.error, "provider exploded");

// External abort-shaped faults produce the same failure event (with stack when supplied).
{
  let externalStatus = "running";
  const externalEvents = [];
  const external = new AgentStatusController({
    getStatus: () => externalStatus,
    setStatus: (next) => {
      externalStatus = next;
    },
    getError: () => "",
    setError: () => {},
    setPendingApprovalCount: () => {},
    emitEvent: (type, data) => externalEvents.push({ type, data }),
  });
  external.onExternalError("external abort-shaped fault", "Error: external\n    at test");
  assert.equal(externalStatus, "error");
  assert.equal(externalEvents.length, 1);
  assert.equal(externalEvents[0].type, "agent:stream-error");
  assert.equal(externalEvents[0].data.error, "external abort-shaped fault");
  assert.equal(externalEvents[0].data.stack, "Error: external\n    at test", "external fault keeps its stack");
}

// ---------------------------------------------------------------------------
// A late duplicate finish must not overwrite the reason of an already-completed turn
// ---------------------------------------------------------------------------
{
  let status = "running";
  let finishReason = null;
  const lateController = new AgentStatusController({
    getStatus: () => status,
    setStatus: (next) => {
      status = next;
    },
    getError: () => "",
    setError: () => {},
    setPendingApprovalCount: () => {},
    setFinishReason: (reason) => {
      finishReason = reason;
    },
    emitEvent: () => {},
  });
  lateController.onRunFinish("stop");
  assert.equal(status, "completed", "a normal finish settles the turn");
  assert.equal(finishReason, "stop", "and records the finish reason");
  lateController.onRunFinish("length");
  assert.equal(status, "completed", "a duplicate finish does not settle again");
  assert.equal(finishReason, "stop", "nor overwrite the completed turn's finish reason");
  lateController.onRunFinish(null);
  assert.equal(finishReason, "stop", "a late null finish cannot erase the reason either");

  // Intermediate tool_calls/length finishes still record their reason without settling.
  let running = "running";
  let intermediateReason = null;
  const intermediate = new AgentStatusController({
    getStatus: () => running,
    setStatus: (next) => {
      running = next;
    },
    getError: () => "",
    setError: () => {},
    setPendingApprovalCount: () => {},
    setFinishReason: (reason) => {
      intermediateReason = reason;
    },
  });
  intermediate.onRunFinish("tool_calls");
  assert.equal(running, "running", "tool_calls does not settle the turn");
  assert.equal(intermediateReason, "tool_calls");
  intermediate.onRunFinish("length");
  assert.equal(running, "running", "length does not settle the turn");
  assert.equal(intermediateReason, "length");
}

console.log("status-middleware validation passed");
