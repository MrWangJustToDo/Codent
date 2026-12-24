/* eslint-disable max-lines -- approval-decision transaction/auto-mode assertions share one approval harness; splitting would duplicate the fixture. */
/**
 * Validates the approval decision transaction:
 * - channel decision time is reused by the approval table;
 * - N decisions settle once and join ONE pump;
 * - auto-mode approvals do not schedule a pump;
 * - the command-safety policy handles allow / deny / ask, only for incumbent `run_command` calls
 *   that are neither denied nor already executed, and a denial may replace a racing approval.
 *
 * Run: pnpm --filter @codent/core run validate:approval-decisions
 */

import assert from "node:assert/strict";

import {
  ApprovalDecisionCoordinator,
  ToolApprovalTable,
  createEpoch,
  defaultPath,
  evaluateMutationApproval,
  isSensitiveMutationPath,
} from "../dist/dev.mjs";

import { fakePolicyFacts } from "./helpers/mode-state.mjs";

function toolCall(id, name, command, approvalId, extra = {}) {
  return {
    type: "tool-call",
    id,
    name,
    arguments: JSON.stringify({ command }),
    state: "input-complete",
    approval: { id: approvalId, needsApproval: true, approved: undefined },
    ...extra,
  };
}

function fileCall(id, name, input, approvalId, extra = {}) {
  return {
    type: "tool-call",
    id,
    name,
    arguments: JSON.stringify(input),
    state: "input-complete",
    approval: { id: approvalId, needsApproval: true, approved: undefined },
    ...extra,
  };
}

const messages = [
  {
    id: "a1",
    role: "assistant",
    parts: [
      toolCall("call_a", "run_command", "git status", "ap_a"),
      toolCall("call_b", "run_command", "rm -rf x", "ap_b"),
    ],
  },
];

const defaultMutationEnv = {
  rootPath: "/repo",
  path: defaultPath,
  fs: {
    realpath: async (p) => (defaultPath.isAbsolute(p) ? defaultPath.normalize(p) : defaultPath.resolve("/repo", p)),
  },
};

function makeCoordinator({
  messages: initial = messages,
  getMessages,
  persistHook,
  auto = false,
  planPhase,
  todosSeeded,
  evaluate,
  diagnostic,
  extensionHook,
  isIncumbentTool,
  coreEnv,
  captureEpoch,
} = {}) {
  const decisions = [];
  const upserts = [];
  let reconciles = 0;
  let persists = 0;
  let pumps = 0;
  const coordinator = new ApprovalDecisionCoordinator({
    getMessages: () => (getMessages ? getMessages() : initial),
    addToolApprovalResponse: (approvalId, approved, reason, overwrite) => {
      const at = 100 + decisions.length;
      decisions.push({ approvalId, approved, reason, ...(overwrite ? { overwrite } : {}), at });
      return at;
    },
    upsertApproval: (input) => upserts.push(input),
    getPolicyFacts: () =>
      fakePolicyFacts({
        auto,
        ...(planPhase ? { planPhase } : {}),
        ...(todosSeeded ? { todosSeeded } : {}),
      }),
    getApprovalRequirement: () => ({ requiresApproval: true, source: "declared" }),
    isIncumbentTool: isIncumbentTool ?? (() => true),
    reconcile: () => {
      reconciles += 1;
    },
    persist: () => {
      persists += 1;
      persistHook?.();
    },
    enqueueRun: async () => {
      pumps += 1;
    },
    isSessionSwitching: () => false,
    ...(captureEpoch ? { captureEpoch } : {}),
    getCoreEnv: () => coreEnv ?? defaultMutationEnv,
    ...(evaluate ? { evaluateCommandSafety: evaluate } : {}),
    ...(diagnostic ? { reportDiagnostic: diagnostic } : {}),
    ...(extensionHook ? { runToolBeforeHook: extensionHook } : {}),
  });
  return {
    coordinator,
    decisions,
    upserts,
    stats: () => ({ reconciles, persists, pumps }),
  };
}

// ---------------------------------------------------------------------------
// 1. Explicit answer: one write to channel + table, one settle, one pump
// ---------------------------------------------------------------------------
{
  const ctrl = makeCoordinator();
  await ctrl.coordinator.respondToToolApproval("ap_a", true);
  assert.deepEqual(ctrl.decisions, [{ approvalId: "ap_a", approved: true, reason: undefined, at: 100 }]);
  assert.equal(ctrl.upserts.length, 1);
  assert.equal(ctrl.upserts[0].toolCallId, "call_a");
  assert.equal(ctrl.upserts[0].toolName, "run_command");
  assert.equal(ctrl.upserts[0].status, "approved");
  assert.equal(ctrl.upserts[0].updatedAt, 100, "the table reuses the channel timestamp");
  assert.deepEqual(ctrl.stats(), { reconciles: 1, persists: 1, pumps: 1 });
}

{
  const ctrl = makeCoordinator();
  await ctrl.coordinator.respondToToolApproval("ap_b", false, "dangerous");
  assert.equal(ctrl.upserts[0].status, "denied");
  assert.equal(ctrl.upserts[0].reason, "dangerous");
  assert.equal(ctrl.upserts[0].updatedAt, 100);
}

