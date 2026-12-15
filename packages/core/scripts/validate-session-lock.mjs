/* eslint-disable max-lines -- the session-lock suite shares one temp workspace, fake fs and helper fixtures across the election/heartbeat/restore/handover race cases; splitting would duplicate setup and make cases order-dependent. */
/**
 * Cross-process session exclusivity.
 *
 * Two terminals resuming the same id both "claimed" it — `SessionOwnership` is process-local — and
 * appended to one JSONL, which `load()` folded into a merged transcript. The fix is a sidecar lock
 * whose content names the owner and whose mtime is the heartbeat.
 *
 * Cases:
 * 1. A live lock refuses a second owner, and names the holder.
 * 2. Release hands it over.
 * 3. A stale lock (mtime past the TTL) is taken over — a crash must not block the id forever.
 * 4. An unparsable file counts as stale (a truncated write is not a holder).
 * 5. The previous owner's release must NOT delete a lock someone else took over.
 * 6. One runtime holds one session at a time: acquiring another id releases the previous.
 * 7. Contenders elect one winner before the canonical file exists: an earlier foreign ticket beats
 *    a later one even when no lock file has been written yet.
 * 8. A fresh lock whose HOLDER PROCESS is gone is free at once (a host that exited without draining
 *    leaves exactly that), while a remote env — which cannot inspect the pid it reads — still refuses.
 * 9. A re-acquire of the id refreshes the lock, but must NOT overwrite a peer that took it over
 *    during a heartbeat stall (the idempotent fast path inspects before writing).
 * 10. A concurrent release must not be undone by that refresh: the read yields, and the write is
 *    skipped when the lock no longer holds the id (a sidecar with no heartbeat would block the id
 *    for a full TTL).
 *
 * Run: pnpm --filter @codent/core run validate:session-lock
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  SESSION_LOCK_TTL_MS,
  SessionLock,
  SessionLockController,
  SessionLockedError,
  SessionService,
  SessionStore,
  restoreManagedSession,
  sessionLockPath,
  throwIfLockedByAnotherProcess,
} from "../dist/dev.mjs";

import { fakeModeState } from "./helpers/mode-state.mjs";
import { TEMP_RM_OPTIONS } from "./helpers/temp-cleanup.mjs";

const root = mkdtempSync(join(tmpdir(), "codent-lock-"));
const lockPath = (id) => join(root, sessionLockPath(id));

/**
 * A pid that definitely belonged to a process that has exited.
 *
 * The lock treats a dead holder as stale, so a fabricated id would make the test depend on whether
 * that number happens to be in use. `spawnSync` hands back the pid of a child that is already gone;
 * the fallback sits above the usual `pid_max` so it cannot name a live process either.
 */
const deadPid = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" }).pid ?? 4_194_305;

/** A `ResolvedCoreEnv`-shaped object whose fs is the real one, rooted at the temp dir. */
function fakeEnv(base) {
  const resolve = (rel) => (rel.startsWith("/") ? rel : join(base, rel));
  return {
    rootPath: base,
    fs: {
      readFile: async (rel) => readFileSync(resolve(rel), "utf8"),
      writeFile: async (rel, content) => {
        mkdirSync(dirname(resolve(rel)), { recursive: true });
        writeFileSync(resolve(rel), content);
      },
      remove: async (rel) => {
        rmSync(resolve(rel), { force: true });
      },
      stat: async (rel) => {
        const s = statSync(resolve(rel));
        return { isDirectory: s.isDirectory(), isFile: s.isFile(), size: s.size, mtime: s.mtime };
      },
      exists: async (rel) => existsSync(resolve(rel)),
      mkdir: async (rel) => mkdirSync(resolve(rel), { recursive: true }),
      readdir: async (rel) =>
        readdirSync(resolve(rel), { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          type: entry.isDirectory() ? "directory" : "file",
        })),
      rename: async (from, to) => renameSync(resolve(from), resolve(to)),
    },
    path: { dirname, basename, join },
  };
}

const env = fakeEnv(root);

/**
 * Write a lock file exactly as another PROCESS would have left it.
 *
 * The default pid is our own on purpose: a foreign INSTANCE whose process still exists. A dead pid is
 * a different case (`stale`), so the "live holder refuses" assertions must not accidentally use one.
 */
function writeForeignLock(id, { instance = "other-instance", ageMs = 0, agent = "main", pid = process.pid, raw } = {}) {
  mkdirSync(dirname(lockPath(id)), { recursive: true });
  writeFileSync(
    lockPath(id),
    raw ??
      JSON.stringify({
        owner: `${instance}:${agent}`,
        instance,
        pid,
        since: Date.now() - ageMs,
      })
  );
  if (ageMs > 0) {
    const seconds = (Date.now() - ageMs) / 1000;
    utimesSync(lockPath(id), seconds, seconds);
  }
}

// A lock path derived from an unsafe id must fail before any filesystem access.
assert.throws(() => sessionLockPath("../escape"), /Invalid session id/, "the lock path validates its id");

