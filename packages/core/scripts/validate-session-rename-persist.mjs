/**
 * `/rename` and the auto-title receipt must describe the WRITE, not the intent.
 *
 * Both paths go through `SessionService.writeSessionName`: mutate the record optimistically,
 * broadcast the display name, await the persist, and report the persisted outcome. A switch that
 * lands while the write is in flight does not turn a persisted write into a failure: the leaving
 * record keeps the name that reached disk, while no display/event update is applied to the target.
 * A failed write while still on the same session must restore the display name too (even when the
 * switch flag already made `isStable` false), so UI and SessionData cannot disagree.
 *
 * Run: pnpm --filter @codent/core run validate:session-rename-persist
 */

import assert from "node:assert/strict";

import { SessionService, applySessionRename } from "../dist/dev.mjs";

function fullStore({ save } = {}) {
  let exists = false;
  return {
    create: () => ({ id: "ses-1", name: "old name", uiMessages: [], model: "m", modelStyle: "openai" }),
    branchFrom: (source) => ({ ...source, id: "ses-1-branch" }),
    load: async () => null,
    list: async () => [],
    getLatest: async () => null,
    getLatestEmpty: async () => null,
    reserveSession: async () => {},
    releaseReservation: async () => {},
    exists: async () => exists,
    isDeleted: () => false,
    assertUnlocked: async () => {},
    delete: async () => false,
    markDeleting: () => {},
    unmarkDeleting: () => {},
    clearCache: () => {},
    save: async (data) => {
      if (save) await save(data);
      exists = true;
    },
    getEnv: () => ({ rootPath: "/tmp/opencode/rename-persist", path: { join: (...parts) => parts.join("/") } }),
  };
}

const usage = {
  getTotal: () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
  getTotalCostUsd: () => 0,
  getContextFillTokens: () => 0,
  getBilledInputTokens: () => 0,
  getLlmDurationMs: () => 0,
  getLlmOutputTokens: () => 0,
  restoreTotals: () => {},
  reset: () => {},
};

/** The slice of `ManagedAgent` the rename path touches, backed by a real SessionService. */
function fakeManaged({ name = "old name", save, hasSession = true } = {}) {
  const events = [];
  const displayNames = [];
  const epochState = { current: true, stable: true };
  const epoch = {
    isCurrent: () => epochState.current,
    isStable: () => epochState.stable,
  };
  const store = fullStore({ save });
  const service = new SessionService();
  service.setStore(store, { modelStyle: "openai", model: "m" });
  let session = null;
  if (hasSession) {
    session = {
      id: "ses-1",
      name,
      version: 7,
      modelStyle: "openai",
      model: "m",
      uiMessages: [{ id: "u1", role: "user", parts: [{ type: "text", content: "hello" }] }],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      todos: [],
      createdAt: 1,
      updatedAt: 1,
    };
    service.setSessionData(session);
  }
  let persistCalls = 0;
  const managed = {
    session: service,
    events,
    displayNames,
    displayName: name,
    epochState,
    persistCalls: () => persistCalls,
    getSessionData: () => service.getSessionData(),
    setDisplayName: (next) => {
      displayNames.push(next);
      managed.displayName = next;
    },
    captureEpoch: () => epoch,
    persistSessionNow: async () => {
      persistCalls += 1;
      const current = service.getSessionData();
      if (!current) return false;
      return service.persistSession(
        () => ({
          usage,
          todoManager: null,
          planMode: null,
          autoMode: false,
          reasoningEffort: undefined,
          epoch,
        }),
        { sessionId: current.id, epoch }
      );
    },
    emitEvent: (type, payload) => events.push({ type, payload }),
    isDestroyed: () => false,
  };
  return managed;
}

// --- the write lands: the receipt is ok and the name is the trimmed one ------
{
  const managed = fakeManaged({});
  const result = await applySessionRename(managed, "  renamed  ");
  assert.deepEqual(result, { ok: true, name: "renamed" });
  assert.equal(managed.getSessionData().name, "renamed");
  assert.deepEqual(managed.displayNames, ["renamed"], "the optimistic display write is kept on success");
  assert.deepEqual(managed.events.at(-1), { type: "session:title", payload: { ok: true, name: "renamed" } });
}

