/**
 * Workspace log sink lifetime for one agent.
 *
 * The timeline is **one file per workspace** (`.agents/logs/agent.log`), size-rotated. It is bound
 * once when the agent is built and never re-pointed: a session switch, a resume or a `/new` is just
 * another recorded entry — the entry already carries `sessionId`, `run` and the agent scope, so the
 * file does not need to move.
 *
 * The close order is still the contract: land the buffered batch, release this agent's reference to
 * the shared sink, then unregister the process-level guard.
 */

import { registerActiveAgentLog, unregisterActiveAgentLog } from "../agent/agent-log";
import { withCallbackTimeout } from "../agent/extension/callback-timeout.js";
import { AGENT_LOG_DIR } from "../agent/persistence/types.js";

import type { AgentLog } from "../agent/agent-log";
import type { AgentLogDropInfo, AgentLogFileSinkOptions } from "../agent/agent-log/types.js";
import type { ResolvedCoreEnv } from "../env";

/** Upper bound on one final log flush (matches the teardown step budget). */
const LOG_FLUSH_TIMEOUT_MS = 60_000;

/** Flush one log with a bound, so a hung remote fs cannot hang `dispose()` / process exit. */
async function flushLogBounded(log: AgentLog): Promise<void> {
  try {
    await withCallbackTimeout(log.flush(), "log flush", LOG_FLUSH_TIMEOUT_MS);
  } catch {
    // Non-fatal: keep flushing the remaining logs.
  }
}

/** Bound the shared-sink final detach (a remote write) for the same reason. */
async function detachLogBounded(detach: Promise<void>): Promise<void> {
  try {
    await withCallbackTimeout(detach, "log detach", LOG_FLUSH_TIMEOUT_MS);
  } catch {
    // Non-fatal: release the guard even when the remote sink never settles.
  }
}

/** Logs whose never-bound buffer was reported+delivered; the report is one-shot across every path. */
const reportedUnboundDrops = new WeakSet<AgentLog>();
/** Logs that already printed the unbound-drop warning (so a retried callback does not duplicate it). */
const warnedUnboundDrops = new WeakSet<AgentLog>();

/**
 * Report a buffered batch from a log that never bound a sink.
 *
 * Shared by `AgentLogBinding.flushOnDestroy` (agent teardown) and `disposeRetainedAgentLogs`
 * (construction/teardown leftovers when a manager disposes, including a build that timed out).
 * Both used to keep their own notion of "should report", so the retained path dropped pending
 * bootstrap diagnostics without any stderr/channel signal. The WeakSet makes the report one-shot
 * even when both paths see the same log.
 *
 * A log that DID bind a sink is skipped: `AgentLog.close()` already reports its leftover buffer as
 * late entries, and calling it "unbound" would produce a second contradictory warning.
 */
function reportUnboundLogDrop(
  log: AgentLog,
  onEntriesDropped?: (info: AgentLogDropInfo) => void,
  options: { everBound?: boolean } = {}
): AgentLogDropInfo | null {
  if (options.everBound === true || log.hasEverAttached?.() === true) return null;
  if (log.hasSink()) return null;
  const count = log.getPendingEntryCount();
  const dropped = log.getPendingDroppedCount();
  if (count === 0 && dropped === 0) return null;
  if (reportedUnboundDrops.has(log)) return null;
  const info: AgentLogDropInfo = { stage: "unbound", count, ...(dropped > 0 ? { capDropped: dropped } : {}) };
  // ALWAYS stderr, plus the channel when one exists. This branch is "no sink was ever bound",
  // which is exactly the build that can fail before the agent's bus is wired — an event-only
  // report would be counted as a dropped telemetry frame and leave nothing behind, which is what
  // the console line was replacing. The warning is guarded separately from `reportedUnboundDrops`
  // so a callback that throws can be retried without printing a second warning.
  if (!warnedUnboundDrops.has(log)) {
    console.warn(
      `[agent] dropping ${count} buffered log entr${count === 1 ? "y" : "ies"}` +
        `${dropped > 0 ? ` and ${dropped} already-overflowed entr${dropped === 1 ? "y" : "ies"}` : ""}` +
        ": no sink was bound before teardown"
    );
    warnedUnboundDrops.add(log);
  }
  if (onEntriesDropped) {
    // Delivery is caller-handled: a throw propagates to the caller (both teardown paths contain it)
    // so the drop stays unmarked and its buffer retained for a retry, and the one-shot WeakSet is
    // not polluted by a failed callback.
    onEntriesDropped(info);
  }
  // Only after the report was delivered/accounted for: consume the retained buffer and mark the
  // one-shot WeakSet.
  log.clearPendingEntries?.();
  reportedUnboundDrops.add(log);
  return info;
}

