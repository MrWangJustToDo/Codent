/* eslint-disable max-lines -- cross-domain regression fixtures (epoch, telemetry, grep/pagination, hooks, extensions, background, log, restore, budget) share one runnable harness. */
/**
 * Regression coverage for the state-flow / agent-flow fixes.
 *
 * Each section pins one behaviour changed in the repair pass so it cannot silently regress:
 *   1. epoch: an already-invalidated parked token counts as "outside a run" (auto-mode approval)
 *   2. telemetry: explicit `runId: null` pins "no run" instead of falling back to a live run
 *   3. grep display: count/files modes, totals and empty-page labels
 *   4. hooks: deactivation aborts the hook without denying the tool or counting a failure
 *   5. extension replacement: custom disabled notices survive disabled/inactive replacements
 *   6. destroyAll: concurrent calls wait for the single teardown
 *   7. background repair: a live task occurrence is preserved while an older reused-id part settles
 *   8. log binding: concurrent detach calls share one in-flight detach
 *   9. restore repair: saveRestoredMessages bypasses the departure's persist gate
 *  10. compaction retry floor: unload keeps it, a committed reset clears it
 *
 * Run: pnpm --filter @codent/core run validate:core-fix-regressions
 */

import assert from "node:assert/strict";

import {
  AgentLog,
  AgentLogBinding,
  SESSION_END_CANCELLED_MESSAGE,
  SessionService,
  cancelInterruptedBackgroundCommands,
  cancelInterruptedBackgroundTasks,
  createEpoch,
  createHooksExtension,
  defaultPath,
  emitAgentTelemetry,
  ExtensionRunner,
  ManagedAgent,
  parseJobLogFooter,
  runningTaskOutput,
} from "../dist/dev.mjs";
import { computeToolDisplay, formatToolOutput } from "../dist/index.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// 1. Epoch: captured invalid token is outside a run; later lifecycle/switch still stale
// ---------------------------------------------------------------------------
{
  const state = { session: 1, lifecycle: 1, switching: false, valid: false };
  const token = {
    id: 1,
    get isCurrent() {
      return state.valid;
    },
  };
  const source = {
    getSessionGeneration: () => state.session,
    getLifecycleGeneration: () => state.lifecycle,
    getRunToken: () => token,
    isSessionSwitching: () => state.switching,
  };
  const parked = createEpoch(source);
  assert.equal(parked.isCurrent(), true);
  assert.equal(parked.isRunCurrent(), true, "an already-invalidated (parked) token counts as no run");
  state.lifecycle = 2;
  assert.equal(parked.isRunCurrent(), false, "a lifecycle bump still invalidates the capture");
  state.lifecycle = 1;
  state.switching = true;
  assert.equal(parked.isStable(), false, "a session switch still invalidates the capture");

  const live = { session: 1, lifecycle: 1, switching: false, valid: true };
  const liveEpoch = createEpoch({
    getSessionGeneration: () => live.session,
    getLifecycleGeneration: () => live.lifecycle,
    getRunToken: () => ({
      id: 2,
      get isCurrent() {
        return live.valid;
      },
    }),
    isSessionSwitching: () => live.switching,
  });
  live.valid = false;
  assert.equal(liveEpoch.isRunCurrent(), false, "a run invalidated AFTER capture is still stale");
}

// ---------------------------------------------------------------------------
// 2. Telemetry: explicit runId null suppresses the live-run fallback
// ---------------------------------------------------------------------------
{
  const events = [];
  const emitter = {
    id: "agent-1",
    getSessionData: () => ({ id: "ses-1" }),
    getCurrentRunId: () => "run-live",
    dispatchEvent: (event) => events.push(event),
  };
  emitAgentTelemetry(
    emitter,
    "prompt:submit",
    { prompt: "idle async", contextMessageCount: 0 },
    { sessionId: "ses-1", runId: null }
  );
  assert.equal(events.length, 1);
  assert.equal("runId" in events[0], false, "runId: null pins the event to no run");

  emitAgentTelemetry(
    emitter,
    "prompt:submit",
    { prompt: "explicit run", contextMessageCount: 0 },
    { sessionId: "ses-1", runId: "run-explicit" }
  );
  assert.equal(events[1].runId, "run-explicit", "an explicit runId is kept");

  emitAgentTelemetry(emitter, "prompt:submit", { prompt: "default", contextMessageCount: 0 });
  assert.equal(events[2].runId, "run-live", "omitted runId keeps the live fallback");
}

