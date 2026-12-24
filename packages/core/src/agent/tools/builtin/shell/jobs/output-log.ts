/**
 * Durable per-job log for background shell jobs.
 *
 * The in-memory registry is head-trimmed (see `registry.ts`) and is
 * not reachable from surfaces that can only read files — the code-mode sandbox
 * exposes `read_file` but not `get_command_output`. Background output is
 * therefore also tee'd to `.agents/cache/command-jobs/<jobId>.log`:
 *
 * - one file per job, chunks appended in arrival order, stderr lines marked
 * - header on creation, terminal footer once the job ends (no footer = running)
 * - **unbounded**: background output is always written to the file, never sized
 *   against a cap and never truncated. Disk growth is bounded by the 24 h stale
 *   sweep plus deletion with the job record, not by cutting the file, so
 *   `read_file` offsets stay valid for as long as the file exists. A log whose
 *   record still says `running` is EXEMPT from that sweep (a silent dev server is
 *   live, not abandoned)
 * - every failure degrades silently (no path, no throw): logging must never
 *   affect the command result
 *
 * Deleting the file belongs to the job record (registry eviction / teardown);
 * files left behind by an earlier run are swept opportunistically by the shared
 * age sweep (`stale-sweep.ts`).
 */

import { getEnv } from "../../../../../env";
import { registerExtensionExitFlush } from "../../../../agent-log/lifecycle-guards.js";
import { COMMAND_JOB_CACHE_DIR, sweepWorkspaceCache } from "../../../shared/cache/workspace-cache.js";

import type { CoreEnvFs, ResolvedCoreEnv } from "../../../../../env";
import type { StaleSweepOptions } from "../../../shared/cache/stale-sweep.js";

// ============================================================================
// Constants
// ============================================================================

// The directory and the age are defined once for every workspace cache — see
// `tools/shared/cache/workspace-cache.ts` (logs and records share the directory, separated by suffix).
/** Buffered write interval — batches noisy streams into fewer filesystem writes. */
export const JOB_LOG_FLUSH_INTERVAL_MS = 250;

/** Per-line marker keeping stderr distinguishable from stdout in the log. */
const STDERR_MARK = "[stderr] ";

// ============================================================================
// Paths
// ============================================================================

/** Workspace-relative path of a job's log file. */
export function jobLogPath(jobId: string): string {
  return `${COMMAND_JOB_CACHE_DIR}/${jobId}.log`;
}

// ============================================================================
// Writer
// ============================================================================

export interface CommandJobLogWriter {
  readonly path: string;
  appendStdout(chunk: string): void;
  appendStderr(chunk: string): void;
  /** Flush pending output and append the terminal footer. Nothing is written after this. */
  finalize(status: string, exitCode: number | null, endedAt: number): Promise<void>;
  /** Stop buffering and delete the file (job eviction / teardown). */
  remove(): Promise<void>;
  /**
   * Stop buffering and unregister the process-exit flush WITHOUT deleting the file.
   *
   * The teardown path for a job whose kill FAILED: the process may still be alive, so its record
   * and log are the only way to find it later — `remove()` would delete that evidence, while
   * leaving the writer registered leaked its exit-flush closure, buffer and fs binding for the
   * life of the process (the registry holding it is dropped at the same moment).
   */
  release(): Promise<void>;
  /**
   * Synchronous best-effort flush for the process-exit path (there is no `await` there).
   *
   * A background job's log is the only evidence a hard exit left behind, and "no footer means the
   * job is still running" is a contract the agent reads back. Losing the last 250 ms of output (or
   * the footer) makes a finished job look live. Degrades to an async flush when the host has no
   * synchronous fs primitives.
   */
  flushSync?(): void;
  /** Resolves when the initial header write settled (success or failure). */
  whenReady?(): Promise<void>;
}

export interface CommandJobLogWriterOptions {
  jobId: string;
  command: string;
  startedAt: number;
  /** Called when a write failed and this job's logging was disabled. */
  onDisabled?: () => void;
  /** Owning runtime's env, so the log lands under the runtime root. Ambient when omitted. */
  env?: ResolvedCoreEnv;
}

class FileJobLogWriter implements CommandJobLogWriter {
  readonly path: string;

  private readonly fs: CoreEnvFs;
  private readonly env: ResolvedCoreEnv | undefined;
  private readonly appendFile: (path: string, content: string) => Promise<void>;
  private readonly header: string;
  private readonly onDisabled: (() => void) | undefined;

