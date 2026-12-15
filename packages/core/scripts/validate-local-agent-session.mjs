/**
 * Smoke-test LocalAgentSession snapshot / dispatch / subscribe / child session.
 *
 * Run: pnpm --filter @codent/core run validate:local-agent-session
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AgentUIChannel,
  BUILTIN_SKILLS,
  AgentStreamHub,
  SessionService,
  TodoManager,
  UsageTracker,
  createAgentEventBus,
  createEmitTelemetryFn,
  createLocalAgentSession,
  getTaskPreforkCoordinator,
  readLocalAgentSessionSnapshot,
  registerCoreEnv,
  sessionForSubagent,
} from "../dist/dev.mjs";
import { AgentManager } from "../dist/index.mjs";

import { fakeModeState } from "./helpers/mode-state.mjs";
import { TEMP_RM_OPTIONS } from "./helpers/temp-cleanup.mjs";

function createFake(id, parentId, { bus: busOverride, todoProvider = true } = {}) {
  const usage = new UsageTracker();
  const todoManager = new TodoManager();
  const bus = busOverride ?? createAgentEventBus(id);
  usage.setEventBus(bus);
  if (todoProvider) todoManager.setEventBus(bus);
  /** Complete store double (the catalog requires every method). */
  const fakeStore = {
    create: (options) => ({
      id: `ses_${id}`,
      name: options.name ?? id,
      version: 7,
      modelStyle: options.modelStyle,
      model: options.model,
      uiMessages: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      todos: [],
      createdAt: 1,
      updatedAt: 1,
    }),
    branchFrom: (source) => ({ ...source, id: `ses_${id}_branch` }),
    save: async () => {},
    load: async () => null,
    list: async () => [],
    getLatest: async () => null,
    getLatestEmpty: async () => null,
    reserveSession: async () => {},
    releaseReservation: async () => {},
    exists: async () => true,
    isDeleted: () => false,
    assertUnlocked: async () => {},
    delete: async () => true,
    markDeleting: () => {},
    unmarkDeleting: () => {},
    clearCache: () => {},
    getEnv: () => ({ rootPath: "/tmp/opencode/local-agent-session", path: { join: (...parts) => parts.join("/") } }),
  };
  const sessionService = new SessionService();
  sessionService.setStore(fakeStore, { modelStyle: "openai", model: "test-model" });
  const sessionRecord = {
    id: `ses_${id}`,
    name: id,
    version: 7,
    modelStyle: "openai",
    model: "test-model",
    uiMessages: [{ id: "u1", role: "user", parts: [{ type: "text", content: "hello" }] }],
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    todos: [],
    createdAt: 1,
    updatedAt: 1,
  };
  sessionService.setSessionData(sessionRecord);
  const fakeEpoch = { isCurrent: () => true, isStable: () => true };
  /** @type {any} */
  const managed = {
    id,
    name: id,
    parentId,
    getEventBus: () => bus,
    // ManagedAgent reads are method-form (see validate-accessor-convention.mjs); the
    // fake keeps plain fields and exposes them through the same accessors.
    status: "idle",
    getStatus: () => managed.status,
    error: "",
    pendingApprovalCount: 0,
    lastStreamDurationMs: 0,
    getRetry: () => null,
    childIds: [],
    usage,
    log: null,
    getTodoManager: () => todoManager,
    streamHub: new AgentStreamHub(),
    session: sessionService,
    sessionLifecycle: { stop: () => {} },
    getExtensionRunner: () => null,
    readInteractions: () => ({ approvals: [], askUser: [] }),
    readIteration: () => ({ current: 0, max: 0 }),
    readJobs: () => ({ jobs: [] }),
    planMode: {
      on: () => () => {},
      getState: () => ({
        phase: "off",
        planMarkdown: null,
        steps: [],
        enabledAt: null,
        todosSeeded: false,
        preservedExistingTodos: false,
        planFilePath: null,
      }),
    },
    autoModeEnabled: false,
    manager: null,
    getUI: () => undefined,
    chatController: {
      getMessages: () => [],
      getQueuedMessages: () => ({ steer: [], followUp: [] }),
      sendMessage: async () => {},
      steer: () => {},
      followUp: () => {},
      stop: () => {
        managed.status = "aborted";
      },
      clearMessages: () => {
        managed.cleared = true;
      },
      respondToToolApproval: async () => {},
      addToolResult: async () => {},
      on: (_type, listener) => {
        listener({ steer: [], followUp: [] });
        return () => {};
      },
    },
    setDisplayName(name) {
      managed.name = name;
    },
    /** The switch guard `/rename` reads (a session switch during its awaited write). */
    captureEpoch() {
      return fakeEpoch;
    },
    getReasoningEffort() {
      return undefined;
    },
    /** The write receipt goes through the same SessionService persistence gate. */
    async persistSessionNow() {
      return sessionService.persistSession(
        () => ({
          usage,
          todoManager,
          planMode: null,
          autoMode: false,
          reasoningEffort: undefined,
          epoch: fakeEpoch,
        }),
        { sessionId: sessionRecord.id, epoch: fakeEpoch }
      );
    },
    /** Every recorded fact is an event now; the fake just needs a sink for them. */
    emitEvent() {},
    getL1State() {
      return {
        status: managed.status,
        name: managed.name,
        sessionId: null,
        error: managed.error,
        pendingApprovalCount: managed.pendingApprovalCount,
        model: "",
        modelInfo: null,
        reasoningEffort: null,
        lastFinishReason: null,
        lastStreamDurationMs: managed.lastStreamDurationMs,
      };
    },
    getError() {
      return managed.error;
    },
    getPendingApprovalCount() {
      return managed.pendingApprovalCount;
    },
    getLastStreamDurationMs() {
      return managed.lastStreamDurationMs;
    },
    getAgentMode() {
      return managed.autoModeEnabled ? "auto" : "normal";
    },
    getMcpManager() {
      return null;
    },
    getExtensionCommands() {
      return [];
    },
    on(type, listener) {
      if (type === "change") {
        listener(managed.getL1State());
      }
      return () => {};
    },
    getChatController() {
      return managed.chatController;
    },
    getPlanModeState() {
      return managed.planMode.getState();
    },
    getModeState() {
      return fakeModeState();
    },
    isAutoModeEnabled() {
      return managed.autoModeEnabled;
    },
    setAutoModeEnabled(enabled) {
      managed.autoModeEnabled = enabled;
    },
    setClientToolWaiting() {},
    enablePlanMode() {},
    disablePlanMode() {},
    togglePlanMode() {
      return "planning";
    },
    beginPlanExecution() {
      return { ok: true };
    },
    cancelPlanExecution() {
      return true;
    },
    completePlan() {
      return { ok: true };
    },
    async savePlanToWorkspace(nameHint) {
      return { ok: true, path: `.agents/plans/${nameHint || "plan"}.md` };
    },
    async loadPlanFromWorkspace(name) {
      return { ok: true, path: `.agents/plans/${name}.md`, stepCount: 2 };
    },
    async listWorkspacePlans() {
      return ["alpha.md", "beta.md"];
    },
    async compact(opts) {
      managed.compactFocus = opts?.focus;
      return { ok: true, message: "Compacted: 10 → 5 tokens (50% reduction)", tokensBefore: 10, tokensAfter: 5 };
    },
    getSessionData() {
      return sessionService.getSessionData();
    },
    getSessionStore() {
      return fakeStore;
    },
    toggleAutoMode() {
      managed.autoModeEnabled = !managed.autoModeEnabled;
      return managed.autoModeEnabled;
    },
    abort() {
      managed.status = "aborted";
    },
    async restoreSession() {
      return { id: "s1" };
    },
    usageHistory: {
      async getHistory() {
        return { totalSessions: 1, totalMessages: 2, totalTokens: 3 };
      },
    },
  };
  return managed;
}

