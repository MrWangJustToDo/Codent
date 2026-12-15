/* eslint-disable max-lines -- persistence/session save regressions share one save/store fixture; splitting would duplicate setup and make cases order-dependent. */
/**
 * Regression gate for the persistence/session save bugs.
 *
 * Each block is written so it FAILS on the pre-fix code — a gate that only passes
 * on both the old and new implementation is not a gate. The comments name the old
 * behavior each assertion rules out.
 *
 * 1. **Persist is serialized per session, in call order.** `dehydrateUIMessages` is
 *    async, so two overlapping persists could finish in the opposite order and
 *    leave the *older* snapshot in `data.uiMessages` — which the store then wrote,
 *    rewinding the session on disk (and physically deleting lines the newer persist
 *    had just appended, via `rewriteLog`). Old code: the slow dehydrate of save A
 *    resolved after save B and clobbered B's messages.
 * 2. **A failed save does not mark the content persisted.** The fingerprint gate
 *    used to be updated unconditionally, so after one failed write every later
 *    persist of the same content was skipped as a no-op — the loss never converged.
 *    Old code: `persistSession` returned `void` and `markPersisted` always ran.
 * 3. **An empty list is never written.** `uiMessages: []` must not erase a real transcript;
 *    starting a new conversation creates a new session instead of blanking the old one.
 * 4. **Auto-title waits for a first user message.** A fresh ("New Session") session is
 *    persisted before its first turn by state-only writes, so the title path used to hand
 *    the side LLM an empty prompt — a title with no conversation behind it, and a wasted
 *    call (some providers 400 on the empty input, surfacing only as a `side-query` warn).
 *    Old code: the title resolver ran for a persist that carried no user message.
 * 5. **A session reaches disk only on its first content save.** State-only persists (a mode
 *    reset during `/new`, a mode/effort/model toggle) used to create the log for a session
 *    with no content, leaving an empty "New Session" behind. Old code: a state-only persist
 *    wrote the file.
 *
 * Run: pnpm --filter @codent/core run validate:session-persist-integrity
 */

/* eslint-disable no-undef */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  SessionPersistence,
  SessionService,
  SessionStore,
  UsageTracker,
  promptTokensOf,
  clearCoreEnv,
  createSessionSyncTracker,
  registerCoreEnv,
  saveSessionUIMessages,
} from "../dist/dev.mjs";

import { fakeModeState } from "./helpers/mode-state.mjs";

const files = new Map();

// 1x1 red pixel PNG.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/**
 * Media writes are *parked* rather than delayed: the env holds their resolvers so a
 * test can complete them in an explicit order. This is what makes the P0-1 race a
 * deterministic assertion instead of a timing coincidence — releasing them
 * newest-first forces the older snapshot to be the last one assigned, which is the
 * exact interleaving that used to rewind the session.
 */
let parkedMediaWrites = [];

/**
 * Await `promises` while releasing parked media writes newest-first.
 *
 * Polls instead of returning early: the first persist's dehydrate reaches its
 * parked write asynchronously, so a helper that gave up when nothing was parked
 * yet would deadlock the awaited persists. Whenever writes are parked they are
 * released newest-first, which is what discriminates the two orderings.
 */
async function settleReleasingNewestFirst(promises) {
  let settled = false;
  const all = Promise.all(promises).then((value) => {
    settled = true;
    return value;
  });
  while (!settled) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (parkedMediaWrites.length === 0) continue;
    const parked = parkedMediaWrites;
    parkedMediaWrites = [];
    for (let j = parked.length - 1; j >= 0; j--) parked[j]();
  }
  return all;
}

