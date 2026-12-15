/* eslint-disable max-lines -- this file keeps the whole switch transaction on ONE shared fake-host adapter (`runtime()` + `activeLease()`) plus module-level store/media fixtures (`saves` / `existing` / `mediaWriteGate`): queued-persist retargeting, step isolation, queue restore, critical-failure recovery, the leaving-transcript flush, and the command-dispatch refusals. Splitting it would duplicate that fixture and make the cases order-dependent. */
/**
 * Validates that a session switch cannot retarget an already-queued persist, and that starting a
 * new session drains the old one without blanking it.
 *
 * Run: pnpm --filter @codent/core run validate:session-switch-safety
 */

import assert from "node:assert/strict";

import {
  SessionLease,
  SessionLifecycleService,
  SessionPersistence,
  SessionService,
  dispatchLocalAgentSessionCommand,
  isSessionUnloadIncomplete,
} from "../dist/dev.mjs";

import { fakeModeState } from "./helpers/mode-state.mjs";

/** A lease already active on `id`, like a live agent's before a switch. */
function activeLease(id, onRelease = () => {}) {
  const lease = new SessionLease("agent", {
    acquire: () => true,
    release: onRelease,
    releaseReservation: () => {},
  });
  lease.claim(id);
  lease.commit();
  return lease;
}

/**
 * Complete SessionStore double. The catalog has no optional-method degradation: every method the
 * real store exposes must exist on a validator double.
 */
function makeStore(overrides = {}) {
  return {
    create: () => ({
      id: `ses_auto_${Math.random().toString(36).slice(2, 8)}`,
      name: "New Session",
      uiMessages: [],
      model: "m",
      modelStyle: "openai",
    }),
    branchFrom: (source) => ({ ...source, id: `ses_branch_${Math.random().toString(36).slice(2, 8)}` }),
    save: async () => {},
    load: async () => null,
    list: async () => [],
    getLatest: async () => null,
    getLatestEmpty: async () => null,
    reserveSession: async () => {},
    releaseReservation: async () => {},
    exists: async () => false,
    isDeleted: () => false,
    assertUnlocked: async () => {},
    delete: async () => true,
    markDeleting: () => {},
    unmarkDeleting: () => {},
    clearCache: () => {},
    getEnv: () => ({
      rootPath: "/tmp/opencode/switch-safety",
      path: {
        join: (...parts) => parts.join("/"),
        dirname: (value) => value.slice(0, value.lastIndexOf("/")) || "/",
        basename: (value) => value.split("/").pop() ?? value,
      },
    }),
    ...overrides,
  };
}

/**
 * Build the four session ports from a flat fake host.
 *
 * The service now takes `SessionRuntime`; the fakes below still describe the individual callbacks,
 * and this adapter keeps those tests readable without re-declaring the whole port shape.
 */
function runtime(host) {
  return {
    lease:
      host.lease ??
      new SessionLease("agent", {
        acquire: host.acquireSessionOwnership ?? (() => true),
        release: host.releaseSessionOwnership ?? (() => {}),
        releaseReservation: host.releaseSessionReservation ?? (() => {}),
      }),
    run: {
      run: host.run ?? { resetRunState: () => {}, resetTurnLifecycle: () => {} },
      statusController: host.statusController ?? { resetToIdle: () => {} },
      stopActiveRun: host.stopActiveRun ?? (() => {}),
      peekQueuedInput: host.peekQueuedInput ?? (() => ({ steer: [], followUp: [] })),
      clearQueuedInput: host.clearQueuedInput ?? (() => ({ steer: [], followUp: [] })),
      abortManualCompaction: host.abortManualCompaction ?? (() => {}),
      cascadeAbortToChildren: host.cascadeAbortToChildren ?? (() => {}),
      discardPreforkRuns: host.discardPreforkRuns ?? (() => {}),
      resetRunOutcome: host.resetRunOutcome,
      clearErrorAndRetry: host.clearErrorAndRetry ?? (() => {}),
      clearPendingApprovals: host.clearPendingApprovals ?? (() => {}),
      syncInteractionStateFromUIMessages: host.syncInteractionStateFromUIMessages,
    },
    transcript: {
      sessionPersistence: host.sessionPersistence,
      lockSession: host.lockSession,
      getSessionData: host.getSessionData,
      setSessionData: host.setSessionData ?? (() => {}),
      getSessionStore: host.getSessionStore ?? (() => null),
      awaitPersistIdle: host.awaitSessionPersistIdle ?? (async () => {}),
      getTranscriptMessages: host.getTranscriptMessages,
      advanceSessionGeneration: host.advanceSessionGeneration,
      getChatController: host.getChatController ?? (() => undefined),
      emitSessionNew: host.emitSessionNew ?? (() => {}),
      emitSessionSwitch: host.emitSessionSwitch ?? (() => {}),
      refreshState: host.refreshState ?? (() => {}),
      refreshSubagents: host.refreshSubagents,
      beginStateBatch: host.beginStateBatch,
      endStateBatch: host.endStateBatch,
      beginSessionRestore: host.beginSessionRestore,
      endSessionRestore: host.endSessionRestore,
      resetSessionSyncTracker: host.resetSessionSyncTracker ?? (() => {}),
      resetIterationProgress: host.resetIterationProgress ?? (() => {}),
    },
    mode: {
      mode: host.mode ?? { reset: () => {} },
      approvals: host.approvals ?? { clear: () => {} },
      resetTurnContext: host.resetTurnContext ?? (() => {}),
      resetMediaHydrationMisses: host.resetMediaHydrationMisses ?? (() => {}),
    },
    sidecars: {
      getCompaction: host.getCompaction ?? (() => ({ resetReactiveCompactRetries: () => {} })),
      memory: host.memory ?? { resetState: () => {} },
      usage: host.usage ?? { reset: () => {} },
      streamHub: host.streamHub ?? { endAllCommands: () => {}, clearAll: () => {} },
      getTodoManager: host.getTodoManager ?? (() => ({ reset: () => {} })),
      getToolCompactCache: host.getToolCompactCache,
      clearExtensionUi: host.clearExtensionUi,
      clearExtensionSessionNotices: host.clearExtensionSessionNotices,
      destroyChildAgents: host.destroyChildAgents ?? (() => {}),
      clearTaskRuns: host.clearTaskRuns ?? (() => {}),
      resetBackgroundWork: host.resetBackgroundWork ?? (() => {}),
      resumeBackgroundWork: host.resumeBackgroundWork,
      warn: host.warn,
    },
  };
}

