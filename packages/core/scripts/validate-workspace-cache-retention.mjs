/**
 * Validates the shared workspace-cache retention table.
 *
 * The spills (`.agents/cache/tool-output/*.txt`), background job logs (`command-jobs/*.log`) and job
 * records (`command-jobs/*.json`) used to carry three separate sweepers and three call sites that
 * each had to remember which one applied. They now share one table
 * (`tools/shared/cache/workspace-cache.ts`): directory + suffix + age, one walker, one
 * once-per-root guard, one trigger (`sweepWorkspaceCaches`).
 *
 * This pins the properties that make "shared" real rather than cosmetic:
 *
 *   1. the table IS the source (module constants and table cells cannot diverge);
 *   2. the retention relationships are the documented ones (a record outlives its log; the
 *      compaction reference pass can never outlive the age sweep);
 *   3. one call expires all three kinds, and the targeted functions share that call's guard — two
 *      guards would mean two policies that only happen to agree;
 *   4. the suffix is the isolation guard: merging directories can never make one sweep delete
 *      another artifact.
 *
 * Run: pnpm --filter @codent/core run validate:workspace-cache-retention
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AGENT_LOG_DIR,
  COMMAND_JOB_CACHE_DIR,
  LOG_MAX_AGE_MS,
  MAX_JOB_LOG_AGE_MS,
  MAX_JOB_RECORD_AGE_MS,
  TOOL_OUTPUT_CACHE_DIR,
  TOOL_OUTPUT_MAX_AGE_MS,
  TOOL_OUTPUT_ORPHAN_GRACE_MS,
  MEDIA_DIR,
  MEDIA_MAX_AGE_MS,
  HOOK_PAYLOAD_CACHE_DIR,
  HOOK_PAYLOAD_MAX_AGE_MS,
  WORKSPACE_CACHE_RETENTION,
  resetAgentLogSweep,
  resetWorkspaceCacheSweeps,
  sweepAgentLogs,
  sweepStaleJobLogs,
  sweepStaleJobRecords,
  sweepStaleToolOutput,
  sweepWorkspaceCaches,
} from "../dist/dev.mjs";

import { createMockEnv } from "./helpers/mock-env.mjs";
import { TEMP_RM_OPTIONS } from "./helpers/temp-cleanup.mjs";

const rootPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workspace-cache-retention-"));
const env = createMockEnv(rootPath);
const abs = (rel) => path.join(rootPath, rel);

/** Write `dir/name` with an mtime `ageMs` in the past. */
async function writeAged(rel, ageMs) {
  await fs.promises.mkdir(path.dirname(abs(rel)), { recursive: true });
  await fs.promises.writeFile(abs(rel), "x\n");
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    await fs.promises.utimes(abs(rel), when, when);
  }
  return rel;
}

const staleAge = (maxAgeMs) => maxAgeMs + 60_000;

