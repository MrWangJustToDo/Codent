/**
 * Bounded waits for session-switch IO that must also flag the operation as stale at the moment the
 * timer fires.
 *
 * `withCallbackTimeout` only rejects its race; code that keeps running in the background (a restore
 * read that is not cancellable, a branch prepare writing its file) needs the stale bit set BEFORE
 * the rejection reaches the caller, otherwise the late continuation can observe a "not stale" gap
 * and write into a transaction that has already failed. This helper owns that ordering.
 */

import { CallbackTimeoutError } from "../extension/callback-timeout.js";

export interface SwitchTimeoutOptions {
  /** Runs synchronously in the timer callback before the timeout rejects. */
  onTimeout?: () => void;
  /** Returns false when the wait is no longer allowed to time out (e.g. after adoption). */
  shouldTimeout?: () => boolean;
}

export function withSwitchTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs: number,
  options: SwitchTimeoutOptions = {}
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    // Deliberately NOT `unref()`d: the timeout must reject even when it is the only pending work,
    // matching `withCallbackTimeout`.
    timer = setTimeout(() => {
      if (options.shouldTimeout && !options.shouldTimeout()) return;
      options.onTimeout?.();
      reject(new CallbackTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}
