/**
 * Validates AgentLog.attachFileSink: JSONL writes, retention of pre-attach
 * entries (bounded, drained on attach), the cap's overflow behavior,
 * size-based rotation, silent degradation when the env fs has no appendFile,
 * detach semantics, and serializer failures contained on the sync exit path.
 *
 * Run: pnpm --filter @codent/core run validate:agent-log-file-sink
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgentLog, createLogExtension, MAX_PENDING_LOG_ENTRIES, clearCoreEnv, registerCoreEnv } from "../dist/dev.mjs";

import { waitFor } from "./helpers/log-capture.mjs";
import { TEMP_RM_OPTIONS } from "./helpers/temp-cleanup.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Real-fs CoreEnv (stat returns true sizes so rotation is observable). */
function createEnv(rootPath, { withAppendFile }) {
  const fsImpl = {
    readFile: async (p, encoding) => fs.promises.readFile(p, encoding),
    writeFile: async (p, content) => fs.promises.writeFile(p, content),
    mkdir: async (p) => fs.promises.mkdir(p, { recursive: true }),
    exists: async (p) =>
      fs.promises.access(p).then(
        () => true,
        () => false
      ),
    readdir: async (p) => {
      try {
        const entries = await fs.promises.readdir(p, { withFileTypes: true });
        return entries.map((e) => ({ name: e.name, type: e.isDirectory() ? "directory" : "file" }));
      } catch {
        return [];
      }
    },
    stat: async (p) => {
      const st = await fs.promises.stat(p);
      return { isDirectory: st.isDirectory(), isFile: st.isFile(), size: st.size, mtime: st.mtime };
    },
    remove: async (p) => fs.promises.rm(p, TEMP_RM_OPTIONS),
  };
  if (withAppendFile) {
    fsImpl.appendFile = async (p, content) => fs.promises.appendFile(p, content, "utf8");
    // The sync primitives are what the exit path uses; a host that has them must be modelled with
    // them, or `flushSync()` silently degrades to the async path and a sync assertion tests nothing.
    fsImpl.appendFileSync = (p, content) => fs.appendFileSync(p, content, "utf8");
    fsImpl.mkdirSync = (p) => fs.mkdirSync(p, { recursive: true });
    fsImpl.existsSync = (p) => fs.existsSync(p);
  }
  return {
    rootPath,
    getPlatform: async () => "linux",
    getArch: async () => "x64",
    getEnv: async () => ({}),
    homedir: async () => rootPath,
    fs: fsImpl,
    runCommand: async () => ({ stdout: "", stderr: "", code: 0 }),
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    fetch: async () => new Response(),
  };
}

const rootPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-file-sink-"));
registerCoreEnv(createEnv(rootPath, { withAppendFile: true }));

const logDir = path.join(rootPath, ".agents/logs/ses_test");
const filePath = path.join(logDir, "agent.log");

// ----------------------------------------------------------------------------
// 1. Pre-attach entries are retained (bounded) and drained into the first sink,
//    in emission order, exactly once. Post-attach entries persist with data +
//    error fields.
//    Regression guard: bootstrap emits before `bindSessionLogSink` attaches, so
//    dropping pre-attach entries silently lost every extension-load failure.
// ----------------------------------------------------------------------------
const log = new AgentLog();
log.info("system", "pre-attach-kept");
log.error("agent", "boom-3", new Error("test error"));

const detach = log.attachFileSink({
  dir: logDir,
  filename: "agent.log",
  maxBytes: 400,
  maxFiles: 3,
  flushIntervalMs: 20,
});

log.info("system", "hello-1");
log.warn("agent", "warn-2", { n: 2 });
log.error("agent", "boom-3", new Error("test error"));
// Poll for the flush instead of sleeping a fixed 80ms: the interval-based flush had not run
// yet on a loaded runner, which surfaced as an ENOENT reading a file that was about to exist.
const flushedLines = await waitFor(
  async () => {
    try {
      return (await fs.promises.readFile(filePath, "utf-8")).trim().split("\n");
    } catch {
      return [];
    }
  },
  (l) => l.filter(Boolean).length >= 5
);
const lines = flushedLines.filter(Boolean);
assert.equal(lines.length, 5, `pre-attach entries retained + drained, expected 5 lines, got ${lines.length}`);