function setupEnv(options = {}) {
  clearCoreEnv();
  files.clear();
  parkedMediaWrites = [];

  const parkMedia = options.parkMediaWrites ?? false;
  const failWrites = options.failWrites ?? false;

  registerCoreEnv({
    rootPath: "/mock",
    getPlatform: async () => "linux",
    getArch: async () => "arm64",
    getEnv: async () => ({}),
    homedir: async () => "/mock",
    base64Decode: (b64) => new TextEncoder().encode(Buffer.from(b64, "base64").toString("binary")),
    base64Encode: (bytes) => Buffer.from(bytes).toString("base64"),
    path: {
      join: (...parts) => parts.join("/"),
      dirname: (p) => {
        const i = p.lastIndexOf("/");
        return i <= 0 ? "/" : p.slice(0, i);
      },
      basename: (p, ext) => {
        const base = p.split("/").pop() ?? p;
        return ext && base.endsWith(ext) ? base.slice(0, -ext.length) : base;
      },
      extname: (p) => {
        const base = p.split("/").pop() ?? p;
        const i = base.lastIndexOf(".");
        return i < 0 ? "" : base.slice(i);
      },
      resolve: (...parts) => `/${parts.join("/")}`,
      normalize: (p) => p.replace(/\/+/g, "/"),
      isAbsolute: (p) => p.startsWith("/"),
      getSep: () => "/",
      parse: (p) => {
        const base = p.split("/").pop() ?? p;
        const i = base.lastIndexOf(".");
        return {
          root: "/",
          dir: p.slice(0, p.lastIndexOf("/")) || "/",
          base,
          ext: i < 0 ? "" : base.slice(i),
          name: i < 0 ? base : base.slice(0, i),
        };
      },
    },
    fs: {
      async readFile(p) {
        const content = files.get(p);
        if (content === undefined) throw new Error(`ENOENT: ${p}`);
        return content;
      },
      async writeFile(p, content) {
        if (p.includes(".agents/media/") && parkMedia) {
          await new Promise((resolve) => parkedMediaWrites.push(resolve));
        }
        if (failWrites && p.includes(".agents/sessions/")) {
          throw new Error("ENOSPC: mock disk full");
        }
        files.set(p, content instanceof Uint8Array ? content : String(content));
      },
      async appendFile(p, content) {
        const prev = files.get(p);
        files.set(p, (prev ?? "") + String(content));
      },
      async mkdir() {},
      async exists(p) {
        if (files.has(p)) return true;
        const prefix = p.endsWith("/") ? p : `${p}/`;
        return [...files.keys()].some((k) => k === p || k.startsWith(prefix));
      },
      async readdir() {
        const names = new Set();
        for (const key of files.keys()) {
          const rest = key.slice(".agents/sessions/".length);
          if (!key.startsWith(".agents/sessions/") || rest.includes("/")) continue;
          names.add(rest);
        }
        return [...names].map((name) => ({ name, type: "file" }));
      },
      async remove(p) {
        files.delete(p);
      },
      async stat(p) {
        if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
        return { size: String(files.get(p) ?? "").length, isFile: true, isDirectory: false };
      },
    },
    runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    fetch: async () => new Response("", { status: 200 }),
  });
}

function textMessage(id, text) {
  return { id, role: "user", parts: [{ type: "text", content: text }], createdAt: new Date(1) };
}

/** A message whose persist must extract a base64 image → an awaited media write. */
function imageMessage(id) {
  return {
    id,
    role: "user",
    parts: [
      { type: "image", source: { type: "data", value: `data:image/png;base64,${TINY_PNG_BASE64}` }, metadata: {} },
    ],
    createdAt: new Date(1),
  };
}

function newService() {
  const store = new SessionStore();
  const service = new SessionService();
  service.setStore(store, { modelStyle: "openai", model: "test-model" });
  const data = service.ensureSessionData();
  data.name = "gate"; // skip auto-title so only the persist path is exercised
  return { store, service, data };
}