// ---------------------------------------------------------------------------
// 1. One table, no second copy of a directory or an age
// ---------------------------------------------------------------------------
{
  assert.equal(WORKSPACE_CACHE_RETENTION.toolOutput.dir, TOOL_OUTPUT_CACHE_DIR, "spill dir comes from the table");
  assert.equal(WORKSPACE_CACHE_RETENTION.toolOutput.maxAgeMs, TOOL_OUTPUT_MAX_AGE_MS, "spill age comes from the table");
  assert.equal(WORKSPACE_CACHE_RETENTION.jobLog.dir, COMMAND_JOB_CACHE_DIR, "job log dir comes from the table");
  assert.equal(WORKSPACE_CACHE_RETENTION.jobLog.maxAgeMs, MAX_JOB_LOG_AGE_MS, "job log age comes from the table");
  assert.equal(WORKSPACE_CACHE_RETENTION.jobRecord.dir, COMMAND_JOB_CACHE_DIR, "job record dir comes from the table");
  assert.equal(
    WORKSPACE_CACHE_RETENTION.jobRecord.maxAgeMs,
    MAX_JOB_RECORD_AGE_MS,
    "job record age comes from the table"
  );

  // Relationship, not identity: `media.dir === MEDIA_DIR` restates the construction and can never
  // fail. What matters is that media is the LONGEST horizon (losing an attachment is user-visible,
  // unlike a spill) and that its directory is the media module's, never `.agents/cache`.
  assert.ok(WORKSPACE_CACHE_RETENTION.media.maxAgeMs > TOOL_OUTPUT_MAX_AGE_MS, "media outlives every cache artifact");
  assert.equal(WORKSPACE_CACHE_RETENTION.media.dir.includes("/cache"), false, "media is not a cache directory");

  // Media is the one kind whose files do not share a suffix (`<sha256>.<ext>`), so it carries an
  // explicit matcher. The assertion is that each artifact still has its OWN test: a `.log` written
  // into `.agents/media` must never be treated as a media file, and vice versa.
  const suffixed = Object.entries(WORKSPACE_CACHE_RETENTION).filter(([, spec]) => spec.suffix !== "");
  // Identity is the (directory, suffix) PAIR, not the suffix alone: `.agents/cache/command-jobs/
  // *.json` (job records) and `.agents/cache/hooks/*.json` (hook payloads) are different artifacts
  // in different directories, and the sweepers walk by directory. What the guard must still forbid
  // is two kinds claiming the same cells in the SAME directory, which is what would make one of
  // them sweep the other's files.
  const cells = suffixed.map(([, spec]) => `${spec.dir}\u0000${spec.suffix}`);
  assert.equal(
    new Set(cells).size,
    cells.length,
    "each artifact owns a distinct dir+suffix cell (the isolation guard)"
  );
  const suffixes = suffixed.map(([, spec]) => spec.suffix);
  assert.deepEqual([...new Set(suffixes)].sort(), [".json", ".log", ".txt"], "the expected suffixed artifact kinds");
  assert.ok(WORKSPACE_CACHE_RETENTION.media.match, "media carries its content-addressed matcher");
  const mediaMatch = WORKSPACE_CACHE_RETENTION.media.match;
  assert.equal(mediaMatch(`${"a".repeat(64)}.png`), true, "a content-addressed media file matches");
  assert.equal(mediaMatch(`${"a".repeat(64)}.png.part`), false, "a trailing segment does not");
  assert.equal(mediaMatch("not-a-hash.png"), false, "a non-hash name does not");
  assert.equal(mediaMatch(`${"a".repeat(64)}.log`), true, "any extension of a real hash is media");

  // A record must outlive its log: the log is the bulky artifact, the record is what still answers
  // "what happened" after the log is gone.
  assert.ok(MAX_JOB_LOG_AGE_MS < MAX_JOB_RECORD_AGE_MS, "a job record outlives its log");
  // The compaction reference pass may only collect what the age sweep would eventually collect; a
  // grace longer than the max age would make the pass dead code and the doc a lie.
  assert.ok(
    TOOL_OUTPUT_ORPHAN_GRACE_MS <= TOOL_OUTPUT_MAX_AGE_MS,
    "the reference-pass grace cannot outlive the age sweep"
  );
  console.log("retention table is the single source, relationships hold — ok");
}