const managed = createFake("agent_root");
const session = createLocalAgentSession({ managed, manager: null });
assert.equal(session.id, "agent_root");

const snap = session.getSnapshot();
assert.equal(snap.agentId, "agent_root");
assert.equal(snap.name, "agent_root");
assert.equal(snap.status, "idle");
assert.equal(snap.mode, "normal");
assert.equal(snap.lastStreamDurationMs, 0);
assert.deepEqual(snap.messages, []);
// The snapshot is a projection, not the channel's live array: a host that pushes into it must
// not edit the transcript (the remote plane gets a JSON copy for the same reason).
snap.messages.push({ id: "forged", role: "user", parts: [] });
assert.equal(session.getSnapshot().messages.length, 0, "mutating the snapshot array leaves the transcript alone");
assert.ok(Array.isArray(snap.todos));
assert.equal(snap.plan.phase, "off");
assert.deepEqual(snap.mcp, { servers: [] });
assert.deepEqual(snap.extensions, { extensions: [], commands: [] });
assert.deepEqual(snap.subagents, []);
// The pre-fork queue rides this snapshot. A waiting `task` has no subagent yet, so it is not a row;
// keeping it on the append-only `lifecycle` channel (retained) made a snapshot look like a lifecycle
// fact and consumed that channel's single retained slot.
assert.deepEqual(snap.subagentQueue, [], "the queue is part of the subagents snapshot, empty when idle");