// --- the write fails while still on this session: record AND display roll back -
{
  const managed = fakeManaged({
    save: async () => {
      throw new Error("disk full");
    },
  });
  const result = await applySessionRename(managed, "another name");

  assert.equal(result.ok, false, "a rename that could not be written is a failure");
  assert.match(result.error, /could not be saved/);
  assert.equal(managed.getSessionData().name, "old name", "the in-memory name is rolled back with the receipt");
  assert.deepEqual(
    managed.displayNames,
    ["another name", "old name"],
    "the optimistic display name is rolled back when the same session is still current"
  );
  assert.deepEqual(
    managed.events.at(-1),
    { type: "session:title", payload: { ok: false, error: "the session could not be saved" } },
    "the timeline records the failure, not a success"
  );
}

// --- failure while a switch is in flight but THIS session is still current ----
// `isStable()` is already false during the unload/load window; the display rollback must not
// depend on that transient flag, or the UI keeps the rejected name while SessionData reverts.
{
  const managed = fakeManaged({
    save: async () => {
      managed.epochState.stable = false;
      throw new Error("disk full during switch");
    },
  });
  const result = await applySessionRename(managed, "rejected mid-switch");
  assert.equal(result.ok, false);
  assert.equal(managed.getSessionData().name, "old name", "the leaving record is rolled back");
  assert.deepEqual(
    managed.displayNames,
    ["rejected mid-switch", "old name"],
    "the display name is restored even though isStable() is false during the switch window"
  );
  assert.deepEqual(managed.events, [], "no outcome row is emitted into the in-flight switch");
}

// --- an empty (or whitespace-only) name is refused before any write -----------
{
  const managed = fakeManaged({});
  assert.deepEqual(await applySessionRename(managed, "   "), { ok: false, error: "Name is required" });
  assert.equal(managed.persistCalls(), 0, "nothing is written for an empty name");
  assert.equal(managed.getSessionData().name, "old name");
}

// --- a switch during the write: the disk keeps THIS session's name, -----------
// --- the result stays a success, and display/event belong to the TARGET --------
{
  let releaseSave;
  const saveGate = new Promise((resolve) => {
    releaseSave = resolve;
  });
  const managed = fakeManaged({
    save: async () => {
      // Simulate `/resume` committing while this rename's write is awaiting its store save.
      const target = {
        id: "ses-2",
        name: "target name",
        version: 7,
        modelStyle: "openai",
        model: "m",
        uiMessages: [{ id: "u2", role: "user", parts: [{ type: "text", content: "target" }] }],
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        todos: [],
        createdAt: 2,
        updatedAt: 2,
      };
      managed.session.setSessionData(target);
      managed.epochState.current = false;
      managed.epochState.stable = false;
      managed.setDisplayName("target name");
      await saveGate;
    },
  });
  const beforeLeaving = managed.getSessionData();
  const renamePromise = applySessionRename(managed, "renamed during a switch");
  // Let the persist reach `store.save` and adopt the target before resolving it.
  await new Promise((resolve) => setTimeout(resolve, 0));
  releaseSave();
  const result = await renamePromise;

  assert.deepEqual(result, { ok: true, name: "renamed during a switch" }, "the persisted rename landed");
  assert.equal(beforeLeaving.name, "renamed during a switch", "the leaving record keeps the name that reached disk");
  assert.equal(managed.getSessionData().id, "ses-2");
  assert.equal(managed.getSessionData().name, "target name", "the target record is untouched");
  assert.deepEqual(
    managed.displayNames,
    ["renamed during a switch", "target name"],
    "the rollback does not overwrite the target display name"
  );
  assert.deepEqual(managed.events, [], "no session:title row is filed against the target session");
}

// --- a host with no active session reports failure instead of a fake success -
{
  const managed = fakeManaged({ hasSession: false });
  assert.deepEqual(await applySessionRename(managed, "nothing to rename"), {
    ok: false,
    error: "No active session",
  });
  assert.deepEqual(managed.displayNames, [], "no optimistic display update without a session record");
  assert.deepEqual(managed.events, [], "no success receipt without a session record");
}

