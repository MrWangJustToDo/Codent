/**
 * MemoryService — memory state and the two operations the agent drives:
 *
 * - per-turn selection (`prefetchRelevantMemories`) — the query, the surfaced set, the pending
 *   commit and the telemetry all live here, so a session switch resets them through the same
 *   lifecycle hook as the rest of the conversation state. The built-in memory extension calls
 *   this per user turn and publishes the returned body as its `selection` section.
 * - end-of-turn extraction / consolidation (needs the finished turn's window + post-finalize
 *   scheduling, which an extension cannot express).
 */

import { extractMemories, consolidateMemories } from "../../agent/memory/memory-extractor.js";
import { extractUserQuery, findRelevantMemories, formatRelevantMemories } from "../../agent/memory/memory-retrieval.js";
import { DEFAULT_MAX_SESSION_MEMORY_BYTES } from "../../agent/memory/types.js";
import { defaultByteLength } from "../../env";
import { mergeAbortSignals } from "../../runtime-types/abort.js";
import { errorMessage } from "../../utils/errors.js";

import type { MemoryManager } from "../../agent/memory/memory-manager.js";
import type { MemoryPrefetchInput, MemorySelectionPort, MemoryTelemetry } from "../../agent/memory/types.js";
import type { TextAdapterConfig } from "../../models/adapter/adapter-factory.js";
import type { SideQueryTelemetry } from "../../models/adapter/side-text-query.js";
import type { Epoch } from "../../runtime-types/epoch.js";
import type { UsageTracker } from "../telemetry/usage-tracker.js";
import type { ModelMessage } from "@tanstack/ai";

export interface MemoryExtractionInput {
  getMessagesForLLM: () => ModelMessage[];
  /**
   * Optional explicit telemetry sink for this extraction, capturing the asking run/session
   * identity so post-await events stay attributed to the turn that spent the tokens.
   */
  emitEvent?: MemoryTelemetry;
  /**
   * Telemetry sink for the extraction / consolidation queries (`side-query:*`).
   *
   * The queries report a structured fact (the mode chosen, a failure with the raw excerpt) that the
   * timeline records on its own terms — which is why this is a typed sink and not an `AgentLog`
   * handle. Extraction used to also take a log for the same job; the event made it redundant.
   */
  onSideQuery?: SideQueryTelemetry;
  /**
   * Owning agent's usage tracker. Extraction and consolidation are real LLM calls, so
   * their tokens belong in the session's lifetime totals — they reached only the global
   * usage store before this. Optional so a host can opt out, but any host with a tracker
   * should pass it.
   */
  usage?: UsageTracker;
  /**
   * Text adapter for the extraction and consolidation queries. Resolved by the
   * host so extraction runs through the same provider/model as the turn.
   */
  resolveTextAdapter?: () => TextAdapterConfig | null | Promise<TextAdapterConfig | null>;
  /** Abort signal from the owning run — lets abort interrupt the queries. */
  abortSignal?: AbortSignal;
  /**
   * Identity captured when the extraction was requested.
   *
   * Extraction and consolidation finish AFTER the turn that started them, and the usage tracker is
   * reset/re-seeded when a `/new` or `/resume` adopts another session. The token count is therefore
   * recorded only while the agent is still on the session that spent it — otherwise one session's
   * LLM spend lands in another session's lifetime totals and is persisted there.
   */
  epoch?: Epoch;
  /**
   * Persist the session after the queries settle.
   *
   * The turn's own persist runs BEFORE extraction starts, and the side queries book their spend on
   * the agent's tracker when they return — which is after that write. Without a second (state-only)
   * persist the final turn's extraction/consolidation tokens and cost existed only in memory, so a
   * session that ended right after a turn recorded none of it. Best-effort: `persistSession` is a
   * no-op once the session is closed, so a teardown right after this cannot resurrect it.
   */
  persist?: () => void;
}

