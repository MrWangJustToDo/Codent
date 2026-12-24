import { assertAsyncIterable } from "../agent/stream/assert-async-iterable.js";
import { readRetryAfterMs, runErrorFromChunk } from "../agent/stream/stream-errors.js";
import { discardRegisteredPrefork } from "../agent/subagent/subagent-runs.js";
import { errorMessage, toError } from "../utils/errors.js";

import {
  armCapabilityStrip,
  tryCapabilitySanitizeRetry,
  tryNativeComputerUseFallbackRetry,
} from "./stream-recovery/capability-sanitize.js";
import {
  createTruncationState,
  handleMaxTokensTruncation,
  readTruncationProgress,
} from "./stream-recovery/max-tokens-continue.js";
import { tryReactiveCompactRetry } from "./stream-recovery/reactive-compact-retry.js";
import { extractRetryAfterSeconds, isTransientRetryableError } from "./stream-recovery/transient-retry.js";

import type { AgentManager } from "./agent-manager.js";
import type { ManagedAgent } from "./managed-agent.js";
import type { AgentRunner } from "../agent/runner/agent-runner.js";
import type { AgentRetryStrategy, AgentRetryState } from "../runtime-types/agent-retry.js";
import type { ModelMessage, StreamChunk, UIMessage } from "@tanstack/ai";

export {
  armCapabilityStrip,
  tryCapabilitySanitizeRetry,
  tryNativeComputerUseFallbackRetry,
} from "./stream-recovery/capability-sanitize.js";
export { tryReactiveCompactRetry } from "./stream-recovery/reactive-compact-retry.js";
export {
  extractRetryAfterSeconds,
  extractRetryAfterMs,
  isTransientRetryableError,
} from "./stream-recovery/transient-retry.js";
export {
  CONTINUATION_PROMPT,
  ESCALATED_MAX_TOKENS,
  MAX_TRUNCATION_CONTINUATIONS,
  handleMaxTokensTruncation,
  readTruncationProgress,
} from "./stream-recovery/max-tokens-continue.js";

// ============================================================================
// Constants
// ============================================================================

/** Max bytes for backoff delay calculation. */
const MAX_RETRY_BACKOFF_MS = 32000;
/** Base delay for exponential backoff (kept high enough that attempt gaps are perceptible). */
const BASE_RETRY_DELAY_MS = 2000;
/**
 * Max number of recovery attempts per run: reactive compact, multimodal strip, transient backoff AND
 * max-tokens continuations share it.
 *
 * A continuation is a real model call, so it consumes one (`countsAsRecoveryAttempt: true` from
 * `handleMaxTokensTruncation`, which is the implementation's answer and the one to trust): otherwise
 * a run that truncated a few times would still hold three transient backoffs while an upstream 429 is
 * most likely. Consequence, stated so it is not rediscovered: three continuations in one turn spend
 * the error budget too.
 */
const MAX_RECOVERY_ATTEMPTS = 3;

// ============================================================================
// Helpers
// ============================================================================

/**
 * Exponential backoff with jitter.
 *
 * delay = min(BASE_RETRY_DELAY_MS × 2^attempt, MAX_RETRY_BACKOFF_MS) + random(0~25%)
 * If a `retryAfter` value is provided (from Retry-After header), use it directly.
 */
export function retryDelayMs(attempt: number, retryAfter?: number): number {
  if (retryAfter != null && retryAfter > 0) return retryAfter * 1000;
  const base = Math.min(BASE_RETRY_DELAY_MS * Math.pow(2, attempt), MAX_RETRY_BACKOFF_MS);
  return base + Math.random() * base * 0.25;
}

// ============================================================================
// Recovery helpers
// ============================================================================

interface RecoveryResult {
  multimodalStripAttempted: boolean;
  /** Which recovery strategy matched — drives UI retry visibility. */
  strategy: AgentRetryStrategy;
  /** Prefer provider Retry-After when present (seconds). */
  retryAfterSeconds?: number;
  /** Deterministic wire fallback (no provider backoff needed): retry the next attempt immediately. */
  immediate?: boolean;
}

interface AttemptRecoveryOptions {
  managed: ManagedAgent;
  manager: AgentManager;
  getMessages: () => Array<UIMessage | ModelMessage>;
  signal?: AbortSignal;
  /** Session/run staleness check (generation/epoch) beyond the abort signal. */
  isStale?: () => boolean;
}