// The drain precedes anything emitted after attach, so the retained bootstrap lines
// are the first thing in the file — never interleaved or reordered behind live entries.
assert.equal(JSON.parse(lines[0]).message, "pre-attach-kept", "retained entry drained first, in emission order");
assert.equal(JSON.parse(lines[0]).category, "system");
assert.equal(JSON.parse(lines[1]).message, "boom-3", "retained entries keep emission order");
assert.equal(JSON.parse(lines[1]).error?.message, "test error", "retained entry keeps its error field");
assert.equal(JSON.parse(lines[2]).message, "hello-1", "post-attach entry follows the drained ones");

const boom = JSON.parse(lines.find((l) => l.includes("boom-3") && l.includes("error")) ?? lines[1]);
assert.ok(boom.error?.message === "test error", "error field serialized as JSONL");

const warn = JSON.parse(lines.find((l) => l.includes("warn-2")));
assert.equal(warn.data.n, 2, "data object serialized");
console.log("pre-attach retention + JSONL OK:", lines.length, "lines");

// ----------------------------------------------------------------------------
// 1b. Retention is bounded and drains exactly once.
//    - Overflow past the cap keeps the newest entries and stays finite.
//    - Re-attaching must not replay already-drained entries.
// ----------------------------------------------------------------------------
{
  const capRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-pending-cap-"));
  const capDir = path.join(capRoot, ".agents/logs/ses_cap");
  const capFile = path.join(capDir, "agent.log");

  const capLog = new AgentLog();
  const overflow = MAX_PENDING_LOG_ENTRIES + 25;
  for (let i = 0; i < overflow; i++) capLog.info("system", `pending-${i}`);

  const capDetach = capLog.attachFileSink({ dir: capDir, filename: "agent.log", flushIntervalMs: 10 });
  const capLines = (
    await waitFor(
      async () => {
        try {
          return (await fs.promises.readFile(capFile, "utf-8")).trim().split("\n");
        } catch {
          return [];
        }
      },
      (l) => l.filter(Boolean).length >= MAX_PENDING_LOG_ENTRIES
    )
  ).filter(Boolean);

  assert.equal(
    capLines.length,
    MAX_PENDING_LOG_ENTRIES,
    `cap must bound retention to ${MAX_PENDING_LOG_ENTRIES}, got ${capLines.length}`
  );
  const first = JSON.parse(capLines[0]);
  const second = JSON.parse(capLines[1]).message;
  const last = JSON.parse(capLines[capLines.length - 1]).message;
  assert.equal(last, `pending-${overflow - 1}`, "newest entry is retained (oldest dropped at the cap)");
  // The overflow is recorded first, so a reader can tell "the log starts mid-bootstrap" from
  // "nothing went wrong". It occupies one slot of the same cap, so the reported loss is the
  // trimmed 25 PLUS the oldest surviving entry displaced by the marker itself (26), which is what
  // makes the count agree with the first id that survived below.
  assert.match(
    first.message,
    /^Log buffer overflowed .* 26 earliest entries were dropped/,
    `the cap reports what it dropped, got: ${first.message}`
  );
  assert.equal(
    second,
    `pending-${overflow - MAX_PENDING_LOG_ENTRIES + 1}`,
    "the oldest SURVIVING entries follow the overflow marker"
  );

  // Drain is one-shot: a second sink must not replay the first sink's entries.
  capDetach();
  const secondDetach = capLog.attachFileSink({ dir: capDir, filename: "agent.log", flushIntervalMs: 10 });
  capLog.info("system", "after-reattach");
  await capLog.flush();
  const afterReattach = (await fs.promises.readFile(capFile, "utf-8")).split("\n").filter(Boolean);
  const replayed = afterReattach.filter((l) => l.includes('pending-0"') || l.includes('pending-1"')).length;
  assert.equal(replayed, 0, "drained entries are not replayed by a later attach");
  assert.equal(afterReattach.filter((l) => l.includes("after-reattach")).length, 1, "post-reattach entry written once");
  secondDetach();

  // A *late* call on a superseded handle must not unbind the live sink. Both handles come from
  // `attachFileSink`, whose detach is conditional on the sink still being the active one — without
  // that guard the stale call clears the seam and every later entry is neither written nor
  // retained (verified by unguarding `detachSink` and watching this assertion fail).
  const staleHandle = capLog.attachFileSink({ dir: capDir, filename: "agent.log", flushIntervalMs: 10 });
  const liveHandle = capLog.attachFileSink({ dir: capDir, filename: "agent.log", flushIntervalMs: 10 });
  staleHandle(); // A's handle, called after B replaced it — the late/superseded call
  capLog.info("system", "after-stale-detach");
  capLog.flushSync();
  // The exit path writes synchronously, but it yields to a batch already in the chain; drain that
  // too or the read below races the queued write on a slow runner.
  await capLog.flush();
  const afterStale = await fs.promises.readFile(capFile, "utf-8");
  assert.ok(afterStale.includes("after-stale-detach"), "a superseded detach handle must not unbind the live sink");
  liveHandle();
  console.log("pending-buffer cap + one-shot drain OK:", capLines.length, "retained of", overflow);
}

