/* eslint-disable max-lines -- Background job registry: create/stream/exit/kill, durable record+log IO, restart restore and the reap hook are one state machine over the same per-job maps. The log writer and record store are already separate modules; splitting the lifecycle would scatter the ownership/epoch checks that keep them consistent. */
/**
 * Registry for background shell jobs started via CoreEnv.startCommand.
 *
 * Output is retained in memory (head-trimmed, see the caps below) *and* tee'd to
 * a durable per-job log (`output-log.ts`), so early output survives
 * trimming and stays readable from surfaces that cannot poll a job.
 *
 * A per-job JSON record (`store.ts`) makes the job's identity, status and notification
 * state survive a process restart: `ready()` restores the owning session's records, a `running`
 * record from a dead process becomes interrupted, and `collectCompleted()` re-delivers a completion
 * that had not reached the model. The record is scoped to the disk session; a fork or `/new` gets a
 * new id and does not inherit another conversation's jobs.
 */

import { CORE_ENV_SOURCE } from "../../../../../env";
import { registerEnvTeardownHook } from "../../../../../env/teardown.js";
import { generateId } from "../../../../../utils/generate-id.js";
import { withCallbackTimeout } from "../../../../extension/callback-timeout.js";
import {
  COMMAND_JOB_KIND,
  isVisibleToSession,
  SESSION_END_CANCELLED_MESSAGE,
} from "../../../../jobs/background-work.js";
import { sweepWorkspaceCaches } from "../../../shared/cache/workspace-cache.js";

import { appendJobLogFooter, createCommandJobLogWriter, readJobLogFooter } from "./output-log.js";
import { readCommandJobRecords, removeCommandJobRecord, tailText, writeCommandJobRecord } from "./store.js";

import type { CommandJobLogWriter } from "./output-log.js";
import type { PersistedCommandJob } from "./store.js";
import type { ResolvedCoreEnv } from "../../../../../env";
import type { CommandJobStatus } from "../../../../../env/types.js";
import type { SessionJobStatus, SessionJobSummary } from "../../../../../runtime-types/session-payloads.js";

/**
 * Re-export of the CoreEnv union (`env/types.ts`), which is the one the host contract and the
 * published surface use. It used to be declared structurally here "so this module stays
 * dependency-free" — but this module already imported `env/teardown.js`, so the copy only meant
 * two hand-synced unions waiting to drift when the contract grows a state.
 */
export type { CommandJobStatus };

/**
 * Project the CoreEnv job status onto the shared background-work vocabulary.
 *
 * The two unions are structurally identical today — which is exactly why a direct assignment used
 * to compile silently. This switch makes drift a compile error: adding a state to `CommandJobStatus`
 * without deciding its `SessionJobStatus` counterpart now fails here instead of landing in another
 * source's rows unchanged.
 */
function toSessionJobStatus(status: CommandJobStatus): SessionJobStatus {
  switch (status) {
    case "running":
    case "exited":
    case "killed":
    case "failed":
      return status;
    default: {
      const unreachable: never = status;
      return unreachable;
    }
  }
}

export interface CommandJobRecord {
  id: string;
  /** The `run_command` tool call that started this job (absent for legacy/ambient jobs). */
  toolCallId?: string;
  command: string;
  status: CommandJobStatus;
  stdout: string;
  stderr: string;
  /** Byte cursor for incremental stdout polls (UTF-16 code units / JS string length). */
  stdoutReadOffset: number;
  stderrReadOffset: number;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  /**
   * Workspace-relative durable log holding this job's output, or `null` when the
   * host cannot append to files (logging degraded). Advertised to callers so a
   * surface that can only read files (e.g. the code-mode sandbox) can read it.
   */
  logPath: string | null;
  /**
   * The disk session that STARTED this job. Snapshotted per job: `/new` / `/resume` can switch
   * the registry's current owner while a job is still running, and its record must stay filed under
   * the conversation that started it (not the one that happens to be current when it ends).
   */
  ownerSessionId?: string;
  /** True when a bounded-memory trim dropped unread output from the head (reported once by poll). */
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  /** OS/runtime process id, when the host exposed one (recovery metadata). */
  pid?: number;
  /** Adapter-provided kill (best-effort). */
  kill?: () => Promise<void>;
}