// ---------------------------------------------------------------------------
// 1. Persists are serialized in call order (P0-1)
// ---------------------------------------------------------------------------
{
  setupEnv({ parkMediaWrites: true });
  const { store, service } = newService();

  // Save A carries an image, so its dehydrate awaits a parked media write. Save B
  // is dispatched immediately after with a longer, plain transcript. Releasing the
  // parked writes newest-first makes the *older* snapshot land last — the exact
  // interleaving that used to leave A's shorter list in `data.uiMessages` and make
  // the store rewrite the log, physically dropping B's appended tail.
  const a = service.persistSession({
    usage: new UsageTracker(),
    getTodoManager: () => null,
    uiMessages: [imageMessage("m1")],
  });
  const b = service.persistSession({
    usage: new UsageTracker(),
    getTodoManager: () => null,
    uiMessages: [imageMessage("m1"), textMessage("m2", "mid"), textMessage("m3", "later")],
  });

  const results = await settleReleasingNewestFirst([a, b]);
  assert.deepEqual(results, [true, true], "both serialized persists report success");

  const data = service.getSessionData();
  assert.deepEqual(
    data.uiMessages.map((m) => m.id),
    ["m1", "m2", "m3"],
    "the newest snapshot wins — an out-of-order older persist must not clobber it"
  );

  const reloaded = await store.load(data.id);
  assert.deepEqual(
    reloaded.uiMessages.map((m) => m.id),
    ["m1", "m2", "m3"],
    "disk matches the newest snapshot (no rewind, no deleted tail)"
  );
}

// ---------------------------------------------------------------------------
// 2. A failed save is not marked persisted (P0-2)
// ---------------------------------------------------------------------------
{
  setupEnv({ failWrites: true });
  const { service } = newService();
  const messages = [textMessage("m1", "hello")];

  const failed = await service.persistSession({
    usage: new UsageTracker(),
    getTodoManager: () => null,
    uiMessages: messages,
  });
  assert.equal(failed, false, "a failed write reports failure to the caller");

  // Retry with the same content: it must be attempted again, not skipped. The gate
  // is that the retry succeeds once IO recovers.
  setupEnv({ failWrites: false });
  const { store, service: service2, data: data2 } = newService();
  data2.name = "gate";
  const ok = await service2.persistSession({
    usage: new UsageTracker(),
    getTodoManager: () => null,
    uiMessages: messages,
  });
  assert.equal(ok, true, "same content persists again after a failure (not deduped away)");
  const reloaded = await store.load(data2.id);
  assert.deepEqual(
    reloaded.uiMessages.map((m) => m.id),
    ["m1"],
    "retry converged on disk"
  );
}

// ---------------------------------------------------------------------------
// 3. An empty list is never written
// ---------------------------------------------------------------------------
{
  setupEnv();
  const { store, service, data } = newService();

  await service.persistSession({
    usage: new UsageTracker(),
    getTodoManager: () => null,
    uiMessages: [textMessage("m1", "keep me")],
  });

  const stray = await service.persistSession({ usage: new UsageTracker(), getTodoManager: () => null, uiMessages: [] });
  assert.equal(stray, false, "an empty persist reports failure");
  assert.deepEqual(
    (await store.load(data.id)).uiMessages.map((m) => m.id),
    ["m1"],
    "an empty array must not erase the transcript"
  );
}

// ---------------------------------------------------------------------------
// 4. The sync tracker is only marked on a write that landed (P0-2, host level)
// ---------------------------------------------------------------------------
{
  setupEnv({ failWrites: true });
  const store = new SessionStore();
  const service = new SessionService();
  service.setStore(store, { modelStyle: "openai", model: "test-model" });
  const data = service.ensureSessionData();
  data.name = "gate";

  const tracker = createSessionSyncTracker();
  const host = {
    usage: new UsageTracker(),
    getTodoManager: () => null,
    planMode: { getPhase: () => "off", getState: () => null },
    getModeState: () => fakeModeState(),
    isAutoModeEnabled: () => false,
    setAutoModeEnabled: () => {},
    getReasoningEffort: () => undefined,
    session: service,
    emitEvent: () => {},
    clearQueuedMessages: () => {},
    syncInteractionStateFromUIMessages: () => {},
  };

  const messages = [textMessage("m1", "hello")];
  await saveSessionUIMessages(host, messages, tracker);
  assert.equal(
    tracker.getSnapshot(),
    null,
    "a failed write must not be recorded as persisted (otherwise the retry is suppressed)"
  );
  assert.equal(tracker.shouldPersist(messages, { reason: "pump-complete" }), true, "retry is not deduped away");
}