// ----------------------------------------------------------------------------
// 2. Rotation: small batches push the file past maxBytes → segment files.
// ----------------------------------------------------------------------------
for (let batch = 0; batch < 6; batch++) {
  for (let i = 0; i < 3; i++) {
    log.info("system", `padding-${batch}-${i}-` + "x".repeat(60));
  }
  // Drain the batch instead of sleeping past the flush interval: rotation is decided from the
  // active file's size, so a fixed sleep both raced the flush and left the chain behind for the
  // assertions below.
  await log.flush();
}

const entries = (await fs.promises.readdir(logDir)).sort();
assert.ok(entries.includes("agent.log"), `active file present, got ${entries}`);
const rotated = entries.filter((e) => /^agent\.log\.\d+$/.test(e));
assert.ok(rotated.length >= 1, `expected >=1 rotated segment, got ${entries.join(", ")}`);
console.log("rotation OK:", entries.join(", "));

// ----------------------------------------------------------------------------
// 2b. `maxFiles: 1` keeps ONE file: the generic shift still wrote `agent.log.1`
//     (its `oldest` was `.0` and its loop did not run), so a host that asked for a
//     single file silently retained two.
// ----------------------------------------------------------------------------
{
  const oneDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-one-"));
  const oneLog = new AgentLog();
  const oneDetach = oneLog.attachFileSink({
    dir: oneDir,
    filename: "agent.log",
    maxBytes: 300,
    maxFiles: 1,
    flushIntervalMs: 10,
  });
  for (let batch = 0; batch < 6; batch++) {
    for (let i = 0; i < 3; i++) oneLog.info("system", `one-${batch}-${i}-` + "y".repeat(60));
    await oneLog.flush();
  }
  await oneDetach();
  const oneEntries = (await fs.promises.readdir(oneDir)).sort();
  assert.ok(oneEntries.includes("agent.log"), `active file present, got ${oneEntries}`);
  assert.deepEqual(
    oneEntries.filter((e) => /^agent\.log\.\d+$/.test(e)),
    [],
    `maxFiles: 1 must not create a rotated segment, got ${oneEntries.join(", ")}`
  );
  await fs.promises.rm(oneDir, TEMP_RM_OPTIONS);
  console.log("maxFiles: 1 keeps one file OK");
}

