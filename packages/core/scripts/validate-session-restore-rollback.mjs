/**
 * Validates that a restore whose post-load rewrite fails leaves the old session active. If
 * SessionData had already been adopted, ownership, log and tracker would describe a switch that
 * never completed.
 *
 * Run: pnpm --filter @codent/core run validate:session-restore-rollback
 */

import assert from "node:assert/strict";

import {
  AgentLog,
  clearCoreEnv,
  ManagedAgent,
  registerCoreEnv,
  restoreManagedSession,
  runningTaskOutput,
  SESSION_END_CANCELLED_MESSAGE,
  SessionService,
} from "../dist/dev.mjs";

import { fakeModeState } from "./helpers/mode-state.mjs";

registerCoreEnv({
  rootPath: "/tmp/opencode/restore-rollback",
  getPlatform: async () => "linux",
  getArch: async () => "x64",
  getEnv: async () => ({}),
  homedir: async () => "/tmp",
  fs: {
    readFile: async () => "",
    writeFile: async () => {},
    appendFile: async () => {},
    mkdir: async () => {},
    exists: async () => false,
    readdir: async () => [],
    stat: async () => ({ isDirectory: false, isFile: true, size: 0, mtime: new Date() }),
    remove: async () => {},
  },
  runCommand: async () => ({ stdout: "", stderr: "", code: 0 }),
  exec: async () => ({ stdout: "", stderr: "", code: 0 }),
  fetch: async () => new Response(),
});

const ROOT = "/tmp/opencode/restore-rollback";

/** Complete in-memory store double (the catalog requires the full SessionStore interface). */
function fullStore(overrides = {}) {
  const env = {
    rootPath: ROOT,
    path: {
      join: (...parts) => parts.join("/"),
      dirname: (p) => p.slice(0, p.lastIndexOf("/")) || "/",
      basename: (p) => p.split("/").pop() ?? p,
    },
  };
  return {
    create: () => ({ ...target, id: "ses_full", name: "Full", uiMessages: [] }),
    branchFrom: (source) => ({ ...source, id: "ses_branch" }),
    load: async () => null,
    list: async () => [],
    getLatest: async () => null,
    getLatestEmpty: async () => null,
    reserveSession: async () => {},
    releaseReservation: async () => {},
    save: async () => {},
    exists: async () => true,
    isDeleted: () => false,
    assertUnlocked: async () => {},
    delete: async () => true,
    markDeleting: () => {},
    unmarkDeleting: () => {},
    clearCache: () => {},
    getEnv: () => env,
    ...overrides,
  };
}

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
const store = fullStore({
  load: async (id) => (id === "ses_B" ? { ...target, uiMessages: [] } : null),
  // The post-swap save fails: data has already become B when this throws.
  save: async () => {
    throw new Error("disk full");
  },
});

const session = new SessionService();
session.setStore(store, { modelStyle: "openai", model: "m" });
session.setSessionData({ ...target, id: "ses_A", name: "A" });

const managed = new ManagedAgent(
  { name: "restore-rollback", model: "m" },
  { log: new AgentLog(), tools: {}, todoManager: null, session }
);
const claims = new Map([["ses_A", managed.id]]);
const released = [];
managed.manager = {
  acquireSessionOwnership: (id, agentId) => {
    const owner = claims.get(id);
    if (owner && owner !== agentId) return false;
    claims.set(id, agentId);
    return true;
  },
  releaseSessionOwnership: (id, agentId) => {
    if (claims.get(id) === agentId) {
      claims.delete(id);
      released.push(id);
    }
  },
  getLogExtension: () => ({ attachSink: () => () => {} }),
};

try {
  await managed.restoreSession("ses_B");
  assert.fail("the restore must reject when the post-swap save fails");
} catch (error) {
  assert.match(error.message, /disk full/);
}

assert.equal(managed.getSessionData()?.id, "ses_A", "the old session remains active after a failed save");
assert.equal(claims.get("ses_A"), managed.id, "the old claim is kept");
assert.equal(claims.has("ses_B"), false, "the attempted target claim is rolled back");
assert.deepEqual(released, ["ses_B"]);

