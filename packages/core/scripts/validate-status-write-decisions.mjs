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
  let pending = 0;
  const frames = [];
  const controller = createAgentStatusController({
    getStatus: () => projectAgentStatus(state),
    getAgentState: () => state,
    transition: (event) => {
      state = transition(state, event, { strict: false });
      const status = projectAgentStatus(state);
      frames.push(status);
      return status;
    },
    getError: () => "",
    setError: () => {},
    setPendingApprovalCount: (count) => {
      pending = count;
    },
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
    get pending() {
      return pending;
    },
    /** Every status the controller published, in order (each is one `agent:state` frame). */
    get frames() {
      return frames;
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
// 1c. Clearing an unbacked wait moves the badge with it.
//
// `clearUnbackedWait` clears the wait, so nothing is left to count: a stale `pendingApprovalCount`
// made the footer show "1 approval" beside an idle agent whose question no longer exists.
// ---------------------------------------------------------------------------
{
  const host = axesController({ type: "pause", wait: "approval" });
  host.controller.syncApprovals([{ toolCallId: "c1", toolName: "run_command", approvalId: "a1", input: {} }]);
  assert.equal(host.pending, 1, "precondition: the badge counts the engine's batch");
  host.controller.clearUnbackedWait();
  assert.equal(host.pending, 0, "clearing the wait zeroes the badge");
  assert.equal(host.status, "idle");
}

// ---------------------------------------------------------------------------
// 1d. A pump starting from a stale wait zeroes the badge WITHOUT publishing a terminal frame.
//
// `prepare` sets `wait: "none"` on its own; going through `clearUnbackedWait` first settled the
// previous turn, so the parent/ACP read `completed` immediately before a live run (`end_turn` and
// then streaming) — the transient frame this controller's batching exists to remove.
// ---------------------------------------------------------------------------
{
  const host = axesController({ type: "pause", wait: "approval" });
  host.controller.syncApprovals([{ toolCallId: "c1", toolName: "run_command", approvalId: "a1", input: {} }]);
  assert.equal(host.pending, 1, "precondition: a badge with no backing question");
  const before = host.frames.length;
  host.controller.prepareRunPhase([]);
  assert.equal(host.pending, 0, "…the badge does not outlive the wait the pump replaced");
  assert.equal(host.status, "running");
  assert.deepEqual(
    host.frames.slice(before),
    ["running"],
    "exactly one frame: no `completed`/`idle` transient before the run"
  );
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
