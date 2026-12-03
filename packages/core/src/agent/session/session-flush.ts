/**
 * The leaving-transcript flush every session switch performs.
 *
 * Extracted from `SessionLifecycleService` (which sits at the 800-line ceiling) so the switch
 * transaction reads as ordering rather than I/O detail.
 */

import { errorMessage } from "../../utils/errors.js";

import type { SessionTranscriptPort } from "../../runtime-types/session-runtime.js";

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
