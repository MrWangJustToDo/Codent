/**
 * What a status write means when the axes and the projection disagree.
 *
 * `AgentStatus` is a lossy projection of `AgentState`. Two rules keep a legacy write from
 * corrupting the axes:
 *
 * 1. `clearUnbackedWait` may only SETTLE a turn that has a verdict. A wait asserted without a run
 *    behind it (a stale host UI, a switch that dropped the question) used to be settled as
 *    `completed`: a verdict for a turn that never started, with no `turn:start`, no `finalizeRun`
 *    and no `agent:stop` — and a UI that briefly showed "Completed". It must `reset` instead.
 * 2. A pending QUESTION outlives the turn's verdict. Clearing the wait still applies the outcome
 *    (error/completed) instead of inventing a new one.
 *
 * Run: pnpm --filter @codent/core run validate:status-write-decisions
 */

import assert from "node:assert/strict";

import { createAgentStatusController, projectAgentStatus, transition } from "../dist/dev.mjs";

const INITIAL = { lifecycle: "ready", run: "idle", wait: "none", outcome: "none", stream: "none" };

/** A controller backed by the REAL transition table, so the assertions read the axes. */
function axesController(...events) {
  let state = INITIAL;
  for (const event of events) state = transition(state, event, { strict: false });
  const controller = createAgentStatusController({
    getStatus: () => projectAgentStatus(state),
    getAgentState: () => state,
    transition: (event) => {
      state = transition(state, event, { strict: false });
      return projectAgentStatus(state);
    },
    getError: () => "",
    setError: () => {},
    setPendingApprovalCount: () => {},
    // No transcript interaction backs the wait in these cases — that is the whole point.
    getMessages: () => [],
  });
  return {
    controller,
    get state() {
      return state;
    },
    get status() {
      return projectAgentStatus(state);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. A wait with NO run behind it is cleared by reset, never by a fabricated `completed`.
// ---------------------------------------------------------------------------
{
  const host = axesController({ type: "pause", wait: "approval" });
  assert.equal(host.status, "waiting", "precondition: parked on an approval with no run");
  assert.equal(host.state.run, "idle", "precondition: there is no run phase to preserve");
  host.controller.clearUnbackedWait();
  assert.equal(host.status, "idle", "an unbacked wait resets to idle");
  assert.equal(host.state.outcome, "none", "no verdict was invented for a turn that never ran");
}

// ---------------------------------------------------------------------------
// 1b. A wait asserted DURING a live run only clears the wait — resetting would clear `run`.
// ---------------------------------------------------------------------------
{
  const host = axesController({ type: "prepare" }, { type: "pause", wait: "question" });
  assert.equal(host.status, "awaiting_user", "precondition: a question asserted mid-run");
  assert.notEqual(host.state.run, "idle", "precondition: the run is live");
  host.controller.clearUnbackedWait("question");
  assert.equal(host.state.wait, "none", "the unbacked question is cleared");
  assert.notEqual(host.state.run, "idle", "the live run phase survives the clear");
  assert.equal(host.status, "running", "…and the agent reports the run it is still doing");
}

// ---------------------------------------------------------------------------
// 2. A wait over a settled FAULT keeps the fault (the question hides it in the projection).
// ---------------------------------------------------------------------------
{
  const host = axesController(
    { type: "prepare" },
    { type: "pause", wait: "question" },
    { type: "fail", error: "provider down" }
  );
  assert.equal(host.status, "awaiting_user", "precondition: the question wins the projection");
  host.controller.clearUnbackedWait("question");
  assert.equal(host.status, "error", "clearing the wait reveals the recorded fault");
  assert.equal(host.state.outcome, "error", "the fault is preserved, not overwritten with completed");
}

// ---------------------------------------------------------------------------
// 3. A wait over a completed turn settles to completed (the only verdict-preserving clear).
// ---------------------------------------------------------------------------
{
  const host = axesController(
    { type: "prepare" },
    { type: "pause", wait: "question" },
    { type: "settle", result: "completed" }
  );
  assert.equal(host.status, "awaiting_user", "precondition: question still owed after the turn ended");
  host.controller.clearUnbackedWait("question");
  assert.equal(host.status, "completed", "the completed verdict survives the clear");
  assert.equal(host.state.wait, "none", "the wait is cleared");
}

// ---------------------------------------------------------------------------
// 4. No wait at all: the escape hatch is inert (it must not reset a live run).
// ---------------------------------------------------------------------------
{
  const host = axesController({ type: "prepare" });
  const before = { ...host.state };
  host.controller.clearUnbackedWait();
  assert.deepEqual(host.state, before, "a controller with no parked wait does nothing");
}

console.log("status write decisions validation passed");