const saves = [];
const existing = new Set();
let releaseMediaWrite;
const mediaWriteGate = new Promise((resolve) => {
  releaseMediaWrite = resolve;
});
let markMediaWriteStarted;
const mediaWriteStarted = new Promise((resolve) => {
  markMediaWriteStarted = resolve;
});
let mediaWriteCount = 0;
const store = makeStore({
  create: () => ({
    id: `ses_${existing.size + 1}`,
    name: "New Session",
    uiMessages: [],
    model: "m",
    modelStyle: "openai",
  }),
  save: async (data) => {
    saves.push({ id: data.id, messages: (data.uiMessages ?? []).map((message) => message.id) });
    existing.add(data.id);
    return true;
  },
  exists: async (id) => existing.has(id),
  getEnv: () => ({
    rootPath: "/tmp/opencode/switch-safety",
    path: { join: (...parts) => parts.join("/") },
    base64Decode: (value) => Buffer.from(value, "base64"),
    fs: {
      exists: async () => false,
      mkdir: async () => {},
      writeFile: async () => {
        mediaWriteCount += 1;
        if (mediaWriteCount === 1) {
          markMediaWriteStarted();
          await mediaWriteGate;
        }
      },
    },
  }),
});

const service = new SessionService();
service.setStore(store, { modelStyle: "openai", model: "m" });
const first = service.ensureSessionData();
first.name = "first";
first.uiMessages = [{ id: "a1", role: "user", parts: [] }];
existing.add(first.id);

const usage = {
  getTotal: () => ({}),
  getTotalCostUsd: () => 0,
  getContextFillTokens: () => 0,
  // `persistSession` records the exact billed prompt; `adoptRestoredSession` resets and restores it.
  getBilledInputTokens: () => 0,
  restoreTotals: () => {},
  reset: () => {},
};
const host = {
  session: service,
  usage,
  getTodoManager: () => null,
  planMode: { getPhase: () => "off", getState: () => null },
  getModeState: () => fakeModeState(),
  mode: { getPersistedAutoMode: () => false },
  isAutoModeEnabled: () => false,
  setAutoModeEnabled: () => {},
  getReasoningEffort: () => undefined,
  emitEvent: () => {},
  clearQueuedMessages: () => {},
  syncInteractionStateFromUIMessages: () => {},
};
const persistence = new SessionPersistence(host);

// Queue a persist for A, then adopt B before the queue runs.
persistence.maybeSave([{ id: "a1", role: "user", parts: [] }], "pump-complete");
const second = {
  id: "ses_B",
  name: "B",
  uiMessages: [{ id: "b1", role: "user", parts: [] }],
  model: "m",
  modelStyle: "openai",
};
service.setSessionData(second);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(
  saves.some((entry) => entry.id === "ses_B" && entry.messages.includes("a1")),
  false,
  "a queued A write must not be retargeted onto B"
);

// Gate the media write so the switch lands *inside* dehydrate, not before it starts.
// This is the regression that a short sleep cannot reliably catch.
service.setSessionData(first);
const mediaMessage = {
  id: "a-media",
  role: "user",
  parts: [{ type: "image", source: { type: "data", value: "data:image/png;base64,aGVsbG8=" } }],
};
persistence.maybeSave([mediaMessage], "pump-complete");
await mediaWriteStarted;
service.setSessionData(second);
releaseMediaWrite();
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(
  second.uiMessages.some((message) => message.id === "a-media"),
  false,
  "a dehydrate that finishes after the switch must not mutate B"
);
assert.equal(
  saves.some((entry) => entry.id === "ses_B" && entry.messages.includes("a-media")),
  false,
  "a dehydrate that finishes after the switch must not save A's media into B"
);

// `resume()` must drain the persist that `stop()` itself queues. `stopActiveRun` deliberately
// queues a slow write during resume; restore must not begin until that write settles.
{
  const leaving = {
    id: "ses_resume_leave",
    uiMessages: [{ id: "leave-message", role: "user", parts: [] }],
  };
  const target = { id: "ses_resume_target", uiMessages: [], model: "m", modelStyle: "openai" };
  const pendingPersists = [];
  let saveSettled = false;
  let restoreEntered = false;
  let persistDrainCalls = 0;
  const resetCalls = [];
  const sessionSwitches = [];
  const markReset = (name) => () => resetCalls.push(name);

  const lifecycleHost = {
    getSessionData: () => leaving,
    lease: activeLease("ses_resume_leave"),
    awaitSessionPersistIdle: async () => {
      persistDrainCalls += 1;
      await Promise.all(pendingPersists);
    },
    stopActiveRun: () => {
      pendingPersists.push(
        new Promise((resolve) => {
          setTimeout(() => {
            saveSettled = true;
            resolve();
          }, 5);
        })
      );
    },
    abortManualCompaction: () => {},
    clearQueuedInput: () => {},
    cascadeAbortToChildren: () => {},
    discardPreforkRuns: () => {},
    streamHub: { endAllCommands: () => {}, clearAll: markReset("streamHub") },
    mode: { reset: markReset("mode") },
    approvals: { clear: markReset("approvals") },
    run: {
      resetRunState: markReset("runState"),
      resetTurnLifecycle: markReset("turnLifecycle"),
    },
    getCompaction: () => ({ resetReactiveCompactRetries: markReset("reactiveCompact") }),
    statusController: { resetToIdle: markReset("status") },
    clearErrorAndRetry: markReset("errorRetry"),
    clearPendingApprovals: markReset("pendingApprovals"),
    memory: { resetState: markReset("memory") },
    usage: { reset: markReset("usage") },
    resetMediaHydrationMisses: markReset("mediaMisses"),
    getTodoManager: () => ({ reset: markReset("todos") }),
    resetTurnContext: markReset("turnContext"),
    resetSessionSyncTracker: markReset("syncTracker"),
    resetIterationProgress: markReset("iteration"),
    destroyChildAgents: markReset("childAgents"),
    clearTaskRuns: markReset("taskRuns"),
    resetBackgroundWork: markReset("backgroundWork"),
    emitSessionSwitch: (from, to, messageCount, reason) => sessionSwitches.push({ from, to, messageCount, reason }),
    refreshState: () => {},
    sessionPersistence: {
      isAvailable: () => true,
      restore: async (sessionId) => {
        restoreEntered = true;
        assert.equal(saveSettled, true, "restore must wait for the persist queued by stop()");
        return { ...target, id: sessionId };
      },
      resetTracker: () => {},
      // A failed load must drop the bootstrap stand-in that refuses writes; the double has none.
      clearRestorePlaceholder: () => {},
    },
  };
  const lifecycle = new SessionLifecycleService(runtime(lifecycleHost));

  const restored = await lifecycle.resume(target.id);
  assert.equal(restored.id, target.id);
  assert.equal(restoreEntered, true);
  assert.equal(persistDrainCalls, 2, "resume drains before and after stop()");
  assert.ok(
    sessionSwitches.some((entry) => entry.from === leaving.id && entry.to === target.id),
    "the switch is recorded as one event between the two session ids"
  );
  // Restore owns mode/approvals/usage/todos/media misses/tracker; resume only
  // clears the volatile state that the on-disk session cannot rehydrate.
  for (const name of [
    "runState",
    "turnLifecycle",
    "reactiveCompact",
    "status",
    "errorRetry",
    "memory",
    "streamHub",
    "turnContext",
    "iteration",
    "childAgents",
    "taskRuns",
    "backgroundWork",
  ]) {
    assert.equal(resetCalls.includes(name), true, `resume must clear volatile state: ${name}`);
  }

  // A failed restore must not clear the current session's transient state.
  resetCalls.length = 0;
  lifecycleHost.sessionPersistence.restore = async () => {
    throw new Error("target session unreadable");
  };
  await assert.rejects(() => lifecycle.resume("ses_missing_target"), /target session unreadable/);
  assert.deepEqual(resetCalls, [], "a failed restore leaves the current transient state untouched");
}