export interface CommandJobPollResult {
  jobId: string;
  status: CommandJobStatus;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  running: boolean;
  /** Durable log holding this job's output, or `null` when unavailable. */
  logPath: string | null;
  /** True when an over-cap running buffer dropped older unread output (full text is in the log). */
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

/**
 * One change notification: the full work list, plus which units reached a terminal state in THIS
 * transition.
 *
 * `finished` is what separates "a unit just ended" from "a record was restored": `ready()` replays
 * a session's durable records through the same notification, and a consumer that treats every
 * terminal row as news (the idle wake in `ManagedAgent`) would otherwise start a model turn the
 * moment a session is resumed.
 */
export interface CommandJobChange {
  jobs: SessionJobSummary[];
  /** Ids that just reached `exited` / `failed` / `killed`; empty for restore / eviction / clear. */
  finished: string[];
}

/** Listener invoked whenever the registry's membership or a job's lifecycle state changes.
 * Output appends do NOT notify (see the class doc). */
export type CommandJobChangeListener = (change: CommandJobChange) => void;

/**
 * Max retained chars per stream once a job has finished (older output is
 * dropped from the head). Generous vs. the 2000-char completion notification
 * cap, so surfaced content is unaffected.
 */
const MAX_FINISHED_OUTPUT_CHARS = 64_000;
/** Max retained chars per stream for a running job. The head is trimmed once the buffer exceeds
 * the trim threshold; if the unread region itself exceeds this cap the oldest unread head is
 * dropped and the truncation flag is persisted for the next poll (full output stays in the log). */
const MAX_RUNNING_OUTPUT_CHARS = 256_000;
/** Only trim a running stream once it exceeds this length (amortized slicing). */
const TRIM_THRESHOLD_CHARS = 512_000;
/** Max finished jobs kept before the oldest (already notified) are evicted. */
const MAX_FINISHED_JOBS = 50;

/**
 * Upper bound on one job's kill during teardown.
 *
 * Short on purpose: a kill is a signal or one HTTP call. The teardown that calls `destroyAll` has
 * its own 60s budget, and this must leave room for the bookkeeping that follows, so the bound is
 * per job rather than for the batch.
 */
export const KILL_TIMEOUT_MS = 10_000;

export interface CompletedCommandJob {
  id: string;
  toolCallId?: string;
  command: string;
  status: CommandJobStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  startedAt: number;
  endedAt: number | null;
  /** Durable log (full output) — the notification points the model at it after a resume. */
  logPath: string | null;
}

export interface CommandJobRegistryOptions {
  /**
   * The disk session that owns these jobs. Records are restored only for this id: a new session
   * (`/new`) or a fork must not inherit another conversation's background work. Omitted for the
   * ambient/standalone registry (no persistence).
   *
   * A **getter** is allowed because the registry is created while `createTools` builds the agent,
   * before `ensureSessionData()` mints/restores the id. Reading it lazily is what makes the first
   * background command after a resume persist under the right session.
   */
  ownerSessionId?: string | (() => string | undefined | null);
}

/**
 * Registries alive in this process. `clearCoreEnv()` is the one teardown that runs when a host
 * gives up the workspace, and a background job's child process outlives the agent that started it
 * unless something reaps it — this is that hook (see `env/teardown.ts` for why the direction is
 * inverted rather than `env/` importing this module).
 */
const liveRegistries = new Set<CommandJobRegistry>();
let teardownHookRegistered = false;

/**
 * Register the process-level reaper lazily, on the first registry — NOT at module load.
 *
 * Importing a tool helper used to mutate global teardown state, which made import order behaviour
 * (any module that merely imported this file installed the hook). Registering when there is
 * something to reap is equivalent: with no registry alive there is nothing the hook could do.
 */
function ensureTeardownHook(): void {
  if (teardownHookRegistered) return;
  teardownHookRegistered = true;
  registerEnvTeardownHook((env) => {
    for (const registry of [...liveRegistries]) {
      // Only the workspace being cleared. `clearCoreEnv()` is process-scoped, but a background job
      // belongs to the runtime that started it: reaping every registry on any teardown killed a
      // second instance's running commands.
      if (!registry.belongsTo(env)) continue;
      // Best-effort and intentionally not awaited: the hook is synchronous. `destroyAll` preserves
      // terminal un-notified records, so a subsequent resume can still deliver them.
      void registry.destroyAll().catch(() => undefined);
    }
  });
}

export class CommandJobRegistry {
  /** Owning runtime's env, so durable job logs land under the runtime root. Ambient when omitted. */
  constructor(
    private readonly env?: ResolvedCoreEnv,
    private readonly options: CommandJobRegistryOptions = {}
  ) {
    ensureTeardownHook();
    liveRegistries.add(this);
  }

  /** Whether a `clearCoreEnv()` for this env owns this registry's jobs. */
  belongsTo(env?: { rootPath: string }): boolean {
    // No env = no attributable owner: a defensive/second `clearCoreEnv()` (or a host that never
    // registered an ambient env and only builds a `CodentAgent`) must NOT reap every runtime's
    // running background commands in the process.
    if (!env || !env.rootPath) return false;
    if (this.env === undefined) return false;
    const cleared = env as unknown as Record<PropertyKey, unknown>;
    const clearedSource = cleared[CORE_ENV_SOURCE];
    const ownSource = this.env as unknown as Record<PropertyKey, unknown>;
    // Identity first: two runtimes over the same workspace are legal, and disposing one must not
    // kill the other's running commands. `rootPath` is only the fallback for a wrapper that never
    // carried the token (an old resolved env, or a raw env handed straight to a test).
    if (typeof clearedSource === "object" && clearedSource !== null) {
      return ownSource[CORE_ENV_SOURCE] === clearedSource;
    }
    return this.env.rootPath === env.rootPath;
  }

  private readonly jobs = new Map<string, CommandJobRecord>();
  /** Lazily restores durable records; tools/middleware await this before touching the registry. */
  private restorePromise?: Promise<void> | null;
  /**
   * Teardown epoch, bumped by `destroyAll`. An in-flight `restore()` captures it and discards any
   * late progress instead of repopulating `jobs`, writing records/logs, or notifying after teardown.
   */
  private lifecycleEpoch = 0;

  /** The owning session id, resolved lazily (see {@link CommandJobRegistryOptions.ownerSessionId}). */
  private get ownerSessionId(): string | undefined {
    const configured = this.options.ownerSessionId;
    return typeof configured === "function" ? (configured() ?? undefined) : configured;
  }
  /** Serialized record writes per job (create → terminal must not land out of order). */
  private readonly recordWrites = new Map<string, Promise<void>>();

