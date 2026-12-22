/* eslint-disable max-lines -- the command-job suite keeps record/log/teardown/lifecycle cases together; splitting them would duplicate the filesystem env and temp fixture setup. */
/**
 * Validates CommandJobRegistry poll/kill/destroyAll semantics plus the durable
 * per-job log: creation, arrival order, stderr marking, terminal footer,
 * unbounded size, eviction/teardown deletion, stale sweep and degraded hosts.
 *
 * Run: pnpm --filter @codent/core run validate:command-job-registry
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  COMMAND_JOB_CACHE_DIR,
  MAX_JOB_LOG_AGE_MS,
  AgentCommandService,
  BackgroundWorkService,
  CommandJobRegistry,
  TURN_CONTEXT_KINDS,
  clearCoreEnv,
  collectRunCommandToolCallIds,
  contextAttributesFromText,
  createBackgroundMiddleware,
  flushExtensionExitFlushesSync,
  formatContextSectionUserContent,
  formatSectionTag,
  getToolMetadata,
  createGetCommandOutputTool,
  createKillCommandTool,
  formatBackgroundJobsSection,
  registerCoreEnv,
  runningBackgroundCommandLogPaths,
  cancelInterruptedBackgroundCommands,
  parseJobLogFooter,
  sweepStaleJobLogs,
} from "../dist/dev.mjs";

import { TEMP_RM_OPTIONS } from "./helpers/temp-cleanup.mjs";

const registry = new CommandJobRegistry();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MIB = 1024 * 1024;
/** The size cap this feature deliberately does NOT have any more (regression guard). */
const REMOVED_JOB_LOG_CAP_BYTES = 16 * MIB;

// ---------------------------------------------------------------------------
// Mock CoreEnv backed by the real filesystem (relative paths resolve against
// rootPath, like the Node adapter).
// ---------------------------------------------------------------------------
function createEnv(rootPath, { withAppendFile = true } = {}) {
  const resolve = (p) => (path.isAbsolute(p) ? p : path.join(rootPath, p));
  const fsImpl = {
    readFile: async (p, encoding) => fs.promises.readFile(resolve(p), encoding ?? "utf-8"),
    writeFile: async (p, content) => fs.promises.writeFile(resolve(p), content),
    mkdir: async (p) => fs.promises.mkdir(resolve(p), { recursive: true }),
    exists: async (p) =>
      fs.promises.access(resolve(p)).then(
        () => true,
        () => false
      ),
    readdir: async (p) => {
      try {
        const entries = await fs.promises.readdir(resolve(p), { withFileTypes: true });
        return entries.map((e) => ({ name: e.name, type: e.isDirectory() ? "directory" : "file" }));
      } catch {
        return [];
      }
    },
    stat: async (p) => {
      const st = await fs.promises.stat(resolve(p));
      return { isDirectory: st.isDirectory(), isFile: st.isFile(), size: st.size, mtime: st.mtime };
    },
    remove: async (p) => fs.promises.rm(resolve(p), TEMP_RM_OPTIONS),
  };
  if (withAppendFile === "throwing") {
    fsImpl.appendFile = async () => {
      throw new Error("appendFile failed");
    };
  } else if (withAppendFile) {
    fsImpl.appendFile = async (p, content) => fs.promises.appendFile(resolve(p), content, "utf8");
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

const rootPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), "command-job-registry-"));
const env = createEnv(rootPath);
registerCoreEnv(env);

const abs = (relPath) => path.join(rootPath, relPath);
const logExists = async (relPath) =>
  fs.promises.access(abs(relPath)).then(
    () => true,
    () => false
  );
/** Wait until the log contains `needle` (writer flushes on a timer). */
async function waitForLog(relPath, needle, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const content = await fs.promises.readFile(abs(relPath), "utf-8").catch(() => "");
    if (content.includes(needle) || Date.now() > deadline) return content;
    await sleep(25);
  }
}

/**
 * Wait until a log no longer exists. Deletions are asynchronous — the registry's log
 * `remove()` awaits an in-flight flush before unlinking — so a fixed settle sleep is a
 * flake under load (too short) or dead time when idle. Polling is neither.
 */
/** Wait until a file contains `needle` (record writes are serialized/fire-and-forget). */
async function waitForFileContent(relPath, needle, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const content = await fs.promises.readFile(abs(relPath), "utf-8").catch(() => "");
    if (content.includes(needle) || Date.now() > deadline) return content;
    await sleep(25);
  }
}

async function waitForLogGone(relPath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while ((await logExists(relPath)) && Date.now() < deadline) {
    await sleep(25);
  }
}

// ---------------------------------------------------------------------------
// 1. Create a job
// ---------------------------------------------------------------------------
const job = registry.create("echo hello");
assert.equal(job.status, "running");
assert.ok(job.id.startsWith("job_"));
assert.equal(job.stdout, "");
assert.equal(job.stderr, "");
assert.equal(job.exitCode, null);
assert.ok(job.startedAt > 0);
assert.equal(job.endedAt, null);
assert.equal(job.logPath, `${COMMAND_JOB_CACHE_DIR}/${job.id}.log`);

// ---------------------------------------------------------------------------
// 2. Append output and poll incrementally
// ---------------------------------------------------------------------------
registry.appendStdout(job.id, "hello\n");
registry.appendStderr(job.id, "warn: test\n");

let result = registry.poll(job.id);
assert.equal(result.jobId, job.id);
assert.equal(result.status, "running");
assert.equal(result.stdout, "hello\n");
assert.equal(result.stderr, "warn: test\n");
assert.equal(result.exitCode, null);
assert.equal(result.running, true);
assert.equal(result.logPath, job.logPath);

// Second poll returns empty (cursor advanced)
result = registry.poll(job.id);
assert.equal(result.stdout, "");
assert.equal(result.stderr, "");

// ---------------------------------------------------------------------------
// 3. Append after poll — only new data returned
// ---------------------------------------------------------------------------
registry.appendStdout(job.id, "world\n");
result = registry.poll(job.id);
assert.equal(result.stdout, "world\n");
assert.equal(result.stderr, "");

// ---------------------------------------------------------------------------
// 4. markExited transitions status
// ---------------------------------------------------------------------------
registry.markExited(job.id, 0);
assert.equal(job.status, "exited");
assert.equal(job.exitCode, 0);
assert.ok(job.endedAt !== null);

result = registry.poll(job.id);
assert.equal(result.status, "exited");
assert.equal(result.running, false);