async function attemptErrorRecovery(
  options: AttemptRecoveryOptions,
  error: unknown,
  multimodalStripAttempted: boolean,
  recoveryAttempts: number
): Promise<RecoveryResult | null> {
  // Never start a new recovery strategy for an already-cancelled run. (A transcript-generation
  // change alone is checked after an awaited strategy, so a failed attempt that merely crossed a
  // commit still gets its retry while side effects on the new transcript are suppressed below.)
  if (options.signal?.aborted || options.managed.isDestroyed?.() === true) return null;

  // A native computer tool rejected as an unsupported hosted tool type is a deterministic wire
  // fact, not a transient failure: retry immediately with the portable function schema. It is a
  // one-shot wire fix (not a recovery attempt), so it must still work after the shared budget was
  // consumed by transient/continuation attempts.
  if (tryNativeComputerUseFallbackRetry(options.managed, error)) {
    return { multimodalStripAttempted, strategy: "tool_fallback", immediate: true };
  }

  if (recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
    // A note, not a second `agent:stream-error`: the stream's own failure emits that row (and does
    // so once). Same text under the same event type produced two identical errors for one fault.
    options.managed.emitDiagnostic("stream", `Max recovery attempts (${MAX_RECOVERY_ATTEMPTS}) exceeded`, {
      level: "error",
      error: errorMessage(error),
    });
    return null;
  }

  const compactHandled = await tryReactiveCompactRetry(options.managed, options.manager, error);
  // A real abort in that window always stops the ladder. A transcript-generation change alone only
  // blocks the reactive strategy (whose summary would land on the new transcript); other retries
  // still run with their side effects guarded by the caller's transcript check.
  if (options.signal?.aborted || options.managed.isDestroyed?.() === true) return null;
  if (compactHandled) {
    if (options.isStale?.()) return null;
    // The reactive compact wrote a SUMMARY onto the channel; re-arm the capability
    // strip so the retry still drops parts this model cannot take.
    armCapabilityStrip(options.managed);
    return { multimodalStripAttempted, strategy: "reactive_compact" };
  }

  if (tryCapabilitySanitizeRetry(options.managed, error, multimodalStripAttempted)) {
    return { multimodalStripAttempted: true, strategy: "capability" };
  }

  // Same messages + backoff (429 / gateway / network). Applies to root and subagents.
  if (isTransientRetryableError(error)) {
    // Read from the error, which `runErrorFromChunk` already populated from the chunk (SDK
    // `retryAfterMs` / `metadata.tanstack.retryAfterMs`). A thrown error that never became a
    // RUN_ERROR falls back to header/message scraping.
    const errorRetryAfterMs = readRetryAfterMs(error);
    const retryAfterSeconds = errorRetryAfterMs != null ? errorRetryAfterMs / 1000 : extractRetryAfterSeconds(error);
    // One writer for a retry: `recordRetry` below emits `agent:retry`, which the log bridge writes
    // (with the same attempt/delay/error data). A second debug row here made one retry read as three
    // lines in the timeline — and its `attempt` was pre-increment, contradicting the "1/3" beside it.
    options.managed.setError("");
    return {
      multimodalStripAttempted,
      strategy: "transient",
      ...(retryAfterSeconds != null ? { retryAfterSeconds } : {}),
    };
  }

  return null;
}

/**
 * Surface a pending retry to hosts: L1 `retry` state (state channel / snapshot)
 * plus an `agent:retry` telemetry event (lifecycle channel + log bridge).
 */
function recordRetry(managed: ManagedAgent, retry: AgentRetryState): void {
  managed.setRetry?.(retry);
  managed.emitEvent?.("agent:retry", {
    attempt: retry.attempt,
    maxAttempts: retry.maxAttempts,
    strategy: retry.strategy,
    ...(retry.error ? { error: retry.error } : {}),
    ...(retry.delayMs != null ? { delayMs: retry.delayMs } : {}),
    ...(retry.retryAfterSeconds != null ? { retryAfterSeconds: retry.retryAfterSeconds } : {}),
  });
}

// ============================================================================
// Stream wrapper
// ============================================================================

export interface RecoveryOptions {
  managed: ManagedAgent;
  manager: AgentManager;
  getMessages: () => Array<UIMessage | ModelMessage>;
  run: (messages: Array<UIMessage | ModelMessage>) => AsyncIterable<StreamChunk> | Promise<AsyncIterable<StreamChunk>>;
  /** Optional — needed for max_tokens escalation on truncation */
  runner?: AgentRunner;
  /** Run abort signal — cancels the retry/backoff loop so Esc is not delayed. */
  signal?: AbortSignal;
}