// Live usage/todos are the restore transaction's second half. A failed disk rewrite must not
// leave them carrying the target session's counters/todos while SessionData still names A.
{
  const events = [];
  const usage = {
    reset: () => events.push("usage.reset"),
    addTotal: () => events.push("usage.addTotal"),
    setWindowUsage: () => events.push("usage.setWindow"),
    setTotalCostUsd: () => events.push("usage.setCost"),
  };
  const failing = new SessionService();
  failing.setStore(store, { modelStyle: "openai", model: "m" });
  failing.setSessionData({ ...target, id: "ses_A", name: "A" });
  await assert.rejects(() => failing.readSessionForRestore("ses_B"), /disk full/);
  assert.deepEqual(events, [], "a failed restore does not touch live usage");
  assert.equal(failing.getSessionData()?.id, "ses_A", "the failed restore leaves SessionData on A");

  // The read NEVER adopts, even when it succeeds: adoption is the switch's commit, and the caller
  // runs it last. This is what keeps a later failure on the load path from leaving one session's
  // data with the other's transcript.
  //
  // A store whose post-load rewrite succeeds, so the read can be observed on its own.
  const workingStore = fullStore({ load: store.load });
  const detached = new SessionService();
  detached.setStore(workingStore, { modelStyle: "openai", model: "m" });
  detached.setSessionData({ ...target, id: "ses_A", name: "A" });
  const restored = await detached.readSessionForRestore("ses_B");
  assert.equal(detached.getSessionData()?.id, "ses_A", "a successful read still leaves the active session alone");
  assert.deepEqual(events, [], "…and does not touch live usage");
  detached.adoptRestoredSession(restored, { usage, todoManager: null });
  assert.equal(detached.getSessionData()?.id, "ses_B", "adoption is the commit");
  assert.ok(events.includes("usage.reset"), "…and it is what applies the restored counters");
}

// A failed target load is recovered by RE-OPENING the departure through the same load path — the
// recovery is not a second, hand-maintained copy of model/mode/approvals/transcript.
{
  const loads = [];
  const leavingA = { ...target, id: "ses_A", name: "A", model: "mA", uiMessages: [] };
  const targetB = { ...target, id: "ses_B", name: "B", model: "mB", uiMessages: [] };
  const recoverStore = fullStore({
    load: async (id) => {
      loads.push(id);
      return id === "ses_B" ? { ...targetB } : id === "ses_A" ? { ...leavingA } : null;
    },
    // The TARGET's save fails; the departure's reload succeeds.
    save: async (session) => {
      if (session.id === "ses_B") throw new Error("disk full");
    },
  });

  const s = new SessionService();
  s.setStore(recoverStore, { modelStyle: "openai", model: "mA" });
  s.setSessionData({ ...leavingA });
  const m = new ManagedAgent(
    { name: "recover", model: "mA" },
    { log: new AgentLog(), tools: {}, todoManager: null, session: s }
  );
  const claims = new Map([["ses_A", m.id]]);
  m.manager = {
    acquireSessionOwnership: (id, agentId) => {
      const owner = claims.get(id);
      if (owner && owner !== agentId) return false;
      claims.set(id, agentId);
      return true;
    },
    releaseSessionOwnership: (id, agentId) => {
      if (claims.get(id) === agentId) claims.delete(id);
    },
    getLogExtension: () => ({ attachSink: () => () => {} }),
  };

  await assert.rejects(() => m.restoreSession("ses_B"), /disk full/);
  assert.equal(m.getSessionData()?.id, "ses_A", "the departure stays active");
  assert.deepEqual(loads, ["ses_B", "ses_A"], "the failed switch re-opens the departure through the same load");
  assert.equal(m.config.model, "mA", "…and its own model is what is live again");
  assert.equal(claims.get("ses_A"), m.id, "the departure claim was never handed over");
}