// Same-id `/resume` whose leaving flush failed: keep the live transcript (never read the stale
// disk copy), but still advance the generation and clear the persist gate via adoption.
{
  const live = {
    id: "ses_keep_live",
    uiMessages: [{ id: "live-message", role: "assistant", parts: [] }],
    model: "m",
    modelStyle: "openai",
  };
  let restoreEntered = false;
  let maybeSaveCalls = 0;
  let generationBumps = 0;
  let adopted;
  let synced;
  const lifecycleHost = {
    getSessionData: () => live,
    lease: activeLease("ses_keep_live"),
    getTranscriptMessages: () => live.uiMessages,
    advanceSessionGeneration: () => {
      generationBumps += 1;
    },
    setSessionData: (data) => {
      adopted = data;
    },
    syncInteractionStateFromUIMessages: (messages) => {
      synced = messages;
    },
    streamHub: { endAllCommands: () => {}, clearAll: () => {} },
    mode: { reset: () => {} },
    approvals: { clear: () => {} },
    run: { resetRunState: () => {}, resetTurnLifecycle: () => {} },
    getCompaction: () => ({ resetReactiveCompactRetries: () => {} }),
    statusController: { resetToIdle: () => {} },
    clearErrorAndRetry: () => {},
    clearPendingApprovals: () => {},
    memory: { resetState: () => {} },
    usage: { reset: () => {} },
    resetMediaHydrationMisses: () => {},
    getTodoManager: () => ({ reset: () => {} }),
    resetTurnContext: () => {},
    resetSessionSyncTracker: () => {},
    resetIterationProgress: () => {},
    destroyChildAgents: () => {},
    clearTaskRuns: () => {},
    resetBackgroundWork: () => {},
    emitSessionSwitch: () => {},
    refreshState: () => {},
    sessionPersistence: {
      isAvailable: () => true,
      maybeSave: async () => {
        maybeSaveCalls += 1;
        return false;
      },
      restore: async () => {
        restoreEntered = true;
        return live;
      },
      clearRestorePlaceholder: () => {},
      resetTracker: () => {},
    },
  };
  const lifecycle = new SessionLifecycleService(runtime(lifecycleHost));
  const result = await lifecycle.resume(live.id);
  assert.equal(result.id, live.id);
  assert.equal(restoreEntered, false, "a failed flush keeps the live transcript, no disk read");
  assert.equal(maybeSaveCalls, 2, "the flush retries once, then reports the failed write");
  assert.equal(generationBumps, 1, "keep-live still advances the generation exactly once");
  assert.equal(adopted, live, "adoption clears the persist gate");
  assert.deepEqual(synced, live.uiMessages, "interaction state is replayed from the live channel");
}