// ---------------------------------------------------------------------------
// 5. Log content: header, arrival order, stderr marking, terminal footer
// ---------------------------------------------------------------------------
{
  const content = await waitForLog(job.logPath, "[exit 0");
  assert.ok(
    content.startsWith("# echo hello\n"),
    `header starts the log, got: ${JSON.stringify(content.slice(0, 40))}`
  );
  assert.ok(/^# started \d{4}-/m.test(content), "header records the start time");

  const stdoutAt = content.indexOf("hello\n");
  const stderrAt = content.indexOf("[stderr] warn: test\n");
  const secondAt = content.indexOf("world\n");
  const footerAt = content.indexOf("[exit 0 · exited · finished ");
  assert.ok(stdoutAt > 0, "stdout written");
  assert.ok(stderrAt > stdoutAt, "stderr marked and ordered after the preceding stdout chunk");
  assert.ok(secondAt > stderrAt, "later stdout follows in arrival order");
  assert.ok(footerAt > secondAt, "terminal footer closes the log");
  console.log("job log content OK");
}

// ---------------------------------------------------------------------------
// 6. Running jobs can be killed (and the log records the terminal status)
// ---------------------------------------------------------------------------
let killCalled = false;
const killable = registry.create("sleep 10");
registry.appendStdout(killable.id, "listening on :5173\n");
registry.setKill(killable.id, async () => {
  killCalled = true;
});
const killed = await registry.kill(killable.id);
assert.equal(killed, true);
assert.equal(killCalled, true);
assert.equal(killable.status, "killed");

{
  const content = await waitForLog(killable.logPath, "· killed ·");
  assert.ok(content.includes("[exit n/a · killed · finished "), "killed job log carries a footer");
  assert.ok(content.includes("listening on :5173"), "killed job log keeps its output");
  console.log("kill footer OK");
}

// ---------------------------------------------------------------------------
// 7. Unknown job returns null from get/poll
// ---------------------------------------------------------------------------
assert.equal(registry.get("nonexistent"), undefined);
assert.equal(registry.poll("nonexistent"), null);

// ---------------------------------------------------------------------------
// 8. Append after non-running is no-op (memory and log)
// ---------------------------------------------------------------------------
registry.appendStdout(job.id, "after exit\n");
result = registry.poll(job.id);
assert.equal(result.stdout, ""); // no data — we stopped appending when exited
assert.equal((await waitForLog(job.logPath, "[exit 0")).includes("after exit"), false);

// ---------------------------------------------------------------------------
// 9. destroyAll kills all, clears, and deletes the logs
// ---------------------------------------------------------------------------
const jobA = registry.create("echo a");
const jobB = registry.create("echo b");
registry.appendStdout(jobA.id, "a\n");
registry.appendStdout(jobB.id, "b\n");
assert.ok(registry.get(jobA.id) !== undefined);
assert.ok(registry.get(jobB.id) !== undefined);
// Let both writers create their files before teardown.
await waitForLog(jobA.logPath, "# echo a");
await waitForLog(jobB.logPath, "# echo b");
await registry.destroyAll();
assert.equal(registry.get(jobA.id), undefined);
assert.equal(registry.get(jobB.id), undefined);
assert.equal(await logExists(jobA.logPath), false, "teardown deletes the job log");
assert.equal(await logExists(jobB.logPath), false, "teardown deletes the job log");
console.log("teardown log deletion OK");

// ---------------------------------------------------------------------------
// 10. No size cap: background output is always written, nothing is truncated
// ---------------------------------------------------------------------------
{
  const bigJob = registry.create("echo big");
  const chunkFor = (i) => `${String(i).padStart(2, "0")}-` + "x".repeat(MIB - 4) + "\n";
  const CHUNKS = 17;
  for (let i = 0; i < CHUNKS; i++) registry.appendStdout(bigJob.id, chunkFor(i));
  registry.markExited(bigJob.id, 0);

  const content = await waitForLog(bigJob.logPath, "[exit 0");
  const stat = await fs.promises.stat(abs(bigJob.logPath));
  assert.equal(content.includes("log truncated"), false, "no truncation marker is ever written");
  assert.ok(content.startsWith("# echo big\n"), "header intact");
  assert.ok(content.includes("00-"), "first chunk retained");
  assert.ok(content.includes(`${String(CHUNKS - 1).padStart(2, "0")}-`), "LAST chunk retained too (past 16 MiB)");
  assert.ok(stat.size > REMOVED_JOB_LOG_CAP_BYTES, `log exceeds the removed 16 MiB cap, got ${stat.size} bytes`);
  assert.ok(content.includes("[exit 0 · exited · finished "), "footer written after an over-cap log");
  console.log("no size cap OK:", stat.size, "bytes (over the removed", REMOVED_JOB_LOG_CAP_BYTES, "cap)");
}

// ---------------------------------------------------------------------------
// 11. Registry eviction deletes the evicted job's log
// ---------------------------------------------------------------------------
{
  const created = [];
  for (let i = 0; i < 51; i++) {
    const j = registry.create(`evict-${i}`);
    registry.appendStdout(j.id, `out-${i}\n`);
    if (i === 0) {
      // The file must exist before eviction, or the deletion assertion below passes
      // vacuously ("deleted" is indistinguishable from "never created").
      const seeded = await waitForLog(j.logPath, "out-0");
      assert.ok(seeded.includes("out-0"), "eviction candidate log exists before eviction");
    }
    registry.markExited(j.id, 0);
    await registry.collectCompleted(); // notified finished jobs are the evictable ones
    created.push(j);
  }
  await waitForLogGone(created[0].logPath);
  assert.equal(await logExists(created[0].logPath), false, "evicted job log deleted");
  // Poll for the retained log's content too: asserting merely that the path exists could
  // race the writer's flush on a slow runner.
  const kept = await waitForLog(created[50].logPath, "out-50");
  assert.ok(kept.includes("out-50"), "retained job log kept");
  console.log("eviction log deletion OK");
}

// ---------------------------------------------------------------------------
// 12. Degraded host: fs without appendFile → null path, no writes, no throw
// ---------------------------------------------------------------------------
{
  const noAppendRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "command-job-no-append-"));
  clearCoreEnv();
  registerCoreEnv(createEnv(noAppendRoot, { withAppendFile: false }));

  const quiet = registry.create("echo quiet");
  assert.equal(quiet.logPath, null, "no log path without appendFile");
  registry.appendStdout(quiet.id, "ignored\n");
  registry.appendStderr(quiet.id, "ignored\n");
  registry.markExited(quiet.id, 0);
  const quietPoll = registry.poll(quiet.id);
  assert.equal(quietPoll.logPath, null);
  assert.equal(quietPoll.status, "exited");
  assert.deepEqual(await fs.promises.readdir(noAppendRoot), [], "nothing written without appendFile");
  console.log("degraded host OK (no appendFile → null path, no write, no throw)");

  clearCoreEnv();
  registerCoreEnv(createEnv(rootPath));
}

// ---------------------------------------------------------------------------
// 13. Runtime write failure: logging degrades and the path stops being advertised
// ---------------------------------------------------------------------------
{
  /** Poll until the registry stops advertising a job's log path (the flush is debounced + async). */
  const waitForLogPathCleared = async (id, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (registry.get(id)?.logPath === null) return;
      await sleep(25);
    }
  };

  const throwRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "command-job-throwing-"));
  clearCoreEnv();
  registerCoreEnv(createEnv(throwRoot, { withAppendFile: "throwing" }));

  const failing = registry.create("echo failing");
  assert.equal(failing.logPath, `${COMMAND_JOB_CACHE_DIR}/${failing.id}.log`, "path advertised while healthy");
  registry.appendStdout(failing.id, "boom\n");
  // The flush is DEBOUNCED (`JOB_LOG_FLUSH_INTERVAL_MS`) and then awaits real I/O, so the failure is
  // observed on a timer rather than synchronously. A fixed 400 ms wait therefore raced a loaded CI
  // runner (Windows) and read the path as still advertised, while the same code passed locally. Wait
  // for the CONDITION: the assertion is unchanged, it just stops depending on how fast a machine gets
  // through a 250 ms timer plus a write.
  await waitForLogPathCleared(failing.id, 5_000);
  assert.equal(registry.get(failing.id)?.logPath, null, "path cleared after a write failure");
  assert.equal(registry.poll(failing.id).logPath, null, "poll stops advertising the path");
  assert.doesNotThrow(() => registry.appendStderr(failing.id, "more\n"));
  assert.doesNotThrow(() => registry.markExited(failing.id, 1));
  // A non-zero exit is `failed` now (this call exits 1). The assertion's point is the query, which must
  // keep working when logging degraded — the status is the honest one for the exit it was given.
  assert.equal(registry.poll(failing.id).status, "failed", "job stays queryable after a logging failure");
  console.log("runtime log failure OK (path cleared, command unaffected)");

  clearCoreEnv();
  registerCoreEnv(createEnv(rootPath));
}

// ---------------------------------------------------------------------------
// 14. Stale sweep: only logs past the age threshold are removed
// ---------------------------------------------------------------------------
{
  const staleRel = `${COMMAND_JOB_CACHE_DIR}/job_stale.log`;
  const freshRel = `${COMMAND_JOB_CACHE_DIR}/job_fresh.log`;
  await fs.promises.mkdir(abs(COMMAND_JOB_CACHE_DIR), { recursive: true });
  await fs.promises.writeFile(abs(staleRel), "# stale\n");
  await fs.promises.writeFile(abs(freshRel), "# fresh\n");
  const old = new Date(Date.now() - MAX_JOB_LOG_AGE_MS - 60_000);
  await fs.promises.utimes(abs(staleRel), old, old);

  const swept = await sweepStaleJobLogs({ force: true });
  assert.equal(swept, 1, `expected exactly the stale log to be swept, got ${swept}`);
  assert.equal(await logExists(staleRel), false, "stale log removed");
  assert.equal(await logExists(freshRel), true, "fresh log kept");
  console.log("stale sweep OK");
}

