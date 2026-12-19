/**
 * Options for {@link formatDuration}.
 */
export interface FormatDurationOptions {
  /**
   * Report whole seconds: no tenths, and no `ms` below one second.
   *
   * For a value that TICKS in place while the user waits, tenths read as noise. A one-shot
   * duration keeps its tenths, which is why this is off by default.
   */
  wholeSeconds?: boolean;
}

/**
 * Format milliseconds consistently across hosts and UI surfaces.
 *
 * Short one-shot values retain useful precision (`250ms`, `1.5s`); live timers can request
 * whole seconds. At minute/hour boundaries values are rounded before splitting, and subordinate
 * units are zero-padded (`1m 05s`, `1h 02m`) so rounding cannot produce `60s` or `60m`.
 */
export function formatDuration(ms: number, options: FormatDurationOptions = {}): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";

  if (!options.wholeSeconds && ms < 1000) {
    return `${Math.round(ms)}ms`;
  }

  if (!options.wholeSeconds && ms < 60_000) {
    const tenths = Math.round(ms / 100);
    if (tenths < 600) {
      return tenths % 10 === 0 ? `${tenths / 10}s` : `${(tenths / 10).toFixed(1)}s`;
    }
  }

  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (totalSeconds >= 60) return `${Math.floor(totalSeconds / 60)}m ${String(seconds).padStart(2, "0")}s`;
  return `${totalSeconds}s`;
}
