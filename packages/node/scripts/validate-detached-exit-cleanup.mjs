/**
 * Detached children must not outlive a host that exits before its awaited teardown.
 *
 * `run_command({ run_in_background: true })` spawns with `detached: true` (its own process group), so
 * the terminal's SIGHUP does not reach it and there is no supervisor to reap it. Before the exit hook,
 * a host that called `process.exit()` — a quit, or a signal the log guard turned into one — left the
 * job running forever while its durable record said "running" until the TTL swept it.
 *
 * What is pinned here:
 *   1. the FIRST tracked pid installs exactly one `exit` listener; later ones reuse it;
 *   2. the hook signals a tracked pid as a PROCESS GROUP (`-pid`), and a pid that finished normally
 *      (`untrack`) is never signalled again.
 *
 * Assertion 2 is a spy on `process.kill`, not `doesNotThrow`: a dead pid's ESRCH is swallowed either
 * way, so "it did not throw" cannot tell "untracked" from "tracked and dead" — and probing a
 * possibly-reused pid would risk signalling an unrelated process.
 *
 * The hook cannot be covered by "kill a real child and watch it die" without leaving a process behind
 * on failure, so the assertions are structural plus a direct invocation of the listener. A true
 * SIGKILL of the host is NOT coverable by any in-process hook — stated here so the guarantee is not
 * over-read.
 *
 * Run: pnpm --filter @codent/node run validate:detached-exit-cleanup
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { trackDetachedChildPid, untrackDetachedChildPid } from "../dist/index.mjs";

/** A real pid that is already gone: `spawnSync` hands back a child that has exited. */
function deadPid() {
  const pid = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" }).pid;
  assert.equal(typeof pid, "number", "the fixture needs a real pid");
  return pid;
}

const first = deadPid();
const second = deadPid();

// 1. First track installs the hook; every later one reuses it.
const before = process.listeners("exit");

trackDetachedChildPid(first);
const afterFirst = process.listeners("exit");
assert.equal(afterFirst.length, before.length + 1, "the first tracked pid installs exactly one exit hook");
const added = afterFirst.filter((listener) => !before.includes(listener));
assert.equal(added.length, 1, "exactly one listener was added");
const hook = added[0];

try {
  // A later pid does not stack a second listener. `second` is a REAL dead pid (a fabricated number
  // could be a live process group, and the exit hook would signal it if this assert ever failed before
  // the untrack below).
  trackDetachedChildPid(second);
  assert.equal(
    process.listeners("exit").length,
    afterFirst.length,
    "a later tracked pid reuses the installed hook instead of stacking another"
  );
} finally {
  untrackDetachedChildPid(second);
}

// 2. Signal accounting. Windows uses `spawnSync taskkill` inside the hook, which this spy cannot see.
if (process.platform === "win32") {
  console.log("[validator-skip] the exit hook uses taskkill on win32; the signal assertions are POSIX-only");
} else {
  const killed = [];
  const originalKill = process.kill;
  process.kill = (pid, signal) => {
    killed.push({ pid, signal });
    return true;
  };
  try {
    hook();
    assert.deepEqual(
      killed,
      [{ pid: -first, signal: "SIGKILL" }],
      "a tracked child is killed as a process group on exit"
    );

    killed.length = 0;
    untrackDetachedChildPid(first);
    hook();
    assert.deepEqual(killed, [], "an untracked child (finished normally) is never signalled again");
  } finally {
    process.kill = originalKill;
  }

  console.log("detached-exit-cleanup validation passed");
}