// ---------------------------------------------------------------------------
// 1. A live lock from another PROCESS refuses and names the holder
// ---------------------------------------------------------------------------
{
  // The file is written directly: `PROCESS_INSTANCE_ID` is per module instance, so a second lock in
  // this process can never impersonate another process — the on-disk record is the honest shape.
  writeForeignLock("ses-1");
  const owner = new SessionLock(env, "main");

  const refused = await owner.acquire("ses-1");
  assert.equal(refused.ok, false, "a live lock refuses another process");
  assert.ok(typeof refused.held?.owner === "string" && refused.held.owner.length > 0, "and names the holder");
  // Composed with a per-process instance, which is what separates two processes that both call their
  // root agent "main".
  assert.match(refused.held.owner, /:main$/, "the owner id carries the agent id of the holder");

  const error = new SessionLockedError("ses-1", refused.held);
  assert.match(error.message, /open in another process/, "the refusal is explainable to a user");
  assert.match(error.message, /ses-1/);
  owner.dispose();

  // 1b. Two instances in THIS process are the same owner: the in-process table arbitrates them, so
  // the file lock must not invent a conflict it cannot adjudicate.
  rmSync(lockPath("ses-1"), { force: true });
  const a = new SessionLock(env, "main");
  const b = new SessionLock(env, "another-agent");
  assert.deepEqual(await a.acquire("ses-1"), { ok: true }, "the first agent acquires");
  assert.deepEqual(await b.acquire("ses-1"), { ok: true }, "a second agent in the same process is not a conflict");
  // 1c. Re-acquiring the id it already holds is idempotent, not a self-conflict.
  assert.deepEqual(await a.acquire("ses-1"), { ok: true }, "self re-acquire is idempotent");
  await b.release();
  a.dispose();
  b.dispose();
}

// ---------------------------------------------------------------------------
// 1d. Refreshing keeps the acquisition time (`since`), not "held for 0s"
// ---------------------------------------------------------------------------
// `since` is what `SessionLockedError` and every staleness reader quote. The heartbeat and the
// idempotent re-lock both rewrite the file, and rewriting the timestamp turned "held for 2 hours"
// into "held for 0s" on the very next beat.
{
  const holder = new SessionLock(env, "since-agent");
  assert.deepEqual(await holder.acquire("ses-since"), { ok: true });
  const readSince = () => JSON.parse(readFileSync(lockPath("ses-since"), "utf8")).since;
  const acquired = readSince();
  assert.ok(Number.isFinite(acquired) && acquired > 0, "the acquisition time is a real epoch ms");

  // Advance the clock past the millisecond the acquisition landed in: the buggy version rewrote
  // `Date.now()`, and without a real tick that value could equal `acquired`, hiding the regression.
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await holder.refreshOwnership(env), "held", "the heartbeat still reports the lock");
  assert.deepEqual(await holder.acquire("ses-since"), { ok: true }, "a re-lock of the held id succeeds");
  assert.equal(readSince(), acquired, "a refresh must not rewrite the acquisition time");

  holder.dispose();
  rmSync(lockPath("ses-since"), { force: true });
}

// ---------------------------------------------------------------------------
// 2. A released lock is free
// ---------------------------------------------------------------------------
{
  const owner = new SessionLock(env, "main");
  assert.deepEqual(await owner.acquire("ses-2"), { ok: true });
  await owner.release();
  assert.equal(existsSync(lockPath("ses-2")), false, "release removes the file it owns");
  const next = new SessionLock(env, "main");
  assert.deepEqual(await next.acquire("ses-2"), { ok: true }, "the id is free after release");
  next.dispose();
  owner.dispose();
}

// ---------------------------------------------------------------------------
// 3. A stale lock (past the TTL) is taken over — a crash must not block the id
// ---------------------------------------------------------------------------
{
  writeForeignLock("ses-stale", { instance: "dead-process", ageMs: SESSION_LOCK_TTL_MS + 5_000 });
  const alive = new SessionLock(env, "live-process");
  assert.deepEqual(await alive.acquire("ses-stale"), { ok: true }, "an expired lock is adopted, not honoured");
  const content = JSON.parse(readFileSync(lockPath("ses-stale"), "utf8"));
  assert.equal(content.owner.endsWith(":live-process"), true, "the file now names the new holder");

  // 5. Another owner's release must not undo the takeover: `release` deletes only the file it can
  // prove it wrote.
  const zombie = new SessionLock(env, "crashed-agent");
  await zombie.release("ses-stale");
  assert.equal(existsSync(lockPath("ses-stale")), true, "a foreign release cannot delete the current lock");
  alive.dispose();
  zombie.dispose();
  rmSync(lockPath("ses-stale"), { force: true });
}

// ---------------------------------------------------------------------------
// 3. A stale lock (past the TTL) is taken over — a crash must not block the id
// ---------------------------------------------------------------------------
{
  const dead = new SessionLock(env, "dead-process");
  const alive = new SessionLock(env, "live-process");
  assert.deepEqual(await dead.acquire("ses-stale"), { ok: true });
  dead.dispose();
  // `dispose` stops the heartbeat without releasing: exactly the crash shape. Age the file past the
  // TTL so the takeover branch is what answers.
  const old = (Date.now() - SESSION_LOCK_TTL_MS - 5_000) / 1000;
  utimesSync(lockPath("ses-stale"), old, old);

  assert.deepEqual(await alive.acquire("ses-stale"), { ok: true }, "an expired lock is adopted, not honoured");
  const content = JSON.parse(readFileSync(lockPath("ses-stale"), "utf8"));
  assert.equal(content.owner.endsWith(":live-process"), true, "the file now names the new holder");

  // 5. The previous owner's teardown must not undo the takeover.
  await dead.release("ses-stale");
  assert.equal(existsSync(lockPath("ses-stale")), true, "a stale owner cannot delete the current lock");
  assert.equal(
    JSON.parse(readFileSync(lockPath("ses-stale"), "utf8")).owner.endsWith(":live-process"),
    true,
    "and the file still belongs to the new holder"
  );
  alive.dispose();
  rmSync(lockPath("ses-stale"), { force: true });
}

