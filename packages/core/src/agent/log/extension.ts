/**
 * Built-in log extension — owns log **policy**.
 *
 * The emission seam (`AgentLog`) does level filtering, run stamping, envelope construction and
 * hands the assembled entry to a sink. Everything about *what a log looks like* and *where it
 * goes* is assembled here:
 *
 * - **Sink** — the JSONL file with size rotation (`jsonl-file-sink.ts`).
 * - **Policy** — the event→entry rule table, formatting and payload summarizing, and the
 *   subscription that applies them (`event-log-bridge.ts`).
 *
 * So this module is mostly composition: it is the one place that says "these two halves are one
 * feature", which is what makes logging removable/observable as a unit rather than a behaviour
 * spread across the seam's call sites.
 *
 * Two entry paths, and they are deliberately different mechanisms:
 *
 * 1. **The bus** — every observable event, turned into entries by the rule table
 *    (`event-log-rules.ts`). This is the ONE recording path: a call site decides *what happened* by
 *    emitting an event, and the table decides whether, at what level, and in which category it
 *    reaches the file. `validate:no-direct-agent-log` keeps it that way.
 * 2. **The seam** — `AgentLog.debug/info/warn/error/eventEntry`, reached by the bridge itself and by
 *    the pre-registration window (bootstrap facts resolve a log through the manager before the
 *    agent is registered). It exists so a fact can be recorded when
 *    no bus consumer can see it yet — not as a general write path.
 *
 * The seam is a **privileged dependency injection**, not a bus event: a log-entry event would have
 * to be deliverable to this extension, but internal events are withheld from both wildcard delivery
 * and the observation surface, and an event this extension emits to feed itself is exactly the
 * recursion the internal classification exists to prevent. Injection has that property by
 * construction — the sink never emits.
 *
 * Subagents matter for the shape of this module: they have no extension runner (only roots get one,
 * `agent-factory.ts`), yet they must log. Root and child `AgentLog`s therefore attach to the SAME
 * workspace file, with `scope`/`sessionId` keeping the rows attributable; the extension ref-counts
 * the per-file sink and reuses it across every agent.
 */

import { envIdentity, workspaceIdentityKey } from "../../utils/env-identity.js";
import { createAgentEventBus } from "../agent-event-bus";
import { registerExtensionExitFlush } from "../agent-log/lifecycle-guards.js";
import { configuredLogLevel } from "../agent-log/log-level-env.js";
import { withCallbackTimeout } from "../extension/callback-timeout.js";

import { bridgeTelemetryToAgentLog } from "./event-log-bridge.js";
import { createJsonlFileSink, DEFAULT_LOG_FILENAME, type LogFileSink } from "./jsonl-file-sink.js";

// Registered with the process-exit guards so a hard exit lands pending batches; see the module note.

import type { AgentEventBus } from "../agent-event-bus";
import type { EventLogPolicy, EventLogResolver } from "./event-log-bridge.js";
import type { AgentLog } from "../agent-log/agent-log.js";
import type { AgentLogFileSinkOptions, LogPersistErrorInfo } from "../agent-log/types.js";

export type { EventLogPolicy, EventLogResolver, EventLogRule } from "./event-log-bridge.js";

interface SharedSinkEntry {
  sink: LogFileSink;
  refs: number;
  /**
   * Per-log persist-error reporters. A shared sink must report through the manager that owns a
   * LIVE log, not whichever manager happened to create the sink (that manager's registry may not
   * contain the failing log, and its diagnostic would be dropped). The group token identifies one
   * extension/manager: its logs share one sink failure, so they get one report per failure instead
   * of N identical `session:save-error` events.
   */
  reporters: Map<AgentLog, { group: symbol; report: (info: LogPersistErrorInfo) => void }>;
  /** Every live log bound to this shared sink (for process-level level propagation). */
  logs: Set<AgentLog>;
}

/** Workspace keys this process already found unwritable (process-wide, like the sink registry). */
const workspaceUnavailableSinks = new Set<string>();

/**
 * Process-wide sink registry: one physical sink per workspace FILE, not per manager.
 *
 * Two runtimes over the same workspace are supported (`sharedSessionOwnership`), and both write
 * `.agents/logs/agent.log`. Per-manager maps would give each its own buffer/timer/rotation over one
 * file; the registry keys the sink by workspace identity so rotation has a single writer.
 */