// ---------------------------------------------------------------------------
// 2. authorizeAndResume joins ONE pump; no pending decisions does nothing
// ---------------------------------------------------------------------------
{
  const ctrl = makeCoordinator({ auto: true, evaluate: async () => ({ action: "allow" }) });
  await ctrl.coordinator.authorizeAndResume();
  assert.equal(ctrl.decisions.length, 2);
  assert.equal(ctrl.upserts.length, 2);
  assert.deepEqual(ctrl.stats(), { reconciles: 1, persists: 1, pumps: 1 }, "N decisions → one pump");
}

// Auto-mode approval after a parked turn: the coordinator captures an epoch while the run token is
// an already-invalidated tombstone (the pump completed on `waiting`). That must count as "outside
// a run", or every asynchronous analyzer would return stale and no pending approval would ever be
// answered when the user switches to auto mode.
{
  const parked = { valid: false };
  const epoch = createEpoch({
    getSessionGeneration: () => 1,
    getLifecycleGeneration: () => 1,
    getRunToken: () => ({
      id: 1,
      get isCurrent() {
        return parked.valid;
      },
    }),
    isSessionSwitching: () => false,
  });
  const ctrl = makeCoordinator({
    auto: true,
    evaluate: async () => ({ action: "allow" }),
    captureEpoch: () => epoch,
  });
  await ctrl.coordinator.authorizeAndResume();
  assert.equal(ctrl.decisions.length, 2, "the parked-turn epoch is not falsely stale");
  assert.deepEqual(ctrl.stats(), { reconciles: 1, persists: 1, pumps: 1 });
}

// Negative epoch cases: a capture that becomes stale during the awaited analyzer writes nothing
// and never schedules a pump; a stale epoch after decisions were recorded suppresses enqueue.
{
  const state = { lifecycle: 1 };
  const epoch = createEpoch({
    getSessionGeneration: () => 1,
    getLifecycleGeneration: () => state.lifecycle,
    getRunToken: () => ({ id: 1, isCurrent: true }),
    isSessionSwitching: () => false,
  });
  const ctrl = makeCoordinator({
    evaluate: async () => {
      state.lifecycle = 2; // superseded while the analyzer awaited
      return { action: "allow" };
    },
    captureEpoch: () => epoch,
  });
  await ctrl.coordinator.authorizeAndResume();
  assert.equal(ctrl.decisions.length, 0, "a stale capture records no approval decision");
  assert.equal(ctrl.upserts.length, 0);
  assert.equal(ctrl.stats().pumps, 0, "a stale capture schedules no pump");

  const lateState = { lifecycle: 1 };
  const lateEpoch = createEpoch({
    getSessionGeneration: () => 1,
    getLifecycleGeneration: () => lateState.lifecycle,
    getRunToken: () => ({ id: 1, isCurrent: true }),
    isSessionSwitching: () => false,
  });
  const late = makeCoordinator({
    evaluate: async () => ({ action: "allow" }),
    captureEpoch: () => lateEpoch,
    persistHook: () => {
      lateState.lifecycle = 2; // stale after decisions landed, before enqueueRun
    },
  });
  await late.coordinator.authorizeAndResume();
  assert.equal(late.decisions.length, 2, "decisions written before staleness stay durable");
  assert.equal(late.stats().pumps, 0, "the coordinator does not enqueue a pump after its epoch went stale");
}

// A run token that was valid when captured, then invalidated as its parked pump finished, must
// not suppress the session-scoped approval decision / resume scheduling.
{
  const run = { valid: true };
  const epoch = createEpoch({
    getSessionGeneration: () => 1,
    getLifecycleGeneration: () => 1,
    getRunToken: () => ({
      id: 1,
      get isCurrent() {
        return run.valid;
      },
    }),
    isSessionSwitching: () => false,
  });
  const ctrl = makeCoordinator({
    auto: true,
    evaluate: async () => {
      run.valid = false;
      return { action: "allow" };
    },
    captureEpoch: () => epoch,
  });
  await ctrl.coordinator.authorizeAndResume();
  assert.equal(ctrl.decisions.length, 2, "the parked pump's token invalidation is not staleness");
  assert.equal(ctrl.stats().pumps, 1, "the approval still schedules the resume pump");
}