// A `/resume <missing id>` fails at the READ. Nothing of the target was applied, so the departure
// must NOT be re-loaded from disk: that would replace the live transcript with whatever last landed
// and silently drop an in-memory message whose persist had failed.
{
  const loads = [];
  const leavingA = {
    ...target,
    id: "ses_A",
    name: "A",
    model: "mA",
    uiMessages: [{ id: "unsaved-u1", role: "user", parts: [{ type: "text", text: "not on disk yet" }] }],
  };
  const missingStore = fullStore({
    load: async (id) => {
      loads.push(id);
      return id === "ses_A" ? { ...leavingA, uiMessages: [] } : null;
    },
  });
  const s = new SessionService();
  s.setStore(missingStore, { modelStyle: "openai", model: "mA" });
  s.setSessionData({ ...leavingA });
  const m = new ManagedAgent(
    { name: "recover-missing", model: "mA" },
    { log: new AgentLog(), tools: {}, todoManager: null, session: s }
  );
  const claims = new Map([["ses_A", m.id]]);
  m.manager = {
    acquireSessionOwnership: (id, agentId) => {
      const owner = claims.get(id);
      if (owner && owner !== agentId) return false;
      claims.set(id, agentId);
      return true;
    },
    releaseSessionOwnership: (id, agentId) => {
      if (claims.get(id) === agentId) claims.delete(id);
    },
    getLogExtension: () => ({ attachSink: () => () => {} }),
  };

  await assert.rejects(() => m.restoreSession("ses_missing"), /Session not found/);
  assert.deepEqual(loads, ["ses_missing"], "a missing target is not answered by re-reading the departure");
  assert.equal(m.getSessionData()?.id, "ses_A", "the departure stays active");
  assert.equal(
    m.getSessionData()?.uiMessages?.[0]?.id,
    "unsaved-u1",
    "an unsaved in-memory message survives a failed /resume"
  );
  assert.equal(claims.get("ses_A"), m.id, "the departure claim was never handed over");
}

// A timed-out/superseded restore must not write the canonical form or repair transcript after the
// stale flag is set, even while an in-flight load resolves later.
{
  let loads = 0;
  let saves = 0;
  let enteredLoad;
  const loadStarted = new Promise((resolve) => {
    enteredLoad = resolve;
  });
  let releaseLoad;
  const loadGate = new Promise((resolve) => {
    releaseLoad = resolve;
  });
  const staleStore = fullStore({
    load: async (id) => {
      loads += 1;
      if (id === "ses_stale_target") {
        enteredLoad();
        await loadGate;
      }
      return { ...target, id };
    },
    save: async () => {
      saves += 1;
    },
  });
  const svc = new SessionService();
  svc.setStore(staleStore, { modelStyle: "openai", model: "m" });
  svc.setSessionData({ ...target, id: "ses_A", name: "A" });

  let stale = false;
  const readPromise = svc.readSessionForRestore("ses_stale_target", { isStale: () => stale });
  await loadStarted;
  stale = true;
  releaseLoad();
  await assert.rejects(() => readPromise, /superseded/i);
  assert.equal(loads, 1, "the in-flight load was observed");
  assert.equal(saves, 0, "a stale read must not write the canonical form to the target");

  // A stale read that fails at the READ after supersession must not be treated as a normal failed
  // read that reloads a target lock; the caller already recovered. (Lock restoration is asserted
  // with a real lock env in validate-session-lock.)
  let loadFails = 0;
  const lateFailStore = fullStore({
    load: async () => {
      loadFails += 1;
      throw new Error("late read failure");
    },
  });
  const svc2 = new SessionService();
  svc2.setStore(lateFailStore, { modelStyle: "openai", model: "m" });
  svc2.setSessionData({ ...target, id: "ses_A", name: "A" });
  const failedRead = svc2.readSessionForRestore("ses_B", { isStale: () => true });
  await assert.rejects(() => failedRead, /superseded/i);
  assert.equal(loadFails, 0, "a stale read refuses before reading the target");

  // saveRestoredMessages checks staleness before and after its write.
  const repairStore = fullStore({
    save: async () => {
      saves += 1;
    },
  });
  const svc3 = new SessionService();
  svc3.setStore(repairStore, { modelStyle: "openai", model: "m" });
  svc3.setSessionData({ ...target, id: "ses_A", name: "A" });
  const repairSession = { ...target, id: "ses_B", uiMessages: [] };
  const before = await svc3.saveRestoredMessages(repairSession, [], undefined, { isStale: () => true });
  assert.equal(before, "stale", "a stale repair write is refused before touching disk");
  assert.equal(saves, 0, "…and performs no save");

  let staleDuringSave = false;
  const flippingStore = fullStore({
    save: async () => {
      saves += 1;
      staleDuringSave = true;
    },
  });
  const svc4 = new SessionService();
  svc4.setStore(flippingStore, { modelStyle: "openai", model: "m" });
  svc4.setSessionData({ ...target, id: "ses_A", name: "A" });
  const repairedMessages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "x" }] }];
  const during = await svc4.saveRestoredMessages(repairSession, repairedMessages, undefined, {
    isStale: () => staleDuringSave,
  });
  assert.equal(during, "stale", "a repair that became stale during its save reports stale");
}