const workspaceSinks = new Map<string, SharedSinkEntry>();

function sinkKey(options: AgentLogFileSinkOptions): string {
  const file = `${options.dir}\0${options.filename ?? DEFAULT_LOG_FILENAME}`;
  const env = options.env;
  if (!env) return `ambient:${file}`;
  // Same workspace identity rule as session ownership/config writes: two clients of one remote
  // server share ONE physical sink (and thus one rotation/buffer); different servers with the same
  // rootPath stay separate.
  return `${workspaceIdentityKey(env)}\0${file}`;
}

/** Cache key for "this env already proved unwritable" — per env, not per shared sink file. */
function unavailableSinkKey(options: AgentLogFileSinkOptions): string {
  return options.env ? `${sinkKey(options)}\0${envIdentity(options.env)}` : sinkKey(options);
}

export interface LogExtensionOptions {
  /** Bus whose events become entries. Defaults to a fresh root bus (standalone use). */
  bus?: AgentEventBus;
  /** Resolve the log an event belongs to (per-agent routing). */
  resolveLog: EventLogResolver;
  /** Rule overrides; `{ enabled: false }` suppresses event-driven logging entirely. */
  policy?: EventLogPolicy;
  /**
   * Report a sink persistence failure for `log`.
   *
   * Wired by the manager to that agent's `session:save-error` (the channel-backed shape): the seam
   * has no route to the session (and must not gain one), so without this a failing disk looks like
   * a healthy agent with an empty `agent.log`. The sink throttles the reports.
   */
  onPersistError?: (log: AgentLog, info: LogPersistErrorInfo) => void;
}

export interface LogExtension {
  /** The bus this instance consumes. */
  readonly bus: AgentEventBus;
  /**
   * Attach this extension's sink to a log (root or subagent). Returns the detach function, which
   * releases the registry entry, the sink, and the log's seam binding — all three, because a
   * half-release (registry dropped, seam still bound) silently swallows entries.
   *
   * Awaitable: when this was the last reference to the shared sink, its final batch is written
   * before the returned promise resolves (a remote CoreEnv can only flush asynchronously).
   */
  attachSink(log: AgentLog, options: AgentLogFileSinkOptions): () => Promise<void>;
  /**
   * How many logs currently hold a sink from this extension.
   *
   * Exposed for the lifecycle assertions: a released agent must shrink this by exactly one, which
   * is the only externally visible evidence that a sink was released rather than merely detached
   * from the seam.
   */
  getAttachedSinkCount(): number;
  /** Start consuming bus events. Idempotent; a no-op when the policy disables logging. */
  start(): void;
  /** Stop consuming, release the exit-path registration, and detach every sink attached. */
  dispose(): void | Promise<void>;
}

/**
 * `AGENT_LOG_LEVEL=debug|info|warn|error` — the one volume knob for the persisted timeline.
 *
 * Parsed by `agent-log/log-level-env.ts` (shared with `AgentLog.attachFileSink`, the embedded-host
 * fallback, so the knob cannot apply on one binding path and not the other).
 */

/**
 * Create the built-in log extension.
 *
 * Follows the built-in-extension convention (one canonical `createXxxExtension` factory) while
 * remaining a **stream consumer + sink provider** rather than an `ExtensionAPI`: it needs no tools,
 * commands or interceptors, and the seam cannot be a bus subscription (see the module note on the
 * privileged injection).
 */