  /** Durable log writers for jobs where logging is available. */
  private readonly logs = new Map<string, CommandJobLogWriter>();

  /** Job ids already surfaced to the model as completion notifications (dedupe). */
  private readonly notifiedJobIds = new Set<string>();

  /** Optional status observer (see {@link setChangeListener}). */
  private changeListener: CommandJobChangeListener | null = null;

  /**
   * Restore this session's durable job records (once). Call before `create`/`poll`/`collectCompleted`
   * in a host that has a session id; the ambient registry has nothing to restore.
   */
  ready(): Promise<void> {
    if (!this.restorePromise) {
      // Not resolvable yet (no env/owner): do NOT cache the empty result — a later call, after
      // `ensureSessionData()` has minted/restored the id, must still restore.
      if (!this.env || !this.ownerSessionId) return Promise.resolve();
      // A rejected promise is NOT cached: one transient fs/HTTP read failure used to disable
      // background commands for the rest of the session (every later `ready()`/`startBackground()`
      // re-used it, and `pending()` reported "completions unavailable" forever). Clearing it makes
      // the next call retry. Only clear when this is still the cached promise (a destroyAll during
      // the restore nulls the slot so a newer restore can own it).
      let pending: Promise<void> | null = null;
      pending = this.restore()
        .then((completed) => {
          // An owner change abandoned the restore without committing anything; clear the cached
          // promise so the next `ready()` retries against the new owner.
          if (!completed && this.restorePromise === pending) this.restorePromise = null;
        })
        .catch((error: unknown) => {
          if (this.restorePromise === pending) this.restorePromise = null;
          throw error;
        });
      this.restorePromise = pending;
    }
    return this.restorePromise;
  }

  /**
   * Load the owning session's records. A `running` record means the session ended while the job ran:
   * trust its terminal footer if present, otherwise mark it `killed` with the shared session-end
   * reason — not `failed`, which made the model diagnose a crash that never happened. Completed
   * records stay queryable and, when not yet notified, are picked up by {@link collectCompleted}.
   */
  private async restore(): Promise<boolean> {
    const owner = this.ownerSessionId;
    if (!this.env || !owner) return true;
    const epoch = this.lifecycleEpoch;
    const current = (): boolean => epoch === this.lifecycleEpoch && this.ownerSessionId === owner;
    const staged: Array<{ job: CommandJobRecord; notified: boolean }> = [];
    const records = await readCommandJobRecords(this.env, owner);
    if (!current()) return false;
    for (const persisted of records) {
      if (!current()) return false;
      if (this.jobs.has(persisted.jobId)) continue;
      if (staged.some((entry) => entry.job.id === persisted.jobId)) continue;
      const job = this.fromPersisted(persisted);
      if (job.logPath && !(await this.env.fs.exists(job.logPath))) {
        if (!current()) return false;
        job.logPath = null;
      }
      const footer = job.logPath ? await readJobLogFooter(job.logPath, this.env) : null;
      if (!current()) return false;
      if (persisted.status === "running") {
        if (footer) {
          // `interrupted` is the footer a session-end write leaves; the `killed` record lands a
          // moment later, so a crash in between is the same event — not a command failure.
          job.status =
            footer.status === "killed" || footer.status === "interrupted"
              ? "killed"
              : footer.status === "exited"
                ? "exited"
                : "failed";
          job.exitCode = footer.exitCode;
          job.endedAt = footer.endedAt ?? Date.now();
        } else {
          // A `running` record with no terminal footer means the owning session ended while the job
          // ran (unload, `/new`, `/resume`, or the process dying). That is NOT a command failure: a
          // `failed` status made the model diagnose a crash that never happened, and it disagreed
          // with the task side's "session ended" verdict. `killed` + one shared reason line is the
          // parity both kinds promise.
          job.status = "killed";
          job.exitCode = null;
          job.endedAt = Date.now();
          job.stderr = `${job.stderr}${job.stderr ? "\n" : ""}${SESSION_END_CANCELLED_MESSAGE}`;
          if (job.logPath) {
            await appendJobLogFooter(job.logPath, "interrupted", null, job.endedAt, this.env, () => !current());
            if (!current()) return false;
          }
        }
        // Return the persisted tail on the first poll; the log holds anything older.
        job.stdoutReadOffset = 0;
        job.stderrReadOffset = 0;
        await this.persist(job, epoch, owner);
        if (!current()) return false;
      } else if (job.logPath && !footer) {
        // The terminal record landed but the writer's footer did not (crash between the two). Make
        // the log consistent: its "no footer means running" contract must not outlive the process.
        await appendJobLogFooter(
          job.logPath,
          job.status,
          job.exitCode,
          job.endedAt ?? Date.now(),
          this.env,
          () => !current()
        );
        if (!current()) return false;
      }
      if (!current()) return false;
      staged.push({ job, notified: persisted.notified });
    }
    // Commit only after the whole pass confirms teardown epoch and owner are unchanged.
    if (!current()) return false;
    let changed = false;
    for (const entry of staged) {
      if (entry.notified) this.notifiedJobIds.add(entry.job.id);
      this.jobs.set(entry.job.id, entry.job);
      changed = true;
    }
    if (changed) this.notifyChange();
    // Opportunistic sweep for every workspace cache (records, logs, spilled tool output): the guards
    // make the other kinds free, and one trigger is what keeps the retention rules from drifting.
    if (this.env) void sweepWorkspaceCaches(this.env);
    return true;
  }