  private pending: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private created = false;
  private finalized = false;
  private stopped = false;
  /** Whether the next stderr line begins at a line boundary (chunks split mid-line). */
  private stderrAtLineStart = true;
  /** Whether the last output fed to the log ended with a newline (across timer flushes too). */
  private outputAtLineStart = true;
  /** Removes this writer's process-exit flush (see `flushSync`). */
  private exitFlushDisposer: (() => void) | undefined;
  /** Settles after the initial header write (sync or async). */
  private readonly headerReady: Promise<void>;

  constructor(options: CommandJobLogWriterOptions & { fs: CoreEnvFs }) {
    this.fs = options.fs;
    this.env = options.env;
    this.onDisabled = options.onDisabled;
    // The capability check happens in `createCommandJobLogWriter`, so the
    // assertion below only documents what the type cannot express.
    this.appendFile = options.fs.appendFile as (path: string, content: string) => Promise<void>;
    this.path = jobLogPath(options.jobId);
    this.header = `# ${options.command}\n# started ${new Date(options.startedAt).toISOString()}\n`;
    // A background job's log is the durable evidence of how it ended, and the 250ms batch timer is
    // lost on a hard exit. Registered in the SAME exit path the agent log uses — it writes the file
    // directly rather than through the logger, so the two registrations do not depend on each
    // other's order — and owned per job so eviction/finalize can unregister it.
    this.exitFlushDisposer = registerExtensionExitFlush(() => this.flushSync(), {
      ownerId: `job-log:${this.path}`,
    });
    // The path is advertised as soon as the job is created, so the header must exist by then too
    // ("header on creation" contract): a silent running job (dev server) would otherwise return a
    // `cachedOutputPath` that `read_file` cannot open until the first chunk's 250ms flush.
    this.headerReady = this.writeInitialHeader();
  }

  whenReady(): Promise<void> {
    return this.headerReady;
  }

  /** First-create guard shared by the initial header write and the batched flush. */
  private async ensureCreatedAsync(): Promise<void> {
    if (this.created || this.stopped) return;
    await this.fs.mkdir(COMMAND_JOB_CACHE_DIR);
    // Re-check after the await: an exit-path `flushSync` may have created and written the
    // file while we were waiting for mkdir. Truncating then would erase its batch.
    if (this.created || this.stopped) return;
    await this.fs.writeFile(this.path, this.header);
    this.created = true;
  }

  /** Synchronously create the file when the host supports it, else queue an async header write. */
  private writeInitialHeader(): Promise<void> {
    if (this.canSyncWrite()) {
      if (!this.trySyncWrite([])) this.stopSilently();
      return Promise.resolve();
    }
    this.chain = this.chain
      .then(async () => {
        if (this.stopped || this.created) return;
        try {
          await this.ensureCreatedAsync();
        } catch {
          this.stopSilently();
        }
      })
      .catch(() => this.stopSilently());
    return this.chain;
  }

  /** Whether the writer still accepts writes (false when creation failed). */
  isActive(): boolean {
    return !this.stopped;
  }

  appendStdout(chunk: string): void {
    if (!chunk) return;
    this.enqueue(chunk);
  }

  appendStderr(chunk: string): void {
    if (!chunk) return;
    this.enqueue(this.markStderrLines(chunk));
  }

  async finalize(status: string, exitCode: number | null, endedAt: number): Promise<void> {
    if (this.finalized || this.stopped) return;
    this.finalized = true;
    const footer = `[exit ${exitCode ?? "n/a"} · ${status} · finished ${new Date(endedAt).toISOString()}]\n`;
    // Tracked across flushes: the last chunk may already have landed via the 250ms timer, leaving
    // `pending` empty while the file itself does not end at a line boundary.
    if (!this.outputAtLineStart) this.pending.push("\n");
    this.pending.push(footer);
    this.clearTimer();
    await this.flush();
    // The file is complete: release the process-exit closure. A parked session evicts finished jobs
    // without calling `remove()`, and the registry is a process-global Map — an undisposed closure
    // per job would accumulate (with its buffer and fs binding) for the life of the process.
    this.exitFlushDisposer?.();
    this.exitFlushDisposer = undefined;
  }