// ---------------------------------------------------------------------------
// 5. A successful host-level save marks the snapshot
// ---------------------------------------------------------------------------
{
  setupEnv({});
  const store = new SessionStore();
  const service = new SessionService();
  service.setStore(store, { modelStyle: "openai", model: "test-model" });
  const data = service.ensureSessionData();
  data.name = "gate";

  const tracker = createSessionSyncTracker();
  const host = {
    usage: new UsageTracker(),
    getTodoManager: () => null,
    planMode: { getPhase: () => "off", getState: () => null },
    getModeState: () => fakeModeState(),
    isAutoModeEnabled: () => false,
    setAutoModeEnabled: () => {},
    getReasoningEffort: () => undefined,
    session: service,
    emitEvent: () => {},
    clearQueuedMessages: () => {},
    syncInteractionStateFromUIMessages: () => {},
  };

  const messages = [textMessage("m1", "hello")];
  await saveSessionUIMessages(host, messages, tracker);
  assert.notEqual(tracker.getSnapshot(), null, "a landed write marks the snapshot");
  assert.equal(
    tracker.shouldPersist(messages, { reason: "pump-complete" }),
    false,
    "same content after a successful save is a no-op"
  );
  assert.deepEqual(
    (await store.load(data.id)).uiMessages.map((m) => m.id),
    ["m1"],
    "content on disk"
  );
}

// ---------------------------------------------------------------------------
// 6. Auto-title waits for a first user message (no empty-prompt side call)
// ---------------------------------------------------------------------------
{
  setupEnv();
  const store = new SessionStore();
  const service = new SessionService();
  service.setStore(store, { modelStyle: "openai", model: "test-model" });
  // Deliberately keep the default "New Session" name: that is the state `/new` leaves
  // a fresh session in, and what arms the auto-title path.
  const data = service.ensureSessionData();
  assert.equal(data.name, "New Session", "a fresh session starts on the placeholder name");

  // A null adapter keeps the LLM out of the test: the fallback title is the first 50 chars
  // of the user text, so the *name* proves the path ran, and the call count proves whether
  // it ran at all. On the pre-fix code the state-only persists below each invoked this
  // resolver — the title call was made with an empty prompt.
  let adapterCalls = 0;
  const resolveTextAdapter = async () => {
    adapterCalls += 1;
    return null;
  };
  const persist = (uiMessages) =>
    service.persistSession({
      usage: new UsageTracker(),
      getTodoManager: () => null,
      resolveTextAdapter,
      uiMessages,
    });
  // The title write is fire-and-forget inside a `.then`, so give it a turn to land.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  // state-only persists carry no `uiMessages` at all (this is what a new-session mode
  // reset queues); a stray empty list is the same "nothing to title" case. Neither may reach
  // the side LLM.
  await persist(undefined);
  await persist([]);
  await settle();
  assert.equal(adapterCalls, 0, "no title call without a first user message");
  assert.equal(data.name, "New Session", "the empty session keeps its placeholder name");

  // The same fresh session, now carrying a first user message: the title path runs once.
  await persist([textMessage("m1", "hello there")]);
  await settle();
  assert.equal(adapterCalls, 1, "a first user message triggers exactly one title call");
  assert.equal(data.name, "hello there", "the adapter-less fallback names the session");
  assert.equal((await store.load(data.id)).name, "hello there", "the fallback title reached disk");
}