/**
 * Sleep that resolves early when the run is aborted, so a cancel during a retry
 * backoff (up to {@link MAX_RETRY_BACKOFF_MS}) does not block the run teardown.
 */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal!.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function* runStreamWithRecovery(options: RecoveryOptions): AsyncIterable<StreamChunk> {
  // The transcript this run owns. A recovery step awaits (the reactive-compact summarizer can take
  // seconds), and a session switch can commit inside that window: the channel then belongs to a NEW
  // transcript, whose own last row must not be mistaken for this attempt's aborted prefix.
  const ownsTranscript = options.managed.getUI?.()?.getSessionGeneration?.();
  // Clear the attempt-scoped override before the first wire build. The multimodal drop set is a
  // TURN fact and is cleared by the pump instead: this function runs once per tool phase, and
  // clearing the widened set here made every phase re-send rejected media.
  options.managed.run.resetWireOverride();
  // Arm the pre-send capability strip for this run. The drop set is applied by the
  // `wire-recovery` middleware on every wire build — see `armCapabilityStrip`.
  // The messages are passed so the strip is only *reported* when this run actually carries a
  // droppable part; with none it is a no-op and the per-run line would be pure noise.
  armCapabilityStrip(options.managed, options.getMessages());

  const isStaleRun = (): boolean => {
    if (options.signal?.aborted || options.managed.isDestroyed?.() === true) return true;
    if (ownsTranscript === undefined) return false;
    return options.managed.getUI?.()?.getSessionGeneration?.() !== ownsTranscript;
  };

  let multimodalStripAttempted = false;
  let recoveryAttempts = 0;
  let clearRetryOnNextChunk = false;
  const truncation = createTruncationState();

  /**
   * Two points check the run signal (between attempts, and during a backoff). Both must clear the
   * surfaced retry state, because neither path reaches a terminal status change that would.
   */
  const cancelled = (): boolean => {
    if (!options.signal?.aborted && options.managed.isDestroyed?.() !== true) return false;
    options.managed.setRetry?.(null);
    return true;
  };

  while (true) {
    // Cancelled between attempts — stop before starting another stream. Clear the
    // retry visibility first: this path returns without a terminal status change,
    // so nothing else unwinds the state recorded for the attempt that just ended.
    if (cancelled()) return;
    let shouldRetry = false;
    let truncationDetected = false;
    let truncationRecovery: ReturnType<typeof handleMaxTokensTruncation> | undefined;
    /** Whether this retry consumes `MAX_RECOVERY_ATTEMPTS` (truncation owns its own budget). */
    let countsAsRecoveryAttempt = true;
    let retryAfterSeconds: number | undefined;
    let lastErrorMessage = "";
    let retryStrategy: AgentRetryStrategy | undefined;
    let retryImmediate = false;
    /**
     * A `RUN_ERROR` chunk the ladder evaluated and declined. It is carried out of the loop and
     * thrown AFTER the `try` instead of inside it: throwing from the loop lands in this attempt's
     * own `catch`, which would run the same ladder a second time (and consume reactive-compaction
     * budget for an error that never retried). The old flag existed only to detect that shape.
     */
    let terminalError: Error | null = null;

    /** The one place a recovery decision becomes this attempt's retry state. */
    const applyRecovery = (result: RecoveryResult): void => {
      shouldRetry = true;
      multimodalStripAttempted = result.multimodalStripAttempted;
      retryAfterSeconds = result.retryAfterSeconds;
      retryStrategy = result.strategy;
      retryImmediate = result.immediate === true;
      // The native→function tool downgrade is a deterministic wire fix, not provider recovery.
      countsAsRecoveryAttempt = result.strategy !== "tool_fallback";
    };

    // Each attempt owns its terminal hooks until this loop decides to replace it.
    options.managed.run.clearAttemptRecovering();
    // Read the live channel per attempt: reactive compaction / synthetic injections can change the
    // wire while a retry is awaited, and a restart must resume from the latest projection.
    try {
      const stream = await options.run(options.getMessages());
      if (cancelled()) return;
      assertAsyncIterable<StreamChunk>(stream, "AgentRunner.run");
      for await (const chunk of stream) {
        // The continuation prompt belongs to the ATTEMPT that consumed it. Every model call rebuilds
        // the wire from the channel, so leaving it armed re-injected "Output token limit hit…" on
        // the next tool iteration of the same `chat()` — after the model had already resumed.
        //
        // Disarm on RUN_FINISHED, not on the first delta: a stream that dies mid-answer (a 5xx /
        // socket reset after some text) is retried restart-style, and clearing at the first chunk
        // dropped the instruction from that retry — the model got a truncated context and no
        // "resume directly" directive. RUN_ERROR breaks before this loop yields it, so a failed
        // attempt keeps the prompt armed for its retry.
        if (chunk.type === "RUN_FINISHED" && options.managed.run.isWireContinuationArmed()) {
          options.managed.run.setWireContinuationArmed(false);
        }
        if (clearRetryOnNextChunk && chunk.type !== "RUN_ERROR") {
          // Stream recovered after a retry — hide retry visibility again.
          clearRetryOnNextChunk = false;
          options.managed.setRetry?.(null);
        }

        if (chunk.type === "RUN_ERROR") {
          const runError = runErrorFromChunk(chunk);
          lastErrorMessage = runError.message;
          let result: RecoveryResult | null;
          try {
            result = await attemptErrorRecovery(
              { ...options, isStale: isStaleRun },
              runError,
              multimodalStripAttempted,
              recoveryAttempts
            );
          } catch (recoveryError) {
            // The ladder itself failed (a summarizer / status-writer fault). Terminal HERE: the outer
            // `catch` would run the ladder a second time, overwrite `lastErrorMessage` and leave the
            // attempt's terminal hooks believing they own the verdict.
            options.managed.run.markAttemptRecovering();
            terminalError = toError(recoveryError);
            break;
          }
          // Breaking here makes TanStack run a terminal hook for the attempt (1.4.1+: `onError` for
          // a stop at RUN_ERROR). This attempt is being replaced (a retry) or reported by us below
          // (a terminal error), so the hook must not become the run's verdict.
          options.managed.run.markAttemptRecovering();
          if (cancelled()) return;
          if (result) {
            applyRecovery(result);
            break;
          }
          terminalError = runError;
          break;
        }

        // Detect output token limit before yielding RUN_FINISHED
        if (chunk.type === "RUN_FINISHED") {
          const finishReason = (chunk as { finishReason?: string }).finishReason;
          if (finishReason === "length") {
            // Decide BEFORE breaking: when the truncation budget is exhausted this terminal chunk
            // IS the run's verdict, so the attempt must settle normally (terminal hooks + usage).
            // Marking it as a replaced attempt and then synthesizing a second RUN_FINISHED left
            // `attemptRecovering` set, swallowing the last response's `onFinish` / `llm:response`.
            const outcome = handleMaxTokensTruncation({
              managed: options.managed,
              runner: options.runner,
              truncation,
            });
            if (outcome.shouldRetry) {
              truncationDetected = true;
              truncationRecovery = outcome;
              // Same guard as RUN_ERROR: the continuation will replace this attempt, so the stop
              // itself must not settle the run as aborted.
              options.managed.run.markAttemptRecovering();
              break;
            }
            // Exhausted: fall through and yield the original terminal chunk with the flag cleared.
          }
        }

        yield chunk;
      }
    } catch (error) {
      if (!shouldRetry) {
        lastErrorMessage = toError(error).message;
        const result = await attemptErrorRecovery(
          { ...options, isStale: isStaleRun },
          error,
          multimodalStripAttempted,
          recoveryAttempts
        );
        if (cancelled()) return;
        if (result) {
          // This attempt is being REPLACED, same as the RUN_ERROR / truncation breaks above: the
          // throw unwinds the iterator, and TanStack runs the attempt's terminal hook on the way
          // out. Without the flag the status middleware would settle a retried failure as the
          // run's verdict (`finished`/`aborted`) before the retry starts. Cleared at the top of
          // every attempt, so setting it here costs nothing when the recovery gives up.
          options.managed.run.markAttemptRecovering();
          applyRecovery(result);
        } else {
          options.managed.setRetry?.(null);
          throw error;
        }
      }
    }

    if (terminalError) throw terminalError;

    if (truncationDetected) {
      // `truncationDetected` is set only when the truncation decision asked for a retry (the
      // exhausted path yields the original RUN_FINISHED normally above).
      shouldRetry = true;
      countsAsRecoveryAttempt = truncationRecovery?.countsAsRecoveryAttempt ?? false;
      lastErrorMessage = "";
      retryStrategy = "max_tokens";
    }

    if (!shouldRetry) return;

    // A session switch/abort during the recovery await must not run the retry-side effects on the
    // live agent that replaced this run.
    if (cancelled()) return;

    // Restart-style recovery (transient / capability / reactive): clear subagent
    // preview so the task panel does not keep stale tools/summary across retries.
    // Max-tokens continuation appends to the same turn — do not reset UI.
    if (!truncationDetected) {
      prepareRestartStyleRetry(options, ownsTranscript);
    }

    const delay = retryImmediate ? 0 : retryDelayMs(recoveryAttempts, retryAfterSeconds);

    // Truncation labels itself from its own state, so the escalation and each continuation report
    // their own `n/max` instead of reusing the error-retry label (they do consume that shared budget,
    // but they are not the same sequence the user is watching).
    const progress = truncationDetected
      ? readTruncationProgress(truncation)
      : retryStrategy === "tool_fallback"
        ? { attempt: 1, maxAttempts: 1 }
        : { attempt: recoveryAttempts + 1, maxAttempts: MAX_RECOVERY_ATTEMPTS };

    // Surface retry progress to the UI + telemetry (attempt is 1-based), unless the transcript
    // was replaced under this attempt — retry state belongs to the new session then.
    if (!isStaleRun()) {
      recordRetry(options.managed, {
        attempt: progress.attempt,
        maxAttempts: progress.maxAttempts,
        strategy: retryStrategy!,
        ...(lastErrorMessage ? { error: lastErrorMessage } : {}),
        delayMs: Math.round(delay),
        ...(retryAfterSeconds != null ? { retryAfterSeconds } : {}),
        startedAt: Date.now(),
      });
    }
    // A recovered stream hides its retry state on the first non-error chunk — for BOTH kinds.
    // Max-tokens continuation used to keep the row surfaced until the turn reached a terminal
    // status, so a long continuation showed "Retrying … n/max" while the model was already
    // writing. The continuation PROMPT is a separate concern and is still disarmed only on
    // `RUN_FINISHED` (a stream that dies mid-answer must re-send it).
    clearRetryOnNextChunk = true;

    await abortableDelay(delay, options.signal);
    // Cancelled during backoff — do not issue the (doomed) retry stream, and do
    // not leave the recorded retry surfaced: this return skips both the recovery
    // clear and the terminal-status clear in `ManagedAgent.setStatus`, so hosts
    // that keep rendering a live snapshot would keep showing "Retrying …".
    if (cancelled()) return;

    if (countsAsRecoveryAttempt) recoveryAttempts++;
  }
}