  private fromPersisted(persisted: PersistedCommandJob): CommandJobRecord {
    return {
      id: persisted.jobId,
      command: persisted.command,
      status: persisted.status === "running" ? "killed" : persisted.status, // fallback; restore() owns the verdict
      stdout: persisted.stdoutTail,
      stderr: persisted.stderrTail,
      stdoutReadOffset: 0,
      stderrReadOffset: 0,
      exitCode: persisted.exitCode,
      startedAt: persisted.startedAt,
      endedAt: persisted.endedAt,
      logPath: persisted.logPath,
      ownerSessionId: persisted.ownerSessionId,
      stdoutTruncated: persisted.stdoutTruncated === true,
      stderrTruncated: persisted.stderrTruncated === true,
      ...(persisted.toolCallId ? { toolCallId: persisted.toolCallId } : {}),
      ...(persisted.pid !== undefined ? { pid: persisted.pid } : {}),
    };
  }

  /**
   * Persist a job record, serialized per job so a slow create-write cannot overwrite the terminal
   * write that follows it. No-op for the ambient registry (no owner/env).
   */
  private persist(job: CommandJobRecord, expectedEpoch?: number, expectedOwner?: string): Promise<void> {
    const owner = job.ownerSessionId ?? this.ownerSessionId;
    if (!this.env || !owner) return Promise.resolve();
    const stillValid = (): boolean => {
      if (expectedEpoch !== undefined && expectedEpoch !== this.lifecycleEpoch) return false;
      if (expectedOwner !== undefined && this.ownerSessionId !== expectedOwner) return false;
      return true;
    };
    if (!stillValid()) return Promise.resolve();
    const record: PersistedCommandJob = {
      version: 1,
      jobId: job.id,
      ...(job.toolCallId ? { toolCallId: job.toolCallId } : {}),
      command: job.command,
      status: job.status,
      exitCode: job.exitCode,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      ownerSessionId: owner,
      ...(job.pid !== undefined ? { pid: job.pid } : {}),
      logPath: job.logPath,
      stdoutTail: tailText(job.stdout),
      stderrTail: tailText(job.stderr),
      stdoutTruncated: job.stdoutTruncated === true,
      stderrTruncated: job.stderrTruncated === true,
      notified: this.notifiedJobIds.has(job.id),
    };
    const previous = this.recordWrites.get(job.id) ?? Promise.resolve();
    const next = previous
      .then(() => {
        if (!stillValid()) return;
        return writeCommandJobRecord(this.env as ResolvedCoreEnv, record);
      })
      .catch(() => undefined);
    this.recordWrites.set(job.id, next);
    return next;
  }

  /** Remove a record after its pending writes settle (so a late write cannot recreate it). */
  private async removeRecord(jobId: string): Promise<void> {
    const pending = this.recordWrites.get(jobId);
    if (pending) await pending.catch(() => undefined);
    this.recordWrites.delete(jobId);
    if (this.env) await removeCommandJobRecord(this.env, jobId).catch(() => undefined);
  }

  /**
   * Watch job membership and lifecycle changes. The listener receives the full,
   * serializable {@link list} snapshot on every change — deliberately NOT on output
   * appends, which are far too frequent to broadcast and carry nothing a status
   * surface needs.
   *
   * Registered by the owning agent so job transitions reach the unified bus; the
   * registry itself stays bus-free (it is also constructed ambient/standalone).
   */
  setChangeListener(listener: CommandJobChangeListener | null): void {
    this.changeListener = listener;
  }

  /**
   * Internal rows for the `<background_jobs>` turn-context section: status, exit code and the
   * durable log path (metadata only — output stays in the log). Not the serialized `jobs` channel
   * payload, which deliberately stays summary-only.
   */
  listForTurnContext(): Array<{
    jobId: string;
    toolCallId?: string;
    command: string;
    status: CommandJobStatus;
    exitCode: number | null;
    logPath: string | null;
    startedAt: number;
  }> {
    return [...this.jobs.values()]
      .filter((job) => this.isCurrentOwner(job))
      .map((job) => ({
        jobId: job.id,
        ...(job.toolCallId ? { toolCallId: job.toolCallId } : {}),
        command: job.command,
        status: job.status,
        exitCode: job.exitCode,
        logPath: job.logPath,
        startedAt: job.startedAt,
      }));
  }

  /**
   * A job belongs to the conversation that started it. `/new`/`/resume` can switch the registry's
   * current owner while a job runs; it must not surface (or notify) in the new conversation.
   *
   * The rule itself is the trunk's (`isVisibleToSession`) so the task source cannot answer the same
   * question differently.
   */
  private isCurrentOwner(job: CommandJobRecord): boolean {
    return isVisibleToSession(job.ownerSessionId, this.ownerSessionId);
  }

