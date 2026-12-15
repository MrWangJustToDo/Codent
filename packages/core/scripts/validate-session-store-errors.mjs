/**
 * SessionStore.save must reject on IO failure so SessionService can emit
 * `session:save-error`. The per-session lock chain must stay healthy after a
 * failure so later saves still run.
 *
 * Run: pnpm --filter @codent/core run validate:session-store-errors
 */

import assert from "node:assert/strict";
import { join } from "node:path";

import { clearCoreEnv, registerCoreEnv, SessionCatalog, SessionStore } from "../dist/dev.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const files = new Map();
let failWrites = false;
let failRemoves = false;

function setupEnv() {
  clearCoreEnv();
  files.clear();
  failWrites = false;
  failRemoves = false;

  registerCoreEnv({
    rootPath: "/mock",
    getPlatform: async () => "linux",
    getArch: async () => "arm64",
    getEnv: async () => ({}),
    homedir: async () => "/mock",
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
      resolve: (...parts) => join("/", ...parts),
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
        if (failWrites) throw new Error("ENOSPC: mock disk full");
        files.set(p, typeof content === "string" ? content : String(content));
      },
      async appendFile(p, content) {
        if (failWrites) throw new Error("ENOSPC: mock disk full");
        const prev = files.get(p) ?? "";
        files.set(p, prev + (typeof content === "string" ? content : String(content)));
      },
      async mkdir() {},
      async exists(p) {
        if (files.has(p)) return true;
        const prefix = p.endsWith("/") ? p : `${p}/`;
        return [...files.keys()].some((k) => k === p || k.startsWith(prefix));
      },
      async readdir(p) {
        const prefix = p.endsWith("/") ? p : `${p}/`;
        const names = new Set();
        for (const key of files.keys()) {
          if (key.startsWith(prefix)) {
            const rest = key.slice(prefix.length);
            const name = rest.includes("/") ? rest.slice(0, rest.indexOf("/")) : rest;
            if (name) names.add(name);
          }
        }
        return [...names].map((name) => ({ name, type: name.endsWith(".session.jsonl") ? "file" : "directory" }));
      },
      async remove(p) {
        if (failRemoves) throw new Error("EBUSY: mock remove failed");
        files.delete(p);
      },
      async stat(p) {
        if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
        // `mtime` is read by the cross-process lock TTL (`readFreshLock`); without it every lock
        // probe threw and read as "absent".
        return { size: String(files.get(p)).length, isFile: true, isDirectory: false, mtime: new Date() };
      },
    },
    runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    fetch: async () => new Response("", { status: 200 }),
  });
}

setupEnv();
const store = new SessionStore();
const session = store.create({ modelStyle: "openai", model: "test-model", name: "t1" });

failWrites = true;
await assert.rejects(() => store.save(session), /ENOSPC|disk full/, "save() must reject when IO fails");

failWrites = false;
session.name = "after-failure";
await store.save(session);
const loaded = await store.load(session.id);
assert.ok(loaded, "save after failure must still work (lock chain healthy)");
assert.equal(loaded.name, "after-failure");

// ----------------------------------------------------------------------------
// getLatestEmpty: only sessions without user messages are reusable, and the
// most recently updated one wins (drives empty-session reuse on startup).
// ----------------------------------------------------------------------------
{
  const oldEmpty = store.create({ modelStyle: "openai", model: "m", name: "old-empty" });
  await store.save(oldEmpty);
  await sleep(3);

  const used = store.create({ modelStyle: "openai", model: "m", name: "used" });
  used.uiMessages = [{ id: "u1", role: "user", parts: [{ type: "text", content: "hi" }] }];
  await store.save(used);
  await sleep(3);

  const newEmpty = store.create({ modelStyle: "openai", model: "m", name: "new-empty" });
  await store.save(newEmpty);

  const reusable = await store.getLatestEmpty();
  assert.ok(reusable, "must find a reusable empty session");
  assert.equal(reusable.id, newEmpty.id, "most recently updated empty session wins");
  assert.equal(reusable.uiMessages.length, 0);

  // A session that has user messages is never returned.
  const onlyUsed = await store.getLatestEmpty();
  assert.notEqual(onlyUsed.id, used.id);
}

// ----------------------------------------------------------------------------
// reserveSession: a concurrently reused empty session must be skipped by
// getLatestEmpty until its reservation window expires (cross-process guard),
// and reservation is a no-op for sessions that already have user messages.
// ----------------------------------------------------------------------------
{
  const candidate = store.create({ modelStyle: "openai", model: "m", name: "reserved-candidate" });
  await store.save(candidate);

  // Reserve hides the session from getLatestEmpty.
  await store.reserveSession(candidate.id);
  const afterReserve = await store.getLatestEmpty();
  assert.ok(afterReserve, "another reusable empty session must still be found");
  assert.notEqual(afterReserve.id, candidate.id, "reserved session must not be selected");

  // Reservation persists to disk (survives a fresh store instance).
  const fresh = new SessionStore();
  const viaFresh = await fresh.getLatestEmpty();
  assert.notEqual(viaFresh.id, candidate.id, "reservation must be visible across store instances");

  // Expiring the reservation makes the session reusable again (crash self-heal).
  const loaded = await store.load(candidate.id);
  loaded.reservedAt = Date.now() - 6 * 60 * 1000; // older than the 5-min window
  // The mock CoreEnv FS is in-memory (zero latency): without a real clock gap,
  // this save can land in the same millisecond as earlier empty-session saves.
  // list() sorts by updatedAt and V8's stable sort keeps readdir (insertion)
  // order on ties, so an older empty session can beat `candidate`. Sleep past
  // the ms boundary so candidate's updatedAt is strictly the newest.
  await sleep(2);
  await store.save(loaded);
  const afterExpiry = await store.getLatestEmpty();
  assert.equal(afterExpiry.id, candidate.id, "expired reservation must be selectable again");

  // Reserve is a no-op once the session has user messages.
  const usedReserve = store.create({ modelStyle: "openai", model: "m", name: "used-reserve" });
  usedReserve.uiMessages = [{ id: "u1", role: "user", parts: [{ type: "text", content: "hi" }] }];
  await store.save(usedReserve);
  await store.reserveSession(usedReserve.id);
  const loadedUsed = await store.load(usedReserve.id);
  assert.equal(loadedUsed.reservedAt, undefined, "reserve must not touch used sessions");
}