// ---------------------------------------------------------------------------
// 3. Grep count/files display modes
// ---------------------------------------------------------------------------
{
  const countOutput = {
    matches: [
      { file: "a.ts", lineNumber: 0, content: "Count: 5" },
      { file: "b.ts", lineNumber: 0, content: "Count: 3" },
    ],
    offset: 0,
    limit: 10,
    totalKnown: 2,
    totalMatches: 8,
    outputMode: "count",
    durationMs: 1,
  };
  assert.equal(
    formatToolOutput(countOutput, "grep"),
    "8 matches in 2 files:\n  a.ts: 5\n  b.ts: 3",
    "count mode renders counts, not file:?"
  );
  assert.equal(computeToolDisplay("grep", countOutput)?.summary, "8 matches in 2 files");

  const filesOutput = {
    matches: [{ file: "a.ts", lineNumber: 0, content: "" }],
    offset: 0,
    limit: 10,
    totalKnown: 1,
    outputMode: "files_with_matches",
    durationMs: 1,
  };
  assert.equal(formatToolOutput(filesOutput, "grep"), "1 file:\n  a.ts");
  assert.equal(computeToolDisplay("grep", filesOutput)?.summary, "1 file");

  const emptyCountPage = {
    matches: [],
    offset: 100,
    limit: 10,
    totalKnown: 3,
    outputMode: "count",
    durationMs: 1,
  };
  assert.match(
    formatToolOutput(emptyCountPage, "grep"),
    /No files on this page \(3 total; offset 100 is past the end\)/
  );
  assert.equal(computeToolDisplay("grep", emptyCountPage)?.summary, "3 files");

  // A paginated count page without a total names itself as the current page instead of inventing
  // a global count from one page's rows.
  const partialCount = {
    matches: [{ file: "b.ts", lineNumber: 0, content: "Count: 3" }],
    offset: 1,
    limit: 1,
    outputMode: "count",
    durationMs: 1,
  };
  assert.match(formatToolOutput(partialCount, "grep"), /^3 matches on this page in 1 file:/);
  assert.equal(computeToolDisplay("grep", partialCount)?.summary, "3 matches on this page in 1 file");

  const zeroCount = {
    matches: [],
    offset: 0,
    limit: 10,
    totalKnown: 0,
    totalMatches: 0,
    outputMode: "count",
    durationMs: 1,
  };
  assert.equal(formatToolOutput(zeroCount, "grep"), "No matches found");
  assert.equal(computeToolDisplay("grep", zeroCount)?.summary, "no matches");

  // A footer-shaped substring inside a command output line (not at line start) is not a footer.
  assert.equal(parseJobLogFooter("echo [exit 0 · exited · finished 2020-01-01T00:00:00.000Z]\n"), null);
  assert.equal(parseJobLogFooter("out\n[exit 0 · exited · finished 2020-01-01T00:00:00.000Z]\n")?.status, "exited");
}

