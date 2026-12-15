import { toError } from "../../utils/errors.js";
// ============================================================================
// Agent Log Lifecycle Guards
// ============================================================================
//
// AgentLog's file sink is asynchronous and batch-flushed (see `attachFileSink`).
// On a crash or a hard `process.exit` the last buffered batch — which is usually
// exactly the error/abort that explains why the process is dying — would be lost.
// These guards close that window:
//
//   1. A registry of the agent logs that currently own a disk sink, so a
//      process-wide handler knows where to write.
//   2. Process-level handlers that record a fatal error into every active log
//      and then flush synchronously before the process goes down.
//   3. A `process.on("exit")` flush so a normal quit also drains the buffer.
//
// The same two exit moments also run the *extensions'* synchronous flush registrations
// (`ctx.registerExitFlush`): an extension that buffers state for persistence has the same window,
// and unlike a log it has no core-side registry to fall back on.

import type { AgentLog } from "./agent-log.js";

/**
 * Agent logs with an attached file sink. Managed by the agent lifecycle
 * (`bindLogSink` registers, destroy unregisters), not by callers.
 */
const activeLogs = new Set<AgentLog>();

/** Track a log so crash/exit guards can flush it. Idempotent. */
export function registerActiveAgentLog(log: AgentLog): void {
  activeLogs.add(log);
}

/** Stop tracking a log (agent destroyed). Idempotent. */
export function unregisterActiveAgentLog(log: AgentLog): void {
  activeLogs.delete(log);
}

/**
 * Synchronously flush every tracked log's buffered entries. Never throws — a
 * failing flush must not break the shutdown path.
 */
export function flushActiveAgentLogsSync(): void {
  for (const log of activeLogs) {
    try {
      log.flushSync();
    } catch {
      // Non-fatal: log persistence must never break teardown.
    }
  }
}

interface ExtensionExitFlushEntry {
  flush: () => void;
  /** Monotonic registration version: a re-registration is a new flush, not the old one. */
  version: number;
}

/**
 * Synchronous exit flushes registered by extensions (`ctx.registerExitFlush`).
 *
 * Process-wide rather than per-agent because the path that needs them most — a hard exit with a
 * live session — never runs agent teardown, so there is no per-agent registry to consult.
 *
 * Two maps because order is the contract: a user flush commonly writes through `ctx.logger`, whose
 * entries only reach the file when the log sink is flushed. The sink's own flush is registered by
 * the built-in log extension at agent construction (i.e. FIRST), so a single insertion-ordered set
 * ran it before every user flush and silently dropped what they wrote. Finalizers always run last.
 */
const extensionExitFlushes = new Map<string, ExtensionExitFlushEntry>();
const extensionExitFinalizers = new Map<string, ExtensionExitFlushEntry>();
let anonymousExitFlushSeq = 0;
let nextExitFlushVersion = 0;
/**
 * Versions already run by a termination path (fatal / signal / exit).
 *
 * The publicly exported `flushExtensionExitFlushesSync()` stays non-deduplicated (an explicit host
 * call is not a termination), while process-level guards run this `deduplicated` variant: a
 * host-owned signal handler that flushes and then calls `process.exit()` must not run the same
 * extension flush a second time through the `exit` hook. New registrations carry a NEW version, so
 * a host that handles the signal without exiting still gets later flushes (and a real exit/crash)
 * executed.
 */
const executedExitFlushVersions = new Set<number>();

/**
 * Register an extension's synchronous exit flush. Returns the disposer (idempotent).
 *
 * `last: true` marks a finalizer (the log sink's own flush) that every ordinary flush must run
 * before. `ownerId` names the registration (agent + extension id): without it the registry was a
 * `Set` keyed by function identity, so two agents loading the same module-level function shared
 * one entry — disabling the extension on agent A removed the entry agent B still needed.
 */