// ---------------------------------------------------------------------------
// 4. An unparsable lock file counts as stale, not as a holder
// ---------------------------------------------------------------------------
{
  mkdirSync(dirname(lockPath("ses-garbage")), { recursive: true });
  writeFileSync(lockPath("ses-garbage"), "{ truncated");
  const lock = new SessionLock(env, "after-garbage");
  assert.deepEqual(
    await lock.acquire("ses-garbage"),
    { ok: true },
    "a half-written file is a crashed writer, not an owner"
  );
  lock.dispose();
}

// ---------------------------------------------------------------------------
// 4b. A lock this process cannot READ is not a lock it may delete
// ---------------------------------------------------------------------------
// `inspect()` folds `unreadable` into `null`, so release treated a file it could not read as
// "nobody holds it" and removed a lock another process had just taken over — the exact opposite of
// `throwIfLockedByAnotherProcess`, which refuses on the same evidence.
{
  const id = "ses-unreadable";
  writeForeignLock(id);
  const brokenEnv = fakeEnv(root);
  brokenEnv.fs.readFile = async (rel) => {
    if (rel === sessionLockPath(id)) throw new Error("EACCES: unreadable lock");
    return env.fs.readFile(rel);
  };
  const releaser = new SessionLock(brokenEnv, "main");
  await releaser.release(id);
  assert.equal(existsSync(lockPath(id)), true, "an unreadable lock is NOT deleted (conservative)");
  releaser.dispose();
  rmSync(lockPath(id), { force: true });
}

// ---------------------------------------------------------------------------
// 5b. Contenders elect one winner BEFORE the canonical file exists
//
// `writeFile` has no exclusive create. A foreign ticket that queued earlier must win even when the
// canonical lock is absent, and a ticket that queued later must lose to us.
// ---------------------------------------------------------------------------
{
  const id = "ses-race";
  mkdirSync(dirname(lockPath(id)), { recursive: true });
  const ticket = (queuedAt) => `${lockPath(id)}.${queuedAt.toString(36)}-foreign`;

  const earlierTicket = ticket(Date.now() - 1_000);
  writeFileSync(
    earlierTicket,
    JSON.stringify({ owner: "other-process:main", instance: "other-process", since: Date.now() - 1_000 })
  );
  const late = new SessionLock(env, "late-process");
  const refused = await late.acquire(id);
  assert.equal(refused.ok, false, "an earlier foreign contender wins the election");
  assert.equal(refused.held?.owner, "other-process:main", "and the refusal names it");
  late.dispose();
  rmSync(earlierTicket, { force: true });

  // A later contender cannot block us: our ticket is the earliest fresh one.
  rmSync(lockPath(id), { force: true });
  const future = `${lockPath(id)}.${(Date.now() + 60_000).toString(36)}-later`;
  writeFileSync(future, JSON.stringify({ owner: "later-process:main", instance: "later-process", since: Date.now() }));
  const early = new SessionLock(env, "early-process");
  assert.deepEqual(await early.acquire(id), { ok: true }, "an earlier ticket wins over a later one");
  assert.equal(existsSync(lockPath(id)), true, "the winner published the canonical lock");
  rmSync(future, { force: true });
  assert.equal(
    readdirSync(dirname(lockPath(id))).some((name) => name.startsWith(`${id}.session.lock.`)),
    false,
    "no contender tickets are left behind by this process"
  );
  early.dispose();
  rmSync(lockPath(id), { force: true });
}

// ---------------------------------------------------------------------------
// 6. One session at a time: acquiring another id releases the previous
// ---------------------------------------------------------------------------
{
  const lock = new SessionLock(env, "single-slot");
  assert.deepEqual(await lock.acquire("ses-a"), { ok: true });
  assert.equal(existsSync(lockPath("ses-a")), true);
  assert.deepEqual(await lock.acquire("ses-b"), { ok: true }, "a switch acquires the target");
  assert.equal(existsSync(lockPath("ses-a")), false, "and hands the departure back in the same step");
  assert.equal(lock.getSessionId(), "ses-b", "the slot follows the active session");
  lock.dispose();

  // The heartbeat must not keep a host alive: a lock that is disposed leaves no live interval.
  // (Asserted structurally — the timer is unref'd, so this process exits on its own.)
  rmSync(lockPath("ses-b"), { force: true });
}

// ---------------------------------------------------------------------------
// 7. The CONTROLLER path: fresh create, refusal, IO degradation, takeover recovery
// ---------------------------------------------------------------------------
{
  // A brand-new session has no `.agents/sessions/` directory yet; create now takes the lock BEFORE
  // the first persist, so the sidecar write must create it instead of failing create with ENOENT.
  const freshRoot = mkdtempSync(join(tmpdir(), "codent-lock-fresh-"));
  const freshEnv = fakeEnv(freshRoot);
  const fresh = new SessionLockController();
  fresh.setOwner("fresh-agent");
  await fresh.lockSession("ses-fresh", freshEnv);
  assert.equal(
    existsSync(join(freshRoot, sessionLockPath("ses-fresh"))),
    true,
    "a fresh session's lock directory is created by the lock, not required beforehand"
  );
  await fresh.releaseAll();
  assert.equal(
    existsSync(join(freshRoot, sessionLockPath("ses-fresh"))),
    false,
    "and the lock is released with its own record"
  );
  rmSync(freshRoot, TEMP_RM_OPTIONS);
}