export class MemoryService implements MemorySelectionPort {
  /**
   * Telemetry sink for the memory events, owned by the agent (the service is constructed by
   * `ManagedAgent`, which injects `emitEvent`). A standalone service (tests) may omit it.
   */
  constructor(private readonly emitEvent?: MemoryTelemetry) {}

  private manager: MemoryManager | null = null;
  private extractionInProgress = false;
  /** Latest extract request while one is running (coalesce; do not drop turns). */
  private pendingExtraction: MemoryExtractionInput | null = null;
  /** Set by {@link dispose}: a teardown must stop the fire-and-forget extraction loop. */
  private disposed = false;
  /** Independent per-extraction abort (cancelled by dispose / session reset, not by a later run). */
  private extractionAbort: AbortController | null = null;

  // ---- per-turn selection state (owned here, reset by the session lifecycle) ----
  private relevantContent = "";
  /** Filenames already injected in this session. */
  private alreadySurfaced = new Set<string>();
  /** This turn's selection, committed only once the model actually started responding. */
  private pendingSurfacedFilenames: string[] = [];
  /** Bytes this turn's selection will add once committed (the body is cleared before the next turn). */
  private pendingSurfacedBytes = 0;
  /**
   * Bytes injected across the whole session.
   *
   * `maxSessionBytes` inside the retrieval helper is a per-CALL ceiling: each turn started from zero,
   * so the "session" budget never bounded anything (8 turns × 20 KB ≈ 160 KB of `<relevant_memories>`
   * blocks, every one of them still on the wire, while the code believed it had capped 60 KB). The
   * budget is only meaningful if it accumulates, which is this field — reset with the surfaced set on
   * a session switch.
   */
  private surfacedBytes = 0;

  setManager(manager: MemoryManager): void {
    this.manager = manager;
  }

  getManager(): MemoryManager | null {
    return this.manager;
  }

  // ==========================================================================
  // Per-turn selection (called by the built-in memory extension)
  // ==========================================================================

  getRelevantContent(): string {
    return this.relevantContent;
  }

  /**
   * Turn finalize: the injected body belongs to the turn that produced it, and so does an
   * uncommitted pending set. Clearing both here closes the window where a turn that never
   * produced an assistant message could have its selection committed by a later pump that
   * skips prepare.
   */
  clearTurnContext(): void {
    this.relevantContent = "";
    this.discardPendingSurfaced();
  }

  commitSurfacedMemories(): void {
    if (this.pendingSurfacedFilenames.length === 0) return;
    for (const filename of this.pendingSurfacedFilenames) this.alreadySurfaced.add(filename);
    this.pendingSurfacedFilenames = [];
    this.surfacedBytes += this.pendingSurfacedBytes;
    this.pendingSurfacedBytes = 0;
  }

  /** The turn ended before it produced a message — do not mark its selection as shown. */
  discardPendingSurfaced(): void {
    this.pendingSurfacedFilenames = [];
    this.pendingSurfacedBytes = 0;
  }

