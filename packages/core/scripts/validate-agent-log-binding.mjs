/**
 * Validates the workspace log sink lifetime:
 * - one bind per agent, to the stable `.agents/logs` directory (no session subdirectory);
 * - later binds are no-ops (session switches never re-point the file);
 * - manager attach path vs standalone fallback;
 * - destroy order: flush → release.
 *
 * Run: pnpm --filter @codent/core run validate:agent-log-binding
 */

import assert from "node:assert/strict";

import { AgentLog, AgentLogBinding } from "../dist/dev.mjs";

function makeLog({ hasSink = true, pending = 0, pendingDropped = 0 } = {}) {
  const calls = [];
  return {
    calls,
    attachFileSink: (options) => {
      calls.push({ op: "attach", options });
      return () => calls.push({ op: "detach" });
    },
    flushSync: () => calls.push({ op: "flushSync" }),
    flush: async () => calls.push({ op: "flush" }),
    // The seam is closed AFTER the final flush: from then on it drops (and reports) instead of
    // buffering for a drain that will never come.
    close: () => calls.push({ op: "close" }),
    hasSink: () => hasSink,
    getPendingEntryCount: () => pending,
    getPendingDroppedCount: () => pendingDropped,
  };
}

function makeBinding({ log, attachViaManager, onEntriesDropped }) {
  return new AgentLogBinding({
    getLog: () => log,
    getCoreEnv: () => ({}),
    ...(attachViaManager ? { attachViaManager } : {}),
    ...(onEntriesDropped ? { onEntriesDropped } : {}),
  });
}

// ---------------------------------------------------------------------------
// 1. Manager path: one bind, stable directory, idempotent
// ---------------------------------------------------------------------------
{
  const log = makeLog();
  const binding = makeBinding({
    log,
    attachViaManager: (_log, options) => {
      log.calls.push({ op: "manager-attach", options });
      return () => log.calls.push({ op: "manager-detach" });
    },
  });

  binding.bind();
  assert.equal(log.calls.length, 1);
  assert.equal(log.calls[0].op, "manager-attach");
  assert.equal(log.calls[0].options.dir, ".agents/logs", "the timeline is workspace-scoped");

  binding.bind();
  binding.bind();
  assert.equal(log.calls.length, 1, "later binds (session changes) do not re-point the file");
}

// ---------------------------------------------------------------------------
// 2. Standalone fallback when no log extension is attached
// ---------------------------------------------------------------------------
{
  const log = makeLog();
  const binding = makeBinding({ log });
  binding.bind();
  assert.deepEqual(
    log.calls.map((call) => call.op),
    ["attach"],
    "no manager → AgentLog.attachFileSink"
  );
  assert.equal(log.calls[0].options.dir, ".agents/logs");
}

// ---------------------------------------------------------------------------
// 2b. Teardown phases are split: flush keeps the sink open, close detaches it
// ---------------------------------------------------------------------------
{
  const log = makeLog();
  const binding = makeBinding({
    log,
    attachViaManager: () => {
      log.calls.push({ op: "manager-attach" });
      return () => log.calls.push({ op: "detach" });
    },
  });
  binding.bind();
  await binding.flushBeforeTeardown();
  assert.deepEqual(
    log.calls.map((call) => call.op),
    ["manager-attach", "flushSync", "flush"],
    "phase 1 flushes but does not close or detach the sink"
  );
  await binding.closeAfterTeardown();
  assert.deepEqual(
    log.calls.map((call) => call.op),
    ["manager-attach", "flushSync", "flush", "close", "detach"],
    "phase 2 closes the seam and detaches after the lease-release window"
  );
}

// ---------------------------------------------------------------------------
// 3. Destroy order: flush, then release; idempotent
// ---------------------------------------------------------------------------
{
  const log = makeLog();
  const binding = makeBinding({
    log,
    attachViaManager: () => {
      log.calls.push({ op: "manager-attach" });
      return () => log.calls.push({ op: "detach" });
    },
  });
  binding.bind();
  await binding.flushOnDestroy();
  assert.deepEqual(
    log.calls.map((call) => call.op),
    ["manager-attach", "flushSync", "flush", "close", "detach"],
    "destroy flushes (sync + awaited async), closes the seam, then releases"
  );

  await binding.flushOnDestroy();
  assert.deepEqual(
    log.calls.map((call) => call.op),
    ["manager-attach", "flushSync", "flush", "close", "detach", "flushSync", "flush", "close"],
    "detach is idempotent"
  );
}

