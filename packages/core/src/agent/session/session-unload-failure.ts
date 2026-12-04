/**
 * Markers carried by the error a failed session UNLOAD throws.
 *
 * Two facts have to survive the throw, because `stop()` throws before its caller can read either:
 *
 * - **a producer may still be writing.** Recovery must not reload the leaving transcript then: the
 *   switch never committed, so `SessionLease.generation` did not advance and the still-unwinding
 *   producer cannot see it is stale. Reloading swaps the channel under it, and it finalizes a half
 *   turn into the reloaded session.
 * - **the user's queued input.** `stop()` snapshots the queue before its abort clears it, so the
 *   snapshot only exists on the throw path — without it a failed switch silently drops the message.
 *
 * Kept out of `session-lifecycle-service.ts` so both are reachable from the recovery code without
 * pushing that file past its size ceiling, and tagged with `Symbol.for` so a second bundle copy in
 * the same process agrees.
 */

import type { QueuedMessagesSnapshot } from "../../runtime-types/session-payloads.js";

export const SESSION_UNLOAD_INCOMPLETE = Symbol.for("@codent/core/session-unload-incomplete");
/**
 * The unload completed (no producer is writing) but the departure's final write did not land.
 * Recovery must still keep the live transcript: reloading from disk would replace the in-memory
 * tail with the last SUCCESSFUL save, silently dropping the messages whose write just failed.
 */
export const SESSION_FLUSH_FAILED = Symbol.for("@codent/core/session-flush-failed");
const UNLOADED_QUEUE = Symbol.for("@codent/core/unloaded-queue");

/** Tag an unload error whose critical step failed (see the module header). */
export function markSessionUnloadIncomplete<T extends Error>(error: T): T {
  if (typeof error === "object" && error !== null) {
    Object.defineProperty(error, SESSION_UNLOAD_INCOMPLETE, { value: true, configurable: true });
  }
  return error;
}

export function isSessionUnloadIncomplete(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Record<symbol, unknown>)[SESSION_UNLOAD_INCOMPLETE] === true
  );
}

/** Tag an unload error whose only failure was the departure's final write. */
export function markLeavingFlushFailed<T extends Error>(error: T): T {
  if (typeof error === "object" && error !== null) {
    Object.defineProperty(error, SESSION_FLUSH_FAILED, { value: true, configurable: true });
  }
  return error;
}

export function isLeavingFlushFailed(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[SESSION_FLUSH_FAILED] === true
  );
}

/** Attach the queue snapshot `stop()` captured before clearing it. */
export function attachQueuedInput<T>(error: T, queued: QueuedMessagesSnapshot): T {
  if (typeof error === "object" && error !== null) {
    Object.defineProperty(error, UNLOADED_QUEUE, { value: queued, configurable: true });
  }
  return error;
}

/** The snapshot attached by {@link attachQueuedInput}, if any. */
export function queuedInputOf(error: unknown): QueuedMessagesSnapshot | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  return (error as Record<symbol, QueuedMessagesSnapshot | undefined>)[UNLOADED_QUEUE];
}