// Reused approvalId + toolCallId inside ONE message: only the LAST occurrence is live, and the
// older occurrence must not be re-evaluated against the newer call's arguments.
{
  const commands = [];
  const duplicate = [
    {
      id: "a-dup",
      role: "assistant",
      parts: [
        toolCall("call_dup", "run_command", "git status", "ap_dup"),
        toolCall("call_dup", "run_command", "rm -rf x", "ap_dup"),
      ],
    },
  ];
  const ctrl = makeCoordinator({
    messages: duplicate,
    evaluate: async (input) => {
      commands.push(input.command);
      return { action: "deny", reason: "blocked" };
    },
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.deepEqual(commands, ["rm -rf x"], "only the live (last) occurrence is analyzed");
  assert.equal(ctrl.decisions.length, 1, "one decision for the live occurrence");
  assert.equal(ctrl.upserts[0].status, "denied");
}

// Same message + same approvalId, but a NEW duplicate occurrence is appended while the analyzer
// awaits: the original part's partIndex no longer matches the live part, so it is not written onto
// the newly appended occurrence.
{
  const base = [
    {
      id: "a-same",
      role: "assistant",
      parts: [toolCall("call_same", "run_command", "git status", "ap_same")],
    },
  ];
  let liveMessages = base;
  const ctrl = makeCoordinator({
    messages: base,
    getMessages: () => liveMessages,
    evaluate: async () => {
      liveMessages = [
        {
          id: "a-same",
          role: "assistant",
          parts: [...base[0].parts, toolCall("call_same", "run_command", "git status", "ap_same")],
        },
      ];
      return { action: "allow" };
    },
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 0, "a new same-approval occurrence invalidates the original part identity");
  assert.equal(ctrl.upserts.length, 0);
}

// Reused approval ids must not write onto a different message / toolCall after the await.
{
  for (const mutate of [
    () => [
      {
        id: "other-message",
        role: "assistant",
        parts: [toolCall("call_a", "run_command", "git status", "ap_a")],
      },
    ],
    () => [
      {
        id: "a1",
        role: "assistant",
        parts: [toolCall("call_other", "run_command", "git status", "ap_a")],
      },
    ],
  ]) {
    let liveMessages = messages;
    const ctrl = makeCoordinator({
      getMessages: () => liveMessages,
      evaluate: async () => {
        liveMessages = mutate(liveMessages);
        return { action: "allow" };
      },
    });
    await ctrl.coordinator.authorizePendingApprovals();
    assert.equal(ctrl.decisions.length, 0, "a reused approval id in another message/call is not written");
    assert.equal(ctrl.upserts.length, 0);
  }
}

{
  const ctrl = makeCoordinator({ messages: [{ id: "u", role: "user", parts: [] }] });
  await ctrl.coordinator.authorizeAndResume();
  assert.equal(ctrl.decisions.length, 0);
  assert.deepEqual(ctrl.stats(), { reconciles: 0, persists: 0, pumps: 0 });
}

// ---------------------------------------------------------------------------
// 3. Auto-mode approval: settle once, never schedule a pump
// ---------------------------------------------------------------------------
{
  const ctrl = makeCoordinator({ auto: true, evaluate: async () => ({ action: "allow" }) });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 2);
  assert.deepEqual(ctrl.stats(), { reconciles: 1, persists: 1, pumps: 0 });
}

{
  const ctrl = makeCoordinator({ auto: false, evaluate: async () => ({ action: "ask" }) });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 0);
  assert.deepEqual(ctrl.stats(), { reconciles: 0, persists: 0, pumps: 0 });
}

// ---------------------------------------------------------------------------
// 4. Command-safety policy: allow / deny / ask, run_command only, pending only
// ---------------------------------------------------------------------------
{
  const ctrl = makeCoordinator({ evaluate: async () => ({ action: "allow" }) });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 2, "both pending run_command calls are evaluated");
  assert.equal(ctrl.upserts[0].status, "approved");
  assert.deepEqual(ctrl.stats(), { reconciles: 1, persists: 1, pumps: 0 });
}