// ---------------------------------------------------------------------------
// 7. A session reaches disk only on its first content save
// ---------------------------------------------------------------------------
{
  setupEnv();
  const store = new SessionStore();
  const service = new SessionService();
  service.setStore(store, { modelStyle: "openai", model: "test-model" });
  const data = service.ensureSessionData();
  data.name = "gate"; // keep the auto-title path out of this block
  const sessionFiles = () => [...files.keys()].filter((p) => p.endsWith(".session.jsonl"));

  // State-only persists — `/new`'s mode resets, state-only persists, a mode / effort /
  // model toggle — must not create a file for a session with no content yet. Old code: each one
  // wrote the log, leaving an empty "New Session" on disk (and a ghost row in `/resume`).
  await service.persistSession({ usage: new UsageTracker(), getTodoManager: () => null });
  await service.persistSession({ usage: new UsageTracker(), getTodoManager: () => null, uiMessages: [] });
  assert.deepEqual(sessionFiles(), [], "no session file before the first content save");

  // The first save that carries a message creates the file — and the state the earlier
  // writes computed rides along with it.
  const wrote = await service.persistSession({
    usage: new UsageTracker(),
    getTodoManager: () => null,
    uiMessages: [textMessage("m1", "hello")],
  });
  assert.equal(wrote, true, "the first content save reports success");
  assert.equal(sessionFiles().length, 1, "the content save creates the session file");
  assert.deepEqual(
    (await store.load(data.id)).uiMessages.map((m) => m.id),
    ["m1"],
    "the message is on disk"
  );

  // A later empty write cannot blank the file either: there is no in-place clear.
  const strayEmpty = await service.persistSession({
    usage: new UsageTracker(),
    getTodoManager: () => null,
    uiMessages: [],
  });
  assert.equal(strayEmpty, false, "an empty write on an existing file is refused");
  assert.deepEqual(
    (await store.load(data.id)).uiMessages.map((m) => m.id),
    ["m1"],
    "the existing file keeps its transcript"
  );
}

// ---------------------------------------------------------------------------
// 8. A resume keeps the EXACT lifetime cache-hit ratio (per-sample billed prompt)
//
// `billedInputTotal` is summed per sample. Re-deriving it from the aggregate at restore time
// applies the convention heuristic to totals, which only agrees while every sample used the same
// convention — one session can hold both (a gateway switched mid-run), and `/usage`'s cache hit
// then changed across a resume. The exact count is persisted beside the aggregate.
// ---------------------------------------------------------------------------
{
  setupEnv();
  const { service } = newService();
  const live = new UsageTracker();
  // inclusive sample (cache ⊆ input), then an exclusive one (disjoint).
  live.updateWindowUsage({ inputTokens: 1000, outputTokens: 10, totalTokens: 0, cacheReadTokens: 400 });
  live.updateWindowUsage({ inputTokens: 100, outputTokens: 10, totalTokens: 0, cacheReadTokens: 900 });

  await service.persistSession({
    usage: live,
    getTodoManager: () => null,
    uiMessages: [textMessage("m1", "hi")],
  });
  const persisted = service.getSessionData();
  assert.equal(
    persisted.billedInputTokens,
    live.getBilledInputTokens(),
    "the exact per-sample billed prompt is persisted"
  );

  const resumed = new UsageTracker();
  service.adoptRestoredSession({ session: persisted, uiMessages: [] }, { usage: resumed, todoManager: null });
  assert.equal(resumed.getBilledInputTokens(), live.getBilledInputTokens(), "restore carries it over");
  assert.equal(resumed.getCacheHitRatio(), live.getCacheHitRatio(), "…so the cache hit is identical after a resume");

  // An old session (persisted before the field existed) still restores, degrading to the aggregate
  // reading instead of failing.
  const legacy = { ...persisted };
  delete legacy.billedInputTokens;
  const legacyUsage = new UsageTracker();
  service.adoptRestoredSession({ session: legacy, uiMessages: [] }, { usage: legacyUsage, todoManager: null });
  assert.equal(
    legacyUsage.getBilledInputTokens(),
    promptTokensOf(legacy.usage),
    "an old session falls back to the aggregate reading"
  );
}