{
  // Offset-aware pagination: 5 shown from offset 5 of 10 files has no "more" after this page.
  const paged = formatToolOutput(
    {
      matches: [1, 2, 3, 4, 5].map((n) => ({ file: `f${n + 5}.ts`, lineNumber: 0, content: "" })),
      offset: 5,
      limit: 5,
      totalKnown: 10,
      outputMode: "files_with_matches",
      content: "",
      durationMs: 1,
    },
    "grep"
  );
  assert.doesNotMatch(paged, /and 5 more files/, "pagination remaining excludes rows before the offset");
  const pagedMore = formatToolOutput(
    {
      matches: [1, 2, 3, 4, 5].map((n) => ({ file: `f${n}.ts`, lineNumber: 0, content: "" })),
      offset: 0,
      limit: 5,
      totalKnown: 10,
      outputMode: "files_with_matches",
      content: "",
      durationMs: 1,
    },
    "grep"
  );
  assert.match(pagedMore, /and 5 more files/, "a page with real remaining rows still announces them");

  const globLast = formatToolOutput(
    { files: [1, 2, 3, 4, 5].map((n) => `f${n + 5}.ts`), offset: 5, limit: 5, totalKnown: 10, durationMs: 1 },
    "glob"
  );
  assert.doesNotMatch(globLast, /and 5 more/, "glob last page announces no extra rows");
  const globFirst = formatToolOutput(
    { files: [1, 2, 3, 4, 5].map((n) => `f${n}.ts`), offset: 0, limit: 5, totalKnown: 10, durationMs: 1 },
    "glob"
  );
  assert.match(globFirst, /and 5 more/, "glob first page still announces its remaining rows");

  const listLast = formatToolOutput(
    {
      count: 5,
      entries: [1, 2, 3, 4, 5].map((n) => ({ name: `f${n + 5}`, type: "file" })),
      offset: 5,
      limit: 5,
      totalEntries: 10,
      durationMs: 1,
    },
    "list_file"
  );
  assert.doesNotMatch(listLast, /and 5 more/, "list_file last page announces no extra rows");
  const listFirst = formatToolOutput(
    {
      count: 5,
      entries: [1, 2, 3, 4, 5].map((n) => ({ name: `f${n}`, type: "file" })),
      offset: 0,
      limit: 5,
      totalEntries: 10,
      durationMs: 1,
    },
    "list_file"
  );
  assert.match(listFirst, /and 5 more/, "list_file first page still announces its remaining rows");

  // Legacy/inconsistent parts whose reported total is smaller than the returned page still show the
  // hidden remainder of the page rather than silently dropping the "... more" line.
  const listInconsistent = formatToolOutput(
    {
      count: 10,
      entries: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ name: `f${n}`, type: "file" })),
      offset: 0,
      limit: 10,
      totalEntries: 3,
      durationMs: 1,
    },
    "list_file"
  );
  assert.match(listInconsistent, /and 5 more/, "list_file keeps the page remainder when totalEntries is inconsistent");
  assert.match(listInconsistent, /^10 entries:/, "header uses the effective total");
  assert.equal(
    computeToolDisplay("list_file", {
      count: 10,
      entries: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ name: `f${n}`, type: "file" })),
      offset: 0,
      limit: 10,
      totalEntries: 3,
      durationMs: 1,
    })?.summary,
    "10 entries",
    "list_file summary uses the effective total"
  );

  const grepInconsistent = formatToolOutput(
    {
      matches: [0, 1, 2, 3, 4, 5].map((n) => ({ file: `f${n}.ts`, lineNumber: 1, content: "x" })),
      offset: 0,
      limit: 10,
      totalKnown: 1,
      outputMode: "content",
      content: "",
      durationMs: 1,
    },
    "grep"
  );
  assert.match(grepInconsistent, /and 1 more matches/, "grep keeps the page remainder past an inconsistent total");
  assert.match(grepInconsistent, /^6 matches:/, "grep header uses the effective total");
  assert.equal(
    computeToolDisplay("grep", {
      matches: [0, 1, 2, 3, 4, 5].map((n) => ({ file: `f${n}.ts`, lineNumber: 1, content: "x" })),
      offset: 0,
      limit: 10,
      totalKnown: 1,
      outputMode: "content",
      content: "",
      durationMs: 1,
    })?.summary,
    "6 matches",
    "grep summary uses the effective total"
  );
  assert.equal(
    computeToolDisplay("glob", {
      files: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => `f${n}.ts`),
      offset: 0,
      limit: 10,
      totalKnown: 3,
      durationMs: 1,
    })?.summary,
    "10 files",
    "glob summary uses the effective total"
  );

  // Inconsistent totals at a non-zero offset must include the skipped prefix in the floor.
  const listOffsetInconsistent = formatToolOutput(
    {
      count: 5,
      entries: [1, 2, 3, 4, 5].map((n) => ({ name: `f${n + 5}`, type: "file" })),
      offset: 5,
      limit: 5,
      totalEntries: 3,
      durationMs: 1,
    },
    "list_file"
  );
  assert.match(listOffsetInconsistent, /^10 entries:/, "list_file total floors at offset + returned");
  assert.equal(
    computeToolDisplay("list_file", {
      count: 5,
      entries: [1, 2, 3, 4, 5].map((n) => ({ name: `f${n + 5}`, type: "file" })),
      offset: 5,
      limit: 5,
      totalEntries: 3,
      durationMs: 1,
    })?.summary,
    "10 entries"
  );
  const globOffsetInconsistent = formatToolOutput(
    { files: ["f5.ts", "f6.ts"], offset: 5, limit: 2, totalKnown: 3, durationMs: 1 },
    "glob"
  );
  assert.match(globOffsetInconsistent, /^7 files found:/, "glob total floors at offset + returned");
  assert.equal(
    computeToolDisplay("glob", { files: ["f5.ts", "f6.ts"], offset: 5, limit: 2, totalKnown: 3, durationMs: 1 })
      ?.summary,
    "7 files"
  );
  const grepOffsetInconsistent = formatToolOutput(
    {
      matches: [{ file: "f5.ts", lineNumber: 1, content: "x" }],
      offset: 5,
      limit: 1,
      totalKnown: 3,
      outputMode: "content",
      content: "",
      durationMs: 1,
    },
    "grep"
  );
  assert.match(grepOffsetInconsistent, /^6 matches:/, "grep total floors at offset + returned");
  assert.equal(
    computeToolDisplay("grep", {
      matches: [{ file: "f5.ts", lineNumber: 1, content: "x" }],
      offset: 5,
      limit: 1,
      totalKnown: 3,
      outputMode: "content",
      content: "",
      durationMs: 1,
    })?.summary,
    "6 matches"
  );
  const countInconsistent = formatToolOutput(
    {
      matches: [{ file: "a.ts", lineNumber: 0, content: "Count: 5" }],
      offset: 0,
      limit: 10,
      totalKnown: 1,
      totalMatches: 2,
      outputMode: "count",
      content: "",
      durationMs: 1,
    },
    "grep"
  );
  assert.match(countInconsistent, /^5 matches in 1 file:/, "count totalMatches floors at page sum");
  assert.equal(
    computeToolDisplay("grep", {
      matches: [{ file: "a.ts", lineNumber: 0, content: "Count: 5" }],
      offset: 0,
      limit: 10,
      totalKnown: 1,
      totalMatches: 2,
      outputMode: "count",
      content: "",
      durationMs: 1,
    })?.summary,
    "5 matches in 1 file"
  );
}