// `newSession` drains the old session and adopts the new id without clearing the old one.
{
  let released;
  let adopted;
  let transcriptCleared = false;
  let taskRunsCleared = false;
  let childAgentsDestroyed = false;
  let persistDrains = 0;
  /** Reported input the switch had to drop (counts only). */
  const droppedReports = [];
  const newTarget = { id: "ses_new", name: "New Session", uiMessages: [], model: "m", modelStyle: "openai" };
  const newSessionLifecycle = new SessionLifecycleService(
    runtime({
      getSessionStore: () => makeStore({ create: () => newTarget }),
      getSessionData: () => ({
        id: "ses_old",
        uiMessages: [{ id: "old", role: "user", parts: [] }],
        model: "m",
        modelStyle: "openai",
      }),
      lease: activeLease("ses_old", (id) => {
        released = id;
      }),
      // No clearPersistedSession in this host: newSession must not look for one.
      awaitSessionPersistIdle: async () => {
        persistDrains += 1;
      },
      stopActiveRun: () => {},
      abortManualCompaction: () => {},
      // The user typed two messages while the run was busy; `/new` ends that run.
      peekQueuedInput: () => ({ steer: [{ text: "queued one" }], followUp: [{ text: "queued two" }] }),
      clearQueuedInput: () => {},
      warn: (message, data, options) => droppedReports.push({ message, data, sessionId: options?.sessionId }),
      cascadeAbortToChildren: () => {},
      discardPreforkRuns: () => {},
      streamHub: { endAllCommands: () => {}, clearAll: () => {} },
      mode: { reset: () => {} },
      approvals: { clear: () => {} },
      run: { resetRunState: () => {}, resetTurnLifecycle: () => {} },
      getCompaction: () => ({ resetReactiveCompactRetries: () => {} }),
      statusController: { resetToIdle: () => {} },
      clearErrorAndRetry: () => {},
      clearPendingApprovals: () => {},
      memory: { resetState: () => {} },
      usage: { reset: () => {} },
      resetMediaHydrationMisses: () => {},
      getTodoManager: () => ({ reset: () => {} }),
      resetTurnContext: () => {},
      resetSessionSyncTracker: () => {},
      resetIterationProgress: () => {},
      destroyChildAgents: () => {
        childAgentsDestroyed = true;
      },
      clearTaskRuns: () => {
        taskRunsCleared = true;
      },
      resetBackgroundWork: () => {},
      emitSessionNew: () => {},
      refreshState: () => {},
      refreshSubagents: () => {},
      getChatController: () => ({
        clearTranscript: () => {
          transcriptCleared = true;
        },
        // Only the failure path calls this (a switch that never commits puts the queue back).
        restoreQueuedMessages: () => {},
      }),
      setSessionData: (data) => {
        adopted = data;
      },
    })
  );
  const started = await newSessionLifecycle.newSession("session-new");
  assert.equal(started.id, "ses_new");
  assert.equal(adopted, newTarget, "the new session is adopted");
  assert.equal(persistDrains, 1, "newSession drains queued persists before rotating");
  assert.equal(transcriptCleared, true, "the live transcript is reset for the new session");
  assert.equal(
    childAgentsDestroyed,
    true,
    "a new session destroys the previous conversation's subagents (not just aborts them)"
  );
  assert.equal(taskRunsCleared, true, "the previous conversation's task records are dropped");
  // The queue was cleared by the unload half and the switch COMMITTED, so it is gone for good. The
  // host had already been told `ok` for those sends, so the loss has to be reported — silently
  // vanishing input is indistinguishable from "the agent ignored me".
  assert.deepEqual(
    droppedReports,
    [
      {
        message: "Queued messages were dropped by the session switch",
        data: { steer: 1, followUp: 1 },
        sessionId: "ses_old",
      },
    ],
    "a committed switch reports the queued input it dropped (counts, never content), attributed to the leaving session"
  );
  assert.equal(released, "ses_old", "the previous session's ownership is released after adoption");
}

// A transition is "admitted" synchronously (before `runTransition` starts on a microtask), and the
// window must stay open until EVERY admitted switch settles — a second switch queued behind the
// first is still part of the same unload → load window. Before this, `isTransitioning` flipped only
// when the operation began, so an interaction in that gap saw "not switching" and was applied to
// the session being left.
{
  const gates = [];
  const drainGates = [0, 1].map(
    () =>
      new Promise((resolve) => {
        gates.push(resolve);
      })
  );
  let drains = 0;
  let adopted = null;
  let transcriptCleared = false;
  const lifecycle = new SessionLifecycleService(
    runtime({
      getSessionData: () => ({ id: "ses_flag_old", uiMessages: [] }),
      setSessionData: (data) => {
        adopted = data;
      },
      getSessionStore: () =>
        makeStore({
          create: () => ({ id: `ses_flag_new_${drains}`, uiMessages: [], model: "m", modelStyle: "openai" }),
        }),
      lease: activeLease("ses_flag_old"),
      awaitSessionPersistIdle: () => drainGates[Math.min(drains++, drainGates.length - 1)],
      stopActiveRun: () => {},
      abortManualCompaction: () => {},
      clearQueuedInput: () => {},
      cascadeAbortToChildren: () => {},
      discardPreforkRuns: () => {},
      streamHub: { endAllCommands: () => {}, clearAll: () => {} },
      mode: { reset: () => {} },
      approvals: { clear: () => {} },
      run: { resetRunState: () => {}, resetTurnLifecycle: () => {} },
      getCompaction: () => ({ resetReactiveCompactRetries: () => {} }),
      statusController: { resetToIdle: () => {} },
      clearErrorAndRetry: () => {},
      clearPendingApprovals: () => {},
      memory: { resetState: () => {} },
      usage: { reset: () => {} },
      resetMediaHydrationMisses: () => {},
      getTodoManager: () => ({ reset: () => {} }),
      resetTurnContext: () => {},
      resetSessionSyncTracker: () => {},
      resetIterationProgress: () => {},
      destroyChildAgents: () => {},
      clearTaskRuns: () => {},
      resetBackgroundWork: () => {},
      emitSessionNew: () => {},
      refreshState: () => {},
      refreshSubagents: () => {},
      getChatController: () => ({
        clearTranscript: () => {
          transcriptCleared = true;
        },
        // Only the failure path calls this (a switch that never commits puts the queue back).
        restoreQueuedMessages: () => {},
      }),
    })
  );

  const first = lifecycle.newSession("session-new");
  assert.equal(lifecycle.isTransitioning(), true, "a switch is visible synchronously, before its microtask runs");

  // A SECOND switch admitted while the first is still running keeps the window open too.
  const second = lifecycle.newSession("session-new");
  await Promise.resolve();
  assert.equal(lifecycle.isTransitioning(), true, "a queued second switch keeps the window open");

  gates[0]();
  await first;
  assert.equal(lifecycle.isTransitioning(), true, "still switching while the second is queued");

  gates[1]();
  await second;
  assert.equal(adopted?.id, "ses_flag_new_1", "both transitions committed");
  assert.equal(transcriptCleared, true);
  assert.equal(lifecycle.isTransitioning(), false, "the flag clears once every admitted transition settles");
}