  /**
   * Synchronous best-effort flush for the exit path.
   *
   * Land the buffered batch with the host's sync primitives when it has them, otherwise fall back to
   * the async flush an exit will usually not complete.
   *
   * When the host has sync primitives, every write uses them (header + batches), so there is no
   * async append for the exit path to overtake: hard-exit coverage includes the very first batch.
   * Hosts without sync primitives keep the async path and fall back to an async flush on exit.
   */
  flushSync(): void {
    if (this.stopped) return;
    this.clearTimer();
    if (!this.canSyncWrite()) {
      void this.flush();
      return;
    }
    const batch = this.pending;
    this.pending = [];
    if (batch.length === 0 && this.created) return;
    if (!this.trySyncWrite(batch)) {
      // Match the async path's failure contract: stop advertising a log that cannot be written
      // instead of leaving the buffer stranded after the timer was cleared.
      this.stopSilently();
    }
  }

  async remove(): Promise<void> {
    this.stopped = true;
    this.finalized = true;
    this.pending = [];
    this.clearTimer();
    this.exitFlushDisposer?.();
    this.exitFlushDisposer = undefined;
    // Let an in-flight flush settle before deleting: otherwise its append could
    // recreate the file right after removal.
    await this.chain.catch(() => {});
    await removeJobLog(this.path, this.env);
  }

  /** Stop without deleting the file — see {@link CommandJobLogWriter.release}. */
  async release(): Promise<void> {
    if (this.stopped) return;
    this.clearTimer();
    // Land the buffer first: the log is the only record of a job whose kill failed.
    await this.flush().catch(() => undefined);
    this.exitFlushDisposer?.();
    this.exitFlushDisposer = undefined;
    this.stopped = true;
    this.pending = [];
  }

  /**
   * Prefix every stderr line with {@link STDERR_MARK}. Chunk boundaries are
   * tracked so a chunk splitting a line does not produce a broken marker; empty
   * lines are left unmarked.
   */
  private markStderrLines(chunk: string): string {
    const parts = chunk.split("\n");
    let result = "";
    for (let i = 0; i < parts.length; i++) {
      const isLast = i === parts.length - 1;
      const line = parts[i];
      if (this.stderrAtLineStart && line.length > 0) {
        result += STDERR_MARK;
        this.stderrAtLineStart = false;
      }
      result += line;
      if (!isLast) {
        result += "\n";
        this.stderrAtLineStart = true;
      }
    }
    return result;
  }

  private enqueue(text: string): void {
    if (this.stopped || this.finalized) return;
    this.pending.push(text);
    if (text.length > 0) this.outputAtLineStart = text.endsWith("\n");
    this.schedule();
  }

  private schedule(): void {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, JOB_LOG_FLUSH_INTERVAL_MS);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private canSyncWrite(): boolean {
    return typeof this.fs.appendFileSync === "function" && typeof this.fs.mkdirSync === "function";
  }

  /** Header (once) + batch through the synchronous primitives, keeping strict arrival order. */
  private trySyncWrite(batch: string[]): boolean {
    const appendFileSync = this.fs.appendFileSync;
    const mkdirSync = this.fs.mkdirSync;
    if (!appendFileSync || !mkdirSync) return false;
    try {
      if (!this.created) {
        mkdirSync(COMMAND_JOB_CACHE_DIR);
        const alreadyExists = this.fs.existsSync?.(this.path) === true;
        if (!alreadyExists) appendFileSync(this.path, this.header);
        this.created = true;
      }
      if (batch.length > 0) appendFileSync(this.path, batch.join(""));
      return true;
    } catch {
      return false;
    }
  }

  /** Serialized flush: header first on creation (or idempotent sync create), then the buffered batch. */
  private flush(): Promise<void> {
    const batch = this.pending;
    this.pending = [];
    if (batch.length === 0 && this.created) return this.chain;
    if (this.canSyncWrite()) {
      if (!this.trySyncWrite(batch)) this.stopSilently();
      return this.chain;
    }
    this.chain = this.chain
      .then(async () => {
        if (this.stopped) return;
        try {
          await this.ensureCreatedAsync();
          if (batch.length > 0) {
            await this.appendFile(this.path, batch.join(""));
          }
        } catch {
          this.stopSilently();
        }
      })
      .catch(() => this.stopSilently());
    return this.chain;
  }

  private stopSilently(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.pending = [];
    this.clearTimer();
    this.exitFlushDisposer?.();
    this.exitFlushDisposer = undefined;
    // Let callers stop advertising a log path that will never be written.
    this.onDisabled?.();
  }
}

/**
 * Create a log writer for a background job, or `null` when this host cannot
 * append to files (logging then degrades to today's memory-only behaviour).
 */