// ---------------------------------------------------------------------------
// 9. A failed exit is `failed`, and a kill of a finished job says so
// ---------------------------------------------------------------------------
//
// `markExited`'s ternary read `… ? "exited" : "exited"`, so EVERY job that ended was recorded as a
// clean finish — and the completion notification maps `exited` to "completed", so a background command
// that failed was announced to the model as completed. `kill` returned `true` for a job that had
// already finished, so `kill_command` claimed to have killed it and its "was not running" branch was
// unreachable.

{
  const ok = registry.create("echo ok");
  registry.markExited(ok.id, 0);
  assert.equal(ok.status, "exited", "a zero exit is a clean finish");

  const failed = registry.create("exit 7");
  registry.markExited(failed.id, 7);
  assert.equal(failed.status, "failed", "a non-zero exit is a failure, not a finish");
  assert.equal(failed.exitCode, 7, "…and the real code is kept");

  const signalled = registry.create("sleep 1");
  registry.markExited(signalled.id, null);
  assert.equal(signalled.status, "failed", "no exit status (the child was signalled) is not a success");
  assert.equal(signalled.exitCode, null, "explicit null (signalled) is preserved instead of rewritten to 1");

  assert.equal(await registry.kill(ok.id), false, "killing a finished job reports that nothing was killed");
  assert.equal(await registry.kill("nonexistent"), false, "…as does an unknown job");
  const running = registry.create("sleep 30");
  registry.setKill(running.id, async () => {});
  assert.equal(await registry.kill(running.id), true, "killing a running job reports that it killed it");

  // `kill_command` hands back the job's durable log: killing stops the stream, it does not erase what
  // the job produced, and that file is the one the background `run_command` advertises.
  const commandService = {
    kill: async (jobId) => {
      await registry.ready();
      const existing = registry.get(jobId);
      if (!existing) throw new Error(`Unknown background jobId: ${jobId}`);
      const killed = await registry.kill(jobId);
      const after = registry.get(jobId);
      return { killed, status: after?.status ?? "killed", logPath: after?.logPath };
    },
  };
  const tool = createKillCommandTool({ context: { getCommandService: () => commandService } });
  const logged = registry.create("echo logged");
  registry.appendStdout(logged.id, "some output\n");
  registry.markExited(logged.id, 0); // finished: killing it stops nothing
  const result = await tool.execute({ jobId: logged.id }, {});
  assert.equal(result.killed, false, "a finished job is reported as not running");
  assert.equal(result.cachedOutputPath, logged.logPath, "…and its log path is returned, not null");
}

// ---------------------------------------------------------------------------
// 13. Durable records: a restart restores status/output and delivers once
// ---------------------------------------------------------------------------
{
  const owner = "ses_durable";
  // A getter is the production shape: the registry is built before `ensureSessionData()` exists.
  const first = new CommandJobRegistry(env, { ownerSessionId: () => owner });
  await first.ready();
  const finished = first.create("echo durable", "call_durable");
  first.appendStdout(finished.id, "durable output\n");
  first.markExited(finished.id, 0);
  const recordPath = `${COMMAND_JOB_CACHE_DIR}/${finished.id}.json`;
  const record = await waitForFileContent(recordPath, '"status":"exited"');
  assert.ok(record.includes('"status":"exited"'), "terminal record persisted");

  const resumed = new CommandJobRegistry(env, { ownerSessionId: owner });
  await resumed.ready();
  assert.equal(resumed.get(finished.id)?.status, "exited", "resume restores the terminal status");
  assert.equal(
    resumed.get(finished.id)?.toolCallId,
    "call_durable",
    "…and the tool-call id used by the section filter"
  );
  const polled = resumed.poll(finished.id);
  assert.equal(polled?.stdout, "durable output\n", "first poll after resume returns the persisted tail");
  // The middleware's two-phase contract: peek (no mark) → persist the notification → mark.
  const peeked = await resumed.collectCompleted({ markNotified: false });
  assert.equal(peeked.filter((j) => j.id === finished.id).length, 1, "…and queues the completion");
  assert.ok(peeked.find((j) => j.id === finished.id)?.logPath, "…with the full log path");
  assert.equal(
    (await resumed.collectCompleted({ markNotified: false })).filter((j) => j.id === finished.id).length,
    1,
    "…and a crash before the notification re-delivers instead of dropping it"
  );
  await resumed.markNotified([finished.id]);
  assert.deepEqual(await resumed.collectCompleted(), [], "marking makes the completion exactly-once");

  const afterNotify = new CommandJobRegistry(env, { ownerSessionId: owner });
  await afterNotify.ready();
  assert.deepEqual(await afterNotify.collectCompleted(), [], "the notified flag survives a restart");
  assert.equal(afterNotify.get(finished.id)?.status, "exited");

  // The kill tool works on a restored job too (no "unknown jobId" after resume).
  const getTool = createGetCommandOutputTool({
    context: {
      getCommandService: () => ({
        poll: async (jobId) => {
          await afterNotify.ready();
          const result = afterNotify.poll(jobId);
          if (!result) throw new Error(`Unknown background jobId: ${jobId}`);
          return result;
        },
      }),
    },
  });
  const out = await getTool.execute({ jobId: finished.id }, {});
  assert.equal(out.status, "exited");
  assert.equal(out.cachedOutputPath, finished.logPath);

  await first.clear();
  await resumed.clear();
  await afterNotify.clear();
}

{
  // A `running` record from a dead process is not "still running": mark it interrupted, close the
  // log, and notify with the log path so the model can read whatever was produced.
  const owner = "ses_interrupted";
  const first = new CommandJobRegistry(env, { ownerSessionId: owner });
  await first.ready();
  const running = first.create("sleep 60", "call_running");
  first.appendStdout(running.id, "partial\n");
  await waitForLog(running.logPath, "partial");
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${running.id}.json`, '"status":"running"');

  const resumed = new CommandJobRegistry(env, { ownerSessionId: owner });
  await resumed.ready();
  const restored = resumed.get(running.id);
  assert.equal(restored?.status, "killed", "a running record from a closed session is a cancel, not a command failure");
  assert.equal(restored?.toolCallId, "call_running", "…and keeps its tool-call id");
  assert.match(
    restored?.stderr ?? "",
    /Cancelled because the session ended/,
    "with the reason both background kinds share — nobody pressed Esc"
  );
  const completed = await resumed.collectCompleted();
  assert.equal(completed.filter((j) => j.id === running.id).length, 1, "the interruption is notified");
  const logAfter = await waitForLog(running.logPath, "· interrupted ·");
  assert.ok(logAfter.includes("· interrupted ·"), "the log gets an interrupted footer");

  const getTool = createGetCommandOutputTool({
    context: {
      getCommandService: () => ({
        poll: async (jobId) => {
          await resumed.ready();
          const result = resumed.poll(jobId);
          if (!result) throw new Error(`Unknown background jobId: ${jobId}`);
          return result;
        },
      }),
    },
  });
  const out = await getTool.execute({ jobId: running.id }, {});
  assert.equal(out.status, "killed", "polling a job whose session ended reports the cancel");
  assert.equal(out.cachedOutputPath, running.logPath, "the log path survives the restart");

  await first.clear();
  await resumed.clear();
}

{
  // The crash window: the log already carries the `interrupted` footer while the record still says
  // `running` (the `killed` record is persisted a moment later). It is the SAME event as the
  // no-footer case above, so it must not be reported as a command failure.
  const owner = "ses_interrupted_footer";
  const first = new CommandJobRegistry(env, { ownerSessionId: owner });
  await first.ready();
  const job = first.create("sleep 60", "call_ifooter");
  first.appendStdout(job.id, "partial\n");
  await waitForLog(job.logPath, "partial");
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${job.id}.json`, '"status":"running"');
  await env.fs.appendFile(job.logPath, `[exit n/a · interrupted · finished ${new Date().toISOString()}]\n`);

  const resumed = new CommandJobRegistry(env, { ownerSessionId: owner });
  await resumed.ready();
  assert.equal(
    resumed.get(job.id)?.status,
    "killed",
    "an interrupted footer is a session-end cancel, not a command failure"
  );
  await first.clear();
  await resumed.clear();
}