// Ordinary writes during a switch get NO ambient restore allowance. The restore's explicit
// `session-restore` allowance is only passed at the correction call site; a previous restore no
// longer leaks into a later `/new`/`/resume` transaction (the mode reset in `/new` must be refused
// by the unstable-epoch gate like any other write).
{
  const captured = [];
  const originalPersist = managed.sessionFacet.persistSession;
  const originalSwitching = managed.isSessionSwitching;
  managed.sessionFacet.persistSession = (options) => {
    captured.push(options);
  };
  try {
    managed.onSessionAdopted([]);
    managed.sessionRestoreDepth = 0;
    managed.isSessionSwitching = () => true;
    // What a `/new` mode reset does while the transaction is settling: ordinary persist, no flag.
    managed.setReasoningEffort(undefined);
    assert.equal(
      captured.at(-1),
      undefined,
      "an ordinary write during a switch after a restore carries no automatic restore allowance"
    );
    managed.persistSession();
    assert.equal(captured.at(-1), undefined, "the flag does not leak into the next switch transaction");
    // Only the restore's explicit post-commit correction passes the allowance.
    managed.persistSession({ allowDuringSwitch: "session-restore" });
    assert.deepEqual(
      captured.at(-1),
      { allowDuringSwitch: "session-restore" },
      "the explicit restore write still carries the allowance"
    );
  } finally {
    managed.sessionFacet.persistSession = originalPersist;
    managed.isSessionSwitching = originalSwitching;
    managed.sessionRestoreDepth = 0;
  }
}