const stopResult = await session.dispatch({ type: "stop" });
assert.equal(stopResult.ok, true);
assert.equal(managed.status, "aborted");
managed.status = "idle";

const rename = await session.dispatch({ type: "rename", name: "renamed" });
assert.equal(rename.ok, true);
assert.equal(managed.name, "renamed");
assert.equal(session.getSnapshot().name, "renamed");

const compact = await session.dispatch({ type: "compact", focus: "errors" });
assert.equal(compact.ok, true);
assert.equal(managed.compactFocus, "errors");
assert.match(String(compact.data?.message ?? ""), /Compacted/);

const planList = await session.dispatch({ type: "plan.list" });
assert.equal(planList.ok, true);
assert.deepEqual(planList.data?.files, ["alpha.md", "beta.md"]);

// A DESTROYED agent refuses mutations but keeps the read-only commands. A host that still holds the
// handle (a teardown race, a reopened panel) must not be told "destroyed" for a pure read — while a
// command that would write into a dead session must not report a success nobody can persist.
{
  const saved = managed.isDestroyed;
  managed.isDestroyed = () => true;
  const rejected = await session.dispatch({ type: "effort.set", effort: "high" });
  assert.equal(rejected.ok, false, "a destroyed agent refuses a state mutation");
  assert.match(String(rejected.error), /destroyed/);
  const readOnly = await session.dispatch({ type: "plan.list" });
  assert.equal(readOnly.ok, true, "…but a read-only command still answers");
  assert.deepEqual(readOnly.data?.files, ["alpha.md", "beta.md"]);
  const usage = await session.dispatch({ type: "usage.history", weeks: 4 });
  assert.equal(usage.ok, true, "the global usage history is a pure read and stays available");
  assert.equal(usage.data?.totalSessions, 1);
  managed.isDestroyed = saved;
}

const planSave = await session.dispatch({ type: "plan.save", nameHint: "demo" });
assert.equal(planSave.ok, true);
assert.equal(planSave.data?.path, ".agents/plans/demo.md");

const planComplete = await session.dispatch({ type: "plan.complete" });
assert.equal(planComplete.ok, true);

const mcpRefresh = await session.dispatch({ type: "mcp.refresh" });
assert.equal(mcpRefresh.ok, true);
assert.deepEqual(mcpRefresh.data?.servers, []);

/** @type {string[]} */
const channels = [];
const unsub = session.subscribe((event) => {
  channels.push(event.channel);
});
managed.usage.updateWindowUsage({ inputTokens: 3, outputTokens: 1, totalTokens: 4 });
managed.getTodoManager().update([{ content: "x", status: "pending", priority: "medium" }], "work");
assert.ok(channels.includes("usage"));
assert.ok(channels.includes("todos"));

// Every channel a routed event declares must survive the projector. `projectChannelEvent` maps by
// hand off the channel it is handed, so a channel that is declared in `AGENT_EVENT_META`, listed in
// `AGENT_SESSION_CHANNELS`, and in the DEFAULT subscription set can still hit the `default: return
// null` branch and be dropped silently — nothing type-checks the pair, and the meta-level
// assertions in validate-command-jobs-channel stay green because they never exercise the projector.
managed.getEventBus().emit("session:jobs", {
  jobs: [
    { jobId: "job-1", command: "sleep 30", status: "running", exitCode: null, startedAt: Date.now(), endedAt: null },
  ],
});
assert.ok(channels.includes("jobs"), "session:jobs must reach its channel, not fall through the projector");