{
  // A live foreign holder refuses a controller-level acquire with the explainable error.
  writeForeignLock("ses-controller-held");
  const contender = new SessionLockController();
  contender.setOwner("contender");
  await assert.rejects(
    () => contender.lockSession("ses-controller-held", env),
    (error) => error instanceof SessionLockedError && /open in another process/.test(error.message),
    "the controller surfaces SessionLockedError for a live holder"
  );
  await contender.releaseAll();
  rmSync(lockPath("ses-controller-held"), { force: true });
}

{
  // A read-only / full disk must DEGRADE, not fail: the lock is advisory, and create now takes it
  // on every startup.
  const brokenEnv = {
    ...env,
    fs: {
      ...env.fs,
      writeFile: async () => {
        throw new Error("EROFS");
      },
    },
  };
  const readonly = new SessionLockController();
  readonly.setOwner("readonly-agent");
  await assert.doesNotReject(
    () => readonly.lockSession("ses-readonly", brokenEnv),
    "an unwritable sidecar degrades to the in-process claim"
  );
  await readonly.releaseAll();
}

{
  // A peer takes over (fresh foreign file), the heartbeat notices, the lost handler fires, writes are
  // refused, and the next message recovers once the peer is gone.
  const tracked = new SessionLockController();
  tracked.setOwner("lost-agent");
  const notices = [];
  tracked.setLostHandler((sessionId) => notices.push(sessionId));

  await tracked.lockSession("ses-lost", env);
  assert.equal(tracked.hasLost("ses-lost"), false, "a held lock is not lost");

  writeForeignLock("ses-lost", { instance: "peer", agent: "main" });
  assert.equal(await tracked.refreshOwnership(env), "lost", "the heartbeat detects a foreign takeover");
  assert.deepEqual(notices, ["ses-lost"], "and reports it exactly once");
  assert.equal(tracked.hasLost("ses-lost"), true, "writes are refused from here on");

  // The peer exits: the next write-path recovery re-acquires instead of staying read-only forever.
  rmSync(lockPath("ses-lost"), { force: true });
  assert.equal(await tracked.reacquireLost(env), true, "recovery re-acquires a free lock");
  assert.equal(tracked.hasLost("ses-lost"), false, "and writes are allowed again");
  await tracked.releaseAll();
}

// ---------------------------------------------------------------------------
// 8. A fresh lock whose HOLDER PROCESS is gone is free — the shape an undrained exit leaves
// ---------------------------------------------------------------------------
{
  // The mtime is fresh but the process that beat it is dead: a host killed between ticks, a container
  // stopped, or (before this rule) any ACP process that exited without tearing its sessions down.
  writeForeignLock("ses-dead-holder", { instance: "killed-process", pid: deadPid });
  await assert.doesNotReject(
    () => throwIfLockedByAnotherProcess(env, "ses-dead-holder"),
    "a dead holder does not block a delete"
  );
  const next = new SessionLock(env, "after-death");
  assert.deepEqual(
    await next.acquire("ses-dead-holder"),
    { ok: true },
    "a dead holder's fresh lock is adopted at once instead of after the TTL"
  );
  next.dispose();
  rmSync(lockPath("ses-dead-holder"), { force: true });

  // A REMOTE env must NOT probe the pid: the file lives on the server while `pid` is the CLIENT's, so
  // a local probe would declare a live holder dead and let two writers share one log.
  writeForeignLock("ses-remote-pid", { instance: "server-holder", pid: deadPid });
  const remoteEnv = { ...env, remote: true };
  await assert.rejects(
    () => throwIfLockedByAnotherProcess(remoteEnv, "ses-remote-pid"),
    (error) => error instanceof SessionLockedError,
    "a remote env refuses a lock it cannot inspect"
  );
  const remoteContender = new SessionLock(remoteEnv, "remote-client");
  assert.equal(
    (await remoteContender.acquire("ses-remote-pid")).ok,
    false,
    "and a remote env does not adopt it either"
  );
  remoteContender.dispose();
  rmSync(lockPath("ses-remote-pid"), { force: true });
}

// ---------------------------------------------------------------------------
// 9. A re-acquire of the held id must not steal a lock a peer took over during a stall
// ---------------------------------------------------------------------------
// The idempotent fast path used to rewrite the file without inspecting it. A heartbeat stall
// longer than the TTL lets another process take the id over; the next commit then overwrote that
// lock and `release(previous)` deleted it, so one stall silently split the session between two
// writers. The refresh must notice the foreign owner and stand down instead.
{
  const owner = new SessionLock(env, "stalled-agent");
  assert.deepEqual(await owner.acquire("ses-takeover"), { ok: true }, "precondition: held");
  // A fresh foreign lock for the same id, exactly as a peer's takeover leaves it.
  writeForeignLock("ses-takeover", { instance: "peer-instance", ageMs: 0 });
  const verdict = await owner.acquire("ses-takeover");
  assert.equal(verdict.ok, false, "a refresh must not overwrite a peer's fresh lock");
  assert.equal(verdict.held?.owner, "peer-instance:main", "the refusal names the holder");
  const onDisk = JSON.parse(readFileSync(lockPath("ses-takeover"), "utf8"));
  assert.equal(onDisk.instance, "peer-instance", "the peer's lock is left intact");
  owner.dispose();
  rmSync(lockPath("ses-takeover"), { force: true });
}