// An interaction offered inside the switch window is REFUSED, not silently accepted: the chat
// controller drops it (the text belongs to neither transcript), and a host that only receives
// `{ok:true}` clears the user's input on a message nothing accepted. Every entry point must say so.
{
  const refused = {
    sendMessage: async () => "dropped",
    steer: () => false,
    followUp: () => false,
    forceSubmit: () => false,
    respondToToolApproval: async () => "switching",
    addToolResult: async () => "switching",
  };
  const managed = {
    parentId: undefined,
    getChatController: () => refused,
    setClientToolWaiting: () => "switching",
  };
  const cases = [
    { type: "send", content: "hello" },
    { type: "steer", content: "hello" },
    { type: "followUp", content: "hello" },
    { type: "forceSubmit", content: "hello" },
    { type: "respondApproval", approvalId: "a1", approved: true },
    { type: "addToolResult", toolCallId: "t1", output: {} },
  ];
  for (const command of cases) {
    const result = await dispatchLocalAgentSessionCommand(managed, command);
    assert.equal(result.ok, false, `"${command.type}" must refuse while switching`);
    assert.match(String(result.error), /switching/i, `"${command.type}" must explain the refusal`);
  }

  // A queued send is still a success: it was accepted, just not delivered yet.
  const queued = { ...managed, getChatController: () => ({ ...refused, sendMessage: async () => "queued" }) };
  const queuedResult = await dispatchLocalAgentSessionCommand(queued, { type: "send", content: "hello" });
  assert.deepEqual(queuedResult, { ok: true }, "a queued message is accepted");
}

// Protocol outcomes beyond "switching": an already-answered approval and a rejected client-tool
// result must not be reported as a switch (the host would tell the user to retry forever), and a
// wait asserted during compaction must say so.
{
  const chat = {
    respondToToolApproval: async () => "not-pending",
    addToolResult: async () => "rejected",
  };
  const managed = {
    parentId: undefined,
    getChatController: () => chat,
    setClientToolWaiting: () => "compacting",
  };
  const approval = await dispatchLocalAgentSessionCommand(managed, {
    type: "respondApproval",
    approvalId: "a1",
    approved: true,
  });
  assert.equal(approval.ok, false);
  assert.match(String(approval.error), /no longer pending/i);

  const result = await dispatchLocalAgentSessionCommand(managed, {
    type: "addToolResult",
    toolCallId: "t1",
    output: {},
  });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /rejected/i);

  const waiting = await dispatchLocalAgentSessionCommand(managed, {
    type: "setClientToolWaiting",
    active: true,
  });
  assert.equal(waiting.ok, false);
  assert.match(String(waiting.error), /compaction/i);
}

// ---------------------------------------------------------------------------
// A bootstrap restore loads the SAME session the agent already holds
// (`createManagedAgent` activates extensions, then `restoreSession(initialSessionId)`).
// The resume reset must NOT clear extension UI slots there — the Session subscriber that could
// replay them does not exist yet, so "restart lost my extension panel" was the result.
// ---------------------------------------------------------------------------
{
  const session = { id: "ses_same", uiMessages: [], model: "m", modelStyle: "openai" };
  let clearedUi = 0;
  let clearedNotices = 0;
  let childrenDestroyed = 0;
  let taskRunsCleared = 0;
  const backgroundResets = [];
  const host = {
    getSessionData: () => session,
    lease: activeLease(session.id),
    sessionPersistence: {
      isAvailable: () => true,
      restore: async (sessionId) => ({ ...session, id: sessionId }),
      resetTracker: () => {},
      clearRestorePlaceholder: () => {},
    },
    destroyChildAgents: () => {
      childrenDestroyed += 1;
    },
    clearTaskRuns: () => {
      taskRunsCleared += 1;
    },
    // The port takes only a reason now: a same-session reload does not call this at all (asserted
    // as `[]` below), so an invocation here is always a real switch.
    resetBackgroundWork: () => {
      backgroundResets.push(true);
    },
    clearExtensionUi: () => {
      clearedUi += 1;
    },
    clearExtensionSessionNotices: () => {
      clearedNotices += 1;
    },
  };
  const lifecycle = new SessionLifecycleService(runtime(host));
  const restored = await lifecycle.resume(session.id);
  assert.equal(restored.id, session.id);
  assert.equal(clearedUi, 0, "a same-session restore keeps the slots activate() just published");
  assert.equal(clearedNotices, 0, "…and its notices");
  // The conversation is NOT being left, so nothing it owns may be ended: `reset()` would destroy
  // running background commands, abort detached tasks and drop the job-status ledger. A same-id
  // `/resume` is a reload, not an exit.
  assert.deepEqual(
    backgroundResets,
    [],
    "a same-session reload does not reset background work (its jobs/tasks still belong to it)"
  );
  assert.equal(childrenDestroyed, 0, "a same-session reload keeps spawned subagents (and their previews)");
  assert.equal(taskRunsCleared, 0, "a same-session reload keeps the task phase/seat records");

  // A real switch still clears them.
  backgroundResets.length = 0;
  const target = { id: "ses_other", uiMessages: [], model: "m", modelStyle: "openai" };
  const switchingHost = {
    ...host,
    getSessionData: () => ({ ...session }),
    lease: activeLease(session.id),
    sessionPersistence: {
      isAvailable: () => true,
      restore: async (sessionId) => ({ ...target, id: sessionId }),
      resetTracker: () => {},
      clearRestorePlaceholder: () => {},
    },
  };
  const switching = new SessionLifecycleService(runtime(switchingHost));
  await switching.resume(target.id);
  assert.equal(clearedUi, 1, "a switch to a different session clears the old conversation's slots");
  assert.equal(clearedNotices, 1, "…and its notices");
  assert.deepEqual(backgroundResets, [true], "a real switch resets background work with the conversation");
}