{
  // Records are scoped to the disk session: a fork/`/new` must not inherit another conversation's
  // background jobs.
  const ownerA = new CommandJobRegistry(env, { ownerSessionId: "ses_scope_a" });
  await ownerA.ready();
  const job = ownerA.create("echo scoped");
  ownerA.markExited(job.id, 0);
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${job.id}.json`, '"status":"exited"');

  const ownerB = new CommandJobRegistry(env, { ownerSessionId: "ses_scope_b" });
  await ownerB.ready();
  assert.equal(ownerB.get(job.id), undefined, "another session does not restore the record");
  await ownerA.clear();
  await ownerB.clear();
}

// ---------------------------------------------------------------------------
// 14. Background-jobs turn-context section: durable pointer after compaction
// ---------------------------------------------------------------------------
{
  const rows = [
    {
      jobId: "job_running",
      command: "npm run dev",
      status: "running",
      exitCode: null,
      logPath: `.agents/cache/command-jobs/job_running.log`,
      startedAt: 2,
    },
    {
      jobId: "job_done",
      command: "npm test",
      status: "exited",
      exitCode: 0,
      logPath: `.agents/cache/command-jobs/job_done.log`,
      startedAt: 1,
    },
  ];
  const section = formatBackgroundJobsSection(rows);
  assert.ok(section.includes("<background_jobs>"), "section has its tag");
  assert.ok(section.indexOf("job_running") < section.indexOf("job_done"), "running jobs come first");
  assert.ok(section.includes("running") && section.includes("exited (exit 0)"));
  assert.ok(section.includes("job_done.log"), "the durable log pointer is included");
  assert.ok(!section.includes("npm test output"), "output is not duplicated in the pointer");

  assert.equal(formatBackgroundJobsSection([]), undefined, "no jobs → no section");

  // Only `run_command` calls still in the wire count; other tools do not.
  const inContext = collectRunCommandToolCallIds([
    { role: "assistant", toolCalls: [{ id: "call_visible", function: { name: "run_command", arguments: "{}" } }] },
    { role: "assistant", toolCalls: [{ id: "call_read", function: { name: "read_file", arguments: "{}" } }] },
  ]);
  assert.deepEqual([...inContext], ["call_visible"], "only run_command tool calls are pointers");

  const many = Array.from({ length: 8 }, (_, i) => ({
    ...rows[1],
    jobId: `job_${i}`,
    startedAt: i,
  }));
  const capped = formatBackgroundJobsSection(many);
  assert.ok(capped.includes("more job(s)"), "the list is capped with a pointer to the rest");

  // The real middleware: admission is content-only and read back from the wire it is handed, so a
  // section that survives a compaction keeps suppressing itself and a section the cut dropped is
  // re-admitted — with no generation counter and no remembered hash table. Only jobs whose tool
  // call is still in the wire are listed.
  {
    const ctxRows = [
      { ...rows[1], jobId: "job_ctx", toolCallId: "call_ctx", command: "npm test", status: "exited", exitCode: 0 },
      { ...rows[1], jobId: "job_hidden", toolCallId: "call_hidden", command: "npm run dev", status: "running" },
    ];
    let messages = [{ id: "u1", role: "user", parts: [{ type: "text", content: "hi" }] }];
    const ui = {
      getMessages: () => messages,
      setMessages: (next) => (messages = next),
      patchMessages: (next) => (messages = next),
      // The staleness guard samples the session generation (a switch invalidates the injection).
      getSessionGeneration: () => 0,
    };
    const toolCallMessage = {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_ctx", function: { name: "run_command", arguments: "{}" } }],
    };
    // The pipeline re-projects the wire from the channel on every model call.
    const projectWire = (summary = false) => [
      ...(summary ? [{ role: "user", content: "<CONVERSATION SUMMARY>…</CONVERSATION SUMMARY>" }] : []),
      toolCallMessage,
    ];
    const commandService = {
      sectionFor: async (wireMessages, options = {}) => {
        const ids = collectRunCommandToolCallIds(wireMessages);
        const visible = ctxRows.filter(
          (row) => (!row.toolCallId || ids.has(row.toolCallId)) && !options.excludeJobIds?.has(row.jobId)
        );
        const content = formatBackgroundJobsSection(visible);
        return content ? { key: TURN_CONTEXT_KINDS.backgroundJobs, content } : undefined;
      },
      collectCompleted: async () => [],
      markNotified: async () => {},
    };
    // The completion queue lives on the trunk facade now (`pending` / `markDelivered`); the command
    // service below is only the source, kept for the `<background_jobs>` pointer.
    const backgroundWork = {
      pending: async () => [],
      markDelivered: async () => {},
    };
    // The pointer belongs to the background middleware now — turn-context is hash-admitted
    // sections only.
    const middleware = createBackgroundMiddleware({
      getUIChannel: () => ui,
      persistMessages: () => {},
      getBackgroundWork: () => backgroundWork,
      getCommandService: () => commandService,
      getParentId: () => undefined,
    });

    const first = await middleware.onConfig({}, { messages: projectWire() });
    const ctxCount = () => messages.filter((message) => message.id.startsWith("ctx-background_jobs-")).length;
    assert.equal(ctxCount(), 1, "the section is admitted once");
    const firstText = (first.messages ?? []).map((message) => String(message.content)).join("\n");
    assert.ok(firstText.includes("job_ctx"), "the in-context job is listed");
    assert.ok(!firstText.includes("job_hidden"), "a job whose tool call left the wire is not listed");

    // Same window (the injected row is projected back): no re-admission.
    await middleware.onConfig({}, { messages: messages.map((m) => ({ role: m.role, content: m.parts[0].content })) });
    assert.equal(ctxCount(), 1, "an unchanged, still-visible section is not re-injected");

    // A subagent owns no background work (it cannot start a job or spawn a task): the completion push
    // is gated exactly like the pointer. The header comment claimed both were; only the pointer was.
    {
      let pendingReads = 0;
      const childMiddleware = createBackgroundMiddleware({
        getUIChannel: () => ui,
        persistMessages: () => {},
        getBackgroundWork: () => ({
          pending: async () => {
            pendingReads += 1;
            return [{ kind: "job", id: "job_ctx" }];
          },
          markDelivered: async () => {},
        }),
        getCommandService: () => commandService,
        getParentId: () => "parent-agent",
      });
      const before = messages.length;
      const childOut = await childMiddleware.onConfig({}, { messages: projectWire() });
      assert.deepEqual(childOut, {}, "a child wire gets no background injection");
      assert.equal(pendingReads, 0, "the child does not even read the completion queue");
      assert.equal(messages.length, before, "and nothing was written to its channel");
    }

    // A job the wire already announces (its completion notification is visible) is NOT listed:
    // the pointer is the safety net for an announcement a cut removed, not a second copy.
    const notification = formatContextSectionUserContent({
      key: TURN_CONTEXT_KINDS.backgroundNotification,
      content: formatSectionTag(
        TURN_CONTEXT_KINDS.backgroundNotification,
        "Job job_ctx finished with status completed."
      ),
      attrs: { jobs: "job_ctx" },
    });
    const announcedWire = [...projectWire(), { role: "user", content: notification }];
    const announced = await middleware.onConfig({}, { messages: announcedWire });
    assert.equal(announced.messages, undefined, "an announced job needs no pointer");

    // A compaction that dropped both the notification and the section re-admits the pointer:
    // that is the repair path.
    const second = await middleware.onConfig({}, { messages: projectWire(true) });
    assert.equal(ctxCount(), 2, "a cut that dropped the section re-admits it");
    assert.ok(
      (second.messages ?? []).some(
        (message) => String(message.content).includes("job_ctx") && !String(message.content).includes("job_hidden")
      ),
      "…with the current job list"
    );
  }

  // One pass, real completion: the notification is the core delivery and lands first; the pointer
  // then omits the job it just announced (no duplicate result in the same prompt).
  {
    let channelRows = [{ id: "u1", role: "user", parts: [{ type: "text", content: "hi" }] }];
    const ui = {
      getMessages: () => channelRows,
      setMessages: (next) => (channelRows = next),
      patchMessages: (next) => (channelRows = next),
      getSessionGeneration: () => 0,
    };
    const notified = [];
    const completedJob = {
      id: "job_done",
      command: "npm test",
      status: "exited",
      exitCode: 0,
      stdout: "all good\n",
      stderr: "",
      logPath: ".agents/cache/command-jobs/job_done.log",
      toolCallId: "call_ctx",
    };
    const service = {
      sectionFor: async (wireMessages, options = {}) => {
        const ids = collectRunCommandToolCallIds(wireMessages);
        const rows = [completedJob].filter((row) => ids.has(row.toolCallId) && !options.excludeJobIds?.has(row.id));
        const content = formatBackgroundJobsSection(rows);
        return content ? { key: TURN_CONTEXT_KINDS.backgroundJobs, content } : undefined;
      },
    };
    // The undelivered queue lives on the trunk facade now; the command service above is only the
    // source the pointer reads. A completion crosses as the port's shape (`body` already rendered by
    // the source), not as the source's own record.
    const completion = {
      id: "job_done",
      kind: "command",
      label: "npm test",
      status: "exited",
      exitCode: 0,
      body: "all good",
    };
    const backgroundWork = {
      pending: async () => [completion],
      markDelivered: async (completions) => notified.push(...completions.map((entry) => entry.id)),
    };
    const middleware = createBackgroundMiddleware({
      getUIChannel: () => ui,
      persistMessages: () => {},
      getBackgroundWork: () => backgroundWork,
      getCommandService: () => service,
      getParentId: () => undefined,
    });
    const wire = [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_ctx", function: { name: "run_command", arguments: "{}" } }],
      },
    ];
    const out = await middleware.onConfig({}, { messages: wire });
    const injectedRows = (out.messages ?? wire).slice(wire.length).map((message) => String(message.content));
    assert.equal(injectedRows.length, 1, "only the notification is injected");
    assert.ok(injectedRows[0].includes("Job job_done finished"), "the notification comes first");
    assert.ok(!injectedRows[0].includes("<background_jobs>"), "the pointer is not duplicated in the same pass");
    assert.equal(
      contextAttributesFromText(injectedRows[0]).jobs,
      "job_done",
      "the notification carries the machine-readable job ids the pointer uses to skip it"
    );
    assert.deepEqual(notified, ["job_done"], "the completion is marked delivered");

    // Next pass (notification still in the window): still no pointer — the result is visible.
    const nextWire = [...wire, { role: "user", content: injectedRows[0] }];
    const next = await middleware.onConfig({}, { messages: nextWire });
    assert.equal(next.messages, undefined, "an announced job stays out of the pointer");

    // The cut removed the notification: the pointer reappears as the safety net.
    const cutWire = [...wire];
    const repaired = await middleware.onConfig({}, { messages: cutWire });
    const repairedRows = (repaired.messages ?? cutWire).slice(cutWire.length).map((m) => String(m.content));
    assert.equal(repairedRows.length, 1, "the pointer is re-admitted after the announcement was cut");
    assert.ok(repairedRows[0].includes("<background_jobs>") && repairedRows[0].includes("job_done"));
  }

  // Multiple background completions batch into ONE notification; the persisted text is what session
  // search indexes. (The notification is intentionally NOT filtered by the wire: it is the durable
  // result, while the section above is only a pointer for in-context jobs.)
  {
    const owner = "ses_notify_batch";
    const batch = new CommandJobRegistry(env, { ownerSessionId: owner });
    await batch.ready();
    const firstJob = batch.create("npm test", "call_a");
    batch.appendStdout(firstJob.id, "first output\n");
    batch.markExited(firstJob.id, 0);
    const secondJob = batch.create("npm run build", "call_b");
    batch.appendStdout(secondJob.id, "second output\n");
    batch.markExited(secondJob.id, 0);
    await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${firstJob.id}.json`, '"status":"exited"');
    await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${secondJob.id}.json`, '"status":"exited"');

    let notificationMessages = [];
    const ui = {
      getMessages: () => notificationMessages,
      setMessages: (next) => (notificationMessages = next),
      patchMessages: (next) => (notificationMessages = next),
      getSessionGeneration: () => 0,
    };
    // The registry as a trunk SOURCE (its real behaviour, the port's shape): a background command's
    // completion is one entry in the merged queue, not a separate collection path.
    const batchSource = {
      kind: "command",
      list: () => batch.list(),
      pending: async () =>
        (await batch.collectCompleted()).map((job) => ({
          id: job.id,
          kind: "command",
          label: job.command,
          status: job.status,
          exitCode: job.exitCode,
          body: `${job.stdout}${job.stderr}`,
        })),
      markDelivered: async (completions) => batch.markNotified(completions.map((entry) => entry.id)),
      reset: () => batch.clear(),
      destroy: () => batch.clear(),
      setChangeSink: () => {},
    };
    const batchWork = new BackgroundWorkService({ onChange: () => {} });
    batchWork.register(batchSource);
    const middleware = createBackgroundMiddleware({
      getUIChannel: () => ui,
      persistMessages: (next) => (notificationMessages = next),
      getBackgroundWork: () => batchWork,
      getCommandService: () => ({ sectionFor: async () => undefined }),
      getParentId: () => undefined,
    });
    await middleware.onConfig({}, { messages: [], systemPrompts: [] });
    const notificationRows = notificationMessages.filter((message) =>
      message.id.startsWith("ctx-background_notification-")
    );
    assert.equal(notificationRows.length, 1, "two completions produce ONE notification row");
    const text = notificationRows[0]?.parts?.map((part) => part.content).join("\n") ?? "";
    assert.ok(text.includes(firstJob.id) && text.includes(secondJob.id), "both job ids are in the batch");
    assert.ok(text.includes("first output") && text.includes("second output"), "both results are persisted/searchable");

    const after = new CommandJobRegistry(env, { ownerSessionId: owner });
    await after.ready();
    assert.deepEqual(await after.collectCompleted(), [], "both completions were marked delivered");
    await batch.clear();
    await after.clear();
  }
}

// ---------------------------------------------------------------------------
// 15. Graceful teardown keeps un-notified terminal records (idle completion)
// ---------------------------------------------------------------------------
{
  const owner = "ses_graceful";
  const first = new CommandJobRegistry(env, { ownerSessionId: owner });
  await first.ready();
  const unNotified = first.create("echo pending");
  first.appendStdout(unNotified.id, "pending output\n");
  first.markExited(unNotified.id, 0);
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${unNotified.id}.json`, '"status":"exited"');

  const notified = first.create("echo seen");
  first.markExited(notified.id, 0);
  await first.collectCompleted(); // default marks everything un-notified, including `unNotified`
  // Recreate an un-notified terminal job after the drain: it represents a completion that arrived
  // while the session was idle and the process then quit before the next LLM call.
  const idle = first.create("echo idle");
  first.markExited(idle.id, 0);
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${idle.id}.json`, '"status":"exited"');

  await first.destroyAll();
  assert.equal(
    await fs.promises.access(abs(`${COMMAND_JOB_CACHE_DIR}/${idle.id}.json`)).then(
      () => true,
      () => false
    ),
    true,
    "a graceful quit keeps an un-notified terminal record"
  );
  assert.equal(
    await fs.promises.access(abs(`${COMMAND_JOB_CACHE_DIR}/${notified.id}.json`)).then(
      () => true,
      () => false
    ),
    false,
    "an already-notified terminal record is removed"
  );

  const resumed = new CommandJobRegistry(env, { ownerSessionId: owner });
  await resumed.ready();
  assert.equal(resumed.get(idle.id)?.status, "exited", "the kept record restores");
  const completed = await resumed.collectCompleted();
  assert.equal(completed.filter((j) => j.id === idle.id).length, 1, "…and delivers its completion");
  await resumed.clear();
}

// ---------------------------------------------------------------------------
// 16. Per-job owner snapshot: a session-id switch does not re-file a running job
// ---------------------------------------------------------------------------
{
  let owner = "ses_before_switch";
  const registryA = new CommandJobRegistry(env, { ownerSessionId: () => owner });
  await registryA.ready();
  const job = registryA.create("echo survives-clear");
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${job.id}.json`, '"status":"running"');
  owner = "ses_after_switch";
  registryA.markExited(job.id, 0);
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${job.id}.json`, '"status":"exited"');

  const record = JSON.parse(await fs.promises.readFile(abs(`${COMMAND_JOB_CACHE_DIR}/${job.id}.json`), "utf-8"));
  assert.equal(record.ownerSessionId, "ses_before_switch", "the record stays filed to the starting session");
  assert.deepEqual(
    await registryA.collectCompleted(),
    [],
    "the switched conversation does not receive the old job's completion"
  );
  assert.deepEqual(registryA.listForTurnContext(), [], "…and the old job is not in its model-facing pointer");

  const after = new CommandJobRegistry(env, { ownerSessionId: "ses_after_switch" });
  await after.ready();
  assert.equal(after.get(job.id), undefined, "the new session does not inherit the old job");
  const before = new CommandJobRegistry(env, { ownerSessionId: "ses_before_switch" });
  await before.ready();
  assert.equal(before.get(job.id)?.status, "exited", "the starting session owns the record");
  await registryA.clear();
  await before.clear();
  await after.clear();
}

// ---------------------------------------------------------------------------
// 17. AgentCommandService as the command SOURCE of the background-work trunk
// ---------------------------------------------------------------------------
{
  const owner = "ses_background_service";
  const events = [];
  const work = new BackgroundWorkService({ onChange: ({ jobs }) => events.push(jobs.map((job) => job.jobId)) });
  const service = work.register(new AgentCommandService({ env: () => env, ownerSessionId: () => owner }));
  const startEnv = {
    ...env,
    startCommand: async (_command, options) => {
      options.onStdout?.("service output\n");
      options.onExit?.(0);
      return { kill: async () => true, pid: 4343 };
    },
  };
  const started = await service.startBackground({
    command: "echo service",
    toolCallId: "call_service",
    coreEnv: startEnv,
  });
  const job = { id: started.jobId };
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${job.id}.json`, '"status":"exited"');
  await service.ready();

  const section = await service.sectionFor(
    [
      {
        role: "assistant",
        toolCalls: [{ id: "call_service", function: { name: "run_command", arguments: "{}" } }],
      },
    ],
    0
  );
  assert.ok(section?.content.includes(job.id), "the service builds the in-context section");
  assert.ok(events.length > 0, "the source's change notifications reach the trunk facade");
  assert.equal(work.list().length, 1, "the non-creating list sees the job");
  assert.equal(await service.sectionFor([], 0), undefined, "an empty wire has no pointer");

  const completed = await work.pending();
  assert.ok(
    completed.some((entry) => entry.id === job.id),
    "the trunk exposes the completion queue"
  );
  await work.markDelivered(completed);
  assert.deepEqual(await work.pending(), [], "marking is exactly-once");
  await work.reset("session-switch");
  assert.deepEqual(work.list(), [], "reset tears the session registry down");
  assert.deepEqual(service.list(), [], "…and the source reports nothing afterwards");
}