/**
 * Attempt the unbound-drop report; a throwing delivery callback leaves the buffer for retry and
 * returns true (the caller must then skip `log.close()` on that pass).
 */
function reportUnboundDropForTeardown(
  log: AgentLog,
  onEntriesDropped: AgentLogBindingDeps["onEntriesDropped"],
  everBound: boolean | undefined
): boolean {
  try {
    reportUnboundLogDrop(log, onEntriesDropped, everBound === undefined ? {} : { everBound });
    return false;
  } catch {
    return true;
  }
}

export interface DisposeRetainedAgentLogsOptions {
  /** Channel-backed report for a retained log that never bound a sink. */
  onEntriesDropped?: (log: AgentLog, info: AgentLogDropInfo) => void;
}

/**
 * Final flush/close/detach for logs still retained by construction/teardown bindings when a
 * manager disposes (including a build that exceeded BUILD_WAIT_TIMEOUT_MS). Kept beside the
 * binding lifecycle so a hung build cannot leave its log registered in the process-exit guard.
 */
export async function disposeRetainedAgentLogs(
  logs: Iterable<AgentLog>,
  options: DisposeRetainedAgentLogsOptions = {}
): Promise<void> {
  const pending = new Set(logs);
  for (const log of pending) {
    try {
      log.flushSync();
    } catch {
      // Non-fatal: keep flushing the remaining logs.
    }
    await flushLogBounded(log);
  }
  for (const log of pending) {
    const reportFailed = reportUnboundDropForTeardown(
      log,
      options.onEntriesDropped ? (info) => options.onEntriesDropped?.(log, info) : undefined,
      undefined
    );
    if (!reportFailed) {
      try {
        log.close();
      } catch {
        // Non-fatal: keep releasing the remaining logs.
      }
    }
    try {
      log.detachSink();
    } catch {
      // Non-fatal: keep releasing the remaining logs.
    }
    unregisterActiveAgentLog(log);
  }
}

export interface AgentLogBindingDeps {
  getLog: () => AgentLog;
  getCoreEnv: () => ResolvedCoreEnv;
  /**
   * Bind through the built-in log extension (which shares one sink per workspace).
   *
   * The handle's detach may be async (it lands the shared sink's final batch on a remote CoreEnv).
   */
  attachViaManager?: (
    log: AgentLog,
    options: AgentLogFileSinkOptions
  ) => (() => void | Promise<void>) | null | undefined;
  /**
   * Report a buffered batch that never reached a sink (a build that failed before `bind`).
   *
   * Same delivery rationale as the sink's `onPersistError`: `console.warn` is invisible to a host
   * with no stderr reader (ACP, remote), and "the bootstrap diagnostics explaining this failure were
   * dropped" is the one fact such a host most needs. The session is still alive at this point (the
   * agent is being disposed, not the process), so the channel can deliver it.
   */
  onEntriesDropped?: (info: AgentLogDropInfo) => void;
}

export class AgentLogBinding {
  private detachHandle: (() => void | Promise<void>) | null = null;
  /** Whether a sink was ever attached (distinguishes "never bound" from "bound, then detached"). */
  private everBound = false;

  constructor(private readonly deps: AgentLogBindingDeps) {
    // Post-close drops are invisible to a headless host otherwise: route the first one through the
    // same host reporter as an unbound buffer drop (the log is closed, so this must not re-enter it).
    deps.getLog().setClosedDropReporter?.((info) => {
      try {
        deps.onEntriesDropped?.(info);
      } catch {
        // Best-effort host signal.
      }
    });
  }