// A failed `delete` must lift its tombstone. The tombstone is process-permanent, so leaving it
// behind made a session that STILL EXISTS on disk unreadable and unwritable for the rest of the
// process — and silently: later saves are refused (not failed), so no `session:save-error` fired.
{
  const doomed = store.create({ modelStyle: "openai", model: "test-model", name: "delete-failure" });
  doomed.uiMessages = [{ id: "d1", role: "user", parts: [{ type: "text", content: "hi" }] }];
  await store.save(doomed);

  failRemoves = true;
  await assert.rejects(() => store.delete(doomed.id), /EBUSY/, "a failed removal rejects");
  assert.equal(store.isDeleted(doomed.id), false, "the tombstone is lifted when the file survives");
  failRemoves = false;

  doomed.uiMessages.push({ id: "d2", role: "user", parts: [{ type: "text", content: "still writable" }] });
  await store.save(doomed);
  const reloaded = await store.load(doomed.id);
  assert.equal(reloaded?.uiMessages?.length, 2, "the session is still readable and writable after the failure");
}

// A refusal BEFORE the removal (the log is held by another process) must lift the tombstone too.
// `deleteSession` pre-marks the id to close the adopt window before teardown, so a lock taken by a
// concurrent `/resume` in that gap used to leave a session that still exists on disk permanently
// unreadable AND unwritable in this process — with no `session:save-error`, because saves are
// refused rather than failed.
{
  const held = store.create({ modelStyle: "openai", model: "test-model", name: "lock-refusal" });
  held.uiMessages = [{ id: "l1", role: "user", parts: [{ type: "text", content: "hi" }] }];
  await store.save(held);

  const logPath = `.agents/sessions/${held.id}.session.jsonl`;
  files.set(
    `.agents/sessions/${held.id}.session.lock`,
    JSON.stringify({ owner: "other-host", instance: "other-instance", pid: process.pid, since: Date.now() })
  );

  // The pre-mark the delete command performs before tearing the live agent down.
  store.markDeleting(held.id);
  await assert.rejects(
    () => store.delete(held.id),
    /open in another process/i,
    "a held lock refuses the delete (asserted on the message, not the error class name)"
  );
  assert.equal(store.isDeleted(held.id), false, "the tombstone is lifted when the delete is refused");
  assert.equal(files.has(logPath), true, "the log is untouched");

  files.delete(`.agents/sessions/${held.id}.session.lock`);
  await store.save(held);
  assert.ok(await store.load(held.id), "the session is readable and writable again");
}

// A live delete whose teardown/hook throws must also lift the tombstone. The pre-mark happens
// BEFORE `onBeforeDestroy` / `holdLock` / `destroy`; leaving it behind made a session that still
// existed on disk permanently unreadable and unwritable.
{
  const catalog = SessionCatalog.fromStore(store);
  const cases = [
    {
      label: "onBeforeDestroy throws",
      hooks: () => ({
        onBeforeDestroy: () => {
          throw new Error("hook failed");
        },
        destroy: async () => {},
      }),
      pattern: /hook failed/,
      retained: false,
    },
    {
      label: "holdLock throws",
      hooks: () => ({
        holdLock: () => {
          throw new Error("hold lock failed");
        },
        destroy: async () => {},
      }),
      pattern: /hold lock failed/,
      retained: false,
    },
    {
      label: "destroy throws",
      hooks: () => ({
        destroy: async () => {
          throw new Error("destroy failed");
        },
      }),
      pattern: /destroy failed/,
      retained: true,
    },
  ];
  for (const [index, entry] of cases.entries()) {
    const live = store.create({ modelStyle: "openai", model: "test-model", name: `live-delete-fail-${index}` });
    live.uiMessages = [{ id: `ld-${index}`, role: "user", parts: [{ type: "text", content: "hello" }] }];
    await store.save(live);
    let released = 0;
    const hooks = {
      ...entry.hooks(live.id),
      releaseLock: async () => {
        released += 1;
      },
    };
    await assert.rejects(() => catalog.deleteSession(live.id, hooks), entry.pattern, entry.label);
    assert.equal(store.isDeleted(live.id), false, `${entry.label}: tombstone is rolled back`);
    assert.equal(
      released,
      entry.retained ? 1 : 0,
      `${entry.label}: the held lock is released in finally only when holdLock succeeded`
    );
    live.uiMessages.push({ id: `ld-${index}-after`, role: "user", parts: [{ type: "text", content: "after" }] });
    await store.save(live);
    assert.ok(await store.load(live.id), `${entry.label}: the surviving session is still readable and writable`);
  }
}

console.log("session-store-errors validation passed");