// ---------------------------------------------------------------------------
// 18. AgentCommandService: start / poll / kill through the real service
// ---------------------------------------------------------------------------
{
  const owner = "ses_command_service_lifecycle";
  const service = new AgentCommandService({
    env: () => env,
    ownerSessionId: () => owner,
  });
  const startEnv = {
    ...env,
    startCommand: async (_command, options) => {
      options.onStdout?.("background output\n");
      options.onStderr?.("background error\n");
      options.onExit?.(0);
      return { kill: async () => true, pid: 4242 };
    },
  };

  const started = await service.startBackground({
    command: "echo background",
    toolCallId: "call_background",
    coreEnv: startEnv,
  });
  assert.equal(typeof started.jobId, "string", "startBackground returns the job id");
  assert.equal(typeof started.cachedOutputPath, "string", "startBackground returns the durable log path");
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${started.jobId}.json`, '"status":"exited"');

  const polled = await service.poll(started.jobId);
  assert.equal(polled.status, "exited");
  assert.match(polled.stdout, /background output/);
  assert.match(polled.stderr, /background error/);

  const killed = await service.kill(started.jobId);
  assert.equal(killed.killed, false, "an exited job is not killed again");
  assert.equal(killed.status, "exited");
  assert.equal(typeof killed.logPath, "string", "kill returns the durable log path");

  const settled = service.settledForSession(owner);
  assert.equal(settled.size, 1, "a finished job is exposed for same-session restore replay");
  const snapshot = settled.get(started.jobId);
  assert.equal(snapshot?.status, "exited");
  assert.equal(snapshot?.exitCode, 0);
  assert.match(snapshot?.stdout ?? "", /background output/);
  assert.equal(service.settledForSession("another-session").size, 0, "settled snapshots are session-scoped");

  await service.destroy();
  assert.deepEqual(service.list(), [], "destroy tears the command service registry down");
}

// ---------------------------------------------------------------------------
// Footer starts a line even when the last output was flushed by the timer first.
// ---------------------------------------------------------------------------
{
  const owner = "ses_footer_flush_boundary";
  const reg = new CommandJobRegistry(env, { ownerSessionId: () => owner });
  const job = reg.create("printf partial");
  reg.appendStdout("partial-no-newline");
  const rel = `${COMMAND_JOB_CACHE_DIR}/${job.id}.log`;
  await waitForLog(rel, "partial-no-newline");
  reg.markExited(job.id, 0);
  const content = await waitForFileContent(rel, "[exit 0 · exited");
  assert.match(content, /\n\[exit 0 · exited · finished /, "footer starts at a line boundary");
  assert.equal(parseJobLogFooter(content)?.status, "exited", "the footer parses after a timer flush");
  await reg.destroyAll();
}

// ---------------------------------------------------------------------------
// 19. A reset during startCommand kills the just-started process
// ---------------------------------------------------------------------------
{
  const owner = "ses_command_service_start_race";
  const service = new AgentCommandService({
    env: () => env,
    ownerSessionId: () => owner,
  });
  let releaseStart;
  const startGate = new Promise((resolve) => {
    releaseStart = resolve;
  });
  let markStartEntered;
  const startEntered = new Promise((resolve) => {
    markStartEntered = resolve;
  });
  let killCalls = 0;
  const startEnv = {
    ...env,
    startCommand: async () => {
      markStartEntered();
      await startGate;
      return {
        pid: 4242,
        kill: async () => {
          killCalls += 1;
        },
      };
    },
  };

  const starting = service.startBackground({
    command: "long-lived",
    toolCallId: "call_start_race",
    coreEnv: startEnv,
  });
  await startEntered;
  await service.reset("session-switch");
  releaseStart();
  await assert.rejects(starting, /cancelled because its session closed/);
  assert.equal(killCalls, 1, "reset kills a process that returned after the registry was destroyed");
}

// ---------------------------------------------------------------------------
// Bounded memory trim: finished keeps tail + shifts cursor; running caps unpolled output + flags
// ---------------------------------------------------------------------------
{
  const finishedTail = registry.create("echo finished-trim");
  const markerTail = "TAIL-MARKER";
  registry.appendStdout(finishedTail.id, "a".repeat(100_000 - markerTail.length) + markerTail);
  assert.equal(finishedTail.stdout.length, 100_000, "fixture: 100k stdout buffered while running");
  const firstPoll = registry.poll(finishedTail.id);
  assert.equal(firstPoll.stdout.length, 100_000, "first poll returns all 100k");
  registry.markExited(finishedTail.id, 0);
  assert.ok(
    finishedTail.stdout.length <= 64_000,
    `finished trim caps retained stdout, got ${finishedTail.stdout.length}`
  );
  assert.equal(finishedTail.stdout.length, 64_000, "finished keeps exactly the configured tail");
  assert.ok(finishedTail.stdout.endsWith(markerTail), "finished trim preserves the most recent output");
  assert.ok(
    finishedTail.stdoutReadOffset <= finishedTail.stdout.length,
    `finished trim keeps cursor within the retained string (offset=${finishedTail.stdoutReadOffset}, len=${finishedTail.stdout.length})`
  );
  assert.equal(registry.poll(finishedTail.id).stdout, "", "already-polled finished tail is not re-delivered");
  assert.ok(finishedTail.stdout.endsWith(markerTail), "retained tail still intact after cursor shift");
}

{
  const runningBig = registry.create("echo running-big");
  const tail = "END-OF-UNPOLLED-STREAM";
  const chunk = "b".repeat(100_000);
  for (let i = 0; i < 6; i += 1) registry.appendStdout(runningBig.id, chunk);
  registry.appendStdout(runningBig.id, tail);
  assert.ok(
    runningBig.stdout.length <= 256_000 + tail.length + chunk.length,
    `running unpolled stream is bounded (got ${runningBig.stdout.length})`
  );
  assert.ok(runningBig.stdout.length <= 512_000, "running stream never grows past the trim threshold unboundedly");
  const polledBig = registry.poll(runningBig.id);
  assert.equal(polledBig.stdoutTruncated, true, "over-cap unpolled running stream reports truncation");
  assert.ok(polledBig.stdout.endsWith(tail), "poll returns the retained tail including newest output");
  assert.ok(polledBig.stdout.length <= 256_000 + tail.length + chunk.length, "poll returns bounded stdout");
  const afterPoll = registry.poll(runningBig.id);
  assert.equal(afterPoll.stdoutTruncated, false, "truncation flag is reported once");
  assert.equal(afterPoll.stdout, "", "cursor is at the end after poll");
}

// ---------------------------------------------------------------------------
// Owner visibility fails closed and is enforced by get/poll/kill
// ---------------------------------------------------------------------------
{
  let owner = "ses_owner_visibility";
  const owned = new CommandJobRegistry(env, { ownerSessionId: () => owner });
  await owned.ready();
  const job = owned.create("echo owned", "call_owned");
  owned.appendStdout(job.id, "owned output\n");
  assert.ok(owned.get(job.id), "job visible to its owning session");
  owner = undefined;
  assert.equal(owned.get(job.id), undefined, "a known owner is hidden when current owner is undefined (fail closed)");
  assert.equal(owned.poll(job.id), null, "poll hides a job whose owner does not match an undefined current");
  assert.equal(await owned.kill(job.id), false, "kill cannot stop a job hidden by owner mismatch");
  assert.deepEqual(owned.list(), [], "list hides the mismatched job");
  owner = "ses_owner_visibility";
  assert.ok(owned.get(job.id), "job returns when the current owner matches again");
  await owned.kill(job.id);
  await owned.clear();

  // Both sides undefined is the ambient case and stays visible.
  const ambient = new CommandJobRegistry(env);
  const ambientJob = ambient.create("echo ambient");
  assert.ok(ambient.get(ambientJob.id), "ambient job with neither owner side is visible");
  await ambient.clear();

  // An ownerless row is hidden once the registry's current owner becomes known.
  let maybeOwner = undefined;
  const ownerlessReg = new CommandJobRegistry(env, { ownerSessionId: () => maybeOwner });
  const ownerless = ownerlessReg.create("echo truly ownerless");
  maybeOwner = "ses_now_known";
  assert.equal(ownerlessReg.get(ownerless.id), undefined, "an ownerless row is hidden when current becomes known");
  assert.equal(ownerlessReg.poll(ownerless.id), null, "poll rejects an ownerless row under a known owner");
  assert.equal(await ownerlessReg.kill(ownerless.id), false, "kill rejects an ownerless row under a known owner");
  await ownerlessReg.clear();
}

// ---------------------------------------------------------------------------
// Restore verifies owner unchanged and cancellation guards footer writes
// ---------------------------------------------------------------------------
{
  const ownerRace = "ses_restore_owner_race";
  const seed = new CommandJobRegistry(env, { ownerSessionId: ownerRace });
  await seed.ready();
  const job = seed.create("echo restore-race", "call_race");
  seed.appendStdout(job.id, "partial race output\n");
  await waitForLog(job.logPath, "partial race output");
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${job.id}.json`, '"status":"running"');

  let currentOwner = ownerRace;
  let releaseStat;
  let statEntered;
  const statGate = new Promise((resolve) => {
    releaseStat = resolve;
  });
  const statEnteredPromise = new Promise((resolve) => {
    statEntered = resolve;
  });
  let logStatCalls = 0;
  const raceEnv = {
    ...env,
    fs: {
      ...env.fs,
      stat: async (p) => {
        if (p === job.logPath) {
          logStatCalls += 1;
          // Call 1 is readJobLogFooter; call 2 is appendJobLogFooter's pre-write stat (the
          // cancellation guard must stop the footer write after owner changes here).
          if (logStatCalls === 2) {
            statEntered();
            await statGate;
          }
        }
        return env.fs.stat(p);
      },
    },
  };
  const raced = new CommandJobRegistry(raceEnv, { ownerSessionId: () => currentOwner });
  const restoring = raced.ready();
  await statEnteredPromise;
  currentOwner = "ses_restore_owner_changed";
  releaseStat();
  await restoring;
  assert.equal(raced.get(job.id), undefined, "owner change mid-restore abandons rather than committing the old row");
  const logTextAfterRace = await waitForLog(job.logPath, "partial race output");
  assert.ok(
    !logTextAfterRace.includes("· interrupted ·"),
    "cancelled restore does not append an interrupted footer after teardown/owner change"
  );
  // The abandoned restore promise was cleared, so ready() can retry for the new owner.
  await raced.ready();
  assert.equal(raced.get(job.id), undefined, "retry under the new owner restores nothing from the old owner");
  await raced.clear();
  await seed.clear();
}