export function registerExtensionExitFlush(
  flush: () => void,
  options?: { last?: boolean; ownerId?: string }
): () => void {
  const target = options?.last ? extensionExitFinalizers : extensionExitFlushes;
  const key = options?.ownerId ?? `anonymous-${++anonymousExitFlushSeq}`;
  const entry: ExtensionExitFlushEntry = { flush, version: ++nextExitFlushVersion };
  const previous = target.get(key);
  target.set(key, entry);
  if (previous) executedExitFlushVersions.delete(previous.version);
  return () => {
    // Identity-checked: a disposer retained across a re-register must not remove the newer flush.
    if (target.get(key) === entry) {
      target.delete(key);
      executedExitFlushVersions.delete(entry.version);
    }
  };
}

/**
 * Run every registered extension exit flush. Never throws: a failing flush is contained so it
 * cannot prevent the process from exiting.
 *
 * Ordinary flushes run first (they may append to an AgentLog), then the finalizers (the log sink),
 * so the state those flushes just wrote is what lands on disk.
 */
export function flushExtensionExitFlushesSync(): void {
  runExitFlushes(false);
}

/**
 * Guard-only variant: each registration version runs at most once across termination paths.
 * Returns the versions executed in this pass so a host-owned signal can release its dedupe marks
 * on the next tick when the host does not actually exit (a later real exit/crash then runs them).
 * A newly registered ordinary flush still runs the finalizers (the log sink) so entries it just
 * logged land, even though the finalizer's earlier version already ran on the host-owned signal.
 */
function runExitFlushes(dedupe: boolean): number[] {
  const executed: number[] = [];
  let ordinaryRan = false;
  for (const entry of [...extensionExitFlushes.values()]) {
    if (dedupe && executedExitFlushVersions.has(entry.version)) continue;
    ordinaryRan = true;
    try {
      entry.flush();
    } catch {
      // Non-fatal: a failing extension flush must not block the exit path.
    }
    if (dedupe) {
      executedExitFlushVersions.add(entry.version);
      executed.push(entry.version);
    }
  }
  for (const entry of [...extensionExitFinalizers.values()]) {
    if (dedupe && !ordinaryRan && executedExitFlushVersions.has(entry.version)) continue;
    try {
      entry.flush();
    } catch {
      // Non-fatal: a failing sink flush must not block the exit path.
    }
    if (dedupe) {
      executedExitFlushVersions.add(entry.version);
      executed.push(entry.version);
    }
  }
  return executed;
}

/** Minimal structural view of the host `process` — avoids depending on Node types. */
interface ProcessLike {
  on(event: string, listener: (...args: unknown[]) => void): void;
  exit(code?: number): void;
  /** Optional: used to step aside when a host installed its own signal handler. */
  listenerCount?(event: string): number;
}

let guardsInstalled = false;

/**
 * Install process-level handlers so a crash (or a normal exit) still lands the
 * final buffered log entries — and the fatal error itself — on disk.
 *
 * Registered handlers:
 * - `uncaughtException` / `unhandledRejection`: write the error into every
 *   active log, flush synchronously, reprint to stderr (listeners suppress
 *   Node's default print), then exit(1) to preserve the crash semantics that
 *   exist when no handler is registered.
 * - `exit`: flush synchronously (the only hook that can still write on a hard
 *   `process.exit`).
 * - `SIGINT` / `SIGTERM`: flush synchronously, then terminate with the conventional code
 *   (130 / 143) — but ONLY when no other listener is installed. Node does not run `exit`
 *   handlers when a signal kills the process, so a container `SIGTERM` used to drop the last
 *   buffered LOG batch and any extension exit flush. (The async chains — session persistence and
 *   the usage write — are awaited by `CodentAgent.dispose`, which a signal path does not run.) A
 *   host that handles the signal itself keeps the decision: the flush still happens, the exit is
 *   its call.
 *
 * Idempotent, and a no-op in runtimes without a `process` (browser hosts).
 * Hosts that run the agent in-process (CLI / server) should call it
 * once at startup.
 */