export function createCommandJobLogWriter(options: CommandJobLogWriterOptions): CommandJobLogWriter | null {
  let fs: CoreEnvFs;
  try {
    // The owning runtime's env when supplied; ambient only for standalone/legacy callers.
    fs = (options.env ?? getEnv()).fs;
  } catch {
    return null; // CoreEnv not registered (validators, teardown) — degrade
  }
  if (!fs.appendFile) return null;
  const writer = new FileJobLogWriter({ ...options, fs });
  return writer.isActive() ? writer : null;
}

/** Best-effort delete of a job log. */
export async function removeJobLog(path: string, env?: ResolvedCoreEnv): Promise<void> {
  try {
    const fs = (env ?? getEnv()).fs;
    if (await fs.exists(path)) await fs.remove(path);
  } catch {
    // Non-fatal — stale logs are swept later.
  }
}

// ============================================================================
// Stale sweep
// ============================================================================

/**
 * Delete logs whose job can no longer be queried (older than `MAX_JOB_LOG_AGE_MS` in
 * `tools/shared/cache/workspace-cache.ts`). Runs at most once per process unless forced.
 * Age-based on purpose: concurrent sessions may share a workspace root. A log whose record still
 * says `running` is exempt (see `jobLogStillRunning` in `tools/shared/cache/workspace-cache.ts`) — a silent background command is live even
 * when its mtime is old, and its log is the only complete copy of the earlier output. Shares its
 * walk with the tool-output spill sweep (`stale-file-sweep.ts`) — same policy, and the `.log`
 * suffix keeps the two caches from ever deleting each other's files.
 */
export function sweepStaleJobLogs(options?: StaleSweepOptions, env?: ResolvedCoreEnv): Promise<number> {
  return sweepWorkspaceCache(env ?? getEnv(), "jobLog", options);
}

// ============================================================================
// Footer parsing / recovery
// ============================================================================

export interface JobLogFooter {
  /** `exited` | `failed` | `killed` | `interrupted` (recovery-only) */
  status: string;
  exitCode: number | null;
  endedAt: number | null;
}

/** Parse the terminal footer the writer appends (also used to recover a crashed process). */
export function parseJobLogFooter(text: string): JobLogFooter | null {
  // No `m` flag: `$` must mean END OF TEXT, not "any line end"; and the footer must START a line
  // so ordinary command output containing a footer-shaped substring cannot be mistaken for it.
  // A range read can begin mid-line, hence `(?:^|\n)`.
  const match = /(?:^|\n)\[exit (n\/a|-?\d+) · ([a-z]+) · finished ([^\]]+)\]\s*$/.exec(text);
  if (!match) return null;
  const [, code, status, iso] = match;
  return {
    status,
    exitCode: code === "n/a" ? null : Number(code),
    endedAt: Number.isNaN(Date.parse(iso)) ? null : Date.parse(iso),
  };
}

/** Read the last few KB of a job log and parse its footer, or `null` when there is none. */
export async function readJobLogFooter(path: string, env?: ResolvedCoreEnv): Promise<JobLogFooter | null> {
  try {
    const fs = (env ?? getEnv()).fs;
    const stat = await fs.stat(path);
    const window = 4096;
    const start = Math.max(0, stat.size - window);
    const text = fs.readFileRange ? await fs.readFileRange(path, start, stat.size) : await fs.readFile(path);
    return parseJobLogFooter(text);
  } catch {
    return null;
  }
}

/**
 * Append a terminal footer to a log whose writer is gone (a crashed process). Best-effort: a
 * host without `appendFile` simply keeps the log open-ended, which still says "unknown".
 */
export async function appendJobLogFooter(
  path: string,
  status: string,
  exitCode: number | null,
  endedAt: number,
  env?: ResolvedCoreEnv,
  /** Cancellation guard checked before/after each await (e.g. restore teardown epoch/owner). */
  isCancelled?: () => boolean
): Promise<void> {
  try {
    const fs = (env ?? getEnv()).fs;
    if (!fs.appendFile) return;
    if (isCancelled?.()) return;
    const stat = await fs.stat(path);
    if (isCancelled?.()) return;
    const start = Math.max(0, stat.size - 1);
    const tail = fs.readFileRange ? await fs.readFileRange(path, start, stat.size) : "";
    if (isCancelled?.()) return;
    const prefix = tail && !tail.endsWith("\n") ? "\n" : "";
    await fs.appendFile(
      path,
      `${prefix}[exit ${exitCode ?? "n/a"} · ${status} · finished ${new Date(endedAt).toISOString()}]\n`
    );
  } catch {
    // Recovery is advisory; never fail the restore path.
  }
}