// ----------------------------------------------------------------------------
// 3. Silent degradation: fs without appendFile must not write nor throw.
// ----------------------------------------------------------------------------
{
  const noAppendRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-no-append-"));
  clearCoreEnv();
  registerCoreEnv(createEnv(noAppendRoot, { withAppendFile: false }));

  const noAppendLog = new AgentLog();
  const noAppendDetach = noAppendLog.attachFileSink({
    dir: path.join(noAppendRoot, ".agents/logs/ses_quiet"),
  });
  noAppendLog.info("system", "should-not-crash");
  await sleep(30);
  noAppendDetach();

  assert.equal(noAppendLog.getFileSinkDir(), null, "no sink dir recorded when degraded");
  const written = await fs.promises.readdir(noAppendRoot);
  assert.deepEqual(written, [], "no files written without appendFile");
  console.log("silent degradation OK (no appendFile → no write, no throw)");

  // Restore the real-fs env for the detach test below.
  clearCoreEnv();
  registerCoreEnv(createEnv(rootPath, { withAppendFile: true }));
}

// ----------------------------------------------------------------------------
// 3b. A failed write is reported to the session, throttled.
// ----------------------------------------------------------------------------
// The seam must never fail a run, so a write failure's only other trace is `console.error` — which
// a host with no stderr reader (ACP, remote) never sees. The agent then looks healthy while
// `agent.log` stays empty. `onPersistError` is the observable half; it must be throttled, because a
// full disk fails on every flush and each report re-enters the pipeline as a diagnostic.
{
  const failRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-persist-fail-"));
  const failingEnv = createEnv(failRoot, { withAppendFile: true });
  failingEnv.fs.appendFile = async () => {
    throw new Error("disk on fire");
  };
  clearCoreEnv();
  registerCoreEnv(failingEnv);

  const reports = [];
  const failLog = new AgentLog();
  const failDetach = failLog.attachFileSink({
    dir: path.join(failRoot, ".agents/logs/ses_fail"),
    onPersistError: (info) => reports.push(info),
  });

  failLog.error("system", "first failure");
  await sleep(400);
  assert.ok(reports.length >= 1, "a failed batch write is reported");
  assert.equal(reports[0].stage, "write", "with the stage that failed");
  assert.match(String(reports[0].error), /disk on fire/, "and the underlying reason");
  assert.ok(reports[0].consecutiveFailures >= 1, "and the consecutive-failure count");

  const reportsBefore = reports.length;
  failLog.error("system", "second failure");
  await sleep(400);
  assert.equal(reports.length, reportsBefore, "reports are throttled — one failing disk is one fact");

  failDetach();
  clearCoreEnv();
  registerCoreEnv(createEnv(rootPath, { withAppendFile: true }));
  await fs.promises.rm(failRoot, TEMP_RM_OPTIONS);
  console.log("persist-error reporting OK (reported once, throttled)");
}