// ---------------------------------------------------------------------------
// 9. A restore freezes writes until adoption, and adoption releases ONE level
// ---------------------------------------------------------------------------
//
// The target's model/effort are applied to the host BEFORE the target transcript is adopted. At
// that moment `getSessionData()` still names the LEAVING session, so an unguarded persist wrote the
// target's selection into the departure's file. The pause is nesting-safe: adoption releases only
// the restore's own level, not every level an outer owner may hold.
{
  setupEnv();
  const { service, data } = newService();
  data.name = "pause-gate"; // skip auto-title
  const input = () => ({
    usage: new UsageTracker(),
    todoManager: null,
    uiMessages: [textMessage("m1", "hi")],
  });

  service.pausePersist();
  service.pausePersist();
  assert.equal(await service.persistSession(input()), false, "a paused restore refuses writes at dispatch");

  const target = { ...data, id: "ses_pause_target", name: "target" };
  service.adoptRestoredSession({ session: target, uiMessages: [] }, { usage: new UsageTracker(), todoManager: null });
  assert.equal(
    await service.persistSession(input()),
    false,
    "adoption releases its own level only — an outer pause still holds"
  );

  service.resumePersist();
  assert.equal(await service.persistSession(input()), true, "after the outer release writes land again");
}

// ---------------------------------------------------------------------------
// 10. Every transcript write decision is a bus event (debuggability)
//
// The timeline used to be silent about persistence: a long `task` batch could leave the session
// file untouched for ~25 minutes and only `stat` revealed it. `SessionPersistence` now emits
// `session:persist` for BOTH outcomes — a landed write and the fingerprint short-circuit — so the
// log answers "was the transcript on disk at this point" without watching mtime.
// ---------------------------------------------------------------------------
{
  setupEnv();
  const store = new SessionStore();
  const service = new SessionService();
  service.setStore(store, { modelStyle: "openai", model: "test-model" });
  const data = service.ensureSessionData();
  data.name = "persist-row";

  const events = [];
  const host = {
    usage: new UsageTracker(),
    getTodoManager: () => null,
    planMode: { getPhase: () => "off", getState: () => null },
    getModeState: () => fakeModeState(),
    isAutoModeEnabled: () => false,
    setAutoModeEnabled: () => {},
    getReasoningEffort: () => undefined,
    session: service,
    emitEvent: (type, payload, options) => events.push({ type, payload, options }),
    clearQueuedMessages: () => {},
    syncInteractionStateFromUIMessages: () => {},
  };
  const persistence = new SessionPersistence(host);
  const messages = [textMessage("m1", "hello")];

  assert.equal(await persistence.maybeSave(messages, "pump-complete"), true, "the first save lands");
  assert.ok(
    events.some(
      (event) =>
        event.type === "session:persist" &&
        event.payload?.reason === "pump-complete" &&
        event.payload?.written === true &&
        typeof event.payload?.durationMs === "number"
    ),
    "a landed write emits session:persist { reason, written, durationMs }"
  );

  assert.equal(persistence.maybeSave(messages, "pump-complete"), undefined, "same content is a no-op");
  assert.ok(
    events.some(
      (event) => event.type === "session:persist" && event.payload?.written === false && event.payload?.skipped === true
    ),
    "the fingerprint short-circuit is recorded as skipped, not as a silent success"
  );
}