  /** Serializable status list for the current owning session (no output, no kill handles). */
  list(): SessionJobSummary[] {
    const out: SessionJobSummary[] = [];
    for (const job of this.jobs.values()) {
      // Same owner rule as `listForTurnContext` / `collectCompleted`: a job filed to the session
      // being left must not surface in the adopted session's snapshot, even while its record is
      // still in the shared registry map. Only the both-sides-unowned ambient case stays visible.
      if (!this.isCurrentOwner(job)) continue;
      out.push({
        jobId: job.id,
        kind: COMMAND_JOB_KIND,
        label: job.command,
        status: toSessionJobStatus(job.status),
        exitCode: job.exitCode,
        startedAt: job.startedAt,
        endedAt: job.endedAt,
        pendingPickup: job.status !== "running" && !this.notifiedJobIds.has(job.id),
      });
    }
    return out;
  }

  /**
   * Terminal job snapshots for the current owning session, keyed for same-session restore replay.
   * Non-creating and session-filtered, like `list()`; running jobs are excluded (they are not
   * settled yet and stay protected through the live set).
   */
  settledSnapshot(): Array<{
    jobId: string;
    status: "exited" | "failed" | "killed";
    exitCode: number | null;
    stdout: string;
    stderr: string;
    logPath: string | null;
  }> {
    const out: Array<{
      jobId: string;
      status: "exited" | "failed" | "killed";
      exitCode: number | null;
      stdout: string;
      stderr: string;
      logPath: string | null;
    }> = [];
    for (const job of this.jobs.values()) {
      if (!this.isCurrentOwner(job) || job.status === "running") continue;
      out.push({
        jobId: job.id,
        status: job.status,
        exitCode: job.exitCode,
        stdout: job.stdout,
        stderr: job.stderr,
        logPath: job.logPath,
      });
    }
    return out;
  }

  /** Broadcast the current status list. No-op without a listener. */
  private notifyChange(finished: readonly string[] = []): void {
    // A job that belongs to another session must not wake/notify the current one; only report ids
    // whose owning session is still the current owner.
    const visibleFinished = finished.filter((id) => {
      const job = this.jobs.get(id);
      return job !== undefined && this.isCurrentOwner(job);
    });
    this.changeListener?.({ jobs: this.list(), finished: visibleFinished });
  }

  /**
   * Bind jobs created while the registry had no session owner yet to the current owner, once that
   * owner becomes available. AgentCommandService creates the registry before the disk session id is
   * minted; without claiming, such rows stay `ownerSessionId: undefined` and disappear forever the
   * moment the owner becomes known. AgentCommandService calls this from its readiness path; the
   * standalone owner-visibility rule stays fail-closed for ambient callers.
   */
  claimUnownedJobs(): void {
    const currentOwner = this.ownerSessionId;
    if (currentOwner === undefined) return;
    let changed = false;
    for (const job of this.jobs.values()) {
      if (job.ownerSessionId !== undefined) continue;
      job.ownerSessionId = currentOwner;
      void this.persist(job);
      changed = true;
    }
    if (changed) this.notifyChange();
  }

  create(command: string, toolCallId?: string): CommandJobRecord {
    // `destroyAll()` removes the registry from the process reap set; a registry that is reused
    // afterwards (a long-lived agent whose env was cleared) must be tracked again, or its new jobs
    // would never be reaped by the next teardown.
    liveRegistries.add(this);
    const id = generateId("job");
    const startedAt = Date.now();
    // A write failure disables logging for this job — stop advertising the path, persist the
    // corrected record and notify, so a later read cannot reopen a file that was never created.
    const stopAdvertising = () => {
      try {
        const current = this.jobs.get(id);
        if (!current || current.logPath === null) return;
        current.logPath = null;
        // Keep the (now stopped) writer in `logs` so `disposeLog()` still deletes any file that
        // was partially created before the failure; `append*`/`finalize` are no-ops once stopped.
        void this.persist(current);
        this.notifyChange();
      } catch {
        // Reporting a logging failure must never throw out of the writer/registry callback.
      }
    };
    const log = createCommandJobLogWriter({
      jobId: id,
      command,
      startedAt,
      onDisabled: stopAdvertising,
      ...(this.env ? { env: this.env } : {}),
    });
    if (log) this.logs.set(id, log);
    // Opportunistic safety net for anything left behind by an earlier run (all workspace caches).
    if (this.env) void sweepWorkspaceCaches(this.env);
    const record: CommandJobRecord = {
      id,
      ...(toolCallId ? { toolCallId } : {}),
      command,
      status: "running",
      stdout: "",
      stderr: "",
      stdoutReadOffset: 0,
      stderrReadOffset: 0,
      exitCode: null,
      startedAt,
      endedAt: null,
      logPath: log?.path ?? null,
      ownerSessionId: this.ownerSessionId,
      stdoutTruncated: false,
      stderrTruncated: false,
    };
    this.jobs.set(id, record);
    void this.persist(record);
    this.notifyChange();
    return record;
  }

  /**
   * Wait until a job's log header write settled (sync hosts resolve immediately). A host with only
   * async fs primitives otherwise returned a `cachedOutputPath` before the file existed.
   */
  async waitForLogReady(jobId: string): Promise<void> {
    await this.logs.get(jobId)?.whenReady?.();
  }

  get(jobId: string): CommandJobRecord | undefined {
    const job = this.jobs.get(jobId);
    return job && this.isCurrentOwner(job) ? job : undefined;
  }

  setKill(jobId: string, kill: () => Promise<void>, pid?: number): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.kill = kill;
    if (pid !== undefined) job.pid = pid;
    void this.persist(job);
  }

  appendStdout(jobId: string, chunk: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running") return;
    job.stdout += chunk;
    this.trimStream(job, "stdout");
    this.logs.get(jobId)?.appendStdout(chunk);
  }