// ---------------------------------------------------------------------------
// 2. One call expires every kind (fresh entries survive)
// ---------------------------------------------------------------------------
{
  resetWorkspaceCacheSweeps();
  const fixtures = [
    await writeAged(`${TOOL_OUTPUT_CACHE_DIR}/stale.txt`, staleAge(TOOL_OUTPUT_MAX_AGE_MS)),
    await writeAged(`${TOOL_OUTPUT_CACHE_DIR}/fresh.txt`, 0),
    await writeAged(`${COMMAND_JOB_CACHE_DIR}/job_stale.log`, staleAge(MAX_JOB_LOG_AGE_MS)),
    await writeAged(`${COMMAND_JOB_CACHE_DIR}/job_fresh.log`, 0),
    await writeAged(`${COMMAND_JOB_CACHE_DIR}/job_stale.json`, staleAge(MAX_JOB_RECORD_AGE_MS)),
    await writeAged(`${COMMAND_JOB_CACHE_DIR}/job_fresh.json`, 0),
    // Media is content-addressed (`<sha256>.<ext>`), so a stale attachment is reclaimed by the same
    // pass. Without this row `.agents/media` was the one workspace artifact that never shrank.
    await writeAged(`${MEDIA_DIR}/${"b".repeat(64)}.png`, staleAge(MEDIA_MAX_AGE_MS)),
    await writeAged(`${MEDIA_DIR}/${"c".repeat(64)}.png`, 0),
    // Hook payloads: the writer deletes its own file, so a survivor is an orphan from a crash.
    await writeAged(`${HOOK_PAYLOAD_CACHE_DIR}/1-0-abc.json`, staleAge(HOOK_PAYLOAD_MAX_AGE_MS)),
    await writeAged(`${HOOK_PAYLOAD_CACHE_DIR}/2-0-def.json`, 0),
  ];

  const result = await sweepWorkspaceCaches(env, { force: true });
  assert.equal(result.removed, 5, `one call removes one stale file per kind, got ${JSON.stringify(result.byKind)}`);
  assert.deepEqual(
    result.byKind,
    { toolOutput: 1, jobLog: 1, jobRecord: 1, media: 1, hookPayload: 1 },
    "each kind was swept"
  );

  const present = async (rel) =>
    fs.promises
      .access(abs(rel))
      .then(() => true)
      .catch(() => false);
  assert.equal(await present(fixtures[0]), false, "stale spill removed");
  assert.equal(await present(fixtures[1]), true, "fresh spill kept");
  assert.equal(await present(fixtures[2]), false, "stale job log removed");
  assert.equal(await present(fixtures[3]), true, "fresh job log kept");
  assert.equal(await present(fixtures[4]), false, "stale job record removed");
  assert.equal(await present(fixtures[5]), true, "fresh job record kept");
  assert.equal(await present(fixtures[6]), false, "stale media removed");
  assert.equal(await present(fixtures[7]), true, "fresh media kept");
  assert.equal(await present(fixtures[8]), false, "stale hook payload removed");
  assert.equal(await present(fixtures[9]), true, "fresh hook payload kept");
  console.log("one sweep expires every kind — ok");
}

// ---------------------------------------------------------------------------
// 2c. Crash-left atomic temp siblings are reclaimed by the owning cache row
// ---------------------------------------------------------------------------
{
  resetWorkspaceCacheSweeps();
  const present = async (rel) =>
    fs.promises
      .access(abs(rel))
      .then(() => true)
      .catch(() => false);
  const staleSpillTmp = await writeAged(
    `${TOOL_OUTPUT_CACHE_DIR}/spill.txt.tmp-abc123-1-1.tmp`,
    staleAge(TOOL_OUTPUT_MAX_AGE_MS)
  );
  const freshSpillTmp = await writeAged(`${TOOL_OUTPUT_CACHE_DIR}/spill.txt.tmp-def456-2-2.tmp`, 0);
  const staleHookTmp = await writeAged(
    `${HOOK_PAYLOAD_CACHE_DIR}/1-0-abc.json.tmp-ghi789-3-3.tmp`,
    staleAge(HOOK_PAYLOAD_MAX_AGE_MS)
  );
  const result = await sweepWorkspaceCaches(env, { force: true });
  assert.equal(result.byKind.toolOutput, 1, "a stale tool-output temp sibling is collected");
  assert.equal(result.byKind.hookPayload, 1, "a stale hook-payload temp sibling is collected");
  assert.equal(await present(staleSpillTmp), false);
  assert.equal(await present(freshSpillTmp), true, "a fresh in-flight temp sibling survives");
  assert.equal(await present(staleHookTmp), false);
  console.log("stale atomic temp siblings are reclaimed — ok");
}

