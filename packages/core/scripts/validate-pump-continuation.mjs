/**
 * Validates mid-run queue deferral (pumpDepth vs stale status).
 *
 * Run: pnpm --filter @codent/core run validate:pump-continuation
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { AgentLog, ManagedAgent, shouldDeferMidRunQueue } from "../dist/dev.mjs";

assert.equal(shouldDeferMidRunQueue({ pumpDepth: 1, status: "running" }), true, "active pump defers");
assert.equal(shouldDeferMidRunQueue({ pumpDepth: 0, status: "waiting" }), true, "approval wait defers");
assert.equal(shouldDeferMidRunQueue({ pumpDepth: 0, status: "awaiting_user" }), true, "ask_user defers");
// A manual `/compact` has no pump, so `pumpDepth` cannot cover it. Starting a turn here appends the
// summary checkpoint inside a half-finished turn and resets the window usage the new turn is
// accumulating — the message must queue until the compaction ends.
assert.equal(shouldDeferMidRunQueue({ pumpDepth: 0, status: "compacting" }), true, "manual compaction defers");
assert.equal(shouldDeferMidRunQueue({ pumpDepth: 1, status: "compacting" }), true, "auto compaction defers too");

assert.equal(
  shouldDeferMidRunQueue({ pumpDepth: 0, status: "running" }),
  false,
  "stale running after pump exit must not defer"
);
assert.equal(shouldDeferMidRunQueue({ pumpDepth: 0, status: "responding" }), false, "stale responding must not defer");
assert.equal(shouldDeferMidRunQueue({ pumpDepth: 0, status: "completed" }), false, "completed allows send");
assert.equal(shouldDeferMidRunQueue({ pumpDepth: 0, status: "idle" }), false, "idle allows send");

// A queued pump belongs to the transcript generation it was scheduled for. A
// clear/resume must invalidate it before it can begin a real model turn.
{
  const managed = new ManagedAgent(
    { name: "pump-epoch", model: "test-model" },
    { log: new AgentLog(), tools: {}, todoManager: null }
  );
  const chat = managed.initChat({});
  let pumps = 0;
  chat.pumpToolPhases = async () => {
    pumps += 1;
  };

  const queued = chat.admitRun({ source: "prompt", turn: "prompt" });
  assert.equal(chat.isRunActive(), true, "a queued pump counts as active");
  chat.clearTranscript();
  await queued;
  assert.equal(pumps, 0, "a pump queued before clearTranscript must not start");

  const stopped = chat.admitRun({ source: "prompt", turn: "prompt" });
  chat.stopIfActive("session-switch");
  await stopped;
  assert.equal(pumps, 0, "a pump queued before stopIfActive must not start");
}

// A stale callback must not consume the NEW epoch's pending slot. Without epoch ownership,
// A (old) decrements the shared count after clear, B is still queued but looks absent, and a
// third enqueue starts a second pump.
{
  const managed = new ManagedAgent(
    { name: "pump-epoch-race", model: "test-model" },
    { log: new AgentLog(), tools: {}, todoManager: null }
  );
  const chat = managed.initChat({});
  let pumps = 0;
  let releasePump;
  const pumpGate = new Promise((resolve) => {
    releasePump = resolve;
  });
  chat.pumpToolPhases = async () => {
    pumps += 1;
    await pumpGate;
  };

  const oldRun = chat.admitRun({ source: "prompt", turn: "prompt" });
  let newPendingAfterOld = false;
  let duplicate;
  const observedOld = oldRun.then(() => {
    // Runs after A's stale callback, before B (the fresh run) starts.
    newPendingAfterOld = chat.isRunActive();
    duplicate = chat.admitRun({ source: "prompt", turn: "prompt" });
  });
  chat.clearTranscript();
  const freshRun = chat.admitRun({ source: "prompt", turn: "prompt" });

  await observedOld;
  assert.equal(newPendingAfterOld, true, "a stale callback must not clear the fresh pending slot");
  releasePump();
  await freshRun;
  await duplicate;
  assert.equal(pumps, 1, "only the fresh epoch's pump may run");
}

// A pump queued while another was live must not start a model call over a settled turn.
//
// An approval answered during `applyCommandSafetyPolicy` (an awaited CoreEnv call), or a late
// auto-mode batch, enqueues a pump even though the LIVE pump is about to finish the turn itself.
// The queued pump used to run `executeStream` unconditionally: `completed` became `running` again
// and a whole model call was spent re-asking a transcript that already had its answer.
{
  const managed = new ManagedAgent(
    { name: "pump-admission", model: "test-model" },
    { log: new AgentLog(), tools: {}, todoManager: null }
  );
  const chat = managed.initChat({});
  const channel = chat.getUIChannel();
  let streams = 0;
  chat.executeStream = async () => {
    streams += 1;
  };

  channel.setMessages([
    { id: "u1", role: "user", parts: [{ type: "text", content: "run it" }] },
    {
      id: "a1",
      role: "assistant",
      parts: [
        {
          type: "tool-call",
          id: "call_1",
          name: "run_command",
          arguments: "{}",
          state: "complete",
          output: { success: true, stdout: "ok", exitCode: 0 },
        },
      ],
    },
    { id: "a2", role: "assistant", parts: [{ type: "text", content: "done" }] },
  ]);

  await chat.pumpToolPhases?.();
  assert.equal(streams, 0, "nothing left to continue ⇒ no model call");
  assert.equal(managed.getStatus(), "idle", "…and the turn is not reopened");

  channel.addUserMessage("next");
  await chat.pumpToolPhases?.();
  assert.equal(streams, 1, "a user message still starts the model call");
}

// A throw during pump SETUP (before the loop's try block) used to skip the finally: pumpDepth
// stayed > 0, the run token stayed valid, and every later message queued with nothing to drain
// it — plus `admitRun`'s promise rejected with no handler. The setup belongs inside the
// guard, and the catch must finalize the turn as an error.
{
  const managed = new ManagedAgent(
    { name: "pump-setup-throw", model: "test-model" },
    { log: new AgentLog(), tools: {}, todoManager: null }
  );
  const chat = managed.initChat({});
  const channel = chat.getUIChannel();
  channel.addUserMessage("start");

  const originalPrepare = managed.statusController.prepareRunPhase;
  managed.statusController.prepareRunPhase = () => {
    throw new Error("prepare exploded");
  };

  await chat.pumpToolPhases?.();
  assert.equal(chat.isRunActive(), false, "a setup throw must leave no live/queued pump");
  assert.equal(managed.getStatus(), "error", "and the turn settles as a failed run");

  // The agent is usable again instead of queueing forever.
  managed.statusController.prepareRunPhase = originalPrepare;
  let streams = 0;
  chat.executeStream = async () => {
    streams += 1;
  };
  channel.addUserMessage("again");
  await chat.pumpToolPhases?.();
  assert.equal(streams, 1, "the next turn still runs");
}

// ---------------------------------------------------------------------------
// Wiring guards for the state-transition convergence points.
//
// These are source assertions on purpose: each one is an ORDER/ownership rule inside the pump
// (private methods, no seam a unit test can drive), and the failure they prevent is silent.
// ---------------------------------------------------------------------------
{
  const src = readFileSync(fileURLToPath(new URL("../src/agent/run/chat-controller.ts", import.meta.url)), "utf8");

  // One preserve rule: the abort fallback and `interruptCurrentRun` used to disagree, and the
  // fallback undid the park. Assert the default is FORWARDED to `settleToolCalls`, not merely that
  // the string `?? true` exists.
  assert.match(
    src,
    /\(options\.preservePendingAskUser \?\? true\) \? \{ preservePendingAskUser: true \}/,
    "the default is forwarded to settleToolCalls"
  );

  // A chain pump admits on queued input; it must deliver that input BEFORE the first model call,
  // and must not do it while tools still need to run (that would put user text before the result).
  const phaseZeroStart = src.indexOf("} else if (");
  const phaseZeroEnd = src.indexOf("await this.executeStream");
  assert.ok(phaseZeroStart >= 0 && phaseZeroEnd > phaseZeroStart, "the phase-0 anchors resolve");
  const phaseZero = src.slice(phaseZeroStart, phaseZeroEnd);
  assert.match(
    phaseZero,
    /needsToolPhaseContinue\(currentMessages(?:, [^)]*)?\)/,
    "a settled TOOL turn is not drained"
  );
  assert.match(
    phaseZero,
    /this\.drainQueuedInputIntoChannel\(\)/,
    "phase 0 drains queued input before the first model call"
  );
  // The policy moved into the helper so no call site can re-implement half of it: steering wins over
  // follow-up, and the drain's own `prompt:submit` rows are never duplicated by `prepareForRun`.
  const drainStart = src.indexOf("private drainQueuedInputIntoChannel");
  const drainEnd = src.indexOf("private emitQueuedPromptRows");
  assert.ok(drainStart >= 0 && drainEnd > drainStart, "the drain-helper anchors resolve");
  const drainHelper = src.slice(drainStart, drainEnd);
  assert.match(
    drainHelper,
    /if \(!this\.drainSteerIntoChannel\(\) && !this\.drainFollowUpIntoChannel\(\)\) return false;/,
    "steering wins; follow-up only when no steer"
  );
  assert.match(drainHelper, /markNextPreparePromptRowsEmitted\(\)/, "the drain marks its prompt rows once");

  // The wire override's drop set is a TURN fact. A `chained` pump continues the same turn (an
  // approval / `ask_user` answer, a phase-budget continuation), so clearing it there re-sent the
  // media the previous phase had just had rejected — and paid for another widened retry.
  assert.match(
    src,
    /if \(!chained\)\s*this\.managed\.run\.resetWireOverrideForTurn\(\)/,
    "only a new turn clears the widened multimodal drop set"
  );
  const turnResetAt = src.indexOf("resetWireOverrideForTurn(");
  assert.ok(turnResetAt > 0, "the pump clears the turn-scoped wire override");
  assert.ok(
    turnResetAt < src.indexOf("for (let toolPhase"),
    "the turn boundary is before the phase loop, not inside it"
  );

  // Queue admission's order is the rule: a manual compaction owns the agent before the stale-token
  // shortcut, a parked run outranks a stale pump, and a stale pump outranks a queued one. Any
  // reordering is a behaviour change, so pin it rather than the individual conditions.
  const deferStart = src.indexOf("private shouldDeferQueue");
  const deferEnd = src.indexOf("private notifyQueueListeners");
  assert.ok(deferStart >= 0 && deferEnd > deferStart, "the shouldDeferQueue anchors resolve");
  const defer = src.slice(deferStart, deferEnd);
  const order = [
    "activity.compaction || activity.compactionProjection",
    "activity.parked",
    "activity.stalePump",
    "activity.queuedPump",
  ].map((token) => defer.indexOf(token));
  assert.ok(
    order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])),
    `queue admission order must be compaction → parked → stale pump → queued pump (got ${order.join(", ")})`
  );

  // Esc is a turn outcome: it goes through the shared finalizer (status + finalizeRun + summary),
  // not a hand-rolled sequence that skipped `turn:summary`.
  const start = src.indexOf("private interruptCurrentRun");
  const end = src.indexOf("setSteeringMode", start);
  assert.ok(start !== -1 && end > start, "interruptCurrentRun is present");
  const interrupt = src.slice(start, end);
  assert.match(interrupt, /finalizeChat\(\{[\s\S]{0,600}?kind,/, "Esc finalizes through the shared finalizer");
  assert.match(
    interrupt,
    /kind = deriveCancelVerdict\(this\.managed\.getAgentState\(\)\)/,
    "a failed run keeps `error` (read from the AXIS: `wait=question` hides it in the projection)"
  );
  assert.match(interrupt, /usageBefore: baselines\.usage/, "the summary uses the pump's usage baseline");
  assert.match(interrupt, /costBefore: baselines\.cost/, "…cost baseline");
  assert.match(interrupt, /toolCallsBefore: baselines\.toolCalls/, "…tool-call baseline");

  // The release helper runs from `abort()` — i.e. BEFORE this read. It may reset the depth, but it
  // must not clear `pumpBaselines`, or the branch above is dead code and every Esc silently drops its
  // `turn:summary` again (the regression this assertion exists for).
  const releaseStart = src.indexOf("releaseRunBookkeeping(): void {");
  assert.ok(releaseStart !== -1, "releaseRunBookkeeping is present");
  const release = src.slice(releaseStart, src.indexOf("}", releaseStart) + 1);
  assert.match(release, /this\.pumpDepth = 0/, "the release resets the pump depth");
  assert.match(release, /this\.pumpBaselines = null/, "…and releases the baselines with the invalidated run");

  // Ordering is the invariant: because the abort releases them, the finalize path must have
  // snapshotted the baselines FIRST. Reading after the abort silently dropped every Esc's
  // `turn:summary` (the invalidated pump skips its own outcome path), so both halves are asserted.
  const snapshotAt = interrupt.indexOf("const baselines = this.pumpBaselines;");
  const abortAt = interrupt.indexOf("this.managed.abort(");
  assert.ok(snapshotAt !== -1, "interruptCurrentRun snapshots the baselines");
  assert.ok(abortAt !== -1 && snapshotAt < abortAt, "…before abort(), which releases them");

  // …and the host-facing `abort()` must actually reach the release helper. Without this call the
  // original bug is back (depth stuck > 0 ⇒ `isPumpLive()` true forever, input parked in a queue no
  // pump drains), and nothing else in the suite would notice.
  const managedSrc = readFileSync(fileURLToPath(new URL("../src/managers/managed-agent.ts", import.meta.url)), "utf8");
  const abortStart = managedSrc.indexOf("abort(reason?: string");
  assert.ok(abortStart !== -1, "ManagedAgent.abort is present");
  const abortBody = managedSrc.slice(abortStart, abortStart + 4000);
  assert.match(abortBody, /releaseRunBookkeeping\(\)/, "abort() releases the pump bookkeeping it invalidates");
}

// ---------------------------------------------------------------------------
// Answering an approval / a client tool RESUMES the parked turn
// ---------------------------------------------------------------------------
//
// `MAX_TURN_TOOL_PHASES` is per RUN, but a resumed pump arrives without the chain-pump mark and
// used to reset it — so asking for approval often enough bypassed the ceiling. The flag is the
// seam; the budget only becomes observable after 40 phases of a real model loop, so a dropped flag
// is invisible until then. Asserted against the source for the same reason the phase-order checks
// above are: the wiring is the contract.
{
  const controllerSrc = readFileSync(
    fileURLToPath(new URL("../src/agent/run/chat-controller.ts", import.meta.url)),
    "utf8"
  );
  const approvalSrc = readFileSync(
    fileURLToPath(new URL("../src/agent/approval/approval-decision-coordinator.ts", import.meta.url)),
    "utf8"
  );

  // The mark is recorded BEFORE the join: when a pump is already queued, THAT one does the work, so
  // the budget must continue on it rather than restart.
  const admitStart = controllerSrc.indexOf("private admitRun(");
  const admitEnd = controllerSrc.indexOf("\n  private ", admitStart + 1);
  assert.ok(admitStart >= 0 && admitEnd > admitStart, "the admitRun anchor resolves to one method body");
  const enqueue = controllerSrc.slice(admitStart, admitEnd);
  const markAt = enqueue.indexOf("this.pendingContinuesTurn = true");
  const joinAt = enqueue.indexOf("this.runPending()");
  assert.ok(markAt >= 0, "admitRun records the continues-turn mark");
  assert.ok(joinAt > markAt, "…before joining an already-queued pump");

  // A client tool's result is the end of a wait: the pump it schedules continues the same turn.
  // Bound by `source`, not by the `as const` spelling (a typed const is equivalent and must pass).
  const clientSourceAt = controllerSrc.indexOf('source: "client-tool"');
  assert.ok(clientSourceAt >= 0, "addToolResult declares its intent");
  assert.match(
    controllerSrc.slice(clientSourceAt, clientSourceAt + 120),
    /turn: "continue"/,
    "a client-tool answer resumes the SAME turn instead of restarting its budget"
  );
  assert.ok(controllerSrc.includes("this.admitRunDetached(intent)"), "…including the fire-and-forget path");

  // Both approval resume paths (a user decision, and policy/auto approval) schedule one pump; the
  // INTENT (continue, not prompt) is wired in the controller, so that is where it must be pinned.
  assert.equal((approvalSrc.match(/enqueueRun\(\)/g) ?? []).length, 2, "both approval resume paths schedule one pump");
  const portAt = controllerSrc.indexOf("enqueueRun: () =>");
  assert.ok(portAt >= 0, "the coordinator port is wired in the controller");
  assert.match(
    controllerSrc.slice(portAt, portAt + 180),
    /source: "approval", turn: "continue"/,
    "an approval resume CONTINUES the parked turn (resetting the budget would bypass the phase cap)"
  );
  assert.equal(
    (approvalSrc.match(/enqueueRun\(\{/g) ?? []).length,
    0,
    "the resume port carries no flags — the controller owns the intent"
  );
}

console.log("validate:pump-continuation passed");
