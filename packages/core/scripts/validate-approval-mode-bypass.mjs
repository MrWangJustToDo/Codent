/**
 * Auto/active-plan prompt bypass must not invoke prompt-only analyzers or loosen explicit denials.
 * Run: pnpm --filter @codent/core run validate:approval-mode-bypass
 */
import assert from "node:assert/strict";

import { ApprovalDecisionCoordinator, defaultPath } from "../dist/dev.mjs";

import { fakePolicyFacts } from "./helpers/mode-state.mjs";

function harness(mode, name, input, { unavailable = false, denied = false, extensionDenied = false } = {}) {
  const decisions = [];
  let commandAnalyses = 0;
  let realpathCalls = 0;
  const coreEnv = {
    rootPath: "/repo",
    path: defaultPath,
    fs: {
      realpath: async () => {
        realpathCalls += 1;
        throw new Error("realpath unavailable");
      },
    },
  };
  const coordinator = new ApprovalDecisionCoordinator({
    getMessages: () => [
      {
        id: "assistant",
        role: "assistant",
        parts: [
          {
            type: "tool-call",
            id: "call",
            name,
            arguments: JSON.stringify(input),
            state: "input-complete",
            approval: { id: "approval", needsApproval: true, approved: denied ? false : undefined },
          },
        ],
      },
    ],
    addToolApprovalResponse: (_id, approved) => {
      decisions.push(approved);
      return 1;
    },
    upsertApproval() {},
    getPolicyFacts: () => fakePolicyFacts({ ...mode, unavailableTools: unavailable ? [name] : [] }),
    getApprovalRequirement: () => ({ requiresApproval: true, source: "declared" }),
    isIncumbentTool: () => true,
    reconcile() {},
    persist() {},
    enqueueRun: async () => {},
    isSessionSwitching: () => false,
    getCoreEnv: () => coreEnv,
    evaluateCommandSafety: async () => {
      commandAnalyses += 1;
      throw new Error("command analyzer unavailable");
    },
    runToolBeforeHook: async () => ({ skip: extensionDenied, reason: "extension denied" }),
  });
  return { coordinator, decisions, counts: () => ({ commandAnalyses, realpathCalls }) };
}

for (const mode of [
  { auto: true },
  ...["planning", "ready", "executing", "retro"].map((planPhase) => ({ planPhase, todosSeeded: true })),
]) {
  for (const [name, input] of [
    ["run_command", { command: "git status" }],
    ["edit_file", { path: "src/app.ts", edits: [] }],
    ["edit_file", { path: ".env", edits: [] }],
    ["edit_file", { edits: [] }],
    ["delete_file", { path: "src/app.ts" }],
    ["write_file", { path: "src/app.ts", content: "x", overwrite: true }],
  ]) {
    const ctrl = harness(mode, name, input);
    await ctrl.coordinator.authorizePendingApprovals();
    const restrictingPlan = mode.planPhase === "planning" || mode.planPhase === "ready";
    if (restrictingPlan && name === "run_command") {
      // Read-only exploration/review keeps run_command available, but shell safety is a hard
      // boundary there: analysis still runs and an unverifiable/non-read-only command is denied
      // (never auto-approved) without showing a prompt.
      assert.deepEqual(
        ctrl.decisions,
        [false],
        `${JSON.stringify(mode)}: unverified run_command is denied rather than auto-approved`
      );
      assert.deepEqual(
        ctrl.counts(),
        { commandAnalyses: 1, realpathCalls: 0 },
        "planning/ready still runs command safety analysis"
      );
    } else {
      assert.deepEqual(ctrl.decisions, [true], `${JSON.stringify(mode)}: ${name} bypasses prompts`);
      assert.deepEqual(ctrl.counts(), { commandAnalyses: 0, realpathCalls: 0 }, "no prompt analyzer is called");
    }
  }
  for (const restriction of [{ unavailable: true }, { extensionDenied: true }, { denied: true }]) {
    const ctrl = harness(mode, "edit_file", { path: "src/app.ts", edits: [] }, restriction);
    await ctrl.coordinator.authorizePendingApprovals();
    assert.deepEqual(ctrl.decisions, restriction.denied ? [] : [false], "explicit denials remain authoritative");
  }
}

// Normal mode retains the conservative ask when realpath cannot verify the target.
{
  const ctrl = harness({}, "edit_file", { path: "src/app.ts", edits: [] });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.deepEqual(ctrl.decisions, []);
  assert.equal(ctrl.counts().realpathCalls, 1);
}

console.log("Approval mode prompt-bypass regressions passed.");