export function installAgentLogProcessGuards(): void {
  if (guardsInstalled) return;
  const proc = (globalThis as { process?: ProcessLike }).process;
  if (!proc || typeof proc.on !== "function") return;
  guardsInstalled = true;

  let handlingFatal = false;
  // A signal handler flushes and then `process.exit()` re-enters through `exit`; a fatal error does
  // the same. Extension exit flushes are arbitrary host code with no "at most once" contract, so a
  // non-idempotent one (save/rename state) would run twice. The version set in `runExitFlushes(true)`
  // is the dedupe for both the ownsTermination signal path and a host-owned signal followed by exit;
  // `terminationFlushed` still closes the fatal/signal-owner path against its own proc.exit().
  // A host's own explicit `flushExtensionExitFlushesSync()` call is not this flag's business.
  let terminationFlushed = false;
  const flushOnceForTermination = (): void => {
    if (terminationFlushed) return;
    terminationFlushed = true;
    runExitFlushes(true);
  };

  const handleFatal = (kind: string, reason: unknown): void => {
    if (handlingFatal) return;
    handlingFatal = true;
    const error = toError(reason);
    try {
      // Listeners replace Node's default fatal print, so reproduce it here.
      console.error(`[agent] fatal ${kind}:`);
      console.error(error);
      for (const log of activeLogs) {
        try {
          log.error("system", `Fatal ${kind}`, error, { fatal: true, kind });
        } catch {
          // Non-fatal: keep trying the remaining logs.
        }
      }
      // Ordinary extension flushes first (they may write through `ctx.logger`), then the log
      // sink's finalizer inside the same call, then a last drain for logs the log extension does
      // not own. The previous order drained the logs BEFORE user flushes ran, so anything an exit
      // flush logged was left in the buffer.
      flushOnceForTermination();
      flushActiveAgentLogsSync();
    } finally {
      proc.exit(1);
    }
  };

  const handleSignal = (signal: string, code: number): void => {
    // `listenerCount` includes this handler, so === 1 means nobody else owns the shutdown.
    // Decide ownership BEFORE consuming the one-time termination flush: a host that handles the
    // signal itself may choose not to exit, and a later real exit/crash must still run the
    // extension exit flushes. A host-owned signal still flushes for this signal, but through the
    // deduplicated termination runner (NOT the owner flag) so the termination guard stays armed for
    // later registrations and no already-run registration runs twice if the host exits.
    const total = proc.listenerCount?.(signal);
    const ownsTermination = total === 1;
    try {
      if (ownsTermination) {
        flushOnceForTermination();
      } else {
        const executed = runExitFlushes(true);
        // A host listener may call process.exit() synchronously right after this handler; the
        // `exit` hook must see the executed versions and skip them. If the host returns to the event
        // loop instead (chooses not to exit), release the marks on the next microtask so a later
        // real exit/crash still runs the extension exit flushes.
        if (executed.length > 0) {
          void Promise.resolve().then(() => {
            for (const version of executed) executedExitFlushVersions.delete(version);
          });
        }
      }
      flushActiveAgentLogsSync();
    } catch {
      // Non-fatal: a failing flush must not change how the signal is handled.
    }
    // Unknown count: assume a host owns the signal and only flush. Reproducing the default exit here
    // would be guessing on a runtime we cannot inspect.
    if (!ownsTermination) return;
    // No other listener: reproduce the default termination (128 + signal number).
    proc.exit(code);
  };
  proc.on("SIGINT", () => handleSignal("SIGINT", 130));
  proc.on("SIGTERM", () => handleSignal("SIGTERM", 143));
  proc.on("uncaughtException", (err) => handleFatal("uncaughtException", err));
  proc.on("unhandledRejection", (reason) => handleFatal("unhandledRejection", reason));
  proc.on("exit", () => {
    // After a signal/fatal path this is already done; the flag keeps a non-idempotent extension
    // exit flush from running twice.
    flushOnceForTermination();
    flushActiveAgentLogsSync();
  });
}