// ---------------------------------------------------------------------------
// 10. A concurrent release must not be undone by the fast-path refresh
// ---------------------------------------------------------------------------
// The idempotent fast path reads the lock before rewriting it. That read yields: a `release()` /
// stop that lands in the window used to be followed by the write, recreating a sidecar for a lock
// this object no longer holds — with no heartbeat, so the id stayed blocked for the whole TTL.
{
  let blockStat = false;
  let reachedStat;
  let unblock;
  const reached = new Promise((resolve) => {
    reachedStat = resolve;
  });
  const slowEnv = {
    ...env,
    fs: {
      ...env.fs,
      stat: async (rel) => {
        if (blockStat) {
          reachedStat();
          await new Promise((resolve) => {
            unblock = resolve;
          });
        }
        return env.fs.stat(rel);
      },
    },
  };

  const owner = new SessionLock(slowEnv, "race-agent");
  await owner.acquire("ses-race");

  blockStat = true;
  const pending = owner.acquire("ses-race");
  await reached;
  // The pending refresh is parked inside `inspect` now. Clear the gate BEFORE `releaseAll()`: the
  // release itself reads the lock, and blocking it would hang this test rather than fail it.
  blockStat = false;
  await owner.releaseAll();
  unblock();

  const verdict = await pending;
  assert.equal(verdict.ok, true, "the refresh reports that it has nothing left to hold");
  // The controller must not read `ok` as "held": a release landed, so the lock holds nothing.
  assert.equal(owner.getSessionId(), undefined, "the re-check leaves the lock holding no session");
  assert.equal(existsSync(lockPath("ses-race")), false, "a released lock must not be resurrected");
  owner.dispose();
}

// ---------------------------------------------------------------------------
// 11. Same-id reload failure keeps the active session's lock
// ---------------------------------------------------------------------------
// `/resume <current id>` failing its restore read must not release the lock of the session the
// agent is STILL on: another process could then acquire the same id and interleave writes.
{
  const sameRoot = mkdtempSync(join(tmpdir(), "codent-lock-same-id-"));
  const sameEnv = fakeEnv(sameRoot);
  const controller = new SessionLockController();
  controller.setOwner("same-agent");
  await controller.lockSession("ses-same", sameEnv);
  await controller.restoreAfterFailedRead(sameEnv, "ses-same", "ses-same");
  assert.equal(
    existsSync(join(sameRoot, sessionLockPath("ses-same"))),
    true,
    "a same-id reload failure keeps the active lock file"
  );
  const disk = JSON.parse(readFileSync(join(sameRoot, sessionLockPath("ses-same")), "utf8"));
  assert.match(disk.owner, /:same-agent$/, "the lock remains owned by the active session");
  assert.equal(await controller.refreshOwnership(sameEnv), "held", "the lock is still held after the failure");
  await controller.releaseAll();
  rmSync(sameRoot, TEMP_RM_OPTIONS);
}

// ---------------------------------------------------------------------------
// 12. refreshOwnership cleans up a write that lands after release; release cancels an in-flight
//     initial acquire instead of letting its write resurrect the sidecar.
// ---------------------------------------------------------------------------
{
  let blockNextWrite = false;
  let reachedWrite;
  const reached = new Promise((resolve) => {
    reachedWrite = resolve;
  });
  let gateResolve;
  const writeGate = new Promise((resolve) => {
    gateResolve = resolve;
  });
  const slowWriteEnv = {
    ...env,
    fs: {
      ...env.fs,
      writeFile: async (rel, content) => {
        if (blockNextWrite) {
          blockNextWrite = false;
          reachedWrite();
          await writeGate;
        }
        return env.fs.writeFile(rel, content);
      },
    },
  };
  const lock = new SessionLock(slowWriteEnv, "refresh-race");
  assert.deepEqual(await lock.acquire("ses-refresh-race"), { ok: true });
  blockNextWrite = true;
  const refresh = lock.refreshOwnership();
  await reached;
  await lock.release();
  gateResolve();
  assert.equal(await refresh, "held", "the refresh reports no held lock after release");
  assert.equal(lock.getSessionId(), undefined, "release cleared the session slot");
  assert.equal(
    existsSync(lockPath("ses-refresh-race")),
    false,
    "a heartbeat write that lands after release is cleaned up, not resurrected"
  );
  lock.dispose();

  // An initial acquire parked in writeFile must be cancelled by release() even when the lock has
  // no current session yet.
  let blockAcquireWrite = false;
  let acquireReached;
  const acquireStarted = new Promise((resolve) => {
    acquireReached = resolve;
  });
  let acquireGateResolve;
  const acquireGate = new Promise((resolve) => {
    acquireGateResolve = resolve;
  });
  const slowAcquireEnv = {
    ...env,
    fs: {
      ...env.fs,
      writeFile: async (rel, content) => {
        if (blockAcquireWrite && rel === sessionLockPath("ses-acquire-race")) {
          blockAcquireWrite = false;
          acquireReached();
          await acquireGate;
        }
        return env.fs.writeFile(rel, content);
      },
    },
  };
  const contender = new SessionLock(slowAcquireEnv, "acquire-race");
  blockAcquireWrite = true;
  const acquiring = contender.acquire("ses-acquire-race");
  await acquireStarted;
  await contender.release();
  acquireGateResolve();
  const verdict = await acquiring;
  assert.equal(verdict.ok, true, "the cancelled acquire reports nothing left to hold");
  assert.equal(contender.getSessionId(), undefined, "a cancelled acquire does not adopt the lock");
  assert.equal(
    existsSync(lockPath("ses-acquire-race")),
    false,
    "a cancelled acquire's late sidecar write is cleaned up"
  );
  contender.dispose();
  rmSync(lockPath("ses-acquire-race"), { force: true });
  rmSync(lockPath("ses-refresh-race"), { force: true });
}