await registry.destroyAll();

// ---------------------------------------------------------------------------
// The part-side repair must not point the model at a log the teardown deleted.
// `destroyAll` deletes a running job's log with its record; a crash leaves both. The same settled
// shape is written either way, so readability is decided by the caller and the pointer is dropped
// only when the file is gone.
// ---------------------------------------------------------------------------
{
  const runningHandle = {
    command: "sleep 9",
    stdout: "",
    stderr: "",
    exitCode: -1,
    durationMs: 0,
    success: false,
    runInBackground: true,
    status: "running",
    jobId: "job_repair",
    cachedOutputPath: "job.log",
  };
  const messages = [
    {
      id: "m_repair",
      role: "assistant",
      parts: [
        {
          type: "tool-call",
          id: "call_repair",
          name: "run_command",
          arguments: "{}",
          state: "input-complete",
          output: runningHandle,
        },
      ],
    },
  ];

  assert.deepEqual(runningBackgroundCommandLogPaths(messages), ["job.log"], "the repair input is the pending log path");

  const kept = cancelInterruptedBackgroundCommands(messages);
  const keptOutput = kept[0].parts[0].output;
  assert.equal(keptOutput.status, "killed", "the interrupted handle is settled as killed");
  assert.equal(keptOutput.cachedOutputPath, "job.log", "a readable log keeps its pointer");

  const dropped = cancelInterruptedBackgroundCommands(messages, undefined, () => false);
  const droppedOutput = dropped[0].parts[0].output;
  assert.equal(droppedOutput.status, "killed");
  assert.equal(droppedOutput.cachedOutputPath, null, "a deleted log loses the pointer instead of dangling");
}

