/**
 * UsageHistoryService — global LLM usage persistence (contribution-graph source).
 *
 * A thin composed wrapper on the {@link UsageStore} pure-IO layer. All agents
 * in a process share one workspace store, so appends are serialized through a
 * module-level write chain and a shared default instance is exported for call
 * sites without a ManagedAgent context (side text queries).
 *
 * Lives next to its IO layer (`usage-store.ts`) — not under managers/ — so
 * domain modules (models/, agent/) can import the shared instance without
 * violating the `models→managers` / `agent→managers` boundary gates.
 *
 * Write path: fire-and-forget — a lost telemetry line must never break a run.
 */

import { UsageStore } from "./usage-store.js";

import type { UsageHistoryResult, UsageRecordInput } from "./usage-store.js";

export type { UsageHistoryResult, UsageRecord, UsageRecordInput } from "./usage-store.js";

export class UsageHistoryService {
  private readonly store: UsageStore;

  constructor(store?: UsageStore) {
    this.store = store ?? new UsageStore();
  }

  /**
   * Record one LLM call. Appends are serialized across all service instances
   * in the process so concurrent writers cannot interleave partial JSONL lines.
   */
  record(input: UsageRecordInput): void {
    writeChain = writeChain
      .then(() => this.store.append(input))
      .then(() => undefined)
      .catch(() => {});
  }

  /** Aggregated daily buckets + per-model totals for the last `weeks` weeks. */
  getHistory(weeks: number): Promise<UsageHistoryResult> {
    return this.store.readHistory(weeks);
  }
}

/** Cross-instance append serialization (one store directory per process). */
let writeChain: Promise<void> = Promise.resolve();

/**
 * Await every append queued so far.
 *
 * `record` is fire-and-forget (a lost telemetry line must never break a run), but a clean shutdown
 * of a short-lived process could return before the last records reached disk. Best-effort: a failed
 * append is already swallowed by `record`, so this only waits.
 */
export function flushUsageHistory(): Promise<void> {
  return writeChain.catch(() => undefined);
}

/** Shared instance for call sites without a ManagedAgent (side text queries). */
export const sharedUsageHistory = new UsageHistoryService();