// ----------------------------------------------------------------------------
// The pre-fork queue reaches the `subagents` CHANNEL, not only a later retained replay.
//
// `subagent:queue` is emitted by the prefork middleware through `createEmitTelemetryFn(managed)`,
// which dispatches straight onto `ManagedAgent.dispatchEvent` — the ONE point whose `subagent:*`
// hook republishes the retained snapshot. The assertion below drives that SAME funnel (not
// `emitEvent`), so putting the hook back in `emitEvent` makes this frame disappear and the test
// fail. `readSubagents()` carrying the queue and `refreshSubagents()` publishing it are pinned
// separately; without the hook a subscribed host kept showing a waiting task as started, because
// the retained value is pull-only.
// ----------------------------------------------------------------------------
{
  const rootPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), "local-session-queue-"));
  const toAbs = (p) => (path.isAbsolute(p) ? p : path.join(rootPath, p));
  registerCoreEnv({
    rootPath,
    getPlatform: async () => "linux",
    getArch: async () => "arm64",
    getEnv: async () => ({}),
    homedir: async () => rootPath,
    fs: {
      readFile: async (p, encoding) => fs.promises.readFile(toAbs(p), encoding),
      writeFile: async (p, content) => fs.promises.writeFile(toAbs(p), content),
      appendFile: async (p, content) => fs.promises.appendFile(toAbs(p), content, "utf8"),
      rename: async (from, to) => fs.promises.rename(toAbs(from), toAbs(to)),
      mkdir: async (p) => fs.promises.mkdir(toAbs(p), { recursive: true }),
      exists: async (p) =>
        fs.promises.access(toAbs(p)).then(
          () => true,
          () => false
        ),
      readdir: async (p) => {
        try {
          const entries = await fs.promises.readdir(toAbs(p), { withFileTypes: true });
          return entries.map((e) => ({ name: e.name, type: e.isDirectory() ? "directory" : "file" }));
        } catch {
          return [];
        }
      },
      stat: async (p) => {
        const st = await fs.promises.stat(toAbs(p));
        return { isDirectory: st.isDirectory(), isFile: st.isFile(), size: st.size, mtime: st.mtime };
      },
      remove: async (p) => fs.promises.rm(toAbs(p), TEMP_RM_OPTIONS),
    },
    runCommand: async () => ({ stdout: "", stderr: "", code: 0 }),
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    fetch: async () => new Response(),
  });

  const queueManager = new AgentManager();
  const queuedAgent = await queueManager.createManagedAgent({
    name: "queue-projection",
    model: "test-model",
    maxConcurrentTasks: 1,
  });
  const coordinator = getTaskPreforkCoordinator(queuedAgent);
  const releases = [];
  const blockingRun = () =>
    new Promise((resolve) => {
      releases.push(resolve);
    });

  coordinator.start("task-a", () => {}, blockingRun);
  coordinator.start("task-b", () => {}, blockingRun);
  assert.deepEqual(
    queuedAgent.readSubagents().queued.map((entry) => entry.toolCallId),
    ["task-b"],
    "the snapshot's queue lists the task waiting for a slot"
  );

  // The snapshot half: a local host builds `AgentSessionSnapshot` separately from the channel, so a
  // queue that only reached the channel would be invisible to `getSnapshot()` consumers.
  assert.deepEqual(
    readLocalAgentSessionSnapshot(queuedAgent, queueManager).subagentQueue.map((entry) => entry.toolCallId),
    ["task-b"],
    "the local snapshot carries the queue too"
  );

  const frames = [];
  queuedAgent.getEventBus().on("session:subagents", (event) => frames.push(event.payload), { replay: false });
  queuedAgent.refreshSubagents();
  assert.equal(frames.length, 1, "the subagents snapshot is republished on demand");
  assert.deepEqual(
    frames[0].queued.map((entry) => entry.toolCallId),
    ["task-b"],
    "…carrying the queue, which is what a host renders"
  );

  // The publisher half: a `subagent:*` transition republishes the retained snapshot at the ONE
  // dispatch point (`ManagedAgent.dispatchEvent`), so the middleware's bound telemetry fn refreshes
  // the row without a per-site call. The funnel matters: `createEmitTelemetryFn` is what the
  // middleware actually holds, and it is the path that used to bypass the hook.
  coordinator.start("task-c", () => {}, blockingRun);
  frames.length = 0;
  createEmitTelemetryFn(queuedAgent)("subagent:queue", { queued: coordinator.queueSnapshot() });
  assert.equal(frames.length, 1, "a subagent:* event republishes the snapshot without a per-site call");
  assert.ok(
    frames[0].queued.some((entry) => entry.toolCallId === "task-c"),
    "the republished snapshot carries the new queue"
  );

  for (const release of releases) release({ aborted: false, summary: "done" });
  await queueManager.dispose?.();
  fs.rmSync(rootPath, TEMP_RM_OPTIONS);
  console.log("queue reaches the subagents channel — ok");
}