// --- concurrent renames: a failed rename must not roll back a newer successful one ---
{
  const displayNames = [];
  const store = fullStore();
  const service = new SessionService();
  service.setStore(store, { modelStyle: "openai", model: "m" });
  const session = {
    id: "ses-1",
    name: "old name",
    version: 7,
    modelStyle: "openai",
    model: "m",
    uiMessages: [{ id: "u1", role: "user", parts: [{ type: "text", content: "hello" }] }],
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    todos: [],
    createdAt: 1,
    updatedAt: 1,
  };
  service.setSessionData(session);

  let releaseA;
  const gateA = new Promise((resolve) => {
    releaseA = resolve;
  });
  const a = service.writeSessionName({
    name: "A",
    previousName: "old name",
    persist: async () => {
      await gateA;
      return false;
    },
    onDisplayName: (name) => displayNames.push(name),
  });
  // B starts while A's failed write is still awaiting. Its optimistic name must survive A's failure.
  const b = service.writeSessionName({
    name: "B",
    previousName: session.name,
    persist: async () => true,
    onDisplayName: (name) => displayNames.push(name),
  });
  assert.equal((await b).ok, true, "B lands while A is still in flight");
  releaseA();
  const aResult = await a;
  assert.equal(aResult.ok, false, "A failed");
  assert.equal(session.name, "B", "A's rollback does not overwrite the newer rename B");
  assert.deepEqual(displayNames, ["A", "B"], "no stale display rollback after B");

  // Same-name concurrent writes are why a name-only CAS is not enough: B wins with the same value,
  // and A's failure still must not roll it back.
  let releaseSameA;
  const sameGate = new Promise((resolve) => {
    releaseSameA = resolve;
  });
  const sameDisplay = [];
  const sameA = service.writeSessionName({
    name: "Same",
    previousName: "B",
    persist: async () => {
      await sameGate;
      return false;
    },
    onDisplayName: (name) => sameDisplay.push(name),
  });
  const sameB = service.writeSessionName({
    name: "Same",
    previousName: "Same",
    persist: async () => true,
    onDisplayName: (name) => sameDisplay.push(name),
  });
  assert.equal((await sameB).ok, true);
  releaseSameA();
  assert.equal((await sameA).ok, false);
  assert.equal(session.name, "Same", "same-name B keeps the name despite A's failure");
  assert.deepEqual(sameDisplay, ["Same", "Same"], "the failed same-name write emits no rollback display");
}

// --- a manual rename during the auto-title side query wins over the late title ---
{
  const saved = [];
  const store = fullStore({
    save: async (data) => {
      saved.push(data.name);
    },
  });
  const service = new SessionService();
  service.setStore(store, { modelStyle: "openai", model: "m" });
  const session = {
    id: "ses-1",
    name: "New Session",
    version: 7,
    modelStyle: "openai",
    model: "m",
    uiMessages: [],
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    todos: [],
    createdAt: 1,
    updatedAt: 1,
  };
  service.setSessionData(session);
  let releaseAdapter;
  const adapterGate = new Promise((resolve) => {
    releaseAdapter = resolve;
  });
  const titleEvents = [];
  const resolvedNames = [];
  await service.persistSession({
    usage,
    todoManager: null,
    planMode: null,
    autoMode: false,
    reasoningEffort: undefined,
    resolveTextAdapter: async () => {
      await adapterGate;
      return null;
    },
    onTitleResolved: (name) => resolvedNames.push(name),
    emitSessionTitle: (payload) => titleEvents.push(payload),
    uiMessages: [{ id: "u1", role: "user", parts: [{ type: "text", content: "hello there" }] }],
  });
  const manual = await service.writeSessionName({
    name: "Manual title",
    previousName: "New Session",
    persist: async () => true,
    onDisplayName: () => {},
  });
  assert.equal(manual.ok, true, "manual rename lands while auto-title is still generating");
  releaseAdapter();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(session.name, "Manual title", "the late auto-title does not overwrite the manual rename");
  assert.deepEqual(resolvedNames, [], "the late auto-title does not broadcast a display name");
  assert.equal(
    titleEvents.some((event) => event.ok === true),
    false,
    "no success title event is emitted for the abandoned auto-title"
  );
  assert.ok(saved.includes("New Session"), "precondition: the transcript persist landed before the manual rename");
}

console.log("session-rename-persist validation passed");