// A failed resume restores the input the stop half ACTUALLY cleared — captured at the stop
// boundary, not before the preceding await (a live pump can drain it in that window, and restoring
// an earlier snapshot would deliver the same message twice).
{
  const leaving = {
    id: "ses_queue_leave",
    uiMessages: [{ id: "leave-message", role: "user", parts: [] }],
    model: "m",
    modelStyle: "openai",
  };
  const target = { id: "ses_queue_target", uiMessages: [], model: "m", modelStyle: "openai" };
  const restoredQueues = [];
  let releasedRestoredQueue = 0;
  let peeked = 0;
  let stopped = false;
  let restoreAttempts = 0;
  const host = {
    getSessionData: () => leaving,
    lease: activeLease(leaving.id),
    getSessionStore: () => makeStore({ exists: async () => true }),
    getChatController: () => ({
      restoreQueuedMessages: (snapshot) => restoredQueues.push(snapshot),
      releaseRestoredQueue: () => {
        releasedRestoredQueue += 1;
      },
    }),
    peekQueuedInput: () => {
      peeked += 1;
      assert.equal(stopped, false, "the queue snapshot is taken at the stop boundary");
      return { steer: ["steer-a"], followUp: ["follow-a"] };
    },
    stopActiveRun: () => {
      stopped = true;
    },
    clearQueuedInput: () => ({ steer: [], followUp: [] }),
    sessionPersistence: {
      isAvailable: () => true,
      pauseWrites: () => {},
      resumeWrites: () => {},
      restore: async () => {
        restoreAttempts += 1;
        throw new Error("corrupt target");
      },
      resetTracker: () => {},
      clearRestorePlaceholder: () => {},
    },
    warn: () => {},
  };
  const lifecycle = new SessionLifecycleService(runtime(host));
  await assert.rejects(() => lifecycle.resume(target.id), /corrupt target/);
  assert.equal(peeked, 1, "the queue is read once");
  assert.ok(restoreAttempts >= 1, "the target load was attempted");
  assert.deepEqual(
    restoredQueues,
    [{ steer: ["steer-a"], followUp: ["follow-a"] }],
    "a failed switch hands the cleared input back to the session that never left"
  );
  assert.equal(
    releasedRestoredQueue,
    1,
    "the restored queue is released through the explicit session-recovery entry, not compaction-release"
  );
}

// ---------------------------------------------------------------------------
// A step that throws does not abandon the rest of the unload
// ---------------------------------------------------------------------------
//
// The steps are independent producer cleanups. The old shape let the first throw (a host callback
// inside `stopActiveRun`, a dead child, a disposed stream hub) skip everything after it, so children
// kept streaming into the channel that was about to be replaced and pre-forked tasks stayed
// registered — a HALF-unloaded switch with a recovered departure.
{
  const ran = [];
  const warnings = [];
  const lifecycle = new SessionLifecycleService(
    runtime({
      getSessionData: () => null,
      peekQueuedInput: () => ({ steer: ["steer-a"], followUp: [] }),
      abortManualCompaction: () => ran.push("compaction"),
      stopActiveRun: () => {
        ran.push("run");
        throw new Error("host callback failed");
      },
      clearQueuedInput: () => ran.push("queue"),
      cascadeAbortToChildren: () => ran.push("children"),
      discardPreforkRuns: () => ran.push("prefork"),
      streamHub: { endAllCommands: () => ran.push("previews"), clearAll: () => {} },
      warn: (message, data) => warnings.push({ message, data }),
    })
  );
  // A failed `stopActiveRun` is CRITICAL: the switch must not commit while the pump may still be
  // alive. The remaining steps still ran, so the departure is as unloaded as it could get.
  let unloadError;
  try {
    lifecycle.stop("session-switch");
  } catch (error) {
    unloadError = error;
  }
  assert.match(unloadError?.message ?? "", /could not stop active run/);
  assert.equal(
    isSessionUnloadIncomplete(unloadError),
    true,
    "the failure is tagged so recovery knows a producer may still be writing"
  );
  assert.deepEqual(
    ran,
    ["compaction", "run", "queue", "children", "prefork", "previews"],
    "every producer step ran despite the throw"
  );
  assert.equal(warnings.length, 1, "the failure is reported, not swallowed");
  assert.match(warnings[0].message, /unload/);
  assert.deepEqual(
    warnings[0].data.failures.map((entry) => entry.step),
    ["active run"]
  );
}

// A best-effort step failing does NOT abort the switch: the transaction's own reset repeats that
// cleanup, so blocking on it would turn a recoverable hiccup into a failed switch.
{
  const ran = [];
  const lifecycle = new SessionLifecycleService(
    runtime({
      getSessionData: () => null,
      peekQueuedInput: () => ({ steer: [], followUp: [] }),
      stopActiveRun: () => ran.push("run"),
      clearQueuedInput: () => ran.push("queue"),
      cascadeAbortToChildren: () => {
        ran.push("children");
        throw new Error("child teardown failed");
      },
      discardPreforkRuns: () => ran.push("prefork"),
      warn: () => {},
    })
  );
  assert.doesNotThrow(() => lifecycle.stop("session-switch"));
  assert.deepEqual(ran, ["run", "queue", "children", "prefork"], "the rest still ran");
}

// A CRITICAL unload failure must NOT reload the departure.
//
// The producer that could not be stopped may still be writing the live channel, and the switch did
// not commit, so `SessionLease.generation` never moved and that producer's `isStale` cannot see it.
// Reloading the disk record here swapped the channel under it, which then finalized a half turn
// into the reloaded transcript — the abort was silently upgraded into corruption.
{
  const leaving = {
    id: "ses_unload_incomplete",
    uiMessages: [{ id: "m1", role: "user", parts: [] }],
    model: "m",
    modelStyle: "openai",
  };
  let reloads = 0;
  let reasserted = 0;
  const lifecycle = new SessionLifecycleService(
    runtime({
      getSessionData: () => leaving,
      lease: activeLease(leaving.id),
      getSessionStore: () => makeStore({ exists: async () => true }),
      peekQueuedInput: () => ({ steer: [], followUp: [] }),
      stopActiveRun: () => {
        throw new Error("pump will not stop");
      },
      // The recovery's OTHER half: skipping the reload must not skip re-asserting the parked
      // interaction state (a session that comes back from a failed switch still owes a question).
      syncInteractionStateFromUIMessages: () => {
        reasserted += 1;
      },
      sessionPersistence: {
        isAvailable: () => true,
        pauseWrites: () => {},
        resumeWrites: () => {},
        restore: async () => {
          reloads += 1;
          return leaving;
        },
        resetTracker: () => {},
        clearRestorePlaceholder: () => {},
      },
      warn: () => {},
    })
  );
  await assert.rejects(() => lifecycle.resume("ses_unload_target"), /could not stop active run/);
  assert.equal(reloads, 0, "recovery must not reload a transcript a live producer may still be writing");
  assert.equal(reasserted, 1, "but it still re-asserts the departed session's parked interaction state");
}