// ---------------------------------------------------------------------------
// 4. A build that never bound still reports its dropped bootstrap buffer
// ---------------------------------------------------------------------------
{
  const log = makeLog({ hasSink: false, pending: 2, pendingDropped: 1 });
  const dropped = [];
  const binding = makeBinding({ log, onEntriesDropped: (info) => dropped.push(info) });
  const warnings = [];
  const original = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    await binding.flushOnDestroy();
    await binding.flushOnDestroy();
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1, "the unbound drop warning is one-shot");
  assert.match(warnings[0], /dropping 2 buffered log entries and 1 already-overflowed/);
  assert.equal(dropped.length, 1, "onEntriesDropped fires once across repeated flushOnDestroy");
  assert.deepEqual(dropped[0], { stage: "unbound", count: 2, capDropped: 1 });
}

// ---------------------------------------------------------------------------
// 5. A throwing drop callback is retried on the next teardown (not marked reported early)
// ---------------------------------------------------------------------------
{
  const log = new AgentLog();
  log.info("system", "retry-drop");
  let attempts = 0;
  const infos = [];
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  const binding = makeBinding({
    log,
    onEntriesDropped: (info) => {
      attempts += 1;
      if (attempts === 1) throw new Error("channel down");
      infos.push(info);
    },
  });
  try {
    await binding.flushOnDestroy();
    assert.equal(attempts, 1, "first delivery attempted");
    assert.equal(log.getPendingEntryCount(), 1, "a failed callback keeps the pending buffer for retry");
    assert.equal(warnings.length, 1, "warning printed once");
    await binding.flushOnDestroy();
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(attempts, 2, "the callback is retried on the next flushOnDestroy");
  assert.deepEqual(infos, [{ stage: "unbound", count: 1 }], "retry delivers the drop info once");
  assert.equal(warnings.length, 1, "the retry does not duplicate the warning");
  assert.equal(log.getPendingEntryCount(), 0, "a successful report clears the pending buffer");
  assert.equal(log.getPendingDroppedCount(), 0, "pending drop counters are cleared too");
}

// ---------------------------------------------------------------------------
// 6. flushOnDestroy reports AFTER awaiting log.flush(), so entries emitted during the flush count
// ---------------------------------------------------------------------------
{
  let pending = 1;
  let releaseFlush;
  const flushGate = new Promise((resolve) => {
    releaseFlush = resolve;
  });
  const calls = [];
  const dropped = [];
  const log = {
    attachFileSink: () => () => {},
    flushSync: () => calls.push("flushSync"),
    flush: () => {
      calls.push("flush");
      return flushGate;
    },
    close: () => calls.push("close"),
    detachSink: () => calls.push("detach"),
    hasSink: () => false,
    hasEverAttached: () => false,
    getPendingEntryCount: () => pending,
    getPendingDroppedCount: () => 0,
    clearPendingEntries: () => {
      pending = 0;
    },
  };
  const binding = makeBinding({ log, onEntriesDropped: (info) => dropped.push(info) });
  const destroying = binding.flushOnDestroy();
  await Promise.resolve();
  pending = 2; // a late entry lands while the async flush is still in flight
  releaseFlush();
  await destroying;
  assert.deepEqual(dropped, [{ stage: "unbound", count: 2 }], "pending is counted after awaiting flush()");
  assert.deepEqual(calls, ["flushSync", "flush", "close"], "flush is awaited before report/close");
  assert.equal(pending, 0, "clearPendingEntries consumed the reported buffer");
}

// ---------------------------------------------------------------------------
// 7. close/report release a never-attached pending buffer (no retained entries after teardown)
// ---------------------------------------------------------------------------
{
  const log = new AgentLog();
  log.info("system", "closed-unbound");
  log.info("system", "closed-unbound-2");
  assert.equal(log.getPendingEntryCount(), 2);
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    log.close();
    assert.equal(log.getPendingEntryCount(), 0, "close clears a never-attached pending buffer");
    assert.equal(log.getPendingDroppedCount(), 0);
  } finally {
    console.warn = originalWarn;
  }

  const reportedLog = new AgentLog();
  reportedLog.info("system", "reported-unbound");
  const binding = makeBinding({ log: reportedLog, onEntriesDropped: () => {} });
  const warnings = [];
  console.warn = (message) => warnings.push(String(message));
  try {
    await binding.flushOnDestroy();
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(Array.from(warnings).length, 1);
  assert.equal(reportedLog.getPendingEntryCount(), 0, "a successful unbound report clears the pending buffer");
  assert.equal(reportedLog.getPendingDroppedCount(), 0);
}

console.log("agent-log-binding validation passed");