// The retained `subagents` list must reach its channel too — it is the only channel that can add or
// drop a task row off-process, and the per-id `subagent:*` lifecycle events carry no list.
managed.getEventBus().emit("session:subagents", { subagents: [], queued: [{ toolCallId: "task-queued" }] });
assert.ok(channels.includes("subagents"), "session:subagents must reach its channel");
unsub();

// `agent:client-tool-result` carries the host's ANSWER to a client tool. The lifecycle channel
// strips arbitrary `output` values (they can be multi-MB tool payloads), but dropping it for THIS
// event left a remote consumer with a call id and no answer.
{
  const bus = createAgentEventBus("client-tool-result");
  const fake = createFake("client-tool-result", undefined, { bus });
  const sessionWithToolResult = createLocalAgentSession({ managed: fake, manager: null });
  const lifecycleFrames = [];
  const unsubscribe = sessionWithToolResult.subscribe((event) => lifecycleFrames.push(event), {
    channels: ["lifecycle"],
  });
  bus.emit("agent:client-tool-result", {
    tool_call_id: "call-ask",
    tool_name: "ask_user",
    output: { answer: "yes" },
  });
  unsubscribe();

  const frame = lifecycleFrames.find((event) => event.payload?.type === "agent:client-tool-result");
  assert.ok(frame, "the client-tool result reaches the lifecycle channel");
  assert.deepEqual(frame.payload.payload.output, { answer: "yes" }, "and keeps the answer itself");
}

// Retained session projection is scope-local: a child without its own todo/queue
// provider must not inherit the parent's retained values through the bus scope chain.
{
  const parentBus = createAgentEventBus("scope-parent");
  parentBus.retain("session:todos", () => ({
    items: [
      { id: "parent-todo", content: "parent", status: "pending", priority: "medium", createdAt: 1, updatedAt: 1 },
    ],
    title: "parent",
  }));
  parentBus.retain("session:queues", () => ({
    steer: [{ text: "parent steer" }],
    followUp: [],
  }));
  const childBus = parentBus.scope("scope-child");
  const scopedChild = createFake("scope-child", "scope-parent", { bus: childBus, todoProvider: false });
  const scopedSession = createLocalAgentSession({ managed: scopedChild, manager: null });
  const replayed = [];
  const unsubScoped = scopedSession.subscribe((event) => replayed.push(event), {
    channels: ["todos", "queues"],
  });
  unsubScoped();
  assert.equal(
    replayed.some((event) => event.channel === "todos"),
    false,
    "child session does not inherit parent todos"
  );
  assert.equal(
    replayed.some((event) => event.channel === "queues"),
    false,
    "child session does not inherit parent queues"
  );
}

const child = createFake("agent_child", "agent_root");
const childSession = createLocalAgentSession({ managed: child, manager: null });
const sendDenied = await childSession.dispatch({ type: "send", content: "nope" });
assert.equal(sendDenied.ok, false);
assert.equal(sendDenied.code, "unsupported");
const childStop = await childSession.dispatch({ type: "stop" });
assert.equal(childStop.ok, true);
const childClear = await childSession.dispatch({ type: "clear" });
assert.equal(childClear.ok, false, "the session clear command no longer exists");
assert.equal(childClear.code, "unsupported");
const childCompactDenied = await childSession.dispatch({ type: "compact" });
assert.equal(childCompactDenied.ok, false);
assert.equal(childCompactDenied.code, "unsupported");

