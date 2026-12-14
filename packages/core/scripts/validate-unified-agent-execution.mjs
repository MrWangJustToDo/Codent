/**
 * Unified execution contract.
 *
 * Guards the properties that are easy to erode while refactoring:
 * - one managed-span call site (root + child share it);
 * - profiles are configuration, not extra lifecycles;
 * - task stays explore-only with UI-only profile metadata;
 * - logs carry scope (one workspace timeline, no per-agent file);
 * - child profiles do not acquire session persistence.
 *
 * Run: pnpm --filter @codent/core run validate:unified-agent-execution
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { AGENT_PROFILE_IDS, AgentLog, buildTaskOutput, logEntrySchema, taskOutputSchema } from "../dist/dev.mjs";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const read = (rel) => readFileSync(join(SRC, rel), "utf8");

// ---------------------------------------------------------------------------
// Agent kinds are a toolset/profile id, not a second execution layer
// ---------------------------------------------------------------------------
const factory = read("managers/agent-factory.ts");
assert.match(factory, /buildToolset\(\{ profile: profileId/, "the profile id IS the toolset selector");
assert.ok(!/execution\//.test(factory), "the factory does not depend on an execution layer");

// The subagent context/compaction gates are one-line branches with no behavioural fixture; pin the
// branch itself so "a worker never auto-compacts / never takes the root profile" cannot drift back.
assert.match(
  read("managers/middleware/compaction-middleware.ts"),
  /if \(!isSubagent &&[^;]{0,120}shouldTriggerAutoCompact\(/,
  "a subagent never auto-compacts"
);

const runSubagent = read("agent/subagent/run-subagent.ts");
assert.match(runSubagent, /profileId \?\? "explore"/, "children default to the explore profile id");
assert.match(runSubagent, /runManagedSpan/, "children reach the shared managed-span helper directly");
assert.match(
  runSubagent,
  /effectiveProfileId !== "internal" && Boolean\(parentTaskToolCallId\)/,
  "task-row projection is derived from profile + parent task id"
);
assert.ok(!/uiProjection/.test(runSubagent), "the removed uiProjection policy does not linger");

// ---------------------------------------------------------------------------
// One managed span: only the helper calls the run skeleton directly
// ---------------------------------------------------------------------------
function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

const directCalls = [];
for (const file of walk(SRC)) {
  const rel = relative(SRC, file).replaceAll("\\", "/");
  if (rel === "agent/run/run-agent-skeleton.ts" || rel === "agent/run/run-span.ts") continue;
  if (/\brunAgentOnce\s*\(/.test(readFileSync(file, "utf8"))) directCalls.push(rel);
}
assert.deepEqual(directCalls, [], `only the managed span may call runAgentOnce; found: ${directCalls.join(", ")}`);
assert.match(read("agent/run/run-span.ts"), /\brunAgentOnce\s*\(/, "the helper owns the run call");
assert.match(read("agent/run/run-span.ts"), /abortErrorAsCancel/, "the helper parameterizes abort-shaped errors");
assert.match(
  read("agent/run/chat-controller.ts"),
  /abortErrorAsCancel: false/,
  "root keeps abort-shaped errors as errors"
);
assert.match(
  read("agent/run/chat-controller.ts"),
  /onExternalError\(message\)/,
  "the root's abort-shaped error is terminal (status error), not text-only"
);
assert.match(
  read("agent/subagent/run-subagent.ts"),
  /abortErrorAsCancel: true/,
  "child keeps abort-shaped errors as cancels"
);
assert.ok(!/from\s+["'][^"']*managers\//.test(read("agent/run/run-span.ts")), "the helper does not import managers");

// ---------------------------------------------------------------------------
// task adapter: explore-only, UI-only profile metadata
// ---------------------------------------------------------------------------
assert.match(read("agent/subagent/task-tool.ts"), /profile: z\.enum\(AGENT_PROFILE_IDS\)\.optional\(\)/);
const taskInput = read("agent/subagent/task-tool.ts").split("inputSchema:")[1]?.split("outputSchema:")[0] ?? "";
assert.ok(!/\bagent\b/.test(taskInput), "task input must not expose a profile/agent selector");

// `profile` is part of the task OUTPUT shape (a UI-only tag) and stays out of the model text; the
// mirror and the executor both project through `buildTaskOutput`, so there is one producer to test.
// Drive the REAL projection, not a literal into the schema: deleting `...(result.profile ? …)` from
// `buildTaskOutput` would leave a schema round-trip green.
const built = await buildTaskOutput(
  // "ok" is below the spill threshold, so the fake env is never touched.
  {},
  "tc_profile",
  {
    subagentId: "s1",
    profile: "explore",
    output: "ok",
    truncated: false,
    iterations: 1,
    maxIterations: 2,
    durationMs: 3,
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, billedInputTokens: 1 },
    reachedLimit: false,
    incomplete: false,
    aborted: false,
  }
);
assert.equal(built.profile, "explore", "the projection carries the UI-only profile tag");
assert.equal(built.status, "completed", "…and the settled status the old mirror omitted");
assert.equal(taskOutputSchema.parse(built).status, "completed");
assert.match(
  read("managers/middleware/task-prefork-middleware.ts"),
  /await buildTaskOutput\(/,
  "the early mirror uses the authoritative projection"
);
// A cancelled child settles its own tool rows (root does this on every abort boundary) and stops
// appending once the caller cancelled.
assert.match(runSubagent, /settleChatToolCalls\(channel\.getMessages\(\)/, "a cancelled child settles its tool rows");
assert.match(
  runSubagent,
  /isStale: \(\) => abortSignal\?\.aborted === true/,
  "…and its stream stops appending once cancelled"
);
const taskSource = read("agent/subagent/task-tool.ts");
const modelOutput = taskSource.split("toModelOutput")[1];
assert.ok(modelOutput, "toModelOutput still exists");
assert.ok(!/output\.profile/.test(modelOutput), "profile stays out of model output");

// ---------------------------------------------------------------------------
// Task-row projection is derived; there is no separate uiProjection policy
// ---------------------------------------------------------------------------
assert.ok(!/uiProjection/.test(runSubagent), "the uiProjection policy is gone");
assert.match(
  runSubagent,
  /effectiveProfileId !== "internal" && Boolean\(parentTaskToolCallId\)/,
  "non-internal children with a task id project; internal workers never do"
);
assert.ok(!/bridgeUI/.test(runSubagent), "bridgeUI is gone");

// ---------------------------------------------------------------------------
// Scoped logging + parent index
// ---------------------------------------------------------------------------
const entries = [];
const log = new AgentLog({ scope: { profile: "explore", taskCallId: "tc1" } });
log.attachSink({ handleEntry: (entry) => entries.push(entry) });
log.info("tool", "scoped child entry");
assert.equal(entries.length, 1);
assert.deepEqual(entries[0].scope, { profile: "explore", taskCallId: "tc1" });
assert.equal(logEntrySchema.safeParse(entries[0]).success, true);
assert.equal(
  logEntrySchema.safeParse({ id: "x", timestamp: 1, level: "info", category: "tool", message: "no scope" }).success,
  false,
  "scope is required by the persisted schema"
);
for (const profile of AGENT_PROFILE_IDS) {
  assert.equal(
    logEntrySchema.safeParse({
      scope: { profile },
      id: "x",
      timestamp: 1,
      level: "info",
      category: "tool",
      message: "profile scope",
    }).success,
    true,
    `log schema accepts profile ${profile}`
  );
}
assert.equal(
  logEntrySchema.safeParse({
    scope: { profile: "root" },
    id: "x",
    timestamp: 1,
    level: "info",
    category: "tool",
    message: "extra",
    unexpected: true,
  }).success,
  false,
  "the persisted schema rejects unknown top-level fields"
);
assert.equal(
  logEntrySchema.safeParse({
    scope: { profile: "root", unexpected: true },
    id: "x",
    timestamp: 1,
    level: "info",
    category: "tool",
    message: "extra scope",
  }).success,
  false,
  "the persisted schema rejects unknown scope fields"
);

// The parent-log mirror is gone: root and child `AgentLog`s share the workspace timeline, so a
// child row is attributable by its own `scope`/`sessionId` and must not be duplicated into a
// parent "index" row. Guard against the mirror creeping back in.
const taskResult = read("agent/subagent/task-result.ts");
assert.ok(
  !/logSubagentLifecycle|subagent-log-mirror|subagentLifecycleLogLine/.test(runSubagent + taskResult),
  "no parent-log mirror remains (one workspace timeline, child rows carry their own scope)"
);
assert.ok(!/data\?\.indexOnly|indexOnly: true/.test(taskResult), "no index-only parent rows");

console.log("unified-agent-execution validation passed");