/**
 * Before a full stream restart: clear the attempt-scoped UI state + error status, and throw away
 * any pre-forked `task` runs the dead attempt started.
 *
 * The UI reset is attempt-scoped ({@link AgentUIChannel.resetRetryUiState} — the retry re-streams the
 * summary banner, and drops the failed attempt's trailing TEXT-ONLY assistant message so the aborted
 * prefix is not duplicated into the retried answer / the session file / the next turn's wire). It
 * deliberately does NOT touch the tool-bearing history, for either profile: that history IS the wire
 * (see `getModelVisibleMessages` / the compaction middleware), so discarding it would delete the very
 * progress the retry exists to resume. The root never discarded it; making the subagent discard it is
 * what turned a network blip into a full re-exploration.
 *
 * The discard belongs HERE rather than on `RUN_STARTED` (where it used to be): that event fires
 * once per model *iteration*, so it aborted a pre-fork the tool phase was about to join on
 * every multi-iteration turn. Only a restart actually invalidates the runs of the attempt
 * that ended; the next iteration's tool phase still joins them.
 *
 * Each attempt re-reads the live channel (`options.getMessages()`), so reactive compaction or
 * synthetic injection that lands during a retry is reflected in the next wire.
 */
function prepareRestartStyleRetry(options: RecoveryOptions, ownsTranscript?: number): void {
  // Optional-chained like the `log` / `setRetry` / `statusController` reads below: this helper is
  // driven by hosts whose only guarantee is that a run reached the recovery loop.
  const ui = options.managed.getUI?.();
  // Only when the channel still belongs to this run. `ownsTranscript` is the generation captured when
  // the run started; a session switch during `attemptErrorRecovery`'s await replaces the transcript,
  // and resetting/mutating then would act on the NEW session's state. A fake channel without the
  // accessor compares `undefined` to `undefined` — same transcript.
  const sameTranscript = !ui || ui.getSessionGeneration?.() === ownsTranscript;
  if (sameTranscript && ui) ui.resetRetryUiState?.();
  // Stale transcript: skip every agent-level side effect (prefork discard, error clear, status);
  // the old run may still issue its retry stream, which its own token fence stops writing.
  if (!sameTranscript) return;
  // Report the orphans the same way the run boundaries do — this is the restart case, and it
  // is the one that makes an eager run look abandoned. `run-start` names it: the attempt is
  // being replaced by a fresh stream whose tool calls carry new ids.
  discardRegisteredPrefork(options.managed, "run-start", (discard) => {
    options.managed.emitEvent?.("subagent:prefork-discarded", {
      toolCallId: discard.toolCallId,
      cause: discard.cause,
      subagentIds: discard.subagentIds,
    });
  });
  options.managed.setError("");
  options.managed.statusController?.onRecoveryRetry?.();
}