  /**
   * Bind the workspace sink. Idempotent: the first bind wins, and later session changes do not
   * detach/re-point it.
   */
  bind(): void {
    if (this.detachHandle) return;
    // A re-bind after a previous detach starts a fresh handle/teardown pair.
    this.detachPromise = undefined;
    const log = this.deps.getLog();
    const sinkOptions = { dir: AGENT_LOG_DIR, env: this.deps.getCoreEnv() };
    this.detachHandle = this.deps.attachViaManager?.(log, sinkOptions) ?? log.attachFileSink(sinkOptions);
    // The attach may legitimately return a no-op handle when the env cannot append; `hasSink()` is
    // the truth, not "we called attach". Otherwise a later destroy reports nothing dropped while the
    // buffered bootstrap diagnostics silently die with the object.
    this.everBound = log.hasSink();
    registerActiveAgentLog(log);
  }

  /** Release this agent's reference. Idempotent; awaitable so the sink's final batch can land. */
  private detachPromise?: Promise<void>;

  detach(): Promise<void> {
    if (this.detachPromise) return this.detachPromise;
    const detach = this.detachHandle;
    this.detachHandle = null;
    const attempt = (async () => {
      try {
        await detach?.();
      } catch {
        // A failed detach must not block releasing the guard.
      }
    })();
    this.detachPromise = attempt;
    return attempt;
  }

  /** Set when a failed unbound-drop callback keeps the buffer for retry (see closeAfterTeardown). */
  private closeReportFailed = false;
  /** In-flight phase-1 flush, awaited by phase 2 so close/detach never race a timed-out flush. */
  private flushBeforePromise?: Promise<void>;

  /**
   * Teardown phase 1: land buffered entries and report a never-bound buffer, but KEEP the sink bound
   * and the seam open. Later teardown steps (lease release, ownership) emit their failure diagnostics
   * after the flush; closing here used to drop exactly those lines.
   */
  flushBeforeTeardown(): Promise<void> {
    const attempt = (async (): Promise<void> => {
      const log = this.deps.getLog();
      log.flushSync();
      await flushLogBounded(log);
      // Report AFTER the async flush await so entries emitted while it was in flight are included
      // in the pending count instead of being registered too early and missed. A build that failed
      // before the factory bound the sink drops its pending buffer with the object; that buffer is
      // exactly the bootstrap diagnostics the buffer exists for. `everBound` is part of the
      // condition: a log that DID have a sink is the shared case, reported by
      // `closeAfterTeardown()` instead. Delivery failure keeps the buffer for retry but still
      // releases the sink/detach in phase 2.
      this.closeReportFailed = reportUnboundDropForTeardown(log, this.deps.onEntriesDropped, this.everBound);
    })();
    this.flushBeforePromise = attempt;
    return attempt;
  }

  /** Teardown phase 2: close the seam, release the sink reference, unregister the guard. */
  closeAfterTeardown(): Promise<void> {
    const pendingFlush = this.flushBeforePromise;
    this.flushBeforePromise = undefined;
    return (async (): Promise<void> => {
      // A timed-out outer step does not cancel the flush; wait for it before closing the seam so
      // phase 2 never races phase 1's still-in-flight flush/closeReportFailed write.
      if (pendingFlush) await pendingFlush.catch(() => undefined);
      const log = this.deps.getLog();
      // A failed callback delivery keeps the buffer for a retry; do not close it away on this pass.
      if (!this.closeReportFailed) log.close();
      // AWAIT detach: on a remote CoreEnv the shared sink lands its final batch asynchronously, and
      // firing detach without awaiting lost that tail on process exit. Bounded so a hung remote fs
      // cannot hold dispose() open forever.
      await detachLogBounded(this.detach());
      unregisterActiveAgentLog(log);
    })();
  }

  /**
   * Destroy-time: land buffered entries, release the reference, then unregister the guard.
   *
   * Awaitable: a runtime without sync fs (remote CoreEnv) can only write its final batch
   * asynchronously, so the caller must await this before the process exits.
   */
  async flushOnDestroy(): Promise<void> {
    await this.flushBeforeTeardown();
    await this.closeAfterTeardown();
  }
}