const manager = {
  getAgent: (id) => (id === child.id ? child : undefined),
  getSubagents: () => [child],
  on: () => () => {},
};
const opened = sessionForSubagent(manager, child.id);
assert.ok(opened);
assert.equal(opened.id, child.id);

const rootWithChildren = createLocalAgentSession({ managed, manager });
const withSubs = rootWithChildren.getSnapshot();
assert.equal(withSubs.subagents.length, 1);
assert.equal(withSubs.subagents[0].id, "agent_child");
assert.ok(withSubs.subagents[0].usage);

// ----------------------------------------------------------------------------
// Subagent preview channel → child session `messages` projection (regression).
// `ManagedAgent.setUIChannel` must wire the channel's scoped bus. Without it a
// subagent preview channel (created via `ensureUIChannel`, NOT through the chat
// controller) never emits `session:messages`, so the child session's `messages`
// channel stays frozen while the main session updates fine.
// ----------------------------------------------------------------------------
{
  const rootPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), "local-session-messages-"));
  const toAbs = (p) => (path.isAbsolute(p) ? p : path.join(rootPath, p));
  registerCoreEnv({
    rootPath,
    getPlatform: async () => "linux",
    getArch: async () => "arm64",
    getEnv: async () => ({}),
    homedir: async () => rootPath,
    fs: {
      readFile: async (p, encoding) => fs.promises.readFile(toAbs(p), encoding),
      writeFile: async (p, content) => fs.promises.writeFile(toAbs(p), content),
      appendFile: async (p, content) => fs.promises.appendFile(toAbs(p), content, "utf8"),
      // Atomic log replace (`SessionStore.writeLog` writes a temp file and renames it).
      // Without `rename` the store falls back to an in-place `writeFile`, which truncates
      // the log first — a concurrent `load()` can then read an empty file and return `null`.
      rename: async (from, to) => fs.promises.rename(toAbs(from), toAbs(to)),
      mkdir: async (p) => fs.promises.mkdir(toAbs(p), { recursive: true }),
      exists: async (p) =>
        fs.promises.access(toAbs(p)).then(
          () => true,
          () => false
        ),
      readdir: async (p) => {
        try {
          const entries = await fs.promises.readdir(toAbs(p), { withFileTypes: true });
          return entries.map((e) => ({ name: e.name, type: e.isDirectory() ? "directory" : "file" }));
        } catch {
          return [];
        }
      },
      stat: async (p) => {
        const st = await fs.promises.stat(toAbs(p));
        return { isDirectory: st.isDirectory(), isFile: st.isFile(), size: st.size, mtime: st.mtime };
      },
      remove: async (p) => fs.promises.rm(toAbs(p), TEMP_RM_OPTIONS),
    },
    runCommand: async () => ({ stdout: "", stderr: "", code: 0 }),
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    fetch: async () => new Response(),
  });

  const e2eManager = new AgentManager();
  const parent = await e2eManager.createManagedAgent({ name: "root-messages", model: "test-model" });
  parent.ensureSessionData();
  const parentSessionId = parent.getSessionData()?.id;
  assert.ok(parentSessionId, "parent has a disk session for child scoping");
  const sub = await e2eManager.spawnSubagent(parent.id, { name: "sub-messages" });
  const subManaged = e2eManager.getAgent(sub.id);
  assert.ok(subManaged, "subagent managed agent exists");

  const userMsg = {
    id: "m_user",
    role: "user",
    parts: [{ type: "text", content: "explore" }],
    createdAt: new Date(),
  };
  const channel = new AgentUIChannel({ initialMessages: [userMsg] });
  subManaged.setUIChannel(channel); // ← the fix under test (ensureUIChannel path)

  const childSession = createLocalAgentSession({ managed: subManaged, manager: e2eManager });
  /** @type {unknown[]} */
  const messageEvents = [];
  const unsubMessages = childSession.subscribe(
    (event) => {
      if (event.channel === "messages") messageEvents.push(event.payload);
    },
    { channels: ["messages"] }
  );

  // `setUIChannel` wired the bus → the retained `session:messages` replay
  // delivers the initial snapshot to a late subscriber (panel open case).
  assert.ok(messageEvents.length >= 1, "initial messages snapshot replayed on subscribe");

  const assistantMsg = {
    id: "m_asst",
    role: "assistant",
    parts: [{ type: "text", content: "found it" }],
    createdAt: new Date(),
  };
  channel.setMessages([userMsg, assistantMsg]); // StreamProcessor onMessagesChange → session:messages
  assert.ok(
    messageEvents.some((payload) => JSON.stringify(payload).includes("found it")),
    "subagent channel messages reach the child session messages channel"
  );
  unsubMessages();

  // Completed `autoDestroy:false` children remain registered, but a session switch must
  // hide rows that belong to the session being left.
  const beforeSwitch = createLocalAgentSession({ managed: parent, manager: e2eManager }).getSnapshot();
  assert.equal(beforeSwitch.subagents.length, 1, "the current session shows its child row");
  parent.setSessionData({
    ...parent.getSessionData(),
    id: "ses_other_child_scope",
    uiMessages: [],
  });
  parent.refreshSubagents();
  const afterSwitch = createLocalAgentSession({ managed: parent, manager: e2eManager }).getSnapshot();
  assert.equal(afterSwitch.subagents.length, 0, "the old session's child rows do not leak into the next one");

  e2eManager.destroyAgent(sub.id);
  e2eManager.destroyAgent(parent.id);
  await fs.promises.rm(rootPath, TEMP_RM_OPTIONS);
}