// ---------------------------------------------------------------------------
// 4. Hooks: deactivation aborts the gate without denying the tool or recording failure
// ---------------------------------------------------------------------------
{
  const root = "/workspace";
  const files = new Map([
    [
      `${root}/.agents/hooks.json`,
      JSON.stringify({
        version: 1,
        hooks: [{ event: "tool:before", tools: ["edit_file"], command: "slow-gate" }],
      }),
    ],
  ]);
  const env = {
    rootPath: root,
    path: defaultPath,
    fs: {
      readFile: async (path) => {
        if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
        return files.get(path);
      },
      writeFile: async (path, content) => {
        files.set(path, content);
      },
      mkdir: async () => {},
      remove: async (path) => {
        files.delete(path);
      },
      rename: async (from, to) => {
        if (files.has(from)) {
          files.set(to, files.get(from));
          files.delete(from);
        }
      },
      stat: async () => ({ size: 1 }),
      exists: async (path) => files.has(path),
      readdir: async () => [],
    },
    getPlatform: async () => "linux",
    getArch: async () => "x64",
    getEnv: async () => ({}),
    homedir: async () => "/home/u",
    cwd: () => root,
    runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0, durationMs: 0 }),
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  };
  const ctx = {
    coreEnv: env,
    agentId: "agent-1",
    sessionId: "ses-1",
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    interceptors: new Map(),
    commands: new Map(),
    registerInterceptor: (name, handler) => {
      ctx.interceptors.set(name, handler);
      return () => ctx.interceptors.delete(name);
    },
    registerCommand: (command) => {
      ctx.commands.set(command.name, command);
      return () => ctx.commands.delete(command.name);
    },
    registerToolOutputDecorator: () => () => {},
    registerContextProvider: () => () => {},
  };
  let aborted = false;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const extension = createHooksExtension({
    runCommand: (_command, options) =>
      new Promise((_resolve, reject) => {
        markStarted();
        options.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
  });
  await extension.activate(ctx);
  const gate = ctx.interceptors.get("tool:before:*");
  assert.ok(gate, "the tool:before gate is registered");
  const event = {
    type: "tool:before:edit_file",
    payload: { toolName: "edit_file", args: { path: "a.ts" } },
    skip: false,
  };
  const running = gate(event);
  await started;
  await extension.deactivate();
  await running;
  assert.equal(aborted, true, "deactivate aborted the in-flight hook");
  assert.notEqual(event.skip, true, "an aborted gate must not deny the tool call");
  assert.equal(event.reason, undefined, "no gate refusal reason is attached to an abort");
  const status = await ctx.commands.get("hooks").execute("", {});
  const text = typeof status === "string" ? status : (status?.text ?? "");
  assert.match(text, /never ran/, "an aborted hook is not recorded as a failed run");
}

// ---------------------------------------------------------------------------
// 5. Extension replacement keeps custom disabled notices (disabled + inactive)
// ---------------------------------------------------------------------------
{
  const disabledNotices = [];
  const runner = new ExtensionRunner({
    onExtensionDisabled: (extensionId, notice) => disabledNotices.push({ extensionId, notice }),
  });
  await runner.loadExtension({
    id: "replace-off",
    name: "Replace Off",
    activate(ctx) {
      ctx.registerContextProvider({ content: () => "on", disabledContent: () => "custom old notice" });
    },
  });
  await runner.loadExtension(
    {
      id: "replace-off",
      name: "Replace Off 2",
      activate() {},
    },
    { enabled: false }
  );
  const replacedDisabled = await runner.collectBeforeAgentStart("x", "id");
  assert.equal(
    replacedDisabled.turnContextSections?.find((s) => s.id === "ext:replace-off")?.content,
    "custom old notice",
    "replacing with enabled: false preserves the old custom disabled notice"
  );

  await runner.loadExtension({
    id: "replace-inactive",
    name: "Replace Inactive",
    activate(ctx) {
      ctx.registerContextProvider({ content: () => "on", disabledContent: () => "custom inactive notice" });
    },
  });
  await runner.loadExtension({
    id: "replace-inactive",
    name: "Replace Inactive 2",
    activate() {
      return { inactive: "no driver" };
    },
  });
  const replacedInactive = await runner.collectBeforeAgentStart("x", "id");
  assert.equal(
    replacedInactive.turnContextSections?.find((s) => s.id === "ext:replace-inactive")?.content,
    "custom inactive notice",
    "an inactive replacement preserves the old custom disabled notice"
  );

  await runner.loadExtension({
    id: "replace-failed",
    name: "Replace Failed",
    activate(ctx) {
      ctx.registerContextProvider({ content: () => "on", disabledContent: () => "custom failed notice" });
    },
  });
  await runner.loadExtension({
    id: "replace-failed",
    name: "Replace Failed 2",
    activate() {
      throw new Error("boom");
    },
  });
  const replacedFailed = await runner.collectBeforeAgentStart("x", "id");
  assert.equal(
    replacedFailed.turnContextSections?.find((s) => s.id === "ext:replace-failed")?.content,
    "custom failed notice",
    "a failed replacement preserves the old custom disabled notice"
  );
  assert.equal(
    disabledNotices.filter((entry) => entry.extensionId === "replace-failed").at(-1)?.notice,
    "custom failed notice",
    "the final custom wording is pushed to the current-turn notice callback"
  );

  await runner.loadExtension({
    id: "replace-sections",
    name: "Replace Sections",
    activate(ctx) {
      ctx.registerContextProvider({
        content: () => "on",
        sections: [{ name: "widgets", content: () => "widgets on", disabledContent: () => "widgets off" }],
      });
    },
  });
  await runner.loadExtension(
    {
      id: "replace-sections",
      name: "Replace Sections 2",
      activate() {},
    },
    { enabled: false }
  );
  const replacedSections = await runner.collectBeforeAgentStart("x", "id");
  assert.equal(
    replacedSections.turnContextSections?.find((s) => s.id === "ext:replace-sections:widgets")?.content,
    "widgets off",
    "a disabled replacement preserves named-section disabled notices"
  );

  await runner.loadExtension({ id: "replace-plain", name: "Plain", activate() {} });
  await runner.loadExtension({ id: "replace-plain", name: "Plain 2", activate() {} }, { enabled: false });
  assert.equal(
    disabledNotices.filter((entry) => entry.extensionId === "replace-plain").length,
    1,
    "a generic disabled replacement notifies once, matching a normal disable"
  );
  await runner.destroyAll();
}

// ---------------------------------------------------------------------------
// 5b. Extension completion budget is per-run: a late old-run call cannot reset a new run's bucket
// ---------------------------------------------------------------------------
{
  const managed = new ManagedAgent(
    { name: "extension-budget", model: "test-model", extensionLlm: { callsPerRun: 2 } },
    { log: new AgentLog(), tools: {}, todoManager: null }
  );
  const consume = (runId) => managed.consumeExtensionLlmBudget("ext-a", runId);
  const refund = (token) => managed.refundExtensionLlmBudget(token);
  assert.equal(consume("run-A"), "run-A");
  assert.equal(consume("run-B"), "run-B");
  assert.equal(consume("run-B"), "run-B");
  assert.throws(() => consume("run-B"), /budget exhausted/);
  assert.equal(consume("run-A"), "run-A", "stale run A still consumes its own bucket");
  assert.throws(() => consume("run-B"), /budget exhausted/, "run B's exhausted bucket is not reset by stale A");
  assert.throws(() => consume("run-A"), /budget exhausted/, "run A's own limit is still enforced");
  refund("run-B");
  assert.equal(consume("run-B"), "run-B", "refund returns the slot to the run that charged it");
}

// ---------------------------------------------------------------------------
// 6. destroyAll: concurrent callers wait for the single in-flight teardown
// ---------------------------------------------------------------------------
{
  let releaseDeactivate;
  const gate = new Promise((resolve) => {
    releaseDeactivate = resolve;
  });
  let deactivated = 0;
  const runner = new ExtensionRunner({});
  await runner.loadExtension({
    id: "slow-destroy",
    name: "Slow Destroy",
    activate() {},
    async deactivate() {
      deactivated += 1;
      await gate;
    },
  });
  let resolved = 0;
  const first = runner.destroyAll().then(() => {
    resolved += 1;
  });
  const second = runner.destroyAll().then(() => {
    resolved += 1;
  });
  await tick();
  assert.equal(deactivated, 1, "deactivate runs once");
  assert.equal(resolved, 0, "neither concurrent destroyAll resolves before teardown finishes");
  releaseDeactivate();
  await Promise.all([first, second]);
  assert.equal(deactivated, 1);
  assert.equal(resolved, 2, "both concurrent callers resolve after the shared teardown");
}

// ---------------------------------------------------------------------------
// 7. Background repair preserves a live task occurrence and a live command job
// ---------------------------------------------------------------------------
{
  const taskMessages = [
    {
      id: "m-task",
      role: "assistant",
      parts: [
        {
          type: "tool-call",
          id: "call_task",
          name: "task",
          arguments: '{"prompt":"old","description":"old"}',
          state: "input-complete",
          output: runningTaskOutput("child-old"),
        },
        {
          type: "tool-call",
          id: "call_task",
          name: "task",
          arguments: '{"prompt":"new","description":"new"}',
          state: "input-complete",
          output: runningTaskOutput("child-new"),
        },
      ],
    },
  ];
  const repaired = cancelInterruptedBackgroundTasks(taskMessages, SESSION_END_CANCELLED_MESSAGE, new Map(), [
    { toolCallId: "call_task", partOccurrence: 1 },
  ]);
  const taskCalls = repaired[0].parts.filter((part) => part.type === "tool-call");
  assert.equal(taskCalls.length, 2);
  assert.equal(taskCalls[0].output?.status, "completed", "the older reused-id running task part settles");
  assert.equal(taskCalls[0].output?.aborted, true, "the settled task is marked aborted");
  assert.equal(taskCalls[0].output?.incomplete, true, "the settled task is marked incomplete");
  assert.equal(taskCalls[0].output?.summary, SESSION_END_CANCELLED_MESSAGE);
  assert.equal(taskCalls[1].output?.status, "running", "the live occurrence stays running");

  // A singleton (no occurrence key) matches by id only when the transcript has ONE part with that id;
  // with a reused id and no occurrence metadata it must not guess and protect both.
  const singleton = [
    {
      id: "m-single",
      role: "assistant",
      parts: [
        {
          type: "tool-call",
          id: "call_single",
          name: "task",
          arguments: '{"prompt":"only","description":"only"}',
          state: "input-complete",
          output: runningTaskOutput("child-single"),
        },
      ],
    },
  ];
  const keptSingleton = cancelInterruptedBackgroundTasks(singleton, SESSION_END_CANCELLED_MESSAGE, new Map(), [
    { toolCallId: "call_single" },
  ]);
  assert.equal(
    keptSingleton[0].parts.find((p) => p.type === "tool-call").output?.status,
    "running",
    "a singleton live task without occurrence metadata is preserved"
  );
  const duplicateNoOccurrence = cancelInterruptedBackgroundTasks(
    taskMessages,
    SESSION_END_CANCELLED_MESSAGE,
    new Map(),
    [{ toolCallId: "call_task" }]
  );
  assert.ok(
    duplicateNoOccurrence[0].parts.filter((p) => p.type === "tool-call").every((p) => p.output?.status === "completed"),
    "a reused id without occurrence metadata protects neither duplicated part"
  );

  const commandMessages = [
    {
      id: "m-cmd",
      role: "assistant",
      parts: [
        {
          type: "tool-call",
          id: "call_cmd",
          name: "run_command",
          arguments: '{"command":"sleep 60","run_in_background":true}',
          state: "input-complete",
          output: {
            command: "sleep 60",
            stdout: "",
            stderr: "",
            exitCode: null,
            durationMs: 0,
            success: false,
            status: "running",
            runInBackground: true,
            jobId: "job-live",
            cachedOutputPath: null,
          },
        },
      ],
    },
  ];
  const kept = cancelInterruptedBackgroundCommands(
    commandMessages,
    SESSION_END_CANCELLED_MESSAGE,
    () => true,
    new Set(["job-live"])
  );
  assert.equal(kept[0].parts[0].output.status, "running", "a live command job part stays running");
  const killed = cancelInterruptedBackgroundCommands(
    commandMessages,
    SESSION_END_CANCELLED_MESSAGE,
    () => true,
    new Set()
  );
  assert.equal(killed[0].parts[0].output.status, "killed", "a non-live running command part settles");
  assert.equal(killed[0].parts[0].output.exitCode, -1);
  assert.equal(killed[0].parts[0].output.stderr, SESSION_END_CANCELLED_MESSAGE);

  // A command that finished during same-session unload/read is no longer "running": replay its real
  // terminal result rather than marking it killed while the notification reports success.
  const replayed = cancelInterruptedBackgroundCommands(
    commandMessages,
    SESSION_END_CANCELLED_MESSAGE,
    () => true,
    new Set(),
    new Map([
      [
        "job-live",
        {
          status: "exited",
          exitCode: 0,
          stdout: "done\n",
          stderr: "",
          logPath: ".agents/cache/command-jobs/job-live.log",
        },
      ],
    ])
  );
  assert.equal(replayed[0].parts[0].output.status, "exited", "settled command replays its real status");
  assert.equal(replayed[0].parts[0].output.exitCode, 0);
  assert.equal(replayed[0].parts[0].output.stdout, "done\n");
  assert.equal(replayed[0].parts[0].output.success, true);
}

// ---------------------------------------------------------------------------
// 8. AgentLogBinding: concurrent detach calls share one in-flight detach
// ---------------------------------------------------------------------------
{
  let detachCalls = 0;
  let releaseDetach;
  const detachGate = new Promise((resolve) => {
    releaseDetach = resolve;
  });
  const calls = [];
  const log = {
    attachFileSink: () => () => {},
    flushSync: () => calls.push("flushSync"),
    flush: async () => {
      calls.push("flush");
    },
    close: () => calls.push("close"),
    hasSink: () => true,
    getPendingEntryCount: () => 0,
    getPendingDroppedCount: () => 0,
  };
  const binding = new AgentLogBinding({
    getLog: () => log,
    getCoreEnv: () => ({}),
    attachViaManager: () => async () => {
      detachCalls += 1;
      await detachGate;
      calls.push("detach");
    },
  });
  binding.bind();
  let settled = 0;
  const first = binding.flushOnDestroy().then(() => {
    settled += 1;
  });
  const second = binding.flushOnDestroy().then(() => {
    settled += 1;
  });
  await tick();
  assert.equal(detachCalls, 1, "the second call joins the first detach instead of resolving early");
  assert.equal(settled, 0, "both callers wait for the shared detach");
  releaseDetach();
  await Promise.all([first, second]);
  assert.equal(settled, 2);
  assert.equal(detachCalls, 1);
}

// ---------------------------------------------------------------------------
// 9. Restore repair write bypasses the departure's persist gate
// ---------------------------------------------------------------------------
{
  const saved = [];
  const env = {
    rootPath: "/tmp/opencode/core-fix-regressions",
    path: {
      join: (...parts) => parts.join("/"),
      dirname: (value) => value.slice(0, value.lastIndexOf("/")) || "/",
      basename: (value) => value.split("/").pop() ?? value,
    },
    fs: {
      exists: async () => false,
      mkdir: async () => {},
      writeFile: async () => {},
      remove: async () => {},
      rename: async (from, to) => {
        void from;
        void to;
      },
      readFile: async () => "",
    },
  };
  const store = {
    create: () => ({ id: "ses_new", name: "New", uiMessages: [], model: "m", modelStyle: "openai" }),
    branchFrom: (source) => ({ ...source, id: "ses_branch" }),
    load: async () => null,
    list: async () => [],
    getLatest: async () => null,
    getLatestEmpty: async () => null,
    reserveSession: async () => {},
    releaseReservation: async () => {},
    save: async (data) => {
      saved.push(data.id);
    },
    exists: async () => true,
    isDeleted: () => false,
    assertUnlocked: async () => {},
    delete: async () => true,
    markDeleting: () => {},
    unmarkDeleting: () => {},
    clearCache: () => {},
    getEnv: () => env,
  };
  const svc = new SessionService();
  svc.setStore(store, { modelStyle: "openai", model: "m" });
  svc.setSessionData({ id: "ses_A", name: "A", version: 7, modelStyle: "openai", model: "m", uiMessages: [] });
  svc.blockPersist();
  const blockedNormal = await svc.persistSession({ usage: {}, todoManager: null, sessionId: "ses_A" });
  assert.equal(blockedNormal, false, "a normal persist remains refused while the departure gate is blocked");
  const target = {
    id: "ses_B",
    name: "B",
    version: 7,
    modelStyle: "openai",
    model: "m",
    createdAt: 1,
    updatedAt: 1,
    uiMessages: [],
    planMode: null,
    autoMode: false,
  };
  const outcome = await svc.saveRestoredMessages(target, [], undefined);
  assert.equal(outcome, "written", "the restore repair write is not refused by the old session's gate");
  assert.deepEqual(saved, ["ses_B"]);
  await svc.close();
}

// ---------------------------------------------------------------------------
// 10. Compaction retry floor: unload keeps it, a committed reset clears it
// ---------------------------------------------------------------------------
{
  const managed = new ManagedAgent(
    { name: "floor-regression", model: "test-model" },
    { log: new AgentLog(), tools: {}, todoManager: null }
  );
  managed.compactions.armAutoRetryFloor(12_345);
  managed.sessionLifecycle.stop("session-resume");
  assert.equal(
    managed.compactions.getAutoRetryFloor(),
    12_345,
    "stopping/unloading a session must not clear the auto-compact retry floor"
  );
  managed.sessionLifecycle.resetTransientState("session-resume", "resume", { sameSession: true });
  assert.equal(managed.compactions.getAutoRetryFloor(), 12_345, "a same-session reload keeps the floor as well");
  managed.sessionLifecycle.reset("session-new");
  assert.equal(
    managed.compactions.getAutoRetryFloor(),
    null,
    "a committed reset to a new conversation clears the floor"
  );
}

console.log("core fix regressions validation passed");