// ----------------------------------------------------------------------------
// 3c. A shared sink reports ONE failure per owning manager/extension group, not one
//     per attached log (root + subagent logs share one batch failure).
// ----------------------------------------------------------------------------
{
  const sharedFailRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-persist-shared-"));
  const failingEnv = createEnv(sharedFailRoot, { withAppendFile: true });
  failingEnv.fs.appendFile = async () => {
    throw new Error("shared disk failure");
  };
  clearCoreEnv();
  registerCoreEnv(failingEnv);
  try {
    const reportsA = [];
    const reportsB = [];
    const extensionA = createLogExtension({
      resolveLog: () => null,
      onPersistError: (log, info) => reportsA.push({ log, info }),
    });
    const extensionB = createLogExtension({
      resolveLog: () => null,
      onPersistError: (log, info) => reportsB.push({ log, info }),
    });
    const dir = path.join(sharedFailRoot, ".agents/logs/shared");
    const logA1 = new AgentLog();
    const logA2 = new AgentLog();
    const logB1 = new AgentLog();
    const detachA1 = extensionA.attachSink(logA1, { dir, flushIntervalMs: 10, env: failingEnv });
    const detachA2 = extensionA.attachSink(logA2, { dir, flushIntervalMs: 10, env: failingEnv });
    const detachB1 = extensionB.attachSink(logB1, { dir, flushIntervalMs: 10, env: failingEnv });
    logA1.error("system", "manager-a-failure");
    logA2.error("system", "manager-a-second-log");
    logB1.error("system", "manager-b-failure");
    await waitFor(
      () => [reportsA.length, reportsB.length],
      ([a, b]) => a > 0 && b > 0
    );
    await sleep(50);
    assert.equal(reportsA.length, 1, "one manager with two logs receives one persist report, not two");
    assert.equal(reportsB.length, 1, "another manager sharing the same sink receives its own single report");
    assert.ok(
      reportsA[0].log === logA1 || reportsA[0].log === logA2,
      "the manager's report is attributed to one of its live logs"
    );
    detachA1();
    detachA2();
    detachB1();
    extensionA.dispose();
    extensionB.dispose();
  } finally {
    clearCoreEnv();
    registerCoreEnv(createEnv(rootPath, { withAppendFile: true }));
    await fs.promises.rm(sharedFailRoot, TEMP_RM_OPTIONS);
  }
  console.log("shared persist-error dedupe per manager group OK");
}

// ----------------------------------------------------------------------------
// 4. Detach stops writes.
// ----------------------------------------------------------------------------
// Drain BEFORE detaching. `detach()` lands the pending buffer but queues whatever batch is already
// in the flush chain (`void flush()`), and those lines are entries emitted *before* the detach — not
// writes that outlived it. Sleeping a fixed 40ms here assumed the chain was always caught up: true
// on a fast runner, false on Windows, where the queued batches landed between the snapshot and the
// comparison and the assertion read as "writes after detach" (this is the flake that failed CI).
await log.flush();
detach();
const afterDetach = await fs.promises.readFile(filePath, "utf-8");
log.info("system", "post-detach");
// Still wait, so a genuine write-after-detach has a chance to appear — that is what gives the
// assertion teeth.
await sleep(40);
assert.equal(await fs.promises.readFile(filePath, "utf-8"), afterDetach, "no writes after detach");
console.log("detach OK");

// ----------------------------------------------------------------------------
// 4b. A detach's final flush must NOT rotate.
//
// The shared-sink registry drops its entry synchronously and `detach()` is async, so a new binding
// can create a second sink for the same file while this one is still flushing. A segment move there
// would let two sinks fight over `archiveSegment`. Async-only env = the remote shape, where
// `flushSync` cannot land the buffer and the final batch goes through `flush()`.
// ----------------------------------------------------------------------------
{
  const rotRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-detach-rot-"));
  const rotDir = path.join(rotRoot, "logs");
  await fs.promises.mkdir(rotDir, { recursive: true });
  const rotFile = path.join(rotDir, "agent.log");
  // Already past maxBytes BEFORE the final batch: this is what makes rotation eligible.
  await fs.promises.writeFile(rotFile, "x".repeat(200) + "\n", "utf8");

  const asyncOnlyEnv = createEnv(rotRoot, { withAppendFile: true });
  delete asyncOnlyEnv.fs.appendFileSync;
  delete asyncOnlyEnv.fs.mkdirSync;

  const rotLog = new AgentLog();
  const rotDetach = rotLog.attachFileSink({
    dir: rotDir,
    filename: "agent.log",
    maxBytes: 120,
    maxFiles: 3,
    flushIntervalMs: 60_000,
    env: asyncOnlyEnv,
  });
  for (let i = 0; i < 5; i++) rotLog.info("system", `detach-${i}-${"y".repeat(30)}`);
  rotDetach();

  const afterFinal = await waitFor(
    async () => fs.promises.readFile(rotFile, "utf-8"),
    (content) => content.includes("detach-4-")
  );
  assert.ok(afterFinal.includes("detach-0-"), "the final batch is still written by the detach flush");
  assert.equal(
    (await fs.promises.readdir(rotDir)).some((name) => /^agent\.log\.\d+$/.test(name)),
    false,
    "a detached sink must not rotate the shared file"
  );
  await fs.promises.rm(rotRoot, TEMP_RM_OPTIONS);
  console.log("detach-no-rotation OK");
}