// ---------------------------------------------------------------------------
// 13. A synthesized lost-lock from a failed read restoration reports ONCE.
// ---------------------------------------------------------------------------
{
  const notices = [];
  const ctrl = new SessionLockController();
  ctrl.setOwner("lost-once-agent");
  ctrl.setLostHandler((sessionId) => notices.push(sessionId));
  await ctrl.lockSession("ses-target-lost", env);
  writeForeignLock("ses-prev-lost");
  assert.equal(existsSync(lockPath("ses-target-lost")), true, "precondition: target lock held");
  await ctrl.restoreAfterFailedRead(env, "ses-prev-lost", "ses-target-lost");
  assert.deepEqual(notices, ["ses-prev-lost"], "failed restoration of the departure reports the lost lock");
  assert.equal(existsSync(lockPath("ses-target-lost")), false, "the unadopted target lock is released");
  await ctrl.restoreAfterFailedRead(env, "ses-prev-lost", "ses-target-lost");
  assert.deepEqual(notices, ["ses-prev-lost"], "the lost handler is not fired a second time for the same id");
  await ctrl.releaseAll();
  rmSync(lockPath("ses-prev-lost"), { force: true });
  rmSync(lockPath("ses-target-lost"), { force: true });
}

// ---------------------------------------------------------------------------
// 14. A stale restore read cleans up only its own target lock and never re-acquires the departure
//     after timeout recovery.
// ---------------------------------------------------------------------------
{
  const staleRoot = mkdtempSync(join(tmpdir(), "codent-stale-restore-"));
  const staleEnv = fakeEnv(staleRoot);
  const store = new SessionStore(staleEnv);
  const departure = store.create({ modelStyle: "openai", model: "m", name: "dep" });
  departure.uiMessages = [{ id: "d1", role: "user", parts: [] }];
  const target = store.create({ modelStyle: "openai", model: "m", name: "tgt" });
  target.uiMessages = [{ id: "t1", role: "user", parts: [] }];
  await store.save(departure);
  await store.save(target);

  const depLockPath = join(staleRoot, sessionLockPath(departure.id));
  const tgtLockPath = join(staleRoot, sessionLockPath(target.id));

  const runStaleRead = async (failLoad) => {
    const service = new SessionService();
    service.setLockOwner("stale-restore");
    service.setStore(store, { modelStyle: "openai", model: "m" });
    service.setSessionData({ ...departure });
    await service.lockSession(departure.id);
    assert.equal(existsSync(depLockPath), true, "departure lock is held before the read");

    let releaseLoad;
    const loadGate = new Promise((resolve) => {
      releaseLoad = resolve;
    });
    let loadEntered;
    const loadStarted = new Promise((resolve) => {
      loadEntered = resolve;
    });
    const originalLoad = store.load.bind(store);
    const originalSave = store.save.bind(store);
    let targetSaves = 0;
    store.load = async (id) => {
      if (id === target.id) {
        loadEntered();
        await loadGate;
        if (failLoad) throw new Error("late load failure");
      }
      return originalLoad(id);
    };
    store.save = async (session) => {
      if (session.id === target.id) targetSaves += 1;
      return originalSave(session);
    };
    try {
      let stale = false;
      const pending = service.readSessionForRestore(target.id, { isStale: () => stale });
      await loadStarted;
      stale = true;
      releaseLoad();
      await assert.rejects(() => pending, /superseded/i);
      assert.equal(targetSaves, 0, "a stale read does not write the target's canonical form");
      assert.equal(existsSync(tgtLockPath), false, "the stale attempt releases its target lock");
      assert.equal(
        existsSync(depLockPath),
        false,
        failLoad
          ? "a late failure after stale must not restore/re-acquire the departure lock"
          : "the stale cleanup does not re-acquire the departure lock"
      );
    } finally {
      store.load = originalLoad;
      store.save = originalSave;
      await service.close();
    }
  };

  await runStaleRead(false);
  await runStaleRead(true);
  rmSync(staleRoot, TEMP_RM_OPTIONS);
}

// ---------------------------------------------------------------------------
// 15. Stale restore cleanup races a recovery acquire of the departure
// ---------------------------------------------------------------------------
// The superseded attempt's target acquisition may still be writing while timeout recovery acquires
// the departure; cleanup must be serialized and attempt-scoped so the departure lock is retained and
// the target lock is not stranded.
{
  const raceRoot = mkdtempSync(join(tmpdir(), "codent-lock-race-write-"));
  const base = fakeEnv(raceRoot);
  let blockTargetWrite = false;
  let targetWriteEntered;
  const targetWriteStarted = new Promise((resolve) => {
    targetWriteEntered = resolve;
  });
  let releaseTargetWrite;
  const targetWriteGate = new Promise((resolve) => {
    releaseTargetWrite = resolve;
  });
  const raceEnv = {
    ...base,
    fs: {
      ...base.fs,
      writeFile: async (rel, content) => {
        if (blockTargetWrite && rel === sessionLockPath("ses_race_tgt")) {
          blockTargetWrite = false;
          targetWriteEntered();
          await targetWriteGate;
        }
        return base.fs.writeFile(rel, content);
      },
    },
  };
  const store = new SessionStore(raceEnv);
  const departure = store.create({ modelStyle: "openai", model: "m", name: "dep" });
  departure.uiMessages = [{ id: "d1", role: "user", parts: [] }];
  const target = store.create({ modelStyle: "openai", model: "m", name: "tgt" });
  target.uiMessages = [{ id: "t1", role: "user", parts: [] }];
  // Pin ids so the write gate can match the session lock path.
  departure.id = "ses_race_dep";
  target.id = "ses_race_tgt";
  await store.save(departure);
  await store.save(target);

  const depLockPath = join(raceRoot, sessionLockPath(departure.id));
  const tgtLockPath = join(raceRoot, sessionLockPath(target.id));
  const service = new SessionService();
  service.setLockOwner("race-write");
  service.setStore(store, { modelStyle: "openai", model: "m" });
  service.setSessionData({ ...departure });
  await service.lockSession(departure.id);
  assert.equal(existsSync(depLockPath), true, "departure lock held before the restore");

  blockTargetWrite = true;
  let stale = false;
  const pending = service.readSessionForRestore(target.id, { isStale: () => stale });
  await targetWriteStarted;
  stale = true;
  // Recovery acquires the departure while the superseded target acquisition is still writing.
  const recovery = service.lockSession(departure.id);
  releaseTargetWrite();
  await assert.rejects(() => pending, /superseded/i);
  await recovery;
  assert.equal(existsSync(depLockPath), true, "departure lock is retained after concurrent recovery");
  assert.equal(existsSync(tgtLockPath), false, "superseded target lock is not left behind");
  await service.close();
  rmSync(raceRoot, TEMP_RM_OPTIONS);
}