// ---------------------------------------------------------------------------
// 20. A background command that fails before a handle is created leaves no ghost completion
// ---------------------------------------------------------------------------
{
  const jobCacheDir = abs(COMMAND_JOB_CACHE_DIR);
  const beforeFiles = new Set(await fs.promises.readdir(jobCacheDir).catch(() => []));
  const service = new AgentCommandService({
    env: () => env,
    ownerSessionId: () => "ses_command_service_forget",
  });
  const failingEnv = {
    ...env,
    startCommand: async () => {
      throw new Error("spawn failed before handle");
    },
  };
  await assert.rejects(
    () =>
      service.startBackground({
        command: "never-starts",
        toolCallId: "call_failed_start",
        coreEnv: failingEnv,
      }),
    /spawn failed before handle/,
    "the start failure reaches the caller"
  );
  assert.deepEqual(service.list(), [], "a failed start leaves no job row");
  assert.deepEqual(await service.pending(), [], "a failed start leaves no completion notification");
  await sleep(30);
  const afterFiles = await fs.promises.readdir(jobCacheDir).catch(() => []);
  assert.deepEqual(
    afterFiles.filter((name) => !beforeFiles.has(name)),
    [],
    "a failed start leaves no durable job record or log behind"
  );
  await service.destroy();
}