  async prefetchRelevantMemories(input: MemoryPrefetchInput): Promise<void> {
    const { messages, complete, signal, log } = input;
    const manager = this.manager;
    const current = (): boolean => input.isCurrent?.() !== false;
    const emitPrefetch = (payload: Record<string, unknown>): void => {
      if (current()) this.emitEvent?.("memory:prefetch", payload as never);
    };
    if (!manager) {
      emitPrefetch({ status: "skip-no-manager" });
      return;
    }

    // Already stale before any work: do not touch the shared selection state owned by a newer turn.
    if (!current()) return;
    if (signal?.aborted) {
      this.relevantContent = "";
      this.pendingSurfacedFilenames = [];
      emitPrefetch({ status: "aborted" });
      return;
    }

    const query = extractUserQuery(messages);
    if (!query.trim()) {
      this.relevantContent = "";
      this.pendingSurfacedFilenames = [];
      emitPrefetch({ status: "skip-no-query" });
      return;
    }

    try {
      // The remaining SESSION budget, not the per-call ceiling.
      const remainingBudget = Math.max(0, DEFAULT_MAX_SESSION_MEMORY_BYTES - this.surfacedBytes);
      if (remainingBudget === 0) {
        this.relevantContent = "";
        this.pendingSurfacedFilenames = [];
        emitPrefetch({ status: "skip-budget" });
        return;
      }
      // Announced BEFORE the query, not only after it: the selection is a side completion that runs
      // ahead of the turn's first model call, and a host renders it as live activity (the footer
      // badge). A terminal status alone could only report it once nobody was waiting any more.
      emitPrefetch({ status: "start" });
      const relevant = await findRelevantMemories(
        query,
        manager,
        complete,
        this.alreadySurfaced,
        { maxSessionBytes: remainingBudget },
        manager.getEnv(),
        log
      );

      // An abort mid-call makes the helper fall back to keyword selection; that result belongs
      // to a turn nobody is waiting for, so drop it instead of injecting it. A stale turn must not
      // clear a newer turn's state either.
      if (!current()) return;
      if (signal?.aborted) {
        this.relevantContent = "";
        this.pendingSurfacedFilenames = [];
        emitPrefetch({ status: "aborted" });
        return;
      }

      if (relevant.length === 0) {
        this.relevantContent = "";
        this.pendingSurfacedFilenames = [];
        emitPrefetch({ status: "empty" });
        return;
      }

      const content = formatRelevantMemories(relevant);
      this.relevantContent = content;
      this.pendingSurfacedFilenames = relevant.map((memory) => memory.filename);
      // Counted from the actual injected body (the formatter's wrapper included), so the budget tracks
      // what the context really grew by.
      this.pendingSurfacedBytes = manager.getEnv().byteLength(content, "utf-8");
      emitPrefetch({
        status: "selected",
        count: relevant.length,
        filenames: this.pendingSurfacedFilenames,
        byteSize: defaultByteLength(content, "utf-8"),
      });
    } catch (err) {
      if (!current()) return;
      this.relevantContent = "";
      this.pendingSurfacedFilenames = [];
      emitPrefetch({ status: "error", error: errorMessage(err) });
    }
  }

