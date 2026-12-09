/**
 * Per-entry run bookkeeping for `/hooks`.
 *
 * The failure mode this exists for is silence: a config that loads 8 entries where 3 never match, or
 * one that exits 1 on every edit, looks identical to a working setup from the outside — the only
 * trace was a `logger.warn` line in the agent log. So each run records whether it ran, how it ended
 * and how long it took, and `/hooks` renders that.
 *
 * Deliberately in-memory and bounded: these are counters for a debugging surface, not a log. The log
 * still has the detail (`hooks: … exited 3: …`), and keeping the last one here is what makes it
 * visible without leaving the session.
 */

import { errorMessage } from "../../utils/errors.js";
import { truncateText } from "../../utils/text-truncation.js";

import type { HookRunResult } from "./payload.js";
import type { HookEvent } from "./types.js";

/** How many entries the snapshot can describe; bounds the rendered table. */
const MAX_ROWS = 64;

/** How much of a failed command's output to keep for the table. */
const MAX_FAILURE_CHARS = 160;

export interface HookRunStat {
  /** Source file and entry index: two entries may share the same command, so `event+command` is not
   *  a unique key. Not displayed; used to match a configured entry to its counters. */
  source: string;
  index: number;
  event: HookEvent;
  command: string;
  /** Times the command actually ran (a filtered-out entry never shows up here). */
  runs: number;
  failures: number;
  totalMs: number;
  lastExitCode?: number;
  lastFailure?: string;
  lastRunAt?: number;
}

const keyOf = (stat: { source: string; index: number }): string => `${stat.source}\u0000${stat.index}`;

export class HookRunStats {
  private readonly entries = new Map<string, HookRunStat>();

  /** Record one completed run. Never throws: a statistics failure must not fail a hook. */
  record(
    hook: { source: string; index: number; entry: { event: HookEvent; command: string } },
    result: HookRunResult
  ): void {
    try {
      const key = keyOf(hook);
      const current = this.entries.get(key) ?? {
        source: hook.source,
        index: hook.index,
        event: hook.entry.event,
        command: hook.entry.command,
        runs: 0,
        failures: 0,
        totalMs: 0,
      };
      current.runs += 1;
      if (result.exitCode !== 0 || result.timedOut) {
        current.failures += 1;
        const text = result.timedOut
          ? "timed out"
          : result.stderr.trim() || result.stdout.trim() || `exited ${result.exitCode}`;
        current.lastFailure = truncateText(errorMessage(text), MAX_FAILURE_CHARS);
      }
      current.lastExitCode = result.timedOut ? -1 : result.exitCode;
      current.lastRunAt = Date.now();
      current.totalMs += result.durationMs;
      this.entries.set(key, current);
      // Bounded insert order: an entry that was dropped from the table simply starts over if it runs
      // again, which is the right trade for a debugging view.
      if (this.entries.size > MAX_ROWS) {
        const oldest = this.entries.keys().next();
        if (!oldest.done) this.entries.delete(oldest.value);
      }
    } catch {
      // Contained on purpose: `/hooks` is diagnostics, the hook itself already ran.
    }
  }

  /** Entries that ran, in insertion order. Configured-but-never-run entries are added by the caller. */
  snapshot(): HookRunStat[] {
    return [...this.entries.values()].map((stat) => ({ ...stat }));
  }
}

/** One table row. `runs: 0` means "configured but never matched". */
export function formatHookStat(stat: HookRunStat): string {
  const status =
    stat.runs === 0
      ? "never ran"
      : stat.failures === 0
        ? `${stat.runs} ok`
        : `${stat.runs - stat.failures} ok, ${stat.failures} failed`;
  const timing = stat.lastRunAt === undefined ? "" : `, ~${Math.round(stat.totalMs / stat.runs)}ms avg`;
  const exit = stat.failures > 0 && stat.lastExitCode !== undefined ? `, last exit ${stat.lastExitCode}` : "";
  const failure = stat.lastFailure === undefined ? "" : ` — ${stat.lastFailure}`;
  return `${stat.event}  ${stat.command}  (${status}${timing}${exit})${failure}`;
}