// A switch forces the LIVE transcript onto disk before it replaces it.
//
// `awaitPersistIdle` only drains writes that were already ENQUEUED: an idle agent queues nothing,
// and a write that failed earlier is not re-queued. Without this flush, a tail that the channel
// holds but the file does not was lost at the switch — `/resume` came back to the older record and
// the only evidence was one `session:save-error`.
{
  const live = {
    id: "ses_flush_leave",
    uiMessages: [{ id: "live-message", role: "user", parts: [] }],
    model: "m",
    modelStyle: "openai",
  };
  const flushed = [];
  const warnings = [];
  const next = { id: "ses_flush_target", uiMessages: [], model: "m", modelStyle: "openai" };
  const lifecycle = new SessionLifecycleService(
    runtime({
      getSessionData: () => live,
      lease: activeLease(live.id),
      getTranscriptMessages: () => live.uiMessages,
      getSessionStore: () => makeStore({ create: () => next, exists: async () => true }),
      setSessionData: () => {},
      peekQueuedInput: () => ({ steer: [], followUp: [] }),
      sessionPersistence: {
        isAvailable: () => true,
        pauseWrites: () => {},
        resumeWrites: () => {},
        maybeSave: async (messages, reason) => {
          flushed.push({ ids: messages.map((message) => message.id), reason });
          return true;
        },
        resetTracker: () => {},
        clearRestorePlaceholder: () => {},
      },
      warn: (message) => warnings.push(message),
    })
  );
  const created = await lifecycle.newSession("session-new");
  assert.equal(created.id, next.id);
  assert.deepEqual(
    flushed,
    [{ ids: ["live-message"], reason: "session-switch" }],
    "the leaving transcript is written before adoption, under its own save reason"
  );
  assert.deepEqual(warnings, [], "a successful flush warns about nothing");
}

// A REFUSED final write is reported: it is the last chance that tail has to reach disk.
{
  const live = {
    id: "ses_flush_refused",
    uiMessages: [{ id: "m", role: "user", parts: [] }],
    model: "m",
    modelStyle: "openai",
  };
  const warnings = [];
  const next = { id: "ses_flush_refused_target", uiMessages: [], model: "m", modelStyle: "openai" };
  const lifecycle = new SessionLifecycleService(
    runtime({
      getSessionData: () => live,
      lease: activeLease(live.id),
      getTranscriptMessages: () => live.uiMessages,
      getSessionStore: () => makeStore({ create: () => next, exists: async () => true }),
      setSessionData: () => {},
      peekQueuedInput: () => ({ steer: [], followUp: [] }),
      sessionPersistence: {
        isAvailable: () => true,
        pauseWrites: () => {},
        resumeWrites: () => {},
        maybeSave: async () => false,
        resetTracker: () => {},
        clearRestorePlaceholder: () => {},
      },
      warn: (message) => warnings.push(message),
    })
  );
  await lifecycle.newSession("session-new");
  assert.equal(warnings.length, 1, "a refused final write is reported instead of silently dropped");
  assert.match(warnings[0], /leaving session/);
}

// A fingerprint no-op (`maybeSave` → undefined) is NOT a failure: the drain already wrote it.
{
  const live = {
    id: "ses_flush_skip",
    uiMessages: [{ id: "m", role: "user", parts: [] }],
    model: "m",
    modelStyle: "openai",
  };
  const warnings = [];
  const next = { id: "ses_flush_skip_target", uiMessages: [], model: "m", modelStyle: "openai" };
  const lifecycle = new SessionLifecycleService(
    runtime({
      getSessionData: () => live,
      lease: activeLease(live.id),
      getTranscriptMessages: () => live.uiMessages,
      getSessionStore: () => makeStore({ create: () => next, exists: async () => true }),
      setSessionData: () => {},
      peekQueuedInput: () => ({ steer: [], followUp: [] }),
      sessionPersistence: {
        isAvailable: () => true,
        pauseWrites: () => {},
        resumeWrites: () => {},
        maybeSave: async () => undefined,
        resetTracker: () => {},
        clearRestorePlaceholder: () => {},
      },
      warn: (message) => warnings.push(message),
    })
  );
  await lifecycle.newSession("session-new");
  assert.deepEqual(warnings, [], "an unchanged transcript is skipped without a warning");
}

// ---------------------------------------------------------------------------
// Regression: a restore that adopts BEFORE the switch timeout must run to completion.
// The timeout covers only the pre-adoption phase; rejecting after adoption left the lease stuck in
// `restoring` because resumeInner's catch saw "already on target" and skipped commit/post-commit.
// ---------------------------------------------------------------------------
{
  const leaving = { id: "ses_adopt_leave", uiMessages: [], model: "m", modelStyle: "openai" };
  const target = { id: "ses_adopt_target", uiMessages: [], model: "m", modelStyle: "openai" };
  const lease = activeLease(leaving.id);
  let current = leaving;
  const host = {
    getSessionData: () => current,
    setSessionData: (data) => {
      current = data;
    },
    lease,
    getSessionStore: () => makeStore({ exists: async () => true }),
    awaitSessionPersistIdle: async () => {},
    stopActiveRun: () => {},
    peekQueuedInput: () => ({ steer: [], followUp: [] }),
    clearQueuedInput: () => ({ steer: [], followUp: [] }),
    abortManualCompaction: () => {},
    cascadeAbortToChildren: () => {},
    discardPreforkRuns: () => {},
    streamHub: { endAllCommands: () => {}, clearAll: () => {} },
    mode: { reset: () => {} },
    approvals: { clear: () => {} },
    run: { resetRunState: () => {}, resetTurnLifecycle: () => {} },
    getCompaction: () => ({ resetReactiveCompactRetries: () => {} }),
    statusController: { resetToIdle: () => {} },
    clearErrorAndRetry: () => {},
    clearPendingApprovals: () => {},
    memory: { resetState: () => {} },
    usage: { reset: () => {} },
    resetMediaHydrationMisses: () => {},
    getTodoManager: () => ({ reset: () => {} }),
    resetTurnContext: () => {},
    resetSessionSyncTracker: () => {},
    resetIterationProgress: () => {},
    destroyChildAgents: () => {},
    clearTaskRuns: () => {},
    resetBackgroundWork: () => {},
    emitSessionSwitch: () => {},
    refreshState: () => {},
    sessionPersistence: {
      isAvailable: () => true,
      pauseWrites: () => {},
      resumeWrites: () => {},
      clearRestorePlaceholder: () => {},
      resetTracker: () => {},
      restore: async (sessionId, restoreOptions) => {
        const adopted = { ...target, id: sessionId };
        host.setSessionData(adopted);
        restoreOptions.onAdopted?.();
        await new Promise((resolve) => setTimeout(resolve, 30));
        return adopted;
      },
    },
  };
  const lifecycle = new SessionLifecycleService(runtime(host), { switchTimeoutMs: 5 });
  const restored = await lifecycle.resume(target.id);
  assert.equal(restored.id, target.id, "a post-adoption delay does not fail the switch");
  assert.equal(lease.getState(), "active", "the lease committed to active after adoption");
  assert.equal(lease.getSessionId(), target.id);
  assert.equal(lease.getGeneration(), 2, "the adopted switch advanced the generation once");
  assert.equal(lifecycle.isTransitioning(), false, "the transition settled");
}

