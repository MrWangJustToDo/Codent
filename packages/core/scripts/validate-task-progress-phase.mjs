/**
 * A failed task's progress-summary must not publish a budget-cutoff phase.
 * Run: pnpm --filter @codent/core run validate:task-progress-phase
 */
import assert from "node:assert/strict";

import { finalizeSubagentTask, PROGRESS_SUMMARY_MARKER, TaskRunState } from "../dist/dev.mjs";

for (const failed of [true, false]) {
  for (const initialPhase of ["running", "summary"]) {
    for (const summaryFails of [false, true]) {
      const state = new TaskRunState("task-call");
      if (initialPhase === "summary") state.enterPhase("summary");
      const phases = [];
      const events = [];
      const previewMessages = [
        { id: "user", role: "user", parts: [{ type: "text", content: "Review the runtime" }] },
        { id: "assistant", role: "assistant", parts: [{ type: "text", content: "Still inspecting…" }] },
      ];
      let status = "running";
      let spawned = false;
      const result = await finalizeSubagentTask({
        subagentId: "child",
        profile: "explore",
        parentAgentId: "parent",
        prompt: "Review the runtime",
        previewMessages,
        output: "Still inspecting…",
        aborted: false,
        failed,
        ...(failed ? { errorMessage: "stream stalled" } : {}),
        // A failure may leave this finish reason behind from the previous tool iteration.
        finishReason: "tool_calls",
        maxIterations: 50,
        maxOutputLength: Infinity,
        runStartedAt: Date.now(),
        subagentManaged: {
          getAbortSignal: () => undefined,
          readIteration: () => ({ current: 3, max: 50 }),
          getCurrentRunId: () => "child-run",
          getStatus: () => status,
          runFinalizer: {
            finalizeDetached: ({ kind }) => {
              status = kind === "error" ? "error" : "completed";
            },
          },
          usage: {
            getTotal: () => ({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
            getBilledInputTokens: () => 10,
            getTotalCostUsd: () => 0,
          },
          emitEvent: (type, payload) => events.push({ type, payload }),
        },
        parentManaged: {},
        parentEpoch: { isCurrent: () => true },
        manager: { getAgent: () => undefined },
        aggregateUsageToParent: false,
        customTools: false,
        channel: { failRun() {} },
        enterPhase: (phase) => {
          phases.push(phase);
          state.enterPhase(phase);
        },
        spawn: async () => {
          spawned = true;
          assert.equal(state.phase, failed ? "error" : "limit", "the correct cause is visible while summarizing");
          if (summaryFails) throw new Error("summary unavailable");
          return { output: "Recovered progress", aborted: false, incomplete: false };
        },
      });
      assert.equal(spawned, true);
      assert.deepEqual(phases, [failed ? "error" : "limit"]);
      assert.equal(result.reachedLimit, !failed, "salvaging output must not invent a limit");
      assert.equal(result.incomplete, true);
      assert.equal(result.aborted, false);
      assert.equal(state.enterPhase("summary"), false, "late summary cannot erase the cause");
      assert.equal(state.enterPhase(failed ? "limit" : "error"), false, "the stop cause is stable");
      if (!summaryFails) assert.ok(result.output.includes(PROGRESS_SUMMARY_MARKER));
      assert.equal(events.at(-1).type, failed ? "subagent:error" : "subagent:completed");
    }
  }
}

console.log("Task progress-summary phase regressions passed.");