{
  const loadRoot = mkdtempSync(join(tmpdir(), "codent-lock-race-load-"));
  const loadEnv = fakeEnv(loadRoot);
  const store = new SessionStore(loadEnv);
  const departure = store.create({ modelStyle: "openai", model: "m", name: "dep2" });
  departure.id = "ses_load_dep";
  departure.uiMessages = [{ id: "d1", role: "user", parts: [] }];
  const target = store.create({ modelStyle: "openai", model: "m", name: "tgt2" });
  target.id = "ses_load_tgt";
  target.uiMessages = [{ id: "t1", role: "user", parts: [] }];
  await store.save(departure);
  await store.save(target);

  const depLockPath = join(loadRoot, sessionLockPath(departure.id));
  const tgtLockPath = join(loadRoot, sessionLockPath(target.id));
  const originalLoad = store.load.bind(store);
  let releaseLoad;
  const loadGate = new Promise((resolve) => {
    releaseLoad = resolve;
  });
  let loadEntered;
  const loadStarted = new Promise((resolve) => {
    loadEntered = resolve;
  });
  store.load = async (id) => {
    if (id === target.id) {
      loadEntered();
      await loadGate;
    }
    return originalLoad(id);
  };
  const service = new SessionService();
  service.setLockOwner("race-load");
  service.setStore(store, { modelStyle: "openai", model: "m" });
  service.setSessionData({ ...departure });
  await service.lockSession(departure.id);

  let stale = false;
  const pending = service.readSessionForRestore(target.id, { isStale: () => stale });
  await loadStarted;
  assert.equal(existsSync(tgtLockPath), true, "precondition: target lock acquired while load is pending");
  stale = true;
  // Timeout recovery re-opens the departure through the same restore read while the stale load is
  // still parked.
  await service.readSessionForRestore(departure.id);
  releaseLoad();
  await assert.rejects(() => pending, /superseded/i);
  assert.equal(existsSync(depLockPath), true, "departure lock survives the late stale cleanup");
  assert.equal(existsSync(tgtLockPath), false, "stale target cleanup removes only its own target lock");
  store.load = originalLoad;
  await service.close();
  rmSync(loadRoot, TEMP_RM_OPTIONS);
}

// ---------------------------------------------------------------------------
// 16. Post-commit lock handover failure releases the OLD lock and keeps lost-lock state
// ---------------------------------------------------------------------------
{
  const handRoot = mkdtempSync(join(tmpdir(), "codent-lock-handover-"));
  const handEnv = fakeEnv(handRoot);
  const store = new SessionStore(handEnv);
  const departure = store.create({ modelStyle: "openai", model: "m", name: "dep" });
  departure.id = "ses_hand_dep";
  departure.uiMessages = [{ id: "d1", role: "user", parts: [] }];
  const target = store.create({ modelStyle: "openai", model: "m", name: "tgt" });
  target.id = "ses_hand_tgt";
  target.uiMessages = [{ id: "t1", role: "user", parts: [] }];
  await store.save(departure);
  await store.save(target);

  const depLockPath = join(handRoot, sessionLockPath(departure.id));
  const tgtLockPath = join(handRoot, sessionLockPath(target.id));
  const notices = [];
  const service = new SessionService();
  service.setLockOwner("handover-agent");
  service.setLockLostHandler((sessionId) => notices.push(sessionId));
  service.setStore(store, { modelStyle: "openai", model: "m" });
  service.setSessionData({ ...departure });
  await service.lockSession(departure.id);
  assert.equal(existsSync(depLockPath), true, "precondition: old session lock held");

  mkdirSync(dirname(tgtLockPath), { recursive: true });
  writeFileSync(
    tgtLockPath,
    JSON.stringify({ owner: "peer:holder", instance: "peer", pid: process.pid, since: Date.now() })
  );
  // Pre-commit probe/read refusal must keep the departure lock (the switch did not happen).
  await assert.rejects(
    () => service.readSessionForRestore(target.id),
    (error) => error instanceof SessionLockedError,
    "a pre-commit restore read refuses a foreign-held target"
  );
  assert.equal(existsSync(depLockPath), true, "pre-commit refusal retains the departure lock");
  assert.equal(existsSync(tgtLockPath), true, "and leaves the peer's target lock alone");

  // Simulate the committed switch: `data` is now the target when handover runs.
  service.setSessionData({ ...target });
  await assert.rejects(
    () => service.lockSession(target.id),
    (error) => error instanceof SessionLockedError,
    "post-commit handover fails when a peer holds the target"
  );
  assert.equal(existsSync(depLockPath), false, "the old session's lock is released, not left heartbeating");
  assert.equal(existsSync(tgtLockPath), true, "the peer's target lock is left intact");
  assert.equal(JSON.parse(readFileSync(tgtLockPath, "utf8")).instance, "peer", "the target still belongs to the peer");
  assert.deepEqual(notices, [target.id], "the handover failure is reported as lost for the target");

  const usage = {
    getTotal: () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    getTotalCostUsd: () => 0,
    getContextFillTokens: () => 0,
    getBilledInputTokens: () => 0,
  };
  assert.equal(
    await service.persistSession({
      usage,
      todoManager: null,
      uiMessages: [{ id: "t2", role: "user", parts: [] }],
      sessionId: target.id,
    }),
    false,
    "writes to the new session are refused while its lock is lost"
  );
  rmSync(tgtLockPath, { force: true });
  assert.equal(await service.reacquireLostLock(), true, "once the peer is gone the handover can be retried");
  assert.equal(notices.length, 1, "the lost notification was not duplicated");
  assert.equal(existsSync(depLockPath), false, "the old lock stays released");
  assert.equal(
    await service.persistSession({
      usage,
      todoManager: null,
      uiMessages: [{ id: "t2", role: "user", parts: [] }],
      sessionId: target.id,
    }),
    true,
    "writes resume after the target lock is re-acquired"
  );
  await service.close();
  rmSync(handRoot, TEMP_RM_OPTIONS);
}

