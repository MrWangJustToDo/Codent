/**
 * The compaction lease must never strand the run phase.
 *
 * `finish` / `release` clear `this.active` in a `finally` so a throwing host writer cannot leak the
 * lease — but that also removes the only owner that could publish `compaction-end`. Before the
 * fallback, a throwing `transition` / `setStatus` / event sink left `run: "compacting"` with no
 * owner: `prepare` and the next `compaction-start` were both rejected, and only `/new` could recover.
 * This drives the real controller with a host writer that throws exactly once and asserts that:
 *
 *   1. the ORIGINAL error still reaches the caller,
 *   2. the lease is gone (`isRunning() === false`), and
 *   3. the run phase was restored by the best-effort fallback.
 *
 * Run: pnpm --filter @codent/core run validate:compaction-restore-fallback
 */

import assert from "node:assert/strict";

import { CompactionController } from "../dist/dev.mjs";

/**
 * Minimal host: a settable status + axes, with a `compaction-end` transition that can be told to
 * throw. The fallback calls the same transition a second time, so "throw once" is what distinguishes
 * "the producer's restore failed" from "the writer is permanently broken" (the latter cannot be
 * repaired by any code on this path).
 */
function harness() {
  const state = { status: "running", run: "running", outcome: "none", wait: "none", stream: "open" };
  const events = [];
  let endThrows = 0;
  const controller = new CompactionController({
    getStatus: () => state.status,
    getAgentState: () => state,
    transition: (event) => {
      if (event.type === "compaction-start") {
        state.run = "compacting";
        state.status = "compacting";
      } else if (event.type === "compaction-end") {
        if (endThrows > 0) {
          endThrows -= 1;
          throw new Error("host writer boom");
        }
        state.run = "idle";
        state.status = "idle";
      }
      return state.status;
    },
    setStatus: (status) => {
      state.status = status;
    },
    setError: () => {},
    emitEvent: (type, payload) => events.push({ type, payload }),
  });
  return { controller, state, events, throwOnNextEnd: (count = 1) => (endThrows = count) };
}

// ---------------------------------------------------------------------------
// 1. `finish`: a throwing restore is rethrown, but the phase is not wedged
// ---------------------------------------------------------------------------
{
  const h = harness();
  const lease = h.controller.begin("auto");
  assert.ok(lease, "the auto lease is claimed");
  assert.equal(h.state.run, "compacting");

  h.throwOnNextEnd(1);
  assert.throws(
    () => h.controller.finish(lease, { status: "completed", tokensBefore: 100, tokensAfter: 10 }),
    /host writer boom/,
    "the producer still sees the host writer's error"
  );

  assert.equal(h.controller.isRunning(), false, "the lease is dropped (otherwise /compact is refused forever)");
  assert.equal(h.state.run, "idle", "the fallback published compaction-end and cleared the run phase");
  assert.ok(
    h.events.some((event) => event.type === "compaction:auto-complete"),
    "the outcome event still fired before the restore failed"
  );
}

// ---------------------------------------------------------------------------
// 2. `release`: the silent terminal path has the same failure shape
// ---------------------------------------------------------------------------
{
  const h = harness();
  const lease = h.controller.begin("manual");
  assert.ok(lease, "the manual lease is claimed");

  h.throwOnNextEnd(1);
  assert.throws(() => h.controller.release(lease), /host writer boom/, "release reports its own restore failure");

  assert.equal(h.controller.isRunning(), false);
  assert.equal(h.state.run, "idle", "release's fallback restored the phase too");
}

// ---------------------------------------------------------------------------
// 2.5 `begin()` SUPERSEDE: a throwing restore must not strand the phase
// ---------------------------------------------------------------------------
// The lease is already gone when the restore throws (`abortActive` ran first), so without the
// fallback nothing could ever publish `compaction-end`: every later `begin()` returned null and
// `prepare` was refused, leaving prompts queued forever.
{
  const h = harness();
  const first = h.controller.begin("auto");
  assert.ok(first, "the first lease is claimed");

  h.throwOnNextEnd(1);
  assert.throws(() => h.controller.begin("reactive"), /host writer boom/, "the caller still sees the restore failure");
  assert.equal(h.state.run, "idle", "the fallback published compaction-end (the phase is not wedged)");
  assert.equal(h.controller.isRunning(), false, "and no lease survives the failed claim");
}

// ---------------------------------------------------------------------------
// 2.6 `cancel()` / `abortAndRestore`: a throwing restore must not strand the phase either
// ---------------------------------------------------------------------------
// `abortAndRestore` drops the lease before restoring. If the restore's host writer throws, the old
// code rethrew leaving `run: "compacting"` with no owner; the fallback must clear the wedge.
{
  const h = harness();
  const lease = h.controller.begin("manual");
  assert.ok(lease, "the manual lease is claimed");
  h.throwOnNextEnd(1);
  assert.throws(() => h.controller.cancel(), /host writer boom/, "the restore failure still surfaces");
  assert.equal(h.state.run, "idle", "the abortAndRestore fallback cleared the compacting phase");
  assert.equal(h.controller.isRunning(), false, "no lease survives the failed cancel");
}

// ---------------------------------------------------------------------------
// 3. The healthy path is unchanged (no fallback fires, no duplicate end)
// ---------------------------------------------------------------------------
{
  const h = harness();
  const lease = h.controller.begin("auto");
  assert.equal(h.controller.finish(lease, { status: "completed", tokensBefore: 50, tokensAfter: 5 }), true);
  assert.equal(h.state.run, "idle");
  assert.equal(h.controller.isRunning(), false);
  assert.equal(h.controller.finish(lease, { status: "completed" }), false, "a finished lease is no longer current");
  assert.equal(
    h.events.filter((event) => event.type === "compaction:auto-complete").length,
    1,
    "one completion row, never a duplicate from the fallback"
  );
}

console.log("compaction restore fallback validation passed");