// ----------------------------------------------------------------------------
// End-to-end: a real AgentManager bootstrap registers the built-in skills.
//
// The builtin-skills validator covers the registry and the extension in isolation;
// this is the seam it cannot reach — whether `buildManagedAgent` actually calls
// `registerAll(BUILTIN_SKILLS)`, and whether a same-named workspace skill still
// wins over it. A build that ships the content but never wires it would pass every
// other check and be useless to a user.
// ----------------------------------------------------------------------------
{
  const rootPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), "builtin-skills-bootstrap-"));
  const toAbs = (p) => (path.isAbsolute(p) ? p : path.join(rootPath, p));

  const shadowName = BUILTIN_SKILLS[0].name;
  const workspaceSkillDir = path.join(rootPath, ".agents", "skills", shadowName);

  registerCoreEnv({
    rootPath,
    getPlatform: async () => "linux",
    getArch: async () => "arm64",
    getEnv: async () => ({}),
    // Deliberately NOT rootPath: `getDefaultSkillDirs()` also loads
    // `~/.agents/skills`, so pointing home at the workspace would make the
    // `user` and `project` directories the same path and mask which one won.
    homedir: async () => path.join(rootPath, "home"),
    fs: {
      // Default the encoding: skill loading reads SKILL.md as text, and a Buffer
      // return would make frontmatter parsing throw (and be swallowed to "no skills").
      readFile: async (p, encoding) => fs.promises.readFile(toAbs(p), encoding ?? "utf8"),
      writeFile: async (p, content) => fs.promises.writeFile(toAbs(p), content),
      appendFile: async (p, content) => fs.promises.appendFile(toAbs(p), content, "utf8"),
      // Atomic log replace (`SessionStore.writeLog` writes a temp file and renames it).
      // Without `rename` the store falls back to an in-place `writeFile`, which truncates
      // the log first — a concurrent `load()` can then read an empty file and return `null`.
      rename: async (from, to) => fs.promises.rename(toAbs(from), toAbs(to)),
      mkdir: async (p) => fs.promises.mkdir(toAbs(p), { recursive: true }),
      exists: async (p) =>
        fs.promises.access(toAbs(p)).then(
          () => true,
          () => false
        ),
      readdir: async (p) => {
        try {
          const entries = await fs.promises.readdir(toAbs(p), { withFileTypes: true });
          return entries.map((e) => ({ name: e.name, type: e.isDirectory() ? "directory" : "file" }));
        } catch {
          return [];
        }
      },
      stat: async (p) => {
        const st = await fs.promises.stat(toAbs(p));
        return { isDirectory: st.isDirectory(), isFile: st.isFile(), size: st.size, mtime: st.mtime };
      },
      remove: async (p) => fs.promises.rm(toAbs(p), TEMP_RM_OPTIONS),
    },
    runCommand: async () => ({ stdout: "", stderr: "", code: 0 }),
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    fetch: async () => new Response(),
  });

  const expectedNames = BUILTIN_SKILLS.map((s) => s.name).sort();

  // --- 1. Clean workspace: built-ins must be registered by the bootstrap ---
  const builtinManager = new AgentManager();
  const withBuiltins = await builtinManager.createManagedAgent({ name: "builtin-on", model: "test-model" });
  const registry = withBuiltins.getSkillRegistry();
  assert.ok(registry, "root agent has a skill registry");

  assert.deepEqual(registry.builtinNames().sort(), expectedNames, "bootstrap registers every built-in skill");
  for (const builtin of BUILTIN_SKILLS) {
    assert.equal(registry.get(builtin.name)?.source, "builtin", `"${builtin.name}" is builtin-sourced`);
    assert.ok(registry.get(builtin.name).body.length > 0, `"${builtin.name}" body survived registration`);
  }

  // --- 2. A workspace skill of the same name must shadow the built-in ---
  await fs.promises.mkdir(workspaceSkillDir, { recursive: true });
  await fs.promises.writeFile(
    path.join(workspaceSkillDir, "SKILL.md"),
    `---\nname: ${shadowName}\ndescription: workspace override\n---\n\nWORKSPACE BODY WINS\n`
  );

  const shadowManager = new AgentManager();
  const withShadow = await shadowManager.createManagedAgent({ name: "builtin-shadowed", model: "test-model" });
  const shadowRegistry = withShadow.getSkillRegistry();
  const shadowed = shadowRegistry.get(shadowName);

  assert.ok(shadowed, `"${shadowName}" resolves`);
  assert.equal(shadowed.source, "project", "the workspace skill is the one that survived");
  assert.ok(shadowed.body.includes("WORKSPACE BODY WINS"), "workspace body wins over the built-in body");
  assert.ok(!shadowed.body.includes("Writing a codent extension"), "built-in body must not leak through");
  assert.ok(!shadowRegistry.builtinNames().includes(shadowName), "shadowed built-in is gone from builtinNames()");

  // --- 3. The switch drops built-ins without breaking the agent ---
  const offManager = new AgentManager();
  const withoutBuiltins = await offManager.createManagedAgent({
    name: "builtin-off",
    model: "test-model",
    skills: { builtinsDisabled: true },
  });
  const offRegistry = withoutBuiltins.getSkillRegistry();
  assert.ok(offRegistry, "skill registry exists with built-ins disabled");
  assert.equal(offRegistry.builtinNames().length, 0, "no builtin-sourced skills when disabled");
  for (const builtin of BUILTIN_SKILLS) {
    assert.notEqual(offRegistry.get(builtin.name)?.source, "builtin", `"${builtin.name}" is not builtin-sourced`);
  }
  assert.ok(offRegistry.has(shadowName), "workspace skills survive the switch");

  builtinManager.destroyAgent(withBuiltins.id);
  shadowManager.destroyAgent(withShadow.id);
  offManager.destroyAgent(withoutBuiltins.id);
  await fs.promises.rm(rootPath, TEMP_RM_OPTIONS);
}

// ----------------------------------------------------------------------------
// An EXPLICIT empty channel list subscribes to nothing; omitting it keeps the defaults.
// (`length > 0` used to turn `[]` into "every channel", the opposite of what a caller meant.)
// ----------------------------------------------------------------------------
{
  const bus = createAgentEventBus("empty-channels");
  const fake = createFake("empty-channels", undefined, { bus });
  const session = createLocalAgentSession({ managed: fake, manager: null });

  const quiet = [];
  const unsubscribeQuiet = session.subscribe((event) => quiet.push(event), { channels: [] });
  bus.emit("agent:stop", { outcome: "finished" });
  assert.equal(quiet.length, 0, "`channels: []` delivers no channel frames");

  const all = [];
  const unsubscribeAll = session.subscribe((event) => all.push(event));
  bus.emit("agent:stop", { outcome: "finished" });
  assert.ok(all.length > 0, "omitting `channels` keeps the default set");
  assert.ok(
    all.some((event) => event.channel === "lifecycle"),
    "…and the lifecycle channel is part of it"
  );

  unsubscribeQuiet();
  unsubscribeAll();
}

console.log("local-agent-session validation passed");