// ---------------------------------------------------------------------------
// 11. Auto-title only reports success after the title write lands; a failed save rolls the name
//     back and emits `session:title{ok:false}`.
// ---------------------------------------------------------------------------
{
  setupEnv();
  const store = new SessionStore();
  let failTitleSave = false;
  const wrapped = new Proxy(store, {
    get(target, prop) {
      if (prop === "save") {
        return async (session) => {
          if (failTitleSave) throw new Error("title disk full");
          return target.save(session);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const service = new SessionService();
  service.setStore(wrapped, { modelStyle: "openai", model: "test-model" });
  const data = service.ensureSessionData();
  data.name = "New Session";

  let releaseAdapter;
  const adapterGate = new Promise((resolve) => {
    releaseAdapter = resolve;
  });
  const titleEvents = [];
  const resolvedNames = [];
  const saveErrors = [];
  await service.persistSession({
    usage: new UsageTracker(),
    getTodoManager: () => null,
    resolveTextAdapter: async () => {
      await adapterGate;
      return null;
    },
    onTitleResolved: (name) => resolvedNames.push(name),
    emitSessionTitle: (payload) => titleEvents.push(payload),
    emitEvent: (type, payload) => {
      if (type === "session:save-error") saveErrors.push(payload);
    },
    uiMessages: [textMessage("m1", "hello there")],
  });
  // Main transcript is on disk now. Fail ONLY the title write, then let the title resolve.
  failTitleSave = true;
  releaseAdapter();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(data.name, "New Session", "a failed title write rolls the in-memory title back");
  assert.deepEqual(resolvedNames, [], "a failed title write does not broadcast a display-name success");
  assert.ok(
    titleEvents.some((event) => event.ok === false && /could not be saved/i.test(event.error ?? "")),
    "the title event reports the save failure"
  );
  assert.equal(
    titleEvents.some((event) => event.ok === true),
    false,
    "no contradictory ok:true row is emitted when the save failed"
  );
  assert.ok(
    saveErrors.some((event) => event.target === "session-title"),
    "the unified save path reports the title write failure as session:save-error"
  );
}

// ---------------------------------------------------------------------------
// 12. A critical write block emits session:save-error and is lifted by the next adoption (or an
//     explicit unblock); it is never a silent permanent read-only latch.
// ---------------------------------------------------------------------------
{
  setupEnv();
  const store = new SessionStore();
  const service = new SessionService();
  service.setStore(store, { modelStyle: "openai", model: "test-model" });
  const data = service.ensureSessionData();
  data.name = "block-gate";
  const usage = new UsageTracker();
  await service.persistSession({ usage, getTodoManager: () => null, uiMessages: [textMessage("m1", "first")] });

  const events = [];
  const host = {
    usage,
    getTodoManager: () => null,
    planMode: { getPhase: () => "off", getState: () => null },
    getModeState: () => fakeModeState(),
    isAutoModeEnabled: () => false,
    setAutoModeEnabled: () => {},
    getReasoningEffort: () => undefined,
    session: service,
    emitEvent: (type, payload) => events.push({ type, payload }),
    clearQueuedMessages: () => {},
    syncInteractionStateFromUIMessages: () => {},
  };
  const persistence = new SessionPersistence(host);
  persistence.blockWrites("critical step failed", new Error("inconsistent transcript"));
  assert.ok(
    events.some(
      (event) =>
        event.type === "session:save-error" &&
        /critical step failed/.test(event.payload?.error ?? "") &&
        /inconsistent transcript/.test(event.payload?.error ?? "")
    ),
    "blocking writes reports a session:save-error with the reason and error"
  );
  assert.equal(
    await service.persistSession({
      usage,
      getTodoManager: () => null,
      uiMessages: [textMessage("m1", "first"), textMessage("m2", "blocked")],
      sessionId: data.id,
    }),
    false,
    "writes are refused while blocked"
  );
  service.setSessionData({ ...data });
  assert.equal(
    await service.persistSession({
      usage,
      getTodoManager: () => null,
      uiMessages: [textMessage("m1", "first"), textMessage("m2", "after adopt")],
      sessionId: data.id,
    }),
    true,
    "the next session adoption clears the write block"
  );
  persistence.blockWrites("second failure", new Error("again"));
  service.unblockPersist();
  assert.equal(
    await service.persistSession({
      usage,
      getTodoManager: () => null,
      uiMessages: [textMessage("m1", "first"), textMessage("m2", "after explicit unblock")],
      sessionId: data.id,
    }),
    true,
    "unblockPersist is the explicit recovery path"
  );
}

// ---------------------------------------------------------------------------
// 13. Dispatch-time identity gates thunks too: an old transcript write cannot overwrite a
//     same-id adopted session even with the `session-switch` allowance.
// ---------------------------------------------------------------------------
{
  const saved = [];
  const fakeStore = {
    create: (options) => ({
      id: "ses_gate",
      name: "Gate",
      version: 7,
      modelStyle: options.modelStyle,
      model: options.model,
      uiMessages: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      todos: [],
      createdAt: 1,
      updatedAt: 1,
    }),
    branchFrom: (source) => ({ ...source, id: "ses_gate_branch" }),
    save: async (session) => {
      saved.push({ id: session.id, messages: session.uiMessages.map((m) => m.id) });
    },
    load: async () => null,
    list: async () => [],
    getLatest: async () => null,
    getLatestEmpty: async () => null,
    reserveSession: async () => {},
    releaseReservation: async () => {},
    exists: async () => true,
    isDeleted: () => false,
    assertUnlocked: async () => {},
    delete: async () => false,
    markDeleting: () => {},
    unmarkDeleting: () => {},
    clearCache: () => {},
    getEnv: () => ({ rootPath: "/tmp/opencode/persist-gate", path: { join: (...parts) => parts.join("/") } }),
  };
  const service = new SessionService();
  service.setStore(fakeStore, { modelStyle: "openai", model: "m" });
  const oldSession = {
    id: "ses_gate",
    name: "old",
    uiMessages: [textMessage("old-1", "old transcript")],
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    todos: [],
  };
  service.setSessionData(oldSession);
  let epochCurrent = true;
  const capturedEpoch = { isCurrent: () => epochCurrent, isStable: () => false };
  const oldUsage = new UsageTracker();
  assert.equal(
    await service.persistSession(
      () => ({ usage: oldUsage, getTodoManager: () => null, uiMessages: oldSession.uiMessages, epoch: capturedEpoch }),
      { sessionId: oldSession.id, epoch: capturedEpoch, allowDuringSwitch: "session-switch" }
    ),
    true,
    "the explicit leaving-flush allowance still writes while the epoch is current"
  );
  // Same-id /resume adopts a new SessionData object and advances the generation (epoch stale).
  const newSession = {
    id: "ses_gate",
    name: "new",
    uiMessages: [textMessage("new-1", "adopted transcript")],
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    todos: [],
  };
  service.setSessionData(newSession);
  epochCurrent = false;
  saved.length = 0;
  assert.equal(
    await service.persistSession(
      () => ({ usage: oldUsage, getTodoManager: () => null, uiMessages: oldSession.uiMessages, epoch: capturedEpoch }),
      { sessionId: oldSession.id, epoch: capturedEpoch, allowDuringSwitch: "session-switch" }
    ),
    false,
    "the same-id old transcript write is refused after adoption"
  );
  assert.deepEqual(saved, [], "the stale transcript never reaches the target's log");

  // A thunk resolving a fresh stable epoch must not bypass the epoch captured at dispatch.
  let thunkRan = false;
  const freshEpoch = { isCurrent: () => true, isStable: () => true };
  const rejected = await service.persistSession(
    () => {
      thunkRan = true;
      return { usage: oldUsage, getTodoManager: () => null, uiMessages: newSession.uiMessages, epoch: freshEpoch };
    },
    { sessionId: newSession.id, epoch: { isCurrent: () => true, isStable: () => false } }
  );
  assert.equal(rejected, false, "a thunk dispatched during an unstable switch is refused at entry");
  assert.equal(thunkRan, false, "the entry check runs without resolving the thunk's late input");
  assert.deepEqual(saved, [], "no overwrite landed");
}

// ---------------------------------------------------------------------------
// 14. Title usage accounting uses the stable epoch predicate (no isCurrent fallback).
// ---------------------------------------------------------------------------
{
  const source = readFileSync(new URL("../src/managers/services/session-service.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /epochIsCurrent/, "the epoch-only fallback is gone");
  assert.match(
    source,
    /if \(queryUsage && !this\.closed && epochIsStable\(epoch\)\)/,
    "title usage accounting checks epoch stability, not just session currency"
  );
}

console.log("session-persist-integrity validation passed");