// ---------------------------------------------------------------------------
// Regression: a branch prepare that times out and resolves later leaves no phantom branch file.
// The timeout marks the prepare stale synchronously; the late result's branch is deleted.
// ---------------------------------------------------------------------------
{
  const deleted = [];
  let sawStale = false;
  const branchStore = makeStore({
    delete: async (id) => {
      deleted.push(id);
      return true;
    },
  });
  const lifecycle = new SessionLifecycleService(
    runtime({
      getSessionData: () => ({ id: "ses_branch_src", uiMessages: [] }),
      getSessionStore: () => branchStore,
    }),
    { switchTimeoutMs: 5 }
  );
  await assert.rejects(
    () =>
      lifecycle.branchTransaction("clone", async (context) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        sawStale = context.isStale();
        return { ok: true, sessionId: "ses_ghost_branch" };
      }),
    /session branch prepare did not settle/
  );
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(sawStale, true, "the late prepare observes the stale flag set at timeout");
  assert.ok(deleted.includes("ses_ghost_branch"), "a late prepared branch is deleted so no ghost session remains");
}

// ---------------------------------------------------------------------------
// Regression: lock handover failure is NOT a transcript-inconsistency block; critical post-commit
// failures DO block writes and carry the reason/error.
// ---------------------------------------------------------------------------
{
  const makeNewHost = (overrides = {}) => {
    const next = { id: "ses_lock_new", name: "New Session", uiMessages: [], model: "m", modelStyle: "openai" };
    let current = { id: "ses_lock_old", uiMessages: [], model: "m", modelStyle: "openai" };
    return {
      getSessionData: () => current,
      setSessionData: (data) => {
        current = data;
      },
      getSessionStore: () => makeStore({ create: () => next, exists: async () => true }),
      lease: activeLease("ses_lock_old"),
      peekQueuedInput: () => ({ steer: [], followUp: [] }),
      clearQueuedInput: () => ({ steer: [], followUp: [] }),
      awaitSessionPersistIdle: async () => {},
      stopActiveRun: () => {},
      abortManualCompaction: () => {},
      cascadeAbortToChildren: () => {},
      discardPreforkRuns: () => {},
      streamHub: { endAllCommands: () => {}, clearAll: () => {} },
      mode: { reset: () => {} },
      approvals: { clear: () => {} },
      run: { resetRunState: () => {}, resetTurnLifecycle: () => {} },
      getCompaction: () => ({ resetReactiveCompactRetries: () => {} }),
      statusController: { resetToIdle: () => {} },
      clearErrorAndRetry: () => {},
      clearPendingApprovals: () => {},
      memory: { resetState: () => {} },
      usage: { reset: () => {} },
      resetMediaHydrationMisses: () => {},
      getTodoManager: () => ({ reset: () => {} }),
      resetTurnContext: () => {},
      resetSessionSyncTracker: () => {},
      resetIterationProgress: () => {},
      destroyChildAgents: () => {},
      clearTaskRuns: () => {},
      resetBackgroundWork: () => {},
      emitSessionNew: () => {},
      refreshState: () => {},
      refreshSubagents: () => {},
      getChatController: () => ({ clearTranscript: () => {}, restoreQueuedMessages: () => {} }),
      sessionPersistence: {
        isAvailable: () => true,
        pauseWrites: () => {},
        resumeWrites: () => {},
        clearRestorePlaceholder: () => {},
        resetTracker: () => {},
        maybeSave: async () => true,
        blockWrites: () => {},
        reportLockFailure: () => {},
      },
      ...overrides,
    };
  };

  {
    const blocked = [];
    const lockFailures = [];
    const host = makeNewHost({
      lockSession: async () => {
        throw new Error("held by another process");
      },
      sessionPersistence: {
        isAvailable: () => true,
        pauseWrites: () => {},
        resumeWrites: () => {},
        clearRestorePlaceholder: () => {},
        resetTracker: () => {},
        maybeSave: async () => true,
        blockWrites: (...args) => blocked.push(args),
        reportLockFailure: (sessionId, error) => lockFailures.push({ sessionId, error }),
      },
    });
    const lifecycle = new SessionLifecycleService(runtime(host));
    await lifecycle.newSession("session-new");
    assert.deepEqual(blocked, [], "a lock handover failure must not latch blockWrites");
    assert.equal(lockFailures.length, 1, "the lock failure is reported as lost-lock");
    assert.equal(lockFailures[0].sessionId, "ses_lock_new");
    assert.match(String(lockFailures[0].error?.message), /held by another process/);
  }

  {
    const blocked = [];
    const host = makeNewHost({
      getChatController: () => ({
        clearTranscript: () => {
          throw new Error("transcript clear failed");
        },
        restoreQueuedMessages: () => {},
      }),
      sessionPersistence: {
        isAvailable: () => true,
        pauseWrites: () => {},
        resumeWrites: () => {},
        clearRestorePlaceholder: () => {},
        resetTracker: () => {},
        maybeSave: async () => true,
        blockWrites: (...args) => blocked.push(args),
        reportLockFailure: () => {},
      },
    });
    const lifecycle = new SessionLifecycleService(runtime(host));
    const started = await lifecycle.newSession("session-new");
    assert.equal(started.id, "ses_lock_new");
    assert.equal(blocked.length, 1, "a critical post-commit failure blocks writes");
    assert.match(String(blocked[0][0]), /transcript clear failed after the session switch committed/);
    assert.match(String(blocked[0][1]?.message), /transcript clear failed/);
  }
}

console.log("session-switch-safety validation passed");
