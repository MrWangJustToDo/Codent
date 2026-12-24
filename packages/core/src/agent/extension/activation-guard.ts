/**
 * Per-activation incarnation guard.
 *
 * An extension can be disabled and re-enabled while an earlier `activate()` is still awaiting a
 * slow manager/connection startup. Each activation takes a sequence token; the older activation
 * checks `isAlive()` before publishing a handle, and `invalidate()` retires the current token when
 * the extension is deactivated. MCP and LSP had identical local `activationSeq` counters; the
 * sequence logic now lives in one place.
 */
export interface ActivationGuard {
  /** Start a new activation and return its currency predicate. */
  begin(): () => boolean;
  /** Invalidate the current activation (called from `deactivate`). */
  invalidate(): void;
}

export function createActivationGuard(): ActivationGuard {
  let current = 0;
  return {
    begin() {
      const token = ++current;
      return () => token === current;
    },
    invalidate() {
      current += 1;
    },
  };
}