// A delayed post-adoption effort correction must run AFTER the restore helper returned and after
// `lease.commit()` advanced the session generation again (adopt G→G+1, commit G+1→G+2). Its guard is
// the adopted SessionData identity — not a pre-commit capture — and it must not touch a later
// session.
{
  const buildHost = ({ switchAway = false } = {}) => {
    let current = { ...target, id: "ses_delayed", name: "delayed", uiMessages: [] };
    const adopted = current;
    let resolveRefresh;
    const refresh = new Promise((resolve) => {
      resolveRefresh = resolve;
    });
    const calls = { setEffort: [], persist: [] };
    let generation = 0;
    let switching = true;
    const host = {
      getToolCompactCache: () => ({ clear: () => {} }),
      session: {
        readSessionForRestore: async () => ({ session: adopted, uiMessages: [] }),
        saveRestoredMessages: async () => "written",
        adoptRestoredSession: () => {
          generation += 1;
        },
        getSessionData: () => current,
        isClosed: () => false,
        abandonUnadoptedRestoreTarget: async () => {},
      },
      usage: {
        reset: () => {},
        restoreTotals: () => {},
        setWindowUsage: () => {},
        setTotalCostUsd: () => {},
        getContextFillTokens: () => 0,
      },
      getTodoManager: () => null,
      planMode: {
        restoreState: () => {},
        reapplyTodoBinding: () => {},
        getPhase: () => "off",
        getState: () => fakeModeState().snapshot().plan,
      },
      getModeState: () => fakeModeState(),
      setAutoModeEnabled: () => {},
      getApprovals: () => ({ restore: () => {} }),
      getUI: () => ({ setMessages: () => {} }),
      clearQueuedMessages: () => {},
      syncInteractionStateFromUIMessages: () => {},
      emitEvent: () => {},
      getReasoningEffort: () => "high",
      setReasoningEffort: (effort) => calls.setEffort.push(effort),
      getModelInfo: () => ({
        id: "m",
        name: "m",
        style: "openai",
        apiModel: "m",
        reasoningConfig: { effortValues: ["low"] },
      }),
      applyPersistedModel: () => ({ changed: true, model: "m" }),
      refreshModelMetadata: () => refresh,
      captureEpoch: () => ({
        isCurrent: () => generation === 0,
        isStable: () => switching && generation === 0,
      }),
      persistSession: (options) => calls.persist.push(options),
    };
    return {
      host,
      calls,
      finish: async () => {
        // Simulate `lease.commit()` advancing G+1→G+2 after the restore helper returned.
        generation += 1;
        switching = false;
        if (switchAway) current = { ...target, id: "ses_other", name: "other", uiMessages: [] };
        resolveRefresh();
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    };
  };

  // `settlesWithin` unrefs its budget timer so it never keeps a real process alive; keep this
  // standalone validator alive across the delayed metadata-refresh window explicitly.
  const keepAlive = setInterval(() => {}, 500);
  try {
    const first = buildHost();
    await restoreManagedSession(first.host, "ses_delayed");
    // The restore itself writes the persisted (absent) effort once; only the DELAYED correction is
    // under test here.
    first.calls.setEffort.length = 0;
    assert.deepEqual(first.calls.setEffort, [], "the correction waits for the delayed metadata refresh");
    first.calls.persist.length = 0;
    await first.finish();
    assert.deepEqual(
      first.calls.setEffort,
      [undefined],
      "the delayed effort correction runs exactly once after the switch commit"
    );
    assert.ok(
      first.calls.persist.some(
        (options) => options?.allowDuringSwitch === "session-restore" && options?.runId === null
      ),
      "the delayed correction's post-switch persist carries the explicit restore allowance and no run"
    );

    const second = buildHost({ switchAway: true });
    await restoreManagedSession(second.host, "ses_delayed");
    second.calls.setEffort.length = 0;
    await second.finish();
    assert.deepEqual(second.calls.setEffort, [], "a correction landing after another session was adopted is ignored");
  } finally {
    clearInterval(keepAlive);
  }
}

// A failed repair write and a gate refusal are distinct outcomes: failed was already reported by
// saveToStore, refused was not; restoreManagedSession must only emit for the refusal.
{
  const failures = [];
  const failingStore = fullStore({
    save: async () => {
      throw new Error("repair disk exploded");
    },
  });
  const svc = new SessionService();
  svc.setStore(failingStore, { modelStyle: "openai", model: "m" });
  svc.setSessionData({ ...target, id: "ses_A", name: "A" });
  const repairedMessages = [{ id: "m1", role: "user", parts: [{ type: "text", text: "x" }] }];
  const emit = (type, payload) => failures.push({ type, payload });
  const failed = await svc.saveRestoredMessages({ ...target, id: "ses_B", uiMessages: [] }, repairedMessages, emit);
  assert.equal(failed, "failed", "a throwing store write reports failed, not refused");
  assert.equal(
    failures.filter((entry) => entry.type === "session:save-error").length,
    1,
    "the failed write emitted its one session:save-error inside saveToStore"
  );

  await svc.close();
  const before = failures.length;
  const refused = await svc.saveRestoredMessages({ ...target, id: "ses_B", uiMessages: [] }, repairedMessages, emit);
  assert.equal(refused, "refused", "a closed writer reports refused");
  assert.equal(failures.length, before, "a refusal emits no event inside saveRestoredMessages");
}

{
  const makeRepairHost = (outcome, events, captured = {}) => {
    const repairedInput = [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-call",
            id: "call_1",
            name: "read_file",
            arguments: '{"path":"x"}',
            state: "input-complete",
          },
        ],
      },
    ];
    const restored = { ...target, id: "ses_repair", name: "repair", uiMessages: [] };
    return {
      getToolCompactCache: () => ({ clear: () => {} }),
      session: {
        readSessionForRestore: async () => ({ session: restored, uiMessages: repairedInput }),
        saveRestoredMessages: async (_session, _messages, _emit, options) => {
          captured.saveOptions = options;
          return outcome;
        },
        adoptRestoredSession: () => {},
      },
      onSessionAdopted: (messages) => {
        captured.adoptedMessages = messages;
      },
      usage: {
        reset: () => {},
        restoreTotals: () => {},
        setWindowUsage: () => {},
        setTotalCostUsd: () => {},
        getContextFillTokens: () => 0,
      },
      getTodoManager: () => null,
      planMode: {
        restoreState: () => {},
        reapplyTodoBinding: () => {},
        getPhase: () => "off",
        getState: () => fakeModeState().snapshot().plan,
      },
      getModeState: () => fakeModeState(),
      setAutoModeEnabled: () => {},
      getApprovals: () => ({ restore: () => {} }),
      getUI: () => ({ setMessages: () => {} }),
      clearQueuedMessages: () => {},
      syncInteractionStateFromUIMessages: () => {},
      emitEvent: (type, payload, options) => events.push({ type, payload, options }),
      getReasoningEffort: () => undefined,
      setDisplayName: () => {},
    };
  };

  const failedEvents = [];
  const failedCapture = {};
  await restoreManagedSession(makeRepairHost("failed", failedEvents, failedCapture), "ses_repair");
  assert.equal(
    failedEvents.filter((entry) => entry.type === "session:save-error").length,
    0,
    "a failed repair write is not reported a second time by the restore"
  );
  assert.equal(failedCapture.saveOptions?.runId, null, "restore repair write pins no-run");
  assert.ok(Array.isArray(failedCapture.adoptedMessages), "adoption baseline is captured");
  assert.equal(
    failedCapture.adoptedMessages[0]?.parts?.[0]?.output,
    undefined,
    "a failed repair write keeps the ORIGINAL restored array as the tracker baseline"
  );

  const refusedEvents = [];
  const refusedCapture = {};
  await restoreManagedSession(makeRepairHost("refused", refusedEvents, refusedCapture), "ses_repair");
  const refusedErrors = refusedEvents.filter((entry) => entry.type === "session:save-error");
  assert.equal(refusedErrors.length, 1, "a refused repair write is reported once by the restore");
  assert.deepEqual(
    refusedErrors[0].options,
    { sessionId: "ses_repair", runId: null },
    "the restore error event is attributed to the target session with no run"
  );
  assert.equal(refusedCapture.saveOptions?.runId, null);
  assert.equal(
    refusedCapture.adoptedMessages[0]?.parts?.[0]?.output,
    undefined,
    "a refused repair write also keeps the ORIGINAL baseline"
  );

  const writtenCapture = {};
  const writtenEvents = [];
  await restoreManagedSession(makeRepairHost("written", writtenEvents, writtenCapture), "ses_repair");
  assert.ok(
    writtenCapture.adoptedMessages[0]?.parts?.[0]?.output !== undefined,
    "a written repair adopts the repaired array (the tracker baseline moves forward)"
  );
  const restoreEvent = writtenEvents.find((entry) => entry.type === "session:restore");
  assert.deepEqual(
    restoreEvent?.options,
    { sessionId: "ses_repair", runId: null },
    "session:restore is pinned to the target session with no inherit of a parked old run"
  );
}

