/**
 * Durable per-job records for background command jobs.
 *
 * The registry is in-memory: a process restart loses every running job and every completion
 * that has not reached the model yet. The log keeps the OUTPUT, but not the status/metadata —
 * and a completion notification is only generated on the next LLM call. This store makes the
 * job's identity, terminal status and notification state survive a restart, so a resumed
 * session can deliver what happened while it was away.
 *
 * Records live beside the logs (`.agents/cache/command-jobs/<jobId>.json`) and are scoped to the
 * owning disk session: a fork/`/new` creates a new session id and must not inherit another
 * conversation's jobs. Logs keep the existing 24h sweep; records are smaller and keep 7 days —
 * a record whose log was swept still carries the status and the output tail.
 */

import { writeFileAtomic } from "../../../../../utils/atomic-write.js";
import { COMMAND_JOB_CACHE_DIR, sweepWorkspaceCache } from "../../../shared/cache/workspace-cache.js";

import { jobLogPath } from "./output-log.js";

import type { CommandJobStatus } from "./registry.js";
import type { ResolvedCoreEnv } from "../../../../../env";

/** Bump when the record shape changes; unknown versions are ignored. */
export const COMMAND_JOB_RECORD_VERSION = 1;

export interface PersistedCommandJob {
  version: typeof COMMAND_JOB_RECORD_VERSION;
  jobId: string;
  /** The `run_command` tool call that started it (for the in-context pointer filter). */
  toolCallId?: string;
  command: string;
  status: CommandJobStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  /** The disk session that owns this job (restore is scoped to it). */
  ownerSessionId: string;
  /** OS/runtime pid when the host exposed one; informational for recovery. */
  pid?: number;
  logPath: string | null;
  /** Head-lossy previews for the completion notification (full output stays in the log). */
  stdoutTail: string;
  stderrTail: string;
  /** Bounded-memory trim flags: older unread output was dropped from the retained tail. */
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  /** Whether the completion notification has already been delivered. */
  notified: boolean;
}

/** Workspace-relative path of a job's record file. */
export function jobRecordPath(jobId: string): string {
  return `${COMMAND_JOB_CACHE_DIR}/${jobId}.json`;
}

/** Keep the last `max` characters (head-lossy is fine — the log holds the full output). */
export function tailText(value: string, max = 4000): string {
  return value.length <= max ? value : value.slice(-max);
}

/** Read the records belonging to one session. Malformed/unknown records are ignored. */
export async function readCommandJobRecords(
  env: ResolvedCoreEnv,
  ownerSessionId: string
): Promise<PersistedCommandJob[]> {
  try {
    const fs = env.fs;
    if (!(await fs.exists(COMMAND_JOB_CACHE_DIR))) return [];
    const entries = await fs.readdir(COMMAND_JOB_CACHE_DIR);
    const records: PersistedCommandJob[] = [];
    for (const entry of entries) {
      if (!entry.name.endsWith(".json")) continue;
      // The FILE NAME is the identity. A record's `jobId` is used to build a path for deletion
      // (`removeCommandJobRecord`) and its `logPath` is appended to, so a crafted record could
      // otherwise point either at another workspace file. Requiring the two to agree means
      // neither can escape the cache directory; `recordId` is a bare entry name with no separator.
      const recordId = entry.name.slice(0, -".json".length);
      try {
        const text = await fs.readFile(`${COMMAND_JOB_CACHE_DIR}/${entry.name}`);
        const parsed = JSON.parse(text) as Partial<PersistedCommandJob>;
        if (
          parsed.version !== COMMAND_JOB_RECORD_VERSION ||
          typeof parsed.jobId !== "string" ||
          parsed.jobId !== recordId ||
          typeof parsed.command !== "string" ||
          typeof parsed.status !== "string" ||
          parsed.ownerSessionId !== ownerSessionId
        ) {
          continue;
        }
        records.push({
          version: COMMAND_JOB_RECORD_VERSION,
          jobId: parsed.jobId,
          ...(typeof parsed.toolCallId === "string" ? { toolCallId: parsed.toolCallId } : {}),
          command: parsed.command,
          status: parsed.status as CommandJobStatus,
          exitCode: typeof parsed.exitCode === "number" ? parsed.exitCode : null,
          startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
          endedAt: typeof parsed.endedAt === "number" ? parsed.endedAt : null,
          ownerSessionId: parsed.ownerSessionId,
          ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
          logPath:
            typeof parsed.logPath === "string" && parsed.logPath === jobLogPath(recordId) ? parsed.logPath : null,
          stdoutTail: typeof parsed.stdoutTail === "string" ? parsed.stdoutTail : "",
          stderrTail: typeof parsed.stderrTail === "string" ? parsed.stderrTail : "",
          stdoutTruncated: parsed.stdoutTruncated === true,
          stderrTruncated: parsed.stderrTruncated === true,
          notified: parsed.notified === true,
        });
      } catch {
        // A torn write / unrelated file: ignore it.
      }
    }
    return records;
  } catch {
    return [];
  }
}

/**
 * Write one record crash-safely (unique sibling temp + rename, falling back in place).
 *
 * The hand-rolled version used a FIXED `${path}.tmp`, never cleaned it on failure, and left one
 * behind for the record sweeper to ignore (it only scans `.json`), so a failing write could pile
 * up temp files forever. `writeFileAtomic` owns the unique name and the cleanup.
 */
export async function writeCommandJobRecord(env: ResolvedCoreEnv, record: PersistedCommandJob): Promise<void> {
  const fs = env.fs;
  const path = jobRecordPath(record.jobId);
  await fs.mkdir(COMMAND_JOB_CACHE_DIR);
  await writeFileAtomic(fs, path, JSON.stringify(record));
}

/** Remove a record (job eviction / teardown). Best-effort. */
export async function removeCommandJobRecord(env: ResolvedCoreEnv, jobId: string): Promise<void> {
  try {
    const path = jobRecordPath(jobId);
    if (await env.fs.exists(path)) await env.fs.remove(path);
  } catch {
    // Nothing to clean up.
  }
}

/** Sweep records past {@link MAX_JOB_RECORD_AGE_MS} (one kind of the shared workspace sweep). */
export function sweepStaleJobRecords(
  env: ResolvedCoreEnv,
  options?: { force?: boolean; now?: number }
): Promise<number> {
  return sweepWorkspaceCache(env, "jobRecord", options);
}