// ----------------------------------------------------------------------------
// 5. Reused log file: a later attachment appends to the same timeline, with no
//    session divider (the file is workspace-scoped; sessions are entry fields).
// ----------------------------------------------------------------------------
const log2 = new AgentLog();
const detach2 = log2.attachFileSink({
  dir: logDir,
  filename: "agent.log",
  flushIntervalMs: 20,
});
log2.info("system", "launch-2");
await log2.flush();

const content2 = await fs.promises.readFile(filePath, "utf-8");
assert.ok(content2.includes("hello-1"), "previous entries are still there");
assert.ok(content2.includes("launch-2"), "a later attachment appends to the same timeline");
assert.ok(!content2.includes("new session ---"), "no launch/session divider is written");
detach2();
console.log("reused-file append OK");

await fs.promises.rm(rootPath, TEMP_RM_OPTIONS);
// ----------------------------------------------------------------------------
// 6. An entry the serializer cannot handle is contained.
//    `handleEntry` runs *synchronously* from `AgentLog.log()`, on the agent's own execution path,
//    so a `JSON.stringify` throw (circular reference, BigInt, a throwing `toJSON`) would turn a
//    diagnostic into a run failure. Asserted on the sync path too (`flushSync`), because that is
//    the exit path where a throw would escape into a process-exit handler.
// ----------------------------------------------------------------------------
{
  const badRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-unserializable-"));
  const badDir = path.join(badRoot, ".agents/logs/ses_bad");
  const badFile = path.join(badDir, "agent.log");

  const badLog = new AgentLog();
  badLog.attachFileSink({ dir: badDir, filename: "agent.log", flushIntervalMs: 10_000 });

  const circular = { name: "loop" };
  circular.self = circular;
  assert.doesNotThrow(
    () => badLog.info("system", "circular", { data: circular }),
    "an unserializable entry must not throw into the caller (the agent's own path)"
  );

  badLog.info("system", "still-alive");
  badLog.flushSync(); // the exit path — a throw here would escape into `process.on("exit")`

  const written = fs
    .readFileSync(badFile, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  assert.equal(written.length, 1, `only the serializable entry is persisted, got ${written.length}`);
  assert.equal(written[0].message, "still-alive", "the sink keeps working after a rejected entry");
  assert.equal(
    written.filter((e) => e.message === "circular").length,
    0,
    "the unserializable entry is dropped, never written as a placeholder"
  );
  console.log("unserializable entry is contained OK:", written.length, "of 2 persisted");
}

// ----------------------------------------------------------------------------
// 7. AGENT_LOG_LEVEL filters what reaches disk (the seam defaults to `debug`)
// ----------------------------------------------------------------------------
{
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-level-"));
  const levelEnv = createEnv(root, { withAppendFile: true });
  registerCoreEnv(levelEnv);
  const previous = process.env.AGENT_LOG_LEVEL;
  process.env.AGENT_LOG_LEVEL = "warn";
  try {
    const levelLog = new AgentLog();
    const extension = createLogExtension({});
    // Absolute: this fixture's mock fs does not resolve relative paths (the sink passes `dir`
    // straight through to `appendFile`).
    const levelDir = path.join(root, "level");
    const detachLevel = extension.attachSink(levelLog, {
      dir: levelDir,
      filename: "agent.log",
      flushIntervalMs: 10,
      env: levelEnv,
    });
    levelLog.debug("system", "debug-dropped");
    levelLog.info("system", "info-dropped");
    levelLog.warn("system", "warn-kept");
    levelLog.error("system", "error-kept");

    const file = path.join(levelDir, "agent.log");
    const kept = await waitFor(
      async () => {
        try {
          return (await fs.promises.readFile(file, "utf-8")).trim().split("\n").filter(Boolean);
        } catch {
          return [];
        }
      },
      (rows) => rows.length >= 2
    );
    assert.deepEqual(
      kept.map((line) => JSON.parse(line).message),
      ["warn-kept", "error-kept"],
      "AGENT_LOG_LEVEL drops the noisier rows and keeps warn/error"
    );
    detachLevel();
    extension.dispose();
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOG_LEVEL;
    else process.env.AGENT_LOG_LEVEL = previous;
    await fs.promises.rm(root, TEMP_RM_OPTIONS);
    clearCoreEnv();
  }
  console.log("AGENT_LOG_LEVEL filters the persisted timeline OK");
}

// ----------------------------------------------------------------------------
// 7b. The level also filters the bootstrap PENDING buffer
//
// Entries are accepted by the seam while it still defaults to `debug`; the sink is bound later,
// and the drain used to hand them over without re-checking the level the extension just applied.
// That made `AGENT_LOG_LEVEL` ineffective for exactly the bootstrap rows it exists to quiet.
// ----------------------------------------------------------------------------
{
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-pending-level-"));
  const levelEnv = createEnv(root, { withAppendFile: true });
  registerCoreEnv(levelEnv);
  const previous = process.env.AGENT_LOG_LEVEL;
  process.env.AGENT_LOG_LEVEL = "warn";
  try {
    const pendingLog = new AgentLog();
    pendingLog.debug("system", "bootstrap-debug");
    pendingLog.info("system", "bootstrap-info");
    pendingLog.warn("system", "bootstrap-warn");

    const extension = createLogExtension({});
    const dir = path.join(root, "pending-level");
    const detach = extension.attachSink(pendingLog, {
      dir,
      filename: "agent.log",
      flushIntervalMs: 10,
      env: levelEnv,
    });
    pendingLog.error("system", "after-attach-error");

    const file = path.join(dir, "agent.log");
    const kept = await waitFor(
      async () => {
        try {
          return (await fs.promises.readFile(file, "utf-8")).trim().split("\n").filter(Boolean);
        } catch {
          return [];
        }
      },
      (rows) => rows.length >= 2
    );
    assert.deepEqual(
      kept.map((line) => JSON.parse(line).message),
      ["bootstrap-warn", "after-attach-error"],
      "the pending drain honours the level, so bootstrap debug/info never reach disk"
    );
    detach();
    extension.dispose();
  } finally {
    if (previous === undefined) delete process.env.AGENT_LOG_LEVEL;
    else process.env.AGENT_LOG_LEVEL = previous;
    await fs.promises.rm(root, TEMP_RM_OPTIONS);
    clearCoreEnv();
  }
  console.log("AGENT_LOG_LEVEL filters the pending bootstrap buffer OK");
}

// ----------------------------------------------------------------------------
// 5. `error.stack` is bounded at the same seam as the message
//
// V8 prefixes `stack` with `${name}: ${message}`, so an unbounded stack re-published a provider
// body the message bound had just truncated — one MB-scale JSONL line after a 4xx.
// ----------------------------------------------------------------------------
{
  // Own temp root: `rootPath` is removed by an earlier block, and the sink resolves its file
  // through CoreEnv, which the previous block also cleared in its `finally`.
  const stackRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-stack-bound-"));
  registerCoreEnv(createEnv(stackRoot, { withAppendFile: true }));
  try {
    const stackDir = path.join(stackRoot, ".agents/logs/ses_stack");
    const stackLog = new AgentLog();
    const detachStack = stackLog.attachFileSink({
      dir: stackDir,
      filename: "agent.log",
      flushIntervalMs: 10,
    });
    const huge = new Error("x".repeat(8_000));
    huge.stack = `${huge.name}: ${huge.message}\n${"    at frame\n".repeat(5_000)}`;
    stackLog.error("agent", "huge-error", huge);

    const file = path.join(stackDir, "agent.log");
    const raw = await waitFor(
      async () => {
        try {
          return (await fs.promises.readFile(file, "utf-8")).trim();
        } catch {
          return "";
        }
      },
      (text) => text.includes("huge-error")
    );
    const entry = JSON.parse(raw.split("\n").filter(Boolean).at(-1));
    assert.ok(entry.error.message.length <= 400, "error message bounded at the seam");
    assert.ok(entry.error.stack.length <= 2_000, "error stack bounded at the seam");
    detachStack();
  } finally {
    await fs.promises.rm(stackRoot, TEMP_RM_OPTIONS);
    clearCoreEnv();
  }
}

// ----------------------------------------------------------------------------
// 6. First sink creation does not truncate the shared log with writeFile("")
// ----------------------------------------------------------------------------
// Two processes/sinks can both observe "file missing" on first flush; the old exists→writeFile("")
// pair let the later creator truncate the first process's line. Creation now uses appendFile("").
{
  const firstRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-first-create-"));
  const firstEnv = createEnv(firstRoot, { withAppendFile: true });
  const emptyTruncations = [];
  const originalWriteFile = firstEnv.fs.writeFile;
  firstEnv.fs.writeFile = async (p, content) => {
    if (String(p).endsWith("/agent.log") && content === "") emptyTruncations.push(p);
    return originalWriteFile(p, content);
  };
  clearCoreEnv();
  registerCoreEnv(firstEnv);
  try {
    const firstDir = path.join(firstRoot, ".agents/logs/ses_first");
    const firstLog = new AgentLog();
    const detachFirst = firstLog.attachFileSink({ dir: firstDir, filename: "agent.log", flushIntervalMs: 10 });
    firstLog.info("system", "first-line");
    const raw = await waitFor(
      async () => {
        try {
          return await fs.promises.readFile(path.join(firstDir, "agent.log"), "utf-8");
        } catch {
          return "";
        }
      },
      (text) => text.includes("first-line")
    );
    assert.match(raw, /first-line/, "first line is written");
    assert.deepEqual(emptyTruncations, [], "initial sink creation must not truncate via writeFile('')");
    detachFirst();
  } finally {
    await fs.promises.rm(firstRoot, TEMP_RM_OPTIONS);
    clearCoreEnv();
  }
}

// ----------------------------------------------------------------------------
// 7. dispose() waits for a shared-sink final detach already in flight
// ----------------------------------------------------------------------------
{
  const delayRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agent-log-dispose-detach-"));
  const delayEnv = createEnv(delayRoot, { withAppendFile: false });
  let appendStarted;
  const started = new Promise((resolve) => {
    appendStarted = resolve;
  });
  let releaseAppend;
  const gate = new Promise((resolve) => {
    releaseAppend = resolve;
  });
  delayEnv.fs.appendFile = async (p, content) => {
    appendStarted();
    await gate;
    return fs.promises.appendFile(p, content, "utf8");
  };
  const extension = createLogExtension({ resolveLog: () => null });
  const sinkLog = new AgentLog();
  const detach = extension.attachSink(sinkLog, {
    dir: path.join(delayRoot, ".agents/logs/delayed"),
    env: delayEnv,
    flushIntervalMs: 100_000,
  });
  try {
    sinkLog.info("system", "final-batch");
    const priorDetach = detach();
    await started;
    let disposed = false;
    const disposing = extension.dispose().then(() => {
      disposed = true;
    });
    await sleep(5);
    assert.equal(disposed, false, "dispose waits for the in-flight shared-sink detach's final batch");
    releaseAppend();
    await Promise.all([priorDetach, disposing]);
    assert.equal(disposed, true, "dispose resolves once that final batch lands");
  } finally {
    releaseAppend();
    await fs.promises.rm(delayRoot, TEMP_RM_OPTIONS);
    clearCoreEnv();
  }
}

console.log("agent-log-file-sink validation passed");