// Same-session /resume: live background work stays untouched, settled commands replay their
// real terminal result, and a cross-session restore (preserveLiveBackground false / scoped host)
// settles as "session ended".
{
  const commandPart = (id, jobId) => ({
    id,
    role: "assistant",
    parts: [
      {
        type: "tool-call",
        id,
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
          jobId,
          cachedOutputPath: null,
        },
      },
    ],
  });
  const taskPart = {
    id: "m-task-live",
    role: "assistant",
    parts: [
      {
        type: "tool-call",
        id: "call_task_live",
        name: "task",
        arguments: '{"prompt":"explore","description":"explore"}',
        state: "input-complete",
        output: runningTaskOutput("child_live"),
      },
    ],
  };
  const restoredMessages = [
    commandPart("m-cmd-live", "job_live"),
    commandPart("m-cmd-settled", "job_settled"),
    taskPart,
  ];
  const makeBackgroundHost = ({ sameSession }) => {
    const captured = { ui: undefined, runningCalls: 0 };
    const restored = { ...target, id: "ses_bg", name: "bg", uiMessages: [] };
    return {
      captured,
      host: {
        getToolCompactCache: () => ({ clear: () => {} }),
        getRunningBackgroundWork: (sessionId) => {
          captured.runningCalls += 1;
          if (!sameSession || sessionId !== "ses_bg") return { commandJobIds: new Set(), taskToolCalls: [] };
          return {
            commandJobIds: new Set(["job_live"]),
            taskToolCalls: [{ toolCallId: "call_task_live" }],
          };
        },
        getSettledBackgroundCommands: (sessionId) =>
          sameSession && sessionId === "ses_bg"
            ? new Map([
                [
                  "job_settled",
                  {
                    status: "exited",
                    exitCode: 0,
                    stdout: "done\n",
                    stderr: "",
                    logPath: ".agents/cache/command-jobs/job_settled.log",
                  },
                ],
              ])
            : new Map(),
        getSettledBackgroundTasks: () => new Map(),
        session: {
          readSessionForRestore: async () => ({ session: restored, uiMessages: restoredMessages }),
          saveRestoredMessages: async () => "written",
          adoptRestoredSession: () => {},
        },
        usage: {
          reset: () => {},
          restoreTotals: () => {},
          setWindowUsage: () => {},
          setTotalCostUsd: () => {},
          getContextFillTokens: () => 0,
        },
        getTodoManager: () => null,
        planMode: {
          restoreState: () => {},
          reapplyTodoBinding: () => {},
          getPhase: () => "off",
          getState: () => fakeModeState().snapshot().plan,
        },
        getModeState: () => fakeModeState(),
        setAutoModeEnabled: () => {},
        getApprovals: () => ({ restore: () => {} }),
        getUI: () => ({ setMessages: (messages) => (captured.ui = messages) }),
        clearQueuedMessages: () => {},
        syncInteractionStateFromUIMessages: () => {},
        emitEvent: () => {},
        getReasoningEffort: () => undefined,
        setDisplayName: () => {},
      },
    };
  };

  const same = makeBackgroundHost({ sameSession: true });
  await restoreManagedSession(same.host, "ses_bg", { preserveLiveBackground: true });
  const partOf = (ui, messageId) =>
    ui.find((message) => message.id === messageId)?.parts?.find((part) => part.type === "tool-call");
  assert.equal(
    partOf(same.captured.ui, "m-cmd-live")?.output?.status,
    "running",
    "same-session restore preserves a still-running command part"
  );
  assert.equal(
    partOf(same.captured.ui, "m-cmd-settled")?.output?.status,
    "exited",
    "a command settled during restore replays its real terminal result"
  );
  assert.equal(partOf(same.captured.ui, "m-cmd-settled")?.output?.exitCode, 0);
  assert.equal(partOf(same.captured.ui, "m-cmd-settled")?.output?.stdout, "done\n");
  assert.equal(
    partOf(same.captured.ui, "m-task-live")?.output?.status,
    "running",
    "same-session restore preserves a still-running task part"
  );

  const cross = makeBackgroundHost({ sameSession: false });
  await restoreManagedSession(cross.host, "ses_bg", { preserveLiveBackground: false });
  assert.equal(
    partOf(cross.captured.ui, "m-cmd-live")?.output?.status,
    "killed",
    "a cross-session restore settles a running command as session-ended"
  );
  assert.equal(partOf(cross.captured.ui, "m-cmd-live")?.output?.stderr, SESSION_END_CANCELLED_MESSAGE);
  assert.equal(partOf(cross.captured.ui, "m-task-live")?.output?.aborted, true);
  assert.equal(cross.captured.runningCalls, 0, "preserveLiveBackground false never asks for live work");
}

clearCoreEnv();
console.log("session-restore-rollback validation passed");
