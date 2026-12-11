/**
 * One retention table for the workspace artifacts under `.agents/`.
 *
 * Five artifacts, one rule shape — a directory, a suffix and an age, swept by the same walker
 * (`createStaleFileSweeper`): best-effort, at most once per workspace root per process, never
 * throwing. What differs is the number, because what outlives what differs:
 *
 * | artifact             | age     | why                                                                |
 * |----------------------|---------|---------------------------------------------------------------------|
 * | `tool-output/*.txt`  | 7 days  | the transcript keeps naming `cachedOutputPath`, so a spill has to stay readable for as long as the session log does |
 * | `command-jobs/*.log` | 24 h    | full stdout is a debugging aid; the record below keeps status + tail, which is all a later notification needs. A log whose record still says `running` is EXEMPT (a silent dev server is live, not abandoned) |
 * | `command-jobs/*.json`| 7 days  | identity/status/notification flag must survive a restart, so an un-notified completion is delivered exactly once |
 * | `media/<hash>.<ext>` | 90 days | content-addressed session attachments; the longest horizon because losing one is user-visible (`mediaMissing`) |
 * | `hooks/*.json`       | 24 h    | per-execution hook payloads; the writer deletes its own file, so a survivor is a crash/orphan |
 *
 * `sweepWorkspaceCaches(env)` runs all five, so any cache activity bounds every cache: a workspace
 * that only runs background jobs still collects old spills, and a session that only spills tool
 * output still expires job records. Before this, each trigger had to remember which of the two
 * sweepers applied (the job registry called `sweepStaleJobLogs` and `sweepStaleJobRecords`
 * separately) — a rule that lived at every call site instead of in one table.
 *
 * The reference-based collector for spilled tool output (`cleanupOrphanedToolCache`) is NOT part of
 * this table: it needs a message wire, not just a directory. Its age floor is
 * {@link TOOL_OUTPUT_ORPHAN_GRACE_MS}, which lives here because it is a retention number.
 */

import { AGENT_CACHE_DIR, HOOK_PAYLOAD_CACHE_DIR } from "../../../../utils/workspace-paths.js";
import { MEDIA_DIR } from "../../../media/types.js";

import { createStaleFileSweeper } from "./stale-sweep.js";

import type { StaleFileSweepSpec, StaleSweepOptions } from "./stale-sweep.js";
import type { ResolvedCoreEnv } from "../../../../env";

// ============================================================================
// Directories
// ============================================================================

/** Spilled tool results (`.txt`, one file per oversized result). */
export const TOOL_OUTPUT_CACHE_DIR = `${AGENT_CACHE_DIR}/tool-output`;

/**
 * Background command jobs: durable `.log` files and `.json` records share one directory.
 *
 * The suffix is the isolation guard, not the directory: a `.log` sweep can never eat a record and
 * vice versa, and merging the two artifact kinds later cannot turn one sweep into the other's
 * deleter.
 */
export const COMMAND_JOB_CACHE_DIR = `${AGENT_CACHE_DIR}/command-jobs`;

// ============================================================================
// Retention
// ============================================================================

/** Spilled tool output: one week (the transcript is what keeps it alive). */
export const TOOL_OUTPUT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Minimum age before the compaction reference pass may collect a spill candidate.
 *
 * Compaction shadows a message from the *wire*, not from the transcript, so the file can still be
 * read by a live turn (or through `session_search` + `read_file`). One session lost a subagent
 * report 11 minutes after it was written because the auto-compact that cut the message also
 * collected its spill. This floor keeps any live session, and any resume within a working day,
 * intact; {@link TOOL_OUTPUT_MAX_AGE_MS} remains the real reclamation path.
 */
export const TOOL_OUTPUT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

/** Background job logs: one day, unless the record still says `running` (then it is live, not stale). */
export const MAX_JOB_LOG_AGE_MS = 24 * 60 * 60 * 1000;

/** Background job records: one week (an un-notified completion survives a restart). */
export const MAX_JOB_RECORD_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Session media (`media://` assets): 90 days.
 *
 * Deliberately the longest horizon in the table. A media file is referenced from a persisted
 * transcript, so reclaiming it is only safe once no plausible resume can reach it — and unlike a
 * tool-output spill, losing one is user-visible (the transcript shows "media missing"). This is the
 * blanket backstop that turns "grows forever" into "bounded", not a precision collector; the
 * per-session reference path (`deleteSession` knows exactly which hashes its transcript used) is the
 * one to add next.
 */
export const MEDIA_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Hook payload files: 24 hours.
 *
 * The writer deletes its own file in a `finally`, so a surviving file means the process died or
 * the `remove` failed. A day is many times the lifetime of the hook that produced it (seconds),
 * and it keeps a debugger able to read what a crashed hook was given.
 */
export const HOOK_PAYLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Content-addressed media filename: `<sha256>.<ext>` (see `agent/media/media-store.ts`). */
const MEDIA_FILE_PATTERN = /^[0-9a-f]{64}\.[A-Za-z0-9]+$/;

// ============================================================================
// Sweepers
// ============================================================================

export type WorkspaceCacheKind = "toolOutput" | "jobLog" | "jobRecord" | "media" | "hookPayload";

/**
 * The table row is exactly the sweeper's spec, minus what the table never sets.
 *
 * Derived rather than re-declared: the two shapes had already drifted in their doc comments, and a
 * new option on the walker would have needed a second declaration here.
 */
type WorkspaceCacheSpec = Pick<StaleFileSweepSpec, "dir" | "suffix" | "maxAgeMs" | "match" | "keepFile">;