// ---------------------------------------------------------------------------
// 21. Sync job-log host lands the first batch + header through the exit flush
// ---------------------------------------------------------------------------
{
  const syncRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "command-job-sync-"));
  const syncEnv = createEnv(syncRoot);
  const toAbs = (p) => (path.isAbsolute(p) ? p : path.join(syncRoot, p));
  syncEnv.fs.appendFileSync = (p, content) => fs.appendFileSync(toAbs(p), content, "utf8");
  syncEnv.fs.mkdirSync = (p) => fs.mkdirSync(toAbs(p), { recursive: true });
  syncEnv.fs.existsSync = (p) => fs.existsSync(toAbs(p));

  const syncRegistry = new CommandJobRegistry(syncEnv, { ownerSessionId: "ses_sync_job" });
  const syncJob = syncRegistry.create("sync-cmd");
  syncRegistry.appendStdout(syncJob.id, "first-sync-batch\n");
  flushExtensionExitFlushesSync();

  const content = await fs.promises.readFile(toAbs(syncJob.logPath), "utf8");
  assert.ok(content.startsWith("# sync-cmd\n# started "), "sync path creates the header");
  assert.ok(content.includes("first-sync-batch"), "the exit flush lands the very first batch synchronously");
  await syncRegistry.destroyAll();
  await fs.promises.rm(syncRoot, TEMP_RM_OPTIONS);
}

// ---------------------------------------------------------------------------
// 22. Cross-owner finish does not wake/report to the current owner
// ---------------------------------------------------------------------------
{
  let owner = "ses_cross_owner_a";
  const cross = new CommandJobRegistry(env, { ownerSessionId: () => owner });
  await cross.ready();
  const finishedIds = [];
  cross.setChangeListener((change) => {
    if (change.finished.length > 0) finishedIds.push(...change.finished);
  });
  const foreign = cross.create("echo foreign");
  owner = "ses_cross_owner_b";
  cross.markExited(foreign.id, 0);
  assert.deepEqual(finishedIds, [], "finishing another session's job is not reported as finished to the current owner");
  assert.deepEqual(cross.list(), [], "the other session's job is hidden from the current owner");
  const own = cross.create("echo own");
  cross.markExited(own.id, 0);
  assert.deepEqual(finishedIds, [own.id], "finishing the current owner's job still reports the finished id");
  await cross.clear();
}

// ---------------------------------------------------------------------------
// 23. AgentCommandService claims jobs created before the session owner was available
// ---------------------------------------------------------------------------
{
  let owner;
  let finishLate;
  const service = new AgentCommandService({ env: () => env, ownerSessionId: () => owner });
  const lateEnv = {
    ...env,
    startCommand: async (_command, options) => {
      finishLate = () => options.onExit?.(0);
      return { kill: async () => true, pid: 5151 };
    },
  };
  const started = await service.startBackground({
    command: "echo late-owner",
    toolCallId: "call_late",
    coreEnv: lateEnv,
  });
  owner = "ses_late_owner";
  await service.ready();
  assert.ok(
    service.list().some((row) => row.jobId === started.jobId),
    "job becomes visible once the owner is available"
  );
  const polled = await service.poll(started.jobId);
  assert.equal(polled.running, true, "the claimed job remains pollable");
  const record = await waitForFileContent(
    `${COMMAND_JOB_CACHE_DIR}/${started.jobId}.json`,
    '"ownerSessionId":"ses_late_owner"'
  );
  assert.ok(record.includes('"ownerSessionId":"ses_late_owner"'), "claiming persists the record under the real owner");
  finishLate();
  await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${started.jobId}.json`, '"status":"exited"');
  const completions = await service.pending();
  assert.ok(
    completions.some((entry) => entry.id === started.jobId),
    "the claimed job's completion is delivered"
  );
  await service.markDelivered(completions);
  await service.destroy();
}

{
  // Owner becomes available while startCommand is still awaiting: the job must be claimed rather
  // than treated as hidden/cancelled by the new owner.
  let owner;
  let releaseStart;
  let startEnteredResolve;
  const startEntered = new Promise((resolve) => {
    startEnteredResolve = resolve;
  });
  const startGate = new Promise((resolve) => {
    releaseStart = resolve;
  });
  let killCalls = 0;
  const service = new AgentCommandService({ env: () => env, ownerSessionId: () => owner });
  const raceEnv = {
    ...env,
    startCommand: async () => {
      startEnteredResolve();
      await startGate;
      return {
        pid: 6161,
        kill: async () => {
          killCalls += 1;
        },
      };
    },
  };
  const starting = service.startBackground({
    command: "echo owner-race",
    toolCallId: "call_owner_race",
    coreEnv: raceEnv,
  });
  await startEntered;
  owner = "ses_owner_during_start";
  releaseStart();
  const started = await starting;
  assert.equal(killCalls, 0, "a job started before the owner id exists is not killed when the owner appears");
  assert.ok(
    service.list().some((row) => row.jobId === started.jobId),
    "the job is visible to the owner that appeared during start"
  );
  await service.destroy();
}

// ---------------------------------------------------------------------------
// 24. Truncation flags survive persisted record round-trip
// ---------------------------------------------------------------------------
{
  const owner = "ses_truncated_roundtrip";
  const first = new CommandJobRegistry(env, { ownerSessionId: owner });
  await first.ready();
  const job = first.create("echo trunc", "call_trunc");
  const chunk = "x".repeat(100_000);
  for (let i = 0; i < 6; i += 1) first.appendStdout(job.id, chunk);
  const record = await waitForFileContent(`${COMMAND_JOB_CACHE_DIR}/${job.id}.json`, '"stdoutTruncated":true');
  assert.ok(record.includes('"stdoutTruncated":true'), "running trim persists the stdout truncation flag");
  const resumed = new CommandJobRegistry(env, { ownerSessionId: owner });
  await resumed.ready();
  assert.equal(resumed.get(job.id)?.stdoutTruncated, true, "restore carries stdoutTruncated");
  const polled = resumed.poll(job.id);
  assert.equal(polled?.stdoutTruncated, true, "first poll after restart still reports the truncation once");
  assert.equal(resumed.poll(job.id)?.stdoutTruncated, false, "the truncation flag is cleared after reporting");
  await first.clear();
  await resumed.clear();
}

// ---------------------------------------------------------------------------
// 25. Restore persist guard does not overwrite a record after the owner changes mid-write
// ---------------------------------------------------------------------------
{
  const oldOwner = "ses_restore_guard_old";
  const newOwner = "ses_restore_guard_new";
  const jobId = "job_restore_guard";
  const recordPath = `${COMMAND_JOB_CACHE_DIR}/${jobId}.json`;
  await fs.promises.mkdir(abs(COMMAND_JOB_CACHE_DIR), { recursive: true });
  await fs.promises.writeFile(
    abs(recordPath),
    JSON.stringify({
      version: 1,
      jobId,
      command: "echo restore-guard",
      status: "running",
      exitCode: null,
      startedAt: 1,
      endedAt: null,
      ownerSessionId: oldOwner,
      logPath: null,
      stdoutTail: "",
      stderrTail: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      notified: false,
    }),
    "utf8"
  );
  let calls = 0;
  const raced = new CommandJobRegistry(env, {
    ownerSessionId: () => {
      calls += 1;
      // Call 7 is persist's pre-write check inside the deferred `.then` (see restore()).
      return calls >= 7 ? newOwner : oldOwner;
    },
  });
  await raced.ready();
  assert.equal(raced.get(jobId), undefined, "an owner change during restore does not commit the row");
  const after = JSON.parse(await fs.promises.readFile(abs(recordPath), "utf-8"));
  assert.equal(after.status, "running", "the guarded persist did not overwrite the record after owner changed");
  await fs.promises.rm(abs(recordPath), { force: true });
  await raced.clear();
}

// ---------------------------------------------------------------------------
// 26. get_command_output truncated notice respects a null cachedOutputPath
// ---------------------------------------------------------------------------
{
  const tool = createGetCommandOutputTool({
    context: {
      getCommandService: () => ({
        poll: async (jobId) => ({
          jobId,
          status: "running",
          stdout: "tail only",
          stderr: "",
          exitCode: null,
          running: true,
          logPath: null,
          stdoutTruncated: true,
          stderrTruncated: false,
        }),
      }),
    },
  });
  const out = await tool.execute({ jobId: "job_no_log" }, {});
  assert.equal(out.cachedOutputPath, null, "a degraded host reports null log path");
  const rendered = getToolMetadata(tool)?.toModelOutput?.({
    toolCallId: "c",
    input: { jobId: "job_no_log" },
    output: out,
  });
  const text = rendered[0]?.content ?? "";
  assert.ok(
    text.includes("no durable log is available"),
    "truncated notice says the full log is unavailable when path is null"
  );
  assert.ok(!text.includes("read cachedOutputPath"), "truncated notice does not point at a null cachedOutputPath");
}

console.log("command-job-registry validation passed");