  runExtraction(input: MemoryExtractionInput): void {
    if (!this.manager) return;
    const telemetry = input.emitEvent ?? this.emitEvent;
    const sessionCurrent = (): boolean => input.epoch?.isCurrent() ?? true;
    const emitStart = (payload: Record<string, unknown>): void => {
      if (sessionCurrent()) telemetry?.("memory:extract", payload as never);
    };
    if (this.extractionInProgress) {
      // Keep only the latest request — rapid turns should not drop the newest extract.
      this.pendingExtraction = input;
      emitStart({ status: "queued" });
      return;
    }

    const llmMessages = input.getMessagesForLLM();
    // Prefer projected LLM view; fall back to a longer tail if projection is short.
    const MIN_MESSAGES_FOR_EXTRACT = 8;
    if (llmMessages.length < MIN_MESSAGES_FOR_EXTRACT) {
      emitStart({ status: "skip-short", count: llmMessages.length });
      return;
    }

    const messages = llmMessages.slice(-80);
    const memoryManager = this.manager;
    const { onSideQuery, resolveTextAdapter, abortSignal, usage } = input;
    // Extraction is a paid side query that outlives the turn's run controller: a later run replaces
    // `currentAbortController` without aborting the old one, so reuse left in-flight extraction
    // uncancellable by Esc/destroy/session switch. Give it a lifecycle-owned controller and merge
    // the caller's signal for any prefix cancellation.
    const extractionAbort = new AbortController();
    this.extractionAbort = extractionAbort;
    const extractionSignal = mergeAbortSignals(abortSignal, extractionAbort.signal);
    // Post-await events belong to the asking session; a switch makes them stale (the queued
    // extraction for the NEW session re-emits its own start/complete rows).
    const emit = (type: "memory:extract" | "memory:consolidate", payload: Record<string, unknown>): void => {
      if (sessionCurrent()) telemetry?.(type, payload as never);
    };

    this.extractionInProgress = true;
    emitStart({ status: "start" });

    (async () => {
      try {
        // A teardown raced the extraction: stop before the side query spends tokens, before
        // `flushIndex()` writes into a disposed manager, and before the `finally` re-enters.
        if (this.disposed) return;
        const textAdapter = (await resolveTextAdapter?.()) ?? null;
        if (!textAdapter) {
          // No provider configured — skip rather than report a memory error.
          emit("memory:extract", { status: "skip-no-adapter" });
          return;
        }

        const count = await extractMemories(
          messages,
          memoryManager,
          textAdapter,
          onSideQuery,
          extractionSignal,
          usage,
          sessionCurrent
        );
        // The extraction is the long await: re-check after it, before the first write through the
        // manager. A teardown during the side query disposed that manager.
        if (this.disposed) return;
        if (count > 0) {
          await memoryManager.flushIndex();
          if (this.disposed) return;
          emit("memory:extract", { status: "complete", count });
        } else {
          emit("memory:extract", { status: "empty" });
        }

        const memoryCount = await memoryManager.getMemoryCount();
        if (this.disposed) return;
        if (memoryCount >= memoryManager.getConsolidateThreshold()) {
          emit("memory:consolidate", { status: "start", count: memoryCount });
          const result = await consolidateMemories(memoryManager, textAdapter, onSideQuery, usage, sessionCurrent);
          if (this.disposed) return;
          if (result.changed) {
            await memoryManager.flushIndex();
            emit("memory:consolidate", {
              status: "complete",
              before: memoryCount,
              after: result.count,
            });
          } else {
            emit("memory:consolidate", { status: "skip", count: memoryCount });
          }
        }
      } catch (err) {
        const errorMsg = errorMessage(err);
        emit("memory:extract", { status: "error", error: errorMsg });
      } finally {
        this.extractionInProgress = false;
        if (this.extractionAbort === extractionAbort) this.extractionAbort = null;
        // No `return` in a `finally` (it would swallow a throw): guard the whole tail instead.
        if (!this.disposed) {
          const pending = this.pendingExtraction;
          this.pendingExtraction = null;
          if (pending) {
            this.runExtraction(pending);
          }
          // The spend above was booked AFTER the turn's persist; make it durable — but only when
          // the agent is still on the session that spent it, exactly like the booking. After a
          // switch the write would target the new session for a query the old one paid for (and the
          // old session's spend was not booked at all, so there is nothing to land). A queued
          // extraction re-enters and persists its own spend. `persistState()` is fire-and-forget and
          // reports its own failures, so the port is total.
          if (sessionCurrent()) input.persist?.();
        }
      }
    })();
  }

  /**
   * Reset conversation-scoped memory state for a new/restored session: the surfaced set, the
   * pending commit and the injected body must not leak across the switch. A queued extraction
   * that has not started is dropped too.
   */
  resetState(): void {
    // A conversation switch cancels an in-flight extraction for the session being left; the next
    // session's extraction (if any) creates a fresh controller.
    this.extractionAbort?.abort("session-reset");
    this.extractionAbort = null;
    this.relevantContent = "";
    this.pendingSurfacedFilenames = [];
    this.pendingSurfacedBytes = 0;
    // The session budget belongs to the conversation being left.
    this.surfacedBytes = 0;
    this.alreadySurfaced.clear();
    this.pendingExtraction = null;
  }

  /**
   * Terminal: this service belongs to a destroyed agent.
   *
   * `runExtraction` is a fire-and-forget IIFE, so without a flag it kept calling `flushIndex()` /
   * `getMemoryCount()` on a disposed manager and re-entered from its `finally`. A reset clears
   * conversation state; only this stops the loop.
   */
  dispose(): void {
    this.disposed = true;
    this.extractionAbort?.abort("agent-disposed");
    this.extractionAbort = null;
    this.extractionInProgress = false;
    this.pendingExtraction = null;
    this.resetState();
  }
}