/**
 * Whether a job log is still owed to someone: the record says `running`, or it is terminal but its
 * completion has not been delivered (`notified !== true`).
 *
 * The record is written at create and rewritten at every lifecycle change, so it outlives the
 * log's own mtime: a background command that has printed nothing for a day is alive, and its log
 * is the only complete copy of what it printed earlier. Deleting it made a later append recreate
 * the file with no header and no history while the notification still pointed at it.
 *
 * The un-notified case is the restore path: a resumed session rewrites a `running` record to
 * `killed` and immediately sweeps, and the completion it is about to deliver points at this log —
 * an age-only rule deleted the file in the same tick. A crashed process also leaves `running`
 * behind (until its session resumes), so this keeps that log too. The bound is the record's own
 * 7-day sweep: the kinds in `WORKSPACE_CACHE_RETENTION` sweep CONCURRENTLY, so a record removed in
 * this pass may already have been consulted by the jobLog pass — the log is then released by a LATER
 * pass (the next process, since the sweep is once per root per process). Longer than the number
 * suggests, never unbounded.
 */
async function jobLogPinned(env: ResolvedCoreEnv, path: string): Promise<boolean> {
  try {
    const recordPath = `${path.slice(0, -".log".length)}.json`;
    const raw = (await env.fs.readFile(recordPath)) as string;
    const record = JSON.parse(raw) as { status?: unknown; notified?: unknown };
    return record.status === "running" || record.notified !== true;
  } catch {
    return false;
  }
}

/** The one place a cache's directory/suffix/age is decided. Exhaustive by construction. */
export const WORKSPACE_CACHE_RETENTION = {
  toolOutput: { dir: TOOL_OUTPUT_CACHE_DIR, suffix: ".txt", maxAgeMs: TOOL_OUTPUT_MAX_AGE_MS },
  jobLog: {
    dir: COMMAND_JOB_CACHE_DIR,
    suffix: ".log",
    maxAgeMs: MAX_JOB_LOG_AGE_MS,
    keepFile: jobLogPinned,
  },
  jobRecord: { dir: COMMAND_JOB_CACHE_DIR, suffix: ".json", maxAgeMs: MAX_JOB_RECORD_AGE_MS },
  // `.agents/media` is not under `.agents/cache`, but it is a workspace artifact with the same
  // problem and the same answer: without a row here it was the only one that never shrank.
  media: { dir: MEDIA_DIR, suffix: "", maxAgeMs: MEDIA_MAX_AGE_MS, match: (name) => MEDIA_FILE_PATTERN.test(name) },
  // Per-execution hook payloads (`<ts>-<index>-<rand>.json`). The writer removes each one in its
  // `finally`, so only a crash or a failed `remove` leaves a file — which is exactly the case no
  // other sweep covers. A short age on purpose: the file is meaningful for the seconds the hook
  // runs, and keeping it longer only delays the collection of an orphan.
  hookPayload: { dir: HOOK_PAYLOAD_CACHE_DIR, suffix: ".json", maxAgeMs: HOOK_PAYLOAD_MAX_AGE_MS },
} as const satisfies Record<WorkspaceCacheKind, WorkspaceCacheSpec>;

const SWEEPERS = {
  toolOutput: createStaleFileSweeper(WORKSPACE_CACHE_RETENTION.toolOutput),
  jobLog: createStaleFileSweeper(WORKSPACE_CACHE_RETENTION.jobLog),
  jobRecord: createStaleFileSweeper(WORKSPACE_CACHE_RETENTION.jobRecord),
  media: createStaleFileSweeper(WORKSPACE_CACHE_RETENTION.media),
  hookPayload: createStaleFileSweeper(WORKSPACE_CACHE_RETENTION.hookPayload),
} as const satisfies Record<WorkspaceCacheKind, ReturnType<typeof createStaleFileSweeper>>;

/**
 * Sweep one cache kind. Runs at most once per workspace root per process unless `force`.
 *
 * Callers that own a specific artifact (the spill writer, the job registry) should prefer
 * {@link sweepWorkspaceCaches}: the guards make the extra kinds free, and a trigger that only knows
 * about its own cache is how the two rules drift apart again.
 */
export function sweepWorkspaceCache(
  env: ResolvedCoreEnv,
  kind: WorkspaceCacheKind,
  options?: StaleSweepOptions
): Promise<number> {
  return SWEEPERS[kind].sweep(env, options);
}

/**
 * Sweep every workspace cache. Best-effort and idempotent; returns the number of files removed.
 *
 * One `readdir`/`stat` walk per kind, once per root per process, so the cost is paid by the first
 * cache activity in the workspace rather than by a timer.
 */
export async function sweepWorkspaceCaches(
  env: ResolvedCoreEnv,
  options?: StaleSweepOptions
): Promise<{ removed: number; byKind: Record<WorkspaceCacheKind, number> }> {
  const kinds: WorkspaceCacheKind[] = ["toolOutput", "jobLog", "jobRecord", "media", "hookPayload"];
  const counts = await Promise.all(kinds.map((kind) => sweepWorkspaceCache(env, kind, options)));
  const byKind = Object.fromEntries(kinds.map((kind, i) => [kind, counts[i]])) as Record<WorkspaceCacheKind, number>;
  return { removed: counts.reduce((sum, n) => sum + n, 0), byKind };
}

/** Test-only escape hatch for the once-per-process guard. Omit `kind` to reset every sweeper. */
export function resetWorkspaceCacheSweeps(kind?: WorkspaceCacheKind): void {
  if (kind) {
    SWEEPERS[kind].reset();
    return;
  }
  for (const sweeper of Object.values(SWEEPERS)) sweeper.reset();
}