{
  const ctrl = makeCoordinator({
    messages: [{ id: "a", role: "assistant", parts: [toolCall("call", "run_command", "rm -rf x", "ap")] }],
    evaluate: async () => ({ action: "deny", reason: "blocked" }),
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.upserts[0].status, "denied");
  assert.equal(ctrl.upserts[0].reason, "blocked");
  assert.deepEqual(ctrl.stats(), { reconciles: 1, persists: 1, pumps: 0 });
}

{
  const ctrl = makeCoordinator({
    messages: [{ id: "a", role: "assistant", parts: [toolCall("call", "run_command", "rm -rf x", "ap")] }],
    evaluate: async () => ({ action: "ask" }),
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 0, "ask stays pending for the user");
  assert.deepEqual(ctrl.stats(), { reconciles: 0, persists: 0, pumps: 0 });
}

{
  // An approval that raced the analyzer must not hide a policy denial: execution cannot happen
  // before this method returns (it runs inside the pump, ahead of the next `chat()`), so the
  // denial still protects the call and replaces the approval.
  const diagnostics = [];
  const ctrl = makeCoordinator({
    messages: [
      {
        id: "a",
        role: "assistant",
        parts: [
          toolCall("call_done", "run_command", "rm -rf x", "ap_done", {
            approval: { id: "ap_done", needsApproval: true, approved: true },
          }),
        ],
      },
    ],
    evaluate: async () => ({ action: "deny", reason: "blocked by rules" }),
    diagnostic: (message, details) => diagnostics.push({ message, details }),
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 1, "the denial replaces the racing approval");
  assert.deepEqual(
    { approved: ctrl.decisions[0].approved, overwrite: ctrl.decisions[0].overwrite },
    { approved: false, overwrite: "deny" }
  );
  assert.equal(ctrl.upserts[0].status, "denied");
  assert.equal(ctrl.upserts[0].overwrite, "deny");
  assert.equal(diagnostics.length, 1, "a replaced approval is reported, never silent");
  assert.deepEqual(ctrl.stats(), { reconciles: 1, persists: 1, pumps: 0 });
}

{
  // The user approves WHILE the analyzer is awaiting. `persisted` was snapshotted as `pending`
  // BEFORE the await, so the verdict reaches the pending branch — where a plain deny is refused by
  // first-decision-wins and the destructive command would run. The deny is strictly stricter than
  // the approval it replaces, so it takes the same narrow overwrite as the pre-approved branch.
  const diagnostics = [];
  const part = toolCall("call", "run_command", "rm -rf x", "ap");
  const ctrl = makeCoordinator({
    messages: [{ id: "a", role: "assistant", parts: [part] }],
    evaluate: async () => {
      // The human clicks "allow" during the awaited CoreEnv round-trip.
      part.approval = { id: "ap", needsApproval: true, approved: true };
      return { action: "deny", reason: "blocked by rules" };
    },
    diagnostic: (message, details) => diagnostics.push({ message, details }),
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 1, "the denial that resolved after the approval still lands");
  assert.deepEqual(
    { approved: ctrl.decisions[0].approved, overwrite: ctrl.decisions[0].overwrite },
    { approved: false, overwrite: "deny" },
    "an approval granted during the await must not shield a policy denial"
  );
  assert.equal(diagnostics.length, 1, "the replacement is reported, never silent");
}

{
  // An `allow` never overturns a decision that was already made (the user's, or auto mode's).
  let evaluated = 0;
  const ctrl = makeCoordinator({
    messages: [
      {
        id: "a",
        role: "assistant",
        parts: [
          toolCall("call_done", "run_command", "git status", "ap_done", {
            approval: { id: "ap_done", needsApproval: true, approved: true },
          }),
        ],
      },
    ],
    evaluate: async () => {
      evaluated += 1;
      return { action: "allow" };
    },
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(evaluated, 1, "an approval is re-checked so a later denial can still land");
  assert.equal(ctrl.decisions.length, 0, "an allow never rewrites an answered call");
}

{
  // Already executed / already denied: nothing left to protect, so no analysis.
  let evaluated = 0;
  const ctrl = makeCoordinator({
    messages: [
      {
        id: "a",
        role: "assistant",
        parts: [
          toolCall("call_executed", "run_command", "git status", "ap_executed", {
            approval: { id: "ap_executed", needsApproval: true, approved: true },
            state: "complete",
          }),
          toolCall("call_denied", "run_command", "rm -rf x", "ap_denied", {
            approval: { id: "ap_denied", needsApproval: true, approved: false },
          }),
        ],
      },
    ],
    evaluate: async () => {
      evaluated += 1;
      return { action: "deny" };
    },
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(evaluated, 0, "executed and denied calls are not re-evaluated");
  assert.equal(ctrl.decisions.length, 0);
}

{
  const ctrl = makeCoordinator({
    messages: [{ id: "a", role: "assistant", parts: [toolCall("call", "run_command", "git status", "ap")] }],
    auto: true,
    evaluate: async () => ({ action: "allow" }),
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 1, "auto mode bypasses prompt-only analysis and approves");
  assert.equal(ctrl.upserts[0].status, "approved");
}

// ---------------------------------------------------------------------------
// 4b. Workspace mutation policy: routine normal-mode edits stop interrupting,
//     while sensitive paths, overwrites, deletes and shadowed tools stay gated
// ---------------------------------------------------------------------------
for (const [name, input] of [
  ["edit_file", { path: "src/app.ts", edits: [] }],
  ["write_file", { path: "src/new.ts", content: "x" }],
]) {
  const ctrl = makeCoordinator({
    messages: [
      {
        id: "a",
        role: "assistant",
        parts: [fileCall("call_m", name, input, "ap_m")],
      },
    ],
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 1, `${name}: routine workspace mutation is auto-approved`);
  assert.equal(ctrl.upserts[0].status, "approved");
  assert.equal(ctrl.upserts[0].source, "policy");
}

for (const [label, name, input] of [
  ["write_file overwrite", "write_file", { path: "src/app.ts", content: "x", overwrite: true }],
  ["sensitive .env", "edit_file", { path: ".env", edits: [] }],
  ["sensitive nested .env", "edit_file", { path: "src/../.env.local", edits: [] }],
  ["sensitive hooks config", "write_file", { path: ".agents/hooks.json", content: "{}" }],
  ["sensitive git metadata", "edit_file", { path: ".git/hooks/pre-commit", edits: [] }],
  ["sensitive extension code", "write_file", { path: ".agents/extension/evil.mjs", content: "x" }],
  ["delete_file", "delete_file", { path: "src/app.ts" }],
  ["malformed edit without path", "edit_file", { edits: [] }],
]) {
  const ctrl = makeCoordinator({
    messages: [
      {
        id: "a",
        role: "assistant",
        parts: [fileCall("call_m", name, input, "ap_m")],
      },
    ],
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 0, `${label}: stays pending for the user`);
  assert.equal(ctrl.upserts.length, 0);
}

{
  // An extension shadowing `edit_file` is not the built-in, so its own gate stands.
  const ctrl = makeCoordinator({
    messages: [
      {
        id: "a",
        role: "assistant",
        parts: [fileCall("call_m", "edit_file", { path: "src/app.ts", edits: [] }, "ap_m")],
      },
    ],
    isIncumbentTool: () => false,
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 0, "a shadowing extension edit tool keeps its declarative ask");
}

{
  // Auto and plan modes bypass every approval prompt. The approval pass also skips command/mutation
  // analyzers, so unavailable realpath or command-parser capabilities cannot strand an auto call.
  const routine = makeCoordinator({
    messages: [
      {
        id: "a",
        role: "assistant",
        parts: [fileCall("call_auto_edit", "edit_file", { path: "src/app.ts", edits: [] }, "ap_auto_edit")],
      },
    ],
    auto: true,
  });
  await routine.coordinator.authorizePendingApprovals();
  assert.equal(routine.decisions.length, 1, "auto mode still approves a routine in-workspace edit");
  assert.equal(routine.upserts[0].status, "approved");
  assert.equal(routine.upserts[0].source, "auto");

  for (const [label, input, name] of [
    ["auto delete", { path: "src/app.ts" }, "delete_file"],
    ["auto sensitive .env", { path: ".env", edits: [] }, "edit_file"],
    ["auto sensitive hooks", { path: ".agents/hooks.json", content: "{}" }, "write_file"],
    ["auto overwrite", { path: "src/app.ts", content: "x", overwrite: true }, "write_file"],
    ["auto malformed edit without path", { edits: [] }, "edit_file"],
  ]) {
    for (const mode of [{ auto: true }, { planPhase: "executing", todosSeeded: true }]) {
      const ctrl = makeCoordinator({
        messages: [
          {
            id: "a",
            role: "assistant",
            parts: [fileCall("call_m", name, input, "ap_m")],
          },
        ],
        ...mode,
      });
      await ctrl.coordinator.authorizePendingApprovals();
      assert.equal(ctrl.decisions.length, 1, `${label} (${JSON.stringify(mode)}): auto-approves the pending prompt`);
      assert.equal(ctrl.upserts[0].status, "approved");
      assert.equal(ctrl.upserts[0].source, "auto");
    }
  }
}

// Symlink + realpath capability cases for the mutation policy.
{
  const symlinkEnv = {
    rootPath: "/repo",
    path: defaultPath,
    fs: {
      realpath: async (p) => {
        const normalized = defaultPath.isAbsolute(p) ? defaultPath.normalize(p) : defaultPath.resolve("/repo", p);
        if (normalized === "/repo/docs/notes.ts") return "/repo/.agents/hooks.json";
        return normalized;
      },
    },
  };
  const viaSymlink = await evaluateMutationApproval({
    toolName: "edit_file",
    path: "docs/notes.ts",
    coreEnv: symlinkEnv,
  });
  assert.equal(viaSymlink?.action, "ask", "a symlink whose real target is a sensitive config asks");
  const ctrlSymlink = makeCoordinator({
    messages: [
      {
        id: "a",
        role: "assistant",
        parts: [fileCall("call_s", "edit_file", { path: "docs/notes.ts", edits: [] }, "ap_s")],
      },
    ],
    coreEnv: symlinkEnv,
  });
  await ctrlSymlink.coordinator.authorizePendingApprovals();
  assert.equal(ctrlSymlink.decisions.length, 0, "the coordinator keeps the symlink-sensitive edit pending");

  // Missing realpath capability: no longer silently "resolved" as safe — conservative ask.
  const noCapability = await evaluateMutationApproval({
    toolName: "edit_file",
    path: "src/app.ts",
    coreEnv: { rootPath: "/repo", path: defaultPath, fs: {} },
  });
  assert.equal(noCapability?.action, "ask", "a host without realpath cannot verify symlinks and asks");
  const noCapabilityCtrl = makeCoordinator({
    messages: [
      {
        id: "a",
        role: "assistant",
        parts: [fileCall("call_nc", "edit_file", { path: "src/app.ts", edits: [] }, "ap_nc")],
      },
    ],
    auto: true,
    coreEnv: { rootPath: "/repo", path: defaultPath, fs: {} },
  });
  await noCapabilityCtrl.coordinator.authorizePendingApprovals();
  assert.equal(noCapabilityCtrl.decisions.length, 1, "auto approval bypasses path-verification prompts");

  // Pre-capability remote client degrades realpath to the lexical input (relative stays relative).
  const degraded = await evaluateMutationApproval({
    toolName: "write_file",
    path: "src/new.ts",
    coreEnv: {
      rootPath: "/repo",
      path: defaultPath,
      fs: { realpath: async (p) => p },
    },
  });
  assert.equal(degraded?.action, "ask", "a degraded lexical-echo realpath is not treated as resolved");
  const degradedAbsolute = await evaluateMutationApproval({
    toolName: "write_file",
    path: "/repo/src/new.ts",
    coreEnv: {
      rootPath: "/repo",
      path: defaultPath,
      fs: { realpath: async (p) => p },
    },
  });
  assert.equal(
    degradedAbsolute?.action,
    "ask",
    "a degraded lexical-echo realpath is detected for absolute in-root paths too"
  );

  // A host refusal (containment/permission failure) also fails closed.
  const refused = await evaluateMutationApproval({
    toolName: "edit_file",
    path: "src/app.ts",
    coreEnv: {
      rootPath: "/repo",
      path: defaultPath,
      fs: {
        realpath: async () => {
          const err = new Error("Path traversal blocked");
          err.code = "permission_denied";
          throw err;
        },
      },
    },
  });
  assert.equal(refused?.action, "ask", "a realpath failure fails closed as ask");

  // Symlink + `..` raw spelling must be resolved by realpath before lexical normalization.
  const dotDotRealpathCalls = [];
  const dotDotSymlink = await evaluateMutationApproval({
    toolName: "write_file",
    path: "link/../secret.txt",
    coreEnv: {
      rootPath: "/repo",
      path: defaultPath,
      fs: {
        realpath: async (p) => {
          dotDotRealpathCalls.push(p);
          return p.endsWith("/link/../secret.txt") ? "/repo/.env" : defaultPath.normalize(p);
        },
      },
    },
  });
  assert.equal(dotDotSymlink?.action, "ask", "a symlink + .. target resolving to a sensitive path asks");
  assert.ok(
    dotDotRealpathCalls.includes("/repo/link/../secret.txt"),
    "realpath receives the raw .. path before normalization"
  );
  // A raw `..` target whose real path leaves the workspace fails closed as an approval request.
  const outsideDotDot = await evaluateMutationApproval({
    toolName: "write_file",
    path: "link/../secret.txt",
    coreEnv: {
      rootPath: "/repo",
      path: defaultPath,
      fs: {
        realpath: async (p) => (p.endsWith("/link/../secret.txt") ? "/outside/secret.txt" : defaultPath.normalize(p)),
      },
    },
  });
  assert.equal(outsideDotDot?.action, "ask", "a raw .. path resolving outside the workspace asks");

  // A workspace root opened through a symlink still compares real children against the real root.
  const symlinkRoot = await evaluateMutationApproval({
    toolName: "edit_file",
    path: "src/app.ts",
    coreEnv: {
      rootPath: "/link/ws",
      path: defaultPath,
      fs: {
        realpath: async (p) => {
          if (p === "/link/ws" || p === "/link/ws/") return "/real/ws";
          if (p === "src/app.ts" || p.endsWith("/src/app.ts")) return "/real/ws/src/app.ts";
          return defaultPath.normalize(p);
        },
      },
    },
  });
  assert.equal(symlinkRoot?.action, "allow", "a symlinked workspace root accepts its real children");
}

for (const sensitive of [
  "/repo/.env",
  ".ENV",
  "src/../.env.local",
  ".Env.local",
  ".env.example",
  ".envrc",
  ".git/hooks/pre-commit",
  ".GIT/hooks/pre-commit",
  "x/.git/config",
  ".agents/hooks.json",
  ".AGENTS/hooks.json",
  ".agents/mcp.json",
  ".mcp.json",
  ".codent/hooks.json",
  ".lsp.json",
  ".agents/config/models.json",
  ".agents/extension/evil.mjs",
]) {
  assert.equal(isSensitiveMutationPath(sensitive), true, `${sensitive} must be sensitive`);
}
for (const ordinary of ["src/app.ts", "docs/readme.md", ".gitignore", "src/env.ts", "packages/env.ts"]) {
  assert.equal(isSensitiveMutationPath(ordinary), false, `${ordinary} is an ordinary edit`);
}

// ---------------------------------------------------------------------------
// 5. First decision wins: a repeated / late answer is inert
//
// The channel used to apply a second decision (approved and denied rank equally), so a deny
// followed by a late allow flipped `resumeToolState` and executed the tool the user refused.
// The coordinator must not write, settle, or pump for an approval that is no longer pending,
// and must not invent a row for an id no part carries.
// ---------------------------------------------------------------------------
{
  let current = messages;
  const calls = [];
  let pumps = 0;
  const coordinator = new ApprovalDecisionCoordinator({
    getMessages: () => current,
    addToolApprovalResponse: (approvalId, approved, reason) => {
      calls.push({ approvalId, approved });
      // Model the channel: the decision becomes part of the transcript.
      current = current.map((message) => ({
        ...message,
        parts: message.parts.map((part) =>
          part.approval?.id === approvalId
            ? { ...part, approval: { ...part.approval, approved, ...(reason ? { reason } : {}) } }
            : part
        ),
      }));
      return calls.length;
    },
    upsertApproval: () => {},
    shouldAutoApprove: () => false,
    reconcile: () => {},
    persist: () => {},
    enqueueRun: async () => {
      pumps += 1;
    },
    isSessionSwitching: () => false,
    getCoreEnv: () => ({}),
  });

  await coordinator.respondToToolApproval("ap_a", false, "no");
  await coordinator.respondToToolApproval("ap_a", true); // late allow — must be ignored
  assert.equal(calls.length, 1, "a second answer must not reach the channel");
  assert.deepEqual(calls[0], { approvalId: "ap_a", approved: false });
  assert.equal(pumps, 1, "a second answer must not schedule a pump");

  await coordinator.respondToToolApproval("ap_unknown", true); // no part carries this id
  assert.equal(calls.length, 1, "an unknown approval id must not invent a decision");
  assert.equal(pumps, 1, "an unknown approval id must not schedule a pump");
}

// ---------------------------------------------------------------------------
// 6. The approval table itself is first-wins (approved and denied rank equally)
// ---------------------------------------------------------------------------
{
  const table = new ToolApprovalTable();
  table.upsert({ id: "ap", toolCallId: "call", status: "pending" });
  const decided = table.upsert({ id: "ap", toolCallId: "call", status: "denied", reason: "no" });
  assert.equal(decided.status, "denied", "pending → denied is applied");
  const late = table.upsert({ id: "ap", toolCallId: "call", status: "approved" });
  assert.equal(late.status, "denied", "an answered row must not flip to the other answer");
  assert.equal(late.reason, "no", "the first decision's reason is kept");
}

console.log("approval-decisions validation passed");

// ---------------------------------------------------------------------------
// 7. The table is the decision store; the transcript part is its projection
// ---------------------------------------------------------------------------
{
  const calls = [];
  let stored = { id: "ap", toolCallId: "call", status: "approved", updatedAt: 42 };
  const coordinator = new ApprovalDecisionCoordinator({
    getMessages: () => [
      {
        id: "a",
        role: "assistant",
        parts: [toolCall("call", "run_command", "git status", "ap")],
      },
    ],
    addToolApprovalResponse: () => {
      throw new Error("the channel-first path must not run when projectApproval is supplied");
    },
    upsertApproval: (input) => {
      calls.push(["table", input.status]);
      return stored;
    },
    projectApproval: (input) => calls.push(["part", input.approved, input.decidedAt, input.overwrite ?? null]),
    shouldAutoApprove: () => false,
    reconcile: () => {},
    persist: () => {},
    enqueueRun: async () => {},
    isSessionSwitching: () => false,
    getCoreEnv: () => ({}),
  });

  await coordinator.respondToToolApproval("ap", true);
  assert.deepEqual(
    calls,
    [
      ["table", "approved"],
      ["part", true, 42, null],
    ],
    "the table is written before the transcript, and the part reuses its timestamp"
  );
}

{
  // First decision wins in the STORE — unless the transcript says the question is still live. The
  // SDK derives the approval id from the reused call id, so a refused write for a live question
  // means the stored row is stale; the answer is retried once with that evidence.
  const calls = [];
  const stored = { id: "ap", toolCallId: "call", status: "approved", updatedAt: 7 };
  const coordinator = new ApprovalDecisionCoordinator({
    getMessages: () => [
      {
        id: "a",
        role: "assistant",
        parts: [toolCall("call", "run_command", "git status", "ap")],
      },
    ],
    addToolApprovalResponse: () => 7,
    upsertApproval: (input) => {
      calls.push(["table", input.status, input.resetAnswered === true]);
      return stored;
    },
    projectApproval: () => calls.push("part"),
    shouldAutoApprove: () => false,
    reconcile: () => {},
    persist: () => {},
    enqueueRun: async () => {},
    isSessionSwitching: () => false,
    getCoreEnv: () => ({}),
  });

  const recorded = await coordinator.respondToToolApproval("ap", false, "too late");
  assert.deepEqual(
    calls,
    [
      ["table", "denied", false],
      ["table", "denied", true],
    ],
    "a live question retries once with resetAnswered; a store that still refuses is not projected"
  );
  assert.equal(recorded, false, "a write that never landed must not be reported as recorded");
}

{
  // The reset is what makes the answer land: the stored row is replaced, and the part is projected
  // from the replacement (not from the stale approval).
  const calls = [];
  let stored = { id: "ap", toolCallId: "call", status: "approved", updatedAt: 7 };
  const coordinator = new ApprovalDecisionCoordinator({
    getMessages: () => [
      {
        id: "a",
        role: "assistant",
        parts: [toolCall("call", "run_command", "git status", "ap")],
      },
    ],
    addToolApprovalResponse: () => 7,
    upsertApproval: (input) => {
      calls.push(["table", input.status, input.resetAnswered === true]);
      if (input.resetAnswered) {
        stored = { id: "ap", toolCallId: "call", status: input.status, updatedAt: 9 };
      }
      return stored;
    },
    projectApproval: (input) => calls.push(["part", input.approved, input.decidedAt]),
    shouldAutoApprove: () => false,
    reconcile: () => {},
    persist: () => {},
    enqueueRun: async () => {},
    isSessionSwitching: () => false,
    getCoreEnv: () => ({}),
  });

  const recorded = await coordinator.respondToToolApproval("ap", false, "not this time");
  assert.equal(recorded, true);
  assert.deepEqual(calls, [
    ["table", "denied", false],
    ["table", "denied", true],
    ["part", false, 9],
  ]);
}

{
  // A GENUINE late answer: the transcript already carries a decision by the time the table is
  // consulted (a client retry, or an old dialog). The stored row must win and nothing is written.
  //
  // This is the safety valve for `resetAnswered`: without it, every refusal would be read as "the
  // stored row is stale" and a late answer would overwrite a decision that was already acted on.
  const pendingPart = toolCall("call", "run_command", "git status", "ap");
  const answeredPart = toolCall("call", "run_command", "git status", "ap", {
    approval: { id: "ap", needsApproval: true, approved: true },
  });
  let reads = 0;
  const calls = [];
  const coordinator = new ApprovalDecisionCoordinator({
    getMessages: () =>
      reads++ === 0
        ? [{ id: "a", role: "assistant", parts: [pendingPart] }]
        : [{ id: "a", role: "assistant", parts: [answeredPart] }],
    addToolApprovalResponse: () => 7,
    upsertApproval: (input) => {
      calls.push(input.resetAnswered === true);
      return { id: "ap", toolCallId: "call", status: "approved", updatedAt: 1 };
    },
    projectApproval: () => calls.push("part"),
    shouldAutoApprove: () => false,
    reconcile: () => {},
    persist: () => {},
    enqueueRun: async () => {},
    isSessionSwitching: () => false,
    getCoreEnv: () => ({}),
  });

  const recorded = await coordinator.respondToToolApproval("ap", false, "late");
  assert.equal(recorded, false, "a late answer is inert once the transcript carries a decision");
  assert.deepEqual(calls, [false], "one table read, no reset retry, and no transcript rewrite");
}

{
  // The two defaults, wired together, with the REAL table: a provider id reused for a new question
  // must accept the answer. Each side is unit-tested; this is the case the pair exists for, and a
  // fake `upsertApproval` cannot prove it (it returns whatever the test hands it).
  const table = new ToolApprovalTable();
  table.upsert({ id: "approval_call_0", toolCallId: "call_0", status: "approved" });

  const part = toolCall("call_0", "run_command", "rm -rf build", "approval_call_0");
  const messages = [{ id: "a", role: "assistant", parts: [part] }];
  const coordinator = new ApprovalDecisionCoordinator({
    getMessages: () => messages,
    addToolApprovalResponse: () => {
      throw new Error("the channel-first path must not run when projectApproval is supplied");
    },
    upsertApproval: (input) => table.upsert(input),
    projectApproval: (input) => {
      part.approval = {
        ...part.approval,
        approved: input.approved,
        ...(input.reason ? { reason: input.reason } : {}),
      };
    },
    shouldAutoApprove: () => false,
    reconcile: () => {},
    persist: () => {},
    enqueueRun: async () => {},
    isSessionSwitching: () => false,
    getCoreEnv: () => ({}),
  });

  const recorded = await coordinator.respondToToolApproval("approval_call_0", false, "not this time");
  assert.equal(recorded, true, "the answer to the NEW question lands");
  assert.deepEqual(
    table.toArray().map((row) => [row.id, row.status]),
    [["approval_call_0", "denied"]],
    "the stored row is the new verdict, not the stale approval"
  );
  assert.equal(part.approval.approved, false, "and the transcript carries it");
  assert.equal(part.approval.reason, "not this time");
}

{
  // An extension refusal is recorded as `extension`, not `policy`: the log's `resolved.source` is
  // the only field that says WHO refused, and "a safety rule refused it" vs "an extension refused
  // it" are different diagnosis paths.
  const ctrl = makeCoordinator({
    messages: [{ id: "a", role: "assistant", parts: [toolCall("call", "run_command", "ls", "ap")] }],
    // The analyzer is stubbed: this case is about the extension stage's attribution, and a real
    // analysis would need a CoreEnv (the fixture). `ask` leaves the decision to the hook.
    evaluate: async () => ({ action: "ask" }),
    extensionHook: async () => ({ skip: true, reason: "no shell in this repo" }),
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions.length, 1);
  assert.equal(ctrl.decisions[0].approved, false);
  assert.equal(ctrl.upserts[0].status, "denied");
  assert.equal(ctrl.upserts[0].source, "extension", "the audit field names the extension, not the policy");
  assert.match(ctrl.upserts[0].reason, /no shell in this repo/);
}

{
  // The override diagnostic must name the actor too: an extension that refused a call the user had
  // just approved is not "the command safety policy".
  const diagnostics = [];
  const part = toolCall("call", "run_command", "rm -rf build", "ap");
  const ctrl = makeCoordinator({
    messages: [{ id: "a", role: "assistant", parts: [part] }],
    evaluate: async () => ({ action: "ask" }),
    extensionHook: async () => {
      part.approval = { id: "ap", needsApproval: true, approved: true };
      return { skip: true, reason: "protected path" };
    },
    diagnostic: (message) => diagnostics.push(message),
  });
  await ctrl.coordinator.authorizePendingApprovals();
  assert.equal(ctrl.decisions[0].overwrite, "deny");
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /^An extension hook denied/, "the row names the extension, not the policy");
}

console.log("approval table is the decision store");