export function createLogExtension(options: LogExtensionOptions): LogExtension {
  const bus = options.bus ?? createAgentEventBus("root");
  // The detach closure is the key, not a sink object: `attachSink` already returns exactly the
  // handle that releases a binding (registry entry + sink + seam), so storing a second, weaker
  // handle here is what would let the two diverge — `dispose()` detached the sink and forgot the
  // seam, and the log then wrote into a dead buffer while its entries were retained by nobody.
  const sinks = new Map<AgentLog, () => Promise<void>>();
  /** In-flight final teardown; concurrent `dispose()` callers await the same completion. */
  let disposePromise: Promise<void> | undefined;
  /**
   * Shared-sink final detaches currently awaiting their async batch. A detach leaves `sinks` before
   * that await, so `dispose()` must await this set too or it can resolve while the last write is
   * still in flight on a remote CoreEnv.
   */
  const inFlightDetaches = new Set<Promise<void>>();
  const LOG_DETACH_TIMEOUT_MS = 60_000;
  /** Workspace key each live binding points at, so same-entry re-attach can keep its ref count. */
  const bindingKeys = new Map<AgentLog, string>();
  /**
   * One physical sink per log file.
   *
   * The timeline is workspace-scoped now, so root and subagent logs, and every session the agent
   * switches through, all append to the same file. Creating a sink per `AgentLog` would give each
   * its own buffer/timer and interleave batches; the registry keeps one buffer and ref-counts the
   * bindings so the file closes only after the last agent log detaches.
   */
  let unsubscribe: (() => void) | null = null;
  // Process-exit path: the sink owns a flush timer, so a hard exit must land the pending batch
  // itself. Registered on the same guards that flush the active logs, and released with the
  // instance so a disposed extension never runs on `exit`.
  let unregisterExitFlush: (() => void) | null = null;
  let started = false;

  /** Identity for this extension instance's persist-error group (one manager owns one group). */
  const reporterGroup = Symbol("log-extension-reporter-group");

  const flushSinksSync = (): void => {
    // Per-log containment: this runs in the process-exit finalizer, and one throwing sink used to
    // abort the loop so every later log lost its final batch (often the fault lines).
    for (const log of sinks.keys()) {
      try {
        log.flushSync();
      } catch {
        // Best-effort by contract; the sink reports its own write failures.
      }
    }
  };

  return {
    bus,

    attachSink(log, sinkOptions) {
      // Apply the process-level level here: the sink is the first point at which a log is bound to
      // persisted output, and the seam is shared by every agent in the process.
      const level = configuredLogLevel();
      const key = sinkKey(sinkOptions);
      if (level) {
        log.applyEnvMinLevel(level);
        // A host may load `.env` AFTER the root agent was constructed. The first bind froze the
        // previous level into every attached log; apply the current one to ALL logs bound to THIS
        // workspace's shared sink (another runtime/manager may own some of them), never to another
        // workspace's logs. `apply` (not `set`) keeps an explicit host level winning.
        const sharedEntry = workspaceSinks.get(key);
        if (sharedEntry) {
          for (const existing of sharedEntry.logs) existing.applyEnvMinLevel(level);
        }
      }

      const unavailableKey = unavailableSinkKey(sinkOptions);
      // Check the unavailable cache BEFORE resolving/creating anything or releasing an existing
      // binding: a log bound to a writable workspace must keep that binding if a later attach
      // names a workspace this process already found unwritable. The warning stays one-shot, but
      // each manager/extension's reporter still gets its own open failure (a silent no-op here
      // made a second manager look healthy with no log file).
      if (workspaceUnavailableSinks.has(unavailableKey)) {
        try {
          options.onPersistError?.(log, {
            stage: "open",
            error: "this CoreEnv cannot append to the agent log",
            dropped: 0,
            consecutiveFailures: 1,
          });
        } catch {
          // A throwing reporter must not make attach fail.
        }
        return async () => {};
      }

      let entry = workspaceSinks.get(key);
      let createdEntry = false;
      if (!entry) {
        // The owner set is filled below; the callback resolves it lazily so a failure is reported
        // through a LIVE log rather than whichever log happened to create the sink. Always inject
        // the router, even when the FIRST caller passed no reporter: a later attach from a manager
        // with `onPersistError` must still receive failures from the shared sink.
        const candidate: SharedSinkEntry = {
          sink: undefined as unknown as LogFileSink,
          refs: 0,
          reporters: new Map(),
          logs: new Set(),
        };
        const created = createJsonlFileSink({
          ...sinkOptions,
          onPersistError: (info: LogPersistErrorInfo) => {
            // Resolve at failure time: the first attached log may already be detached. Route once
            // per owning extension/manager group — a manager with a root + subagent log shares one
            // sink failure, and notifying every reporter produced N duplicate `session:save-error`
            // events (and N log rows) for one failed batch.
            if (candidate.reporters.size === 0) {
              // No live reporter but the sink is still referenced (another manager's logs share
              // it and its extension had no reporter): the failure must not go dark entirely.
              console.error(`[agent-log] persist failure (${info.stage}): ${info.error}`);
              return;
            }
            const notifiedGroups = new Set<symbol>();
            for (const { group, report } of candidate.reporters.values()) {
              if (notifiedGroups.has(group)) continue;
              notifiedGroups.add(group);
              try {
                report(info);
              } catch {
                // A reporter that throws must not stop the remaining reporters.
              }
            }
          },
        });
        // No sink means the env cannot append (CoreEnv optional capability). Do NOT attach a no-op:
        // it drained the pending buffer into nothing, reported `hasSink()` as true, and left the
        // operator with a healthy-looking session and no log file. Report once and leave the seam
        // unbound (and any previous binding intact) so the entries stay buffered and the destroy-time
        // warning can fire.
        if (!created) {
          workspaceUnavailableSinks.add(unavailableKey);
          // The host reporter resolves the owning agent from the registry, but the FIRST bind
          // happens during construction (the agent is not registered yet), so the diagnostic can
          // be dropped. A console line is the seam's documented last resort for exactly this case.
          console.warn(
            `[agent-log] ${sinkOptions.dir} is not writable by this CoreEnv (no appendFile); log entries stay unbound`
          );
          try {
            options.onPersistError?.(log, {
              stage: "open",
              error: "this CoreEnv cannot append to the agent log",
              dropped: 0,
              consecutiveFailures: 1,
            });
          } catch {
            // Same containment as the unavailable-cache branch: a throwing reporter must not make
            // attach fail (the log contract is "logging never fails the agent").
          }
          return async () => {};
        }
        candidate.sink = created;
        entry = candidate;
        createdEntry = true;
      }

      // The new sink/entry is guaranteed to exist now, so it is safe to release any previous
      // binding for this log. A same-key re-attach pre-adds our reference so the old detach cannot
      // delete the shared entry (and detach the sink) out from under the new binding.
      const previousDetach = sinks.get(log);
      const previousKey = bindingKeys.get(log);
      let includesNewRef = false;
      if (previousDetach) {
        if (previousKey === key) {
          entry.refs += 1;
          includesNewRef = true;
        }
        previousDetach();
      }
      if (createdEntry) workspaceSinks.set(key, entry);
      if (!includesNewRef) entry.refs += 1;
      entry.logs.add(log);
      if (options.onPersistError) {
        const reporter = (info: LogPersistErrorInfo): void => options.onPersistError?.(log, info);
        entry.reporters.set(log, { group: reporterGroup, report: reporter });
      }
      const shared = entry;

      const detach = async (): Promise<void> => {
        if (sinks.get(log) !== detach) return; // superseded — nothing of ours to release
        sinks.delete(log);
        bindingKeys.delete(log);
        shared.reporters.delete(log);
        shared.logs.delete(log);
        log.detachSink(shared.sink.handleEntry);
        shared.refs -= 1;
        if (shared.refs <= 0) {
          workspaceSinks.delete(key);
          // Await the final batch: on a remote CoreEnv the flush can only finish asynchronously.
          // Bounded so a hung remote fs cannot hang teardown; tracked so `dispose()` waits for it.
          const finalize = withCallbackTimeout(shared.sink.detach(), "log sink detach", LOG_DETACH_TIMEOUT_MS).catch(
            () => undefined
          );
          inFlightDetaches.add(finalize);
          try {
            await finalize;
          } finally {
            inFlightDetaches.delete(finalize);
          }
        }
      };
      sinks.set(log, detach);
      bindingKeys.set(log, key);
      log.attachSink(shared.sink);
      return detach;
    },

    start() {
      if (started) return;
      started = true;
      unsubscribe = bridgeTelemetryToAgentLog(bus, options.resolveLog, options.policy);
      unregisterExitFlush = registerExtensionExitFlush(flushSinksSync, { last: true });
    },

    getAttachedSinkCount: () => sinks.size,

    dispose() {
      if (disposePromise) return disposePromise;
      unsubscribe?.();
      unsubscribe = null;
      unregisterExitFlush?.();
      unregisterExitFlush = null;
      started = false;
      // Release through the same handle `attachSink` returned: it detaches the sink *and* the
      // seam, so a disposed extension cannot leave a log bound to a dead sink (which would swallow
      // entries without retaining or writing them). Awaited so the shared sink's final batch lands.
      const pending = [...new Set(sinks.values())].map((detach) => detach());
      sinks.clear();
      // Include detaches that another path (agent teardown) already started: they have left `sinks`
      // but their shared final batch may still be writing.
      const waiting = [...pending, ...inFlightDetaches];
      disposePromise = Promise.allSettled(waiting).then(() => undefined);
      return disposePromise;
    },
  };
}
