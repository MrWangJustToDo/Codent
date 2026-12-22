/**
 * The leaving-transcript flush every session switch performs.
 *
 * Extracted from `SessionLifecycleService` (which sits at the 800-line ceiling) so the switch
 * transaction reads as ordering rather than I/O detail.
 */

import { errorMessage } from "../../utils/errors.js";

import { withSwitchTimeout } from "./session-timeout.js";

import type { SessionTranscriptPort } from "../../runtime-types/session-runtime.js";
import type { SessionData } from "../persistence/types.js";
import type { UIMessage } from "@tanstack/ai";

/**
 * Force the leaving transcript onto disk before the switch replaces it (`awaitPersistIdle` only
 * drains writes already queued, so the channel can be ahead). Returns whether it is durable:
 * `false` means the tail will not survive the channel replacement. The switch still commits —
 * blocking it would deadlock the failed-`/resume` recovery, which parks writes until the next
 * adoption — so the loss is reported instead.
 *
 * Reporting is left to the persistence layer on purpose: a FAILED write already emits
 * `session:save-error` (the store, or `maybeSave`'s own handler for a dehydrate/media failure), and
 * a second row here would count the same loss twice. What this adds is the RETRY and the verdict
 * the caller uses to keep the store cache (see `lastLeavingFlushLanded`).
 */
export async function flushLeavingTranscript(
  transcript: SessionTranscriptPort,
  warn: (message: string, data?: Record<string, unknown>) => void
): Promise<boolean> {
  const messages = transcript.getTranscriptMessages?.();
  if (!messages || messages.length === 0) return true;
  let failure = "the final transcript write was refused or failed";
  // One retry: a failed write is not marked in the tracker, so the second call is not skipped.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const landed = await transcript.sessionPersistence.maybeSave(messages, "session-switch");
      // `undefined` = the fingerprint says it is already on disk; only `false` is a failure.
      if (landed !== false) return true;
    } catch (error) {
      failure = errorMessage(error);
    }
  }
  warn("failed to persist the leaving session before switching", { error: failure });
  return false;
}

/**
 * The load half's read, kept beside the flush so the transaction file reads as ordering.
 *
 * `beginRestore` enters the claimed target's read/restore phase; `pauseWrites` stops the target's
 * model/effort setters from writing into the departure; `endSessionRestore` must run even when the
 * read throws (a failed load is recovered by re-opening the departure).
 *
 * The timeout covers only the PRE-ADOPTION phase: once the restore reports adoption through
 * `onAdopted`, the transaction is committed and must finish normally so the caller can commit the
 * lease and run the post-commit steps. A timeout after adoption would otherwise leave the lease in
 * `restoring` forever because the caller's catch treats "already on target" as committed and skips
 * commit/post-commit.
 */
export async function restoreTargetSession(
  transcript: SessionTranscriptPort,
  sessionId: string,
  lease: { beginRestore(): void; abortClaim?(): void },
  options?: {
    repairRuntime?: boolean;
    silent?: boolean;
    /** Same-session reload: keep background work still live in the running agent. */
    preserveLiveBackground?: boolean;
    /** Bounded wait for the read/apply. On timeout the restore is marked stale synchronously before
     * the caller's failure recovery runs, so a late completion cannot mutate or adopt the host. */
    timeoutMs?: number;
    isStale?: () => boolean;
    /** Fired synchronously inside restoreManagedSession right after the target is adopted. */
    onAdopted?: () => void;
  }
): Promise<SessionData> {
  let beganSessionRestore = false;
  let pausedWrites = false;
  let beganRestore = false;
  try {
    // Mark each step attempted BEFORE invoking it: these hooks may mutate depth/pause/lease and
    // then throw, so the catch must still issue the paired release for every attempted step.
    beganSessionRestore = true;
    transcript.beginSessionRestore?.();
    pausedWrites = true;
    transcript.sessionPersistence.pauseWrites?.();
    beganRestore = true;
    lease.beginRestore();
  } catch (error) {
    // Pair every setup step that was attempted. A partial setup used to leak the restore depth and
    // leave the claimed target in `restoring` when the caller's recovery skipped same-id cleanup.
    if (pausedWrites) transcript.sessionPersistence.resumeWrites?.();
    if (beganSessionRestore) transcript.endSessionRestore?.();
    if (beganRestore) lease.abortClaim?.();
    throw error;
  }

  let timedOut = false;
  let adopted = false;
  const isStale = () => timedOut || options?.isStale?.() === true;
  const restoreOptions = {
    ...(options?.repairRuntime !== undefined ? { repairRuntime: options.repairRuntime } : {}),
    ...(options?.silent !== undefined ? { silent: options.silent } : {}),
    ...(options?.preserveLiveBackground !== undefined
      ? { preserveLiveBackground: options.preserveLiveBackground }
      : {}),
    isStale,
    onAdopted: () => {
      adopted = true;
      options?.onAdopted?.();
    },
  };
  try {
    const restorePromise = transcript.sessionPersistence.restore(sessionId, restoreOptions);
    if (options?.timeoutMs === undefined) return await restorePromise;
    return await withSwitchTimeout(restorePromise, "session restore", options.timeoutMs, {
      onTimeout: () => {
        timedOut = true;
      },
      shouldTimeout: () => !adopted,
    });
  } catch (error) {
    // No adoption ⇒ the commit never released the pause; release it before recovery. An adopted
    // target already released its own level in `adoptRestoredSession`. Also abandon the uncommitted
    // claim here so a restore failure cannot leave the lease in `restoring` (idempotent with the
    // caller's own abortClaim).
    if (!adopted) {
      transcript.sessionPersistence.resumeWrites?.();
      lease.abortClaim?.();
      // A timed-out restore may have already completed its READ (holding the target's cross-process
      // lock) and be stuck in a later step. Release that unadopted target lock now rather than
      // waiting for the suspended restore promise to unwind; attempt-scoped so a recovery lock is
      // never touched.
      try {
        await transcript.sessionPersistence.abandonUnadoptedRestoreTarget?.(sessionId);
      } catch {
        // Best-effort: the lock TTL bounds a residue.
      }
    }
    throw error;
  } finally {
    transcript.endSessionRestore?.();
  }
}

/**
 * Re-assert the parked interaction state from the LIVE transcript.
 *
 * `SessionData.uiMessages` is refreshed only on persist, so a failure before the leaving flush can
 * leave it behind the channel (the very approval / question the re-assert is for). Best-effort: the
 * caller still receives the original failure.
 */
export function reassertLiveInteraction(
  transcript: SessionTranscriptPort,
  sync: ((messages: UIMessage[]) => void) | undefined,
  fallback?: UIMessage[]
): void {
  try {
    const live = transcript.getSessionData();
    const transcriptMessages = transcript.getTranscriptMessages?.();
    const messages =
      transcriptMessages && transcriptMessages.length > 0 ? transcriptMessages : (live?.uiMessages ?? fallback);
    if (messages) sync?.(messages);
    transcript.refreshState();
  } catch {
    // Best-effort.
  }
}