  appendStderr(jobId: string, chunk: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running") return;
    job.stderr += chunk;
    this.trimStream(job, "stderr");
    this.logs.get(jobId)?.appendStderr(chunk);
  }

  markExited(jobId: string, exitCode: number | null): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running") return;
    // The ternary here read `… ? "exited" : "exited"`, so a job that FAILED was recorded as a clean
    // finish — and the completion notification maps `exited` to "completed", so the model was told a
    // failing command had completed. A `null` code (the child was signalled, so there is no status) is
    // not success either, and `exitCode` below keeps the non-zero value that says so.
    this.finish(job, exitCode === 0 ? "exited" : "failed", { exitCode });
  }

  markFailed(jobId: string, message?: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    this.finish(job, "failed", { errorText: message });
  }

  /**
   * Remove a job that never really started (e.g. `startCommand` threw before returning a handle).
   * It must not linger as an un-notified failed completion the model later receives for a `jobId`
   * it never saw.
   */
  async forget(jobId: string): Promise<void> {
    if (!this.jobs.delete(jobId)) return;
    this.notifiedJobIds.delete(jobId);
    await this.disposeLog(jobId);
    await this.removeRecord(jobId);
    this.syncReapRegistration();
    this.notifyChange();
  }

  markKilled(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    this.finish(job, "killed");
  }

  /**
   * The terminal transition every stop path shares: optional error text, status/exit code, log
   * footer, persistence and one change notification. The three `mark*` callers differ only in the
   * status and whether a code/text is known.
   */
  private finish(
    job: CommandJobRecord,
    status: CommandJobRecord["status"],
    options: { exitCode?: number | null; errorText?: string } = {}
  ): void {
    // One terminal transition per job. `markFailed`/`markKilled` had no `running` guard of their
    // own, so a late failure after `onExit` already reported rewrote an `exited` job (and fired a
    // SECOND `finished` notification, which wakes an idle agent for a result it already got).
    if (job.status !== "running") return;
    if (options.errorText) {
      job.stderr += (job.stderr ? "\n" : "") + options.errorText;
      this.logs.get(job.id)?.appendStderr(`${options.errorText}\n`);
    }
    job.status = status;
    if ("exitCode" in options) {
      // Explicit `null` (process killed by signal) is a real value; only an omitted/undefined code
      // falls back to 1.
      job.exitCode = options.exitCode === undefined ? 1 : options.exitCode;
    } else if (status === "failed") {
      job.exitCode = job.exitCode ?? 1;
    }
    job.endedAt = Date.now();
    // Finalize the log BEFORE `afterFinished` can evict this job from `logs`: the eviction of an
    // un-notified row deletes its writer entry, so finalizing afterwards found no writer and the
    // log never received the terminal footer (and its exit-flush disposer never released).
    this.finalizeLog(job);
    this.afterFinished(job);
    void this.persist(job);
    // The one transition that is NEWS rather than bookkeeping: a job just ended. Every other
    // notifyChange() (create / restore / evict / clear) reports membership only.
    this.notifyChange([job.id]);
  }

  /** Record the terminal status in the job log (no-op when logging is off). */
  private finalizeLog(job: CommandJobRecord): void {
    const log = this.logs.get(job.id);
    if (!log) return;
    void log.finalize(job.status, job.exitCode, job.endedAt ?? Date.now());
  }

  /** Stop buffering and delete a job's log (record evicted / registry cleared). */
  private disposeLog(jobId: string): Promise<void> {
    const log = this.logs.get(jobId);
    if (!log) return Promise.resolve();
    this.logs.delete(jobId);
    return log.remove();
  }

  /**
   * Shrink memory footprint of a finished job: cap retained output and evict
   * the oldest already-notified finished jobs. Running jobs are untouched so
   * incremental poll semantics stay intact.
   */
  private afterFinished(job: CommandJobRecord): void {
    this.trimFinished(job);
    this.evictOldestFinished();
  }

  /**
   * Drop head output beyond {@link MAX_FINISHED_OUTPUT_CHARS} per stream.
   * Unlike {@link trimStream}, this may cut into the unread region: a finished
   * job that was never polled keeps only its tail (the completion notification
   * already caps surfaced output to 2000 chars).
   */
  private trimFinished(job: CommandJobRecord): void {
    this.trimStreamValue(job, "stdout", MAX_FINISHED_OUTPUT_CHARS);
    this.trimStreamValue(job, "stderr", MAX_FINISHED_OUTPUT_CHARS);
  }

  /**
   * Evict oldest finished jobs beyond the cap.
   *
   * Already-surfaced rows go first. An un-notified row cannot be dropped from memory without losing
   * the completion in-process, but it must not be unbounded either: the idle wake is refused while
   * a session is parked (plan review/planning, a pending wait), so a long run of background
   * commands could accumulate past the stated cap. The overflow therefore drops the in-memory row
   * but KEEPS its durable record and log, so a restart still delivers it and the file stays
   * readable; only the current process loses the one-shot push.
   *
   * Runs inside a terminal transition, whose caller broadcasts once afterwards — so an eviction
   * never needs a notification of its own.
   */
  private evictOldestFinished(): void {
    const finished: string[] = [];
    for (const [id, job] of this.jobs) {
      if (job.status !== "running") finished.push(id);
    }
    let excess = finished.length - MAX_FINISHED_JOBS;
    if (excess <= 0) return;
    for (const id of finished) {
      if (excess <= 0) break;
      if (!this.notifiedJobIds.has(id)) continue;
      this.jobs.delete(id);
      this.notifiedJobIds.delete(id);
      void this.disposeLog(id);
      void this.removeRecord(id);
      excess--;
    }
    if (excess <= 0) return;
    for (const id of finished) {
      if (excess <= 0) break;
      if (!this.jobs.has(id)) continue;
      // Notified rows were removed above; whatever is left is the un-notified overflow. Drop the
      // in-memory row but keep its durable record AND log file (a restart re-delivers it). The log
      // writer was finalized when the job ended, so releasing the map entry only frees memory.
      this.jobs.delete(id);
      this.logs.delete(id);
      excess--;
    }
  }

  /**
   * Amortized head-trim for a running job's stream. Preserves the unread region while it fits the
   * retained cap; if the unread region itself exceeds the hard cap it drops the oldest unread head
   * and flags the truncation for the next poll (the durable log holds the full output).
   */
  private trimStream(job: CommandJobRecord, stream: "stdout" | "stderr"): void {
    this.trimStreamValue(job, stream, MAX_RUNNING_OUTPUT_CHARS, TRIM_THRESHOLD_CHARS);
  }

  /**
   * The one head-trim arithmetic. Always keep the last `maxChars` and shift the read cursor so it
   * never points past the retained string and keeps referring to the same logical position.
   *
   * The old finished branch used `max(offset, desired)`, which after a full poll cut at `offset ===
   * value.length` and wiped the entire retained tail; the old running branch capped the cut at
   * `min(offset, desired)`, so an unpolled stream (`offset === 0`) never trimmed at all. Cutting at
   * `desired` with a clamped `offset - cut` fixes both: already-read head is dropped losslessly
   * while unread output fits, and dropping unread head beyond the hard cap sets the truncation flag.
   */
  private trimStreamValue(
    job: CommandJobRecord,
    stream: "stdout" | "stderr",
    maxChars: number,
    triggerChars: number = maxChars
  ): void {
    const value = job[stream];
    if (value.length <= triggerChars) return;
    const desired = value.length - maxChars;
    if (desired <= 0) return;
    const offset = stream === "stdout" ? job.stdoutReadOffset : job.stderrReadOffset;
    const droppedUnread = desired > offset;
    job[stream] = value.slice(desired);
    const nextOffset = Math.max(0, Math.min(job[stream]!.length, offset - desired));
    if (stream === "stdout") {
      job.stdoutReadOffset = nextOffset;
      if (droppedUnread && job.stdoutTruncated !== true) {
        job.stdoutTruncated = true;
        void this.persist(job);
      }
    } else {
      job.stderrReadOffset = nextOffset;
      if (droppedUnread && job.stderrTruncated !== true) {
        job.stderrTruncated = true;
        void this.persist(job);
      }
    }
  }

  /**
   * Return unread stdout/stderr since last poll and advance cursors.
   */
  poll(jobId: string): CommandJobPollResult | null {
    const job = this.get(jobId);
    if (!job) return null;

    const stdout = job.stdout.slice(job.stdoutReadOffset);
    const stderr = job.stderr.slice(job.stderrReadOffset);
    const stdoutTruncated = job.stdoutTruncated === true;
    const stderrTruncated = job.stderrTruncated === true;
    job.stdoutTruncated = false;
    job.stderrTruncated = false;
    job.stdoutReadOffset = job.stdout.length;
    job.stderrReadOffset = job.stderr.length;
    if (stdoutTruncated || stderrTruncated) void this.persist(job);

    return {
      jobId: job.id,
      status: job.status,
      stdout,
      stderr,
      exitCode: job.exitCode,
      running: job.status === "running",
      logPath: job.logPath,
      stdoutTruncated,
      stderrTruncated,
    };
  }

  /**
   * Kill a job. Returns whether this call actually stopped a running job.
   *
   * `false` covers both "no such job" and "it was not running" — the caller's message is the same
   * ("was not running"), and returning `true` for a finished job made `kill_command` claim it had
   * killed something that had already ended.
   */
  async kill(jobId: string): Promise<boolean> {
    if (!this.get(jobId)) return false;
    return this.stopJob(jobId);
  }

  /** Internal kill used by teardown (must stop every tracked job regardless of current owner). */
  private async stopJob(jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    const wasRunning = job.status === "running";
    if (wasRunning && job.kill) {
      // Interactive `kill_command` must be bounded like teardown: a remote kill call or an
      // unresponsive process otherwise hangs the tool call forever (and Esc cannot reclaim it).
      await withCallbackTimeout(job.kill(), `kill ${jobId}`, KILL_TIMEOUT_MS);
    }
    if (wasRunning) {
      this.markKilled(jobId);
    }
    return wasRunning;
  }

  /**
   * Drain the completion queue: every job that has finished but not yet been
   * notified to the model. Marks them notified (each job notified exactly once).
   *
   * Independent of {@link poll} — this does NOT advance the incremental read
   * cursors, so the model can still read full output via get_command_output.
   */
  async collectCompleted(options: { markNotified?: boolean } = {}): Promise<CompletedCommandJob[]> {
    await this.ready();
    const completed: CompletedCommandJob[] = [];
    for (const [id, job] of this.jobs) {
      if (job.status === "running") continue;
      if (this.notifiedJobIds.has(id)) continue;
      if (!this.isCurrentOwner(job)) continue;
      completed.push({
        id: job.id,
        ...(job.toolCallId ? { toolCallId: job.toolCallId } : {}),
        command: job.command,
        status: job.status,
        exitCode: job.exitCode,
        stdout: job.stdout,
        stderr: job.stderr,
        startedAt: job.startedAt,
        endedAt: job.endedAt,
        logPath: job.logPath,
      });
    }
    // Default callers drain-and-mark (the historical contract). The notification middleware passes
    // `markNotified: false`, injects/persists the notification, and only then marks — so a crash
    // between the two re-delivers the completion, and the synthetic message's content-hash id
    // dedupes it instead of dropping it.
    if (options.markNotified !== false) await this.markNotified(completed.map((job) => job.id));
    return completed;
  }

  /** Record completions as delivered (and persist the flag before a restart can lose it). */
  async markNotified(jobIds: readonly string[]): Promise<void> {
    if (jobIds.length === 0) return;
    // Only live rows: a completion captured before an eviction may be marked afterwards, and an id
    // with no row would outlive its job in `notifiedJobIds` (a later restore then reads the record's
    // still-`notified: false` and re-delivers it, which the content-hash dedupe makes benign).
    const live = jobIds.map((id) => this.jobs.get(id)).filter((job): job is CommandJobRecord => job !== undefined);
    for (const job of live) this.notifiedJobIds.add(job.id);
    await Promise.all(live.map((job) => this.persist(job)));
    // The delivery is a visible state change: `pendingPickup` is derived from this set, so a status
    // surface would otherwise keep showing "finished, still owed" until the next job event — which,
    // for the last job in a session, may never arrive. No `finished` ids: nothing ended here, only
    // a result was handed over (so the idle wake stays quiet).
    this.notifyChange();
  }

  /**
   * Kill and forget every job registered when the call started. Only the ids
   * captured here are removed: `clearCoreEnv()` fires this without awaiting, and
   * a job started in the meantime belongs to the next session and must stay
   * queryable/killable rather than be silently dropped.
   */
  async destroyAll(): Promise<void> {
    // Invalidate any in-flight restore before touching the map: its late results must not fill
    // `jobs`, persist records, or notify after teardown, and a later `ready()` must re-restore.
    this.lifecycleEpoch += 1;
    this.restorePromise = null;
    const ids = [...this.jobs.keys()];
    // A graceful quit must not erase a completion the model has not seen: keep terminal,
    // un-notified records (and their logs) for the next resume. Running jobs are killed and
    // deleted; already-notified terminal jobs have no future consumer.
    const preserve = new Set(
      ids.filter((id) => {
        const job = this.jobs.get(id);
        return job !== undefined && job.status !== "running" && !this.notifiedJobIds.has(id);
      })
    );
    // Best-effort teardown, each kill bounded INDIVIDUALLY: an unbounded `allSettled` let one
    // never-returning kill skip the bookkeeping below, keeping the whole registry reachable for the
    // life of the process (one leak per timed-out switch).
    const kills = await Promise.allSettled(ids.map((id) => this.stopJob(id)));
    // A failed kill means a REAL process may still be out there, so its record (with the pid) and
    // log must survive — deleting them made the orphan unrecoverable. The WRITER is released anyway
    // (dropped from `logs`), or its exit-flush closure and buffer leak per orphan.
    const killFailed = new Set<string>();
    kills.forEach((result, index) => {
      if (result.status === "rejected") killFailed.add(ids[index]!);
    });
    for (const id of ids) {
      this.jobs.delete(id);
      this.notifiedJobIds.delete(id);
    }
    const disposable = ids.filter((id) => !preserve.has(id) && !killFailed.has(id));
    await Promise.allSettled(disposable.map((id) => this.disposeLog(id)));
    await Promise.allSettled(
      [...killFailed].map(async (id) => {
        await this.logs.get(id)?.release();
        this.logs.delete(id);
      })
    );
    await Promise.allSettled(disposable.map((id) => this.removeRecord(id)));
    // A `create()` that raced this teardown put a job in the map after `ids` was snapshotted;
    // `syncReapRegistration` keeps the registry in the reap set for it instead of dropping the only
    // pointer to it.
    this.syncReapRegistration();
    if (ids.length > 0) this.notifyChange();
  }

  /**
   * Drop every job without `destroyAll()`'s resume-preserving rule. Utility/test only; production
   * teardown uses `destroyAll()`. It still syncs the reap set — a cleared registry left registered
   * pins this CoreEnv (and its owner-session closure) for the rest of the process.
   */
  clear(): void {
    // A late restore must not repopulate a cleared registry either.
    this.lifecycleEpoch += 1;
    this.restorePromise = null;
    const ids = [...this.jobs.keys()];
    for (const id of ids) {
      this.jobs.delete(id);
      this.notifiedJobIds.delete(id);
      void this.disposeLog(id);
      void this.removeRecord(id);
    }
    this.syncReapRegistration();
    if (ids.length > 0) this.notifyChange();
  }

  /**
   * Keep the process reap set in sync with the live map: a `create()` that raced a teardown must not
   * lose the only pointer to its job, and a cleared registry must not pin this CoreEnv.
   */
  private syncReapRegistration(): void {
    if (this.jobs.size > 0) liveRegistries.add(this);
    else liveRegistries.delete(this);
  }
}