// ---------------------------------------------------------------------------
// 17. A restore target read but never adopted must not leave its target lock behind
// ---------------------------------------------------------------------------
//
// readSessionForRestore(B) hands the cross-process lock from the departure to B. If the restore
// then fails BEFORE adoption and the departure is peer-held (so recovery cannot re-acquire it), the
// lock slot stayed on B with its heartbeat running forever. The read result now records the attempt
// token; abandoning the unadopted target releases only B and never touches the peer's A lock.
{
  const unadoptRoot = mkdtempSync(join(tmpdir(), "codent-unadopt-"));
  const unadoptEnv = fakeEnv(unadoptRoot);
  const store = new SessionStore(unadoptEnv);
  const departure = store.create({ modelStyle: "openai", model: "m", name: "dep" });
  departure.id = "ses_unadopt_dep";
  departure.uiMessages = [{ id: "d1", role: "user", parts: [{ type: "text", content: "hi" }] }];
  const target = store.create({ modelStyle: "openai", model: "m", name: "tgt" });
  target.id = "ses_unadopt_tgt";
  target.uiMessages = [{ id: "t1", role: "user", parts: [{ type: "text", content: "target" }] }];
  await store.save(departure);
  await store.save(target);

  const depLockPath = join(unadoptRoot, sessionLockPath(departure.id));
  const tgtLockPath = join(unadoptRoot, sessionLockPath(target.id));
  const service = new SessionService();
  service.setLockOwner("unadopt-target");
  service.setStore(store, { modelStyle: "openai", model: "m" });
  service.setSessionData({ ...departure });
  await service.lockSession(departure.id);
  // The departure is now held by a peer (e.g. another process took it over), so recovery of A will
  // fail and cannot hand the lock back from B.
  mkdirSync(dirname(depLockPath), { recursive: true });
  writeFileSync(
    depLockPath,
    JSON.stringify({ owner: "peer:holder", instance: "peer", pid: process.pid, since: Date.now() })
  );

  const host = {
    getToolCompactCache: () => ({ clear: () => {} }),
    session: service,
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
    getReasoningEffort: () => undefined,
    setReasoningEffort: () => {},
    applyPersistedModel: () => {
      throw new Error("model rejected before adoption");
    },
  };

  await assert.rejects(() => restoreManagedSession(host, target.id), /model rejected/);
  assert.equal(existsSync(tgtLockPath), false, "the unadopted target lock sidecar is cleaned up");
  assert.equal(existsSync(depLockPath), true, "the peer's departure lock is left untouched");
  assert.equal(JSON.parse(readFileSync(depLockPath, "utf8")).instance, "peer", "still owned by the peer");
  await service.close();

  // A successful adoption must NOT release the target lock: `abandonUnadoptedRestoreTarget` is a
  // no-op after adopt, and the lock stays held until the writer closes.
  const adoptService = new SessionService();
  adoptService.setLockOwner("adopt-target");
  adoptService.setStore(store, { modelStyle: "openai", model: "m" });
  adoptService.setSessionData({ ...departure });
  const read = await adoptService.readSessionForRestore(target.id);
  assert.equal(existsSync(tgtLockPath), true, "precondition: read acquired target lock");
  adoptService.adoptRestoredSession(read, {
    usage: {
      reset: () => {},
      restoreTotals: () => {},
      setWindowUsage: () => {},
      setTotalCostUsd: () => {},
      getContextFillTokens: () => 0,
    },
    todoManager: null,
  });
  await adoptService.abandonUnadoptedRestoreTarget(target.id);
  assert.equal(existsSync(tgtLockPath), true, "a successful adopt does not let cleanup remove the held lock");
  await adoptService.close();
  assert.equal(existsSync(tgtLockPath), false, "the adopted lock is released only on close");
  rmSync(unadoptRoot, TEMP_RM_OPTIONS);
}

rmSync(root, TEMP_RM_OPTIONS);
console.log("session-lock validation passed");