// ---------------------------------------------------------------------------
// 2b. A stale-mtime log whose record still says `running` is EXEMPT
//
// A background command that printed nothing for a day is alive; deleting its log made a later append
// recreate the file with no header and no history while the notification still pointed at it.
// ---------------------------------------------------------------------------
{
  resetWorkspaceCacheSweeps();
  const present = async (rel) =>
    fs.promises
      .access(abs(rel))
      .then(() => true)
      .catch(() => false);

  const runningLog = await writeAged(`${COMMAND_JOB_CACHE_DIR}/job_live.log`, staleAge(MAX_JOB_LOG_AGE_MS));
  await fs.promises.writeFile(abs(`${COMMAND_JOB_CACHE_DIR}/job_live.json`), JSON.stringify({ status: "running" }));
  const finishedLog = await writeAged(`${COMMAND_JOB_CACHE_DIR}/job_done.log`, staleAge(MAX_JOB_LOG_AGE_MS));
  await fs.promises.writeFile(
    abs(`${COMMAND_JOB_CACHE_DIR}/job_done.json`),
    JSON.stringify({ status: "exited", notified: true })
  );
  // Terminal but NOT delivered: the completion about to be handed to the model points at this log,
  // so it is pinned exactly like a live one (the restore path rewrites `running` → `killed` and then
  // sweeps in the same tick).
  const pendingLog = await writeAged(`${COMMAND_JOB_CACHE_DIR}/job_pending.log`, staleAge(MAX_JOB_LOG_AGE_MS));
  await fs.promises.writeFile(
    abs(`${COMMAND_JOB_CACHE_DIR}/job_pending.json`),
    JSON.stringify({ status: "killed", notified: false })
  );
  const orphanLog = await writeAged(`${COMMAND_JOB_CACHE_DIR}/job_orphan.log`, staleAge(MAX_JOB_LOG_AGE_MS));

  const result = await sweepWorkspaceCaches(env, { force: true });
  assert.equal(result.byKind.jobLog, 2, `only the non-live logs are collected, got ${JSON.stringify(result.byKind)}`);
  assert.equal(await present(runningLog), true, "a running job's log survives the age sweep");
  assert.equal(await present(finishedLog), false, "a delivered finished job's stale log is collected");
  assert.equal(await present(pendingLog), true, "an undelivered finished job's log is pinned");
  assert.equal(await present(orphanLog), false, "a log with no record is collected");
  console.log("a running job's log is exempt from the age sweep — ok");
}

// ---------------------------------------------------------------------------
// 3. The targeted functions share the shared sweep's guard
//
// If `sweepStaleToolOutput` kept its own "already swept" flag, it would be a second policy that
// only happens to agree today. After the unified pass, the targeted entry points must be no-ops.
// ---------------------------------------------------------------------------
{
  resetWorkspaceCacheSweeps();
  await writeAged(`${TOOL_OUTPUT_CACHE_DIR}/guard.txt`, staleAge(TOOL_OUTPUT_MAX_AGE_MS));
  await sweepWorkspaceCaches(env); // removes guard.txt and arms all three

  assert.equal(await sweepStaleToolOutput(env), 0, "the spill entry point shares the unified guard");
  assert.equal(await sweepStaleJobLogs(undefined, env), 0, "the job-log entry point shares the same guard");
  assert.equal(await sweepStaleJobRecords(env), 0, "the job-record entry point shares the same guard");

  // A file that appears after the pass is exactly what `force` exists for.
  await writeAged(`${TOOL_OUTPUT_CACHE_DIR}/guard-later.txt`, staleAge(TOOL_OUTPUT_MAX_AGE_MS));
  const removed = await sweepWorkspaceCaches(env, { force: true });
  assert.equal(removed.byKind.toolOutput, 1, "force re-arms and collects the file written after the pass");
  console.log("targeted entry points share the unified guard — ok");
}

// ---------------------------------------------------------------------------
// 4. Suffix isolation still holds when the directories are the same
//
// Logs and records already share `command-jobs/`; the spill sweep is the one that must never treat
// a neighbouring artifact as its own. A future merge of `tool-output/` into that directory must not
// turn a `.txt` sweep into a job-log deleter (or the reverse).
// ---------------------------------------------------------------------------
{
  resetWorkspaceCacheSweeps();
  const strayLog = await writeAged(`${TOOL_OUTPUT_CACHE_DIR}/not-a-spill.log`, staleAge(TOOL_OUTPUT_MAX_AGE_MS));
  const strayTxt = await writeAged(`${COMMAND_JOB_CACHE_DIR}/not-a-job.txt`, staleAge(MAX_JOB_LOG_AGE_MS));
  // Media's test is a name shape, so a plain file that happens to be old must survive it.
  const strayMedia = await writeAged(`${MEDIA_DIR}/not-a-hash.png`, staleAge(MEDIA_MAX_AGE_MS));

  await sweepWorkspaceCaches(env, { force: true });
  const present = async (rel) =>
    fs.promises
      .access(abs(rel))
      .then(() => true)
      .catch(() => false);
  assert.equal(await present(strayLog), true, "a .log inside the spill directory is not a spill");
  assert.equal(await present(strayTxt), true, "a .txt inside the job directory is not a job artifact");
  assert.equal(await present(strayMedia), true, "a non-hash file in the media directory is not a media asset");
  console.log("suffix isolation holds across shared directories — ok");
}

// ---------------------------------------------------------------------------
// 5. The workspace timeline has a retention rule too
//
// `.agents/logs/agent.log*` is the only agent artifact that used to grow without a bound (rotation
// caps one file's size, not the directory). The timeline is flat now: the active file is kept by
// mtime, not by a session directory.
// ---------------------------------------------------------------------------
{
  resetAgentLogSweep();
  const staleLog = await writeAged(`${AGENT_LOG_DIR}/agent.log`, staleAge(LOG_MAX_AGE_MS));
  const freshLog = await writeAged(`${AGENT_LOG_DIR}/agent.live.log`, 0);
  // Rotation shards. `agent.log.1` does NOT end with `.log`, so the sweeper's default suffix test
  // would leave every segment behind.
  const staleShard = await writeAged(`${AGENT_LOG_DIR}/agent.log.1`, staleAge(LOG_MAX_AGE_MS));
  const staleSecondShard = await writeAged(`${AGENT_LOG_DIR}/agent.old.log.2`, staleAge(LOG_MAX_AGE_MS));
  // Legacy layout from before the single-file timeline: still swept (nested pass), permanently.
  const legacyLog = await writeAged(`${AGENT_LOG_DIR}/ses_legacy/agent.log`, staleAge(LOG_MAX_AGE_MS));

  const present = async (rel) =>
    fs.promises
      .access(abs(rel))
      .then(() => true)
      .catch(() => false);

  const removed = await sweepAgentLogs(env, { force: true });
  assert.equal(removed, 4, "stale timeline files, shards and legacy session logs are collected");
  assert.equal(await present(staleLog), false, "a stale timeline is removed");
  assert.equal(await present(staleShard), false, "a rotated segment is removed");
  assert.equal(await present(staleSecondShard), false, "a second rotated segment is removed");
  assert.equal(await present(legacyLog), false, "a legacy per-session timeline directory is swept");
  assert.equal(await present(freshLog), true, "an actively-written timeline is kept");

  await sweepAgentLogs(env, { force: true, now: Date.now() + staleAge(LOG_MAX_AGE_MS) });
  assert.equal(await present(freshLog), false, "a later pass collects it once the age applies");
  console.log("workspace timeline expires by age, active file excluded by mtime — ok");
}

await fs.promises.rm(rootPath, TEMP_RM_OPTIONS);
console.log("workspace-cache-retention validation passed");
