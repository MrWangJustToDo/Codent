/**
 * Compaction helpers for {@link ManagedAgent} (reactive + manual `/compact`).
 */

import { convertMessagesToModelMessages } from "@tanstack/ai";

import { collectIncompleteTodos, isCompactionCancel } from "../agent/compaction";
import { applyCompactionResult, applyReactiveCompactionResult } from "../agent/compaction/apply-compaction-result.js";
import { autoCompact } from "../agent/compaction/auto-compact.js";
import { isCompactionSummaryUIMessage } from "../agent/compaction/compaction-summary.js";
import { keepPolicyProjectionOptions, resolveKeepPolicy } from "../agent/compaction/keep-policy.js";
import { getModelVisibleMessages } from "../agent/compaction/message-chain-projection.js";
import {
  isPromptTooLongError,
  reactiveCompact,
  resolveReactiveKeepTokens,
} from "../agent/compaction/reactive-compact.js";
import { estimateMessageTokens, estimateTokens } from "../agent/compaction/token-estimator.js";
import { toError } from "../utils/errors.js";

import type { AgentManager } from "./agent-manager.js";
import type { CompactionController, CompactionLease } from "../agent/compaction/compaction-controller.js";
import type { ResolvedCoreEnv } from "../env";
import type { CompactionService } from "./services/compaction-service.js";
import type { EmitAgentTelemetryFn } from "./telemetry/emit-agent-telemetry.js";
import type { UsageTracker } from "./telemetry/usage-tracker.js";
import type { CompactionConfig } from "../agent/compaction/types.js";
import type { TodoManager } from "../agent/todo";
import type { AgentUIChannel } from "../agent/ui/ui-channel.js";
import type { ModelMessage, UIMessage as TanStackUIMessage } from "@tanstack/ai";

export interface ReactiveCompactHost {
  id: string;
  parentId?: string;
  getUI: () => AgentUIChannel | undefined;
  usage: UsageTracker;
  getCompaction(): CompactionService;
  /** Compaction ownership (leases, status, start/complete/error events). */
  compactions: CompactionController;
  getCanonicalFromUI: () => ModelMessage[];
  getMessagesForLLM: (canon?: ModelMessage[]) => ModelMessage[];
  emitEvent: EmitAgentTelemetryFn;
  /**
   * Optional override for the regular compaction config. Production hosts omit it: the live
   * config is read from {@link getCompaction} (a `ManagedAgent` has no such field, and reading
   * only the override made `keepRecentTokens` inert on this path).
   */
  compactionConfig?: { keepRecentTokens?: number } | null;
  /** Model input context window in tokens, if known (drives the reactive tail budget). */
  getContextWindow: () => number | undefined;
  /** Resolved workspace env (owning runtime or ambient). */
  getCoreEnv: () => ResolvedCoreEnv;
  /** Current run abort signal, so a cancel also cancels the summarizer. */
  getAbortSignal?: () => AbortSignal | undefined;
}

export async function handleManagedReactiveCompact(
  host: ReactiveCompactHost,
  error: unknown,
  manager: AgentManager
): Promise<boolean> {
  if (host.parentId) return false;
  if (!isPromptTooLongError(error)) return false;
  if (!host.getCompaction().canRetryReactiveCompact()) {
    host.emitEvent("compaction:reactive-max-retries");
    return false;
  }

  const channel = host.getUI();
  if (!channel) return false;

  const retry = host.getCompaction().recordReactiveCompactRetry();
  // Ownership is a lease from the controller: it publishes `compacting` + the start event and is
  // the one place a superseded attempt stops being able to apply its tail or restore the status.
  const lease = host.compactions.begin("reactive", {
    retry,
    maxRetries: host.getCompaction().getMaxReactiveCompactRetries(),
  });
  if (!lease) {
    // The claim was refused (a wait / manual compaction / destroyed agent), so no attempt exists.
    // Keep the retry budget for the next real overflow.
    host.getCompaction().refundReactiveCompactRetry();
    return false;
  }
  const current = () => host.compactions.isCurrent(lease);
  // Hoisted so the catch can classify the throw against the same signal.
  const abortSignal = host.getAbortSignal?.();

  try {
    const canon = host.getCanonicalFromUI();
    const llmMessages = host.getMessagesForLLM(canon);
    // The live compaction config is the source of truth. `host.compactionConfig` is an override
    // for tests/embeds; the production host (`ManagedAgent`) has no such field, so reading the
    // override alone silently dropped the user's `keepRecentTokens` on the reactive path — the
    // one place an overflowing window most needs it.
    const compactionConfig = host.compactionConfig ?? host.getCompaction().getConfig() ?? null;
    const reactiveConfig = {
      ...(compactionConfig?.keepRecentTokens != null ? { keepRecentTokens: compactionConfig.keepRecentTokens } : {}),
      ...(host.getContextWindow() && host.getContextWindow()! > 0 ? { contextWindow: host.getContextWindow() } : {}),
      ...(abortSignal ? { abortSignal } : {}),
    };
    const compactedMessages = await reactiveCompact(llmMessages, host.id, manager, reactiveConfig);

    // A manual/auto compaction or a session switch can claim status while the reactive
    // summarizer is finishing. Its checkpoint must not land in the new transcript.
    if (!current()) return false;

    // Capture window fill before apply (usage is reset by applyReactiveCompactionResult).
    const tokensBefore = host.usage.getContextFillTokens();

    // The tail this pass ACTUALLY kept. `reactiveCompact` returns summary + tail, and the projection
    // re-derives the cut from this number — so it cannot be the budget when the cut degraded: the
    // emergency path falls back to "keep only the latest boundary" when the budget walk returns 0,
    // and recording the (larger) budget made the next projection re-derive 0 and put EVERYTHING back
    // on the wire — longer than before the compaction, and overflowing again on the retry.
    const keptTail = compactedMessages.slice(1);
    // Summed PER MESSAGE, exactly as `findCutPointByBudget` walks: `estimateTokens` adds a
    // per-message overhead the walk does not, which made the anchor overshoot by one message.
    const tailTokens =
      keptTail.length > 0
        ? Math.max(
            1,
            keptTail.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
          )
        : Number.POSITIVE_INFINITY;
    const applied = applyReactiveCompactionResult(host.getCoreEnv(), canon, channel, host.usage, compactedMessages, {
      // Never larger than the tail: equal on the normal path (the walk overshoots the budget slightly),
      // smaller only when the cut degraded. The emergency path resolves its own budget and ignores a
      // configured `keepRecentTokens`, so this is about the tail, not the policy.
      keepRecentTokens: Math.min(resolveReactiveKeepTokens(reactiveConfig), tailTokens),
      onCacheCleanupError: (err) => {
        // A cache-cleanup failure is not a failed compaction: emitting `compaction:reactive-error`
        // here rendered as "Reactive compact failed" even though the summary had been applied.
        host.emitEvent("compaction:cache-cleanup-error", { stage: "reactive", error: err.message });
      },
    });

    // An empty/unappliable result is NOT a compaction: do not append a checkpoint, do not reset
    // the window, and do not report `completed` (the retry budget/status must see the truth).
    //
    // The retry is REFUNDED: `reactiveCompact` returns `[]` when there is no safe cut (one oversized
    // user turn, or a wire whose only boundary is 0), so nothing was compacted and the attempt cost
    // the run nothing but a completion. Keeping the charge meant a later overflow that COULD be
    // compacted hit `reactive-max-retries` — the same rule `begin()` already follows when it refunds
    // a rejected lease.
    if (!applied) {
      host.compactions.release(lease);
      host.getCompaction().refundReactiveCompactRetry();
      return false;
    }

    if (!current()) return false;

    host.compactions.finish(lease, {
      status: "completed",
      originalCount: llmMessages.length,
      compactedCount: compactedMessages.length,
      tokensBefore,
      tokensAfter: host.usage.getContextFillTokens(),
    });
    return true;
  } catch (err) {
    if (!current()) return false;
    // A user cancel is not a reactive-compaction failure — stay silent, but give the status back.
    // The signal is authoritative: a gateway error whose text says "aborted" while the run is
    // still live is a failure, not a cancel.
    if (isCompactionCancel(err, abortSignal)) {
      host.compactions.release(lease);
      return false;
    }
    const compactError = toError(err);
    // `finish` restores the status as part of the terminal outcome; without that the agent would
    // stay stuck in "compacting" (onRecoveryRetry only unwinds "error"), blocking the stream-recovery
    // loop's other strategies (capability / transient).
    host.compactions.finish(lease, { status: "failed", error: compactError.message });
    return false;
  } finally {
    // Closure is structural, not a property of remembering every `return`. `release` is
    // lease-checked and idempotent: after `finish` (or after a newer lease superseded this one)
    // it is a no-op, so it can only ever end THIS producer's lease — never a newer owner's.
    //
    // This replaces the former `CompactionController.settle()`, which was lease-blind: it forced
    // `compacting → running` by reading the status alone, so a delayed retry shell could have
    // overwritten the status of a compaction that had legitimately claimed ownership since.
    host.compactions.release(lease);
  }
}

// ============================================================================
// Manual compact (`/compact` / AgentSession `compact`)
// ============================================================================

export interface ManualCompactHost {
  id: string;
  getUI: () => AgentUIChannel | undefined;
  usage: UsageTracker;
  getTodoManager: () => TodoManager | null;
  /** Compaction ownership: the lease created for THIS `/compact`. */
  compactions: CompactionController;
  lease: CompactionLease;
  compactionConfig: CompactionConfig | null;
  /** Model input context window in tokens, if known (drives the keep policy). */
  getContextWindow: () => number | undefined;
  /** Resolved workspace env (owning runtime or ambient). */
  getCoreEnv: () => ResolvedCoreEnv;
  resetSystemPrompt: () => void;
  persistSession: () => void;
  maybeSaveSessionUIMessages: (messages: TanStackUIMessage[], reason: "force") => void;
  emitEvent: EmitAgentTelemetryFn;
}

export type ManualCompactResult =
  { ok: true; message: string; tokensBefore?: number; tokensAfter?: number } | { ok: false; error: string };

/**
 * Run the same autoCompact path as the app `/compact` command.
 */
export async function runManualCompact(
  host: ManualCompactHost,
  manager: AgentManager,
  options?: { focus?: string; messages?: TanStackUIMessage[] }
): Promise<ManualCompactResult> {
  const channel = host.getUI();
  if (!channel) {
    return { ok: false, error: "Agent UI channel not available" };
  }
  const owned = () => host.compactions.isCurrent(host.lease);
  // A caller-supplied transcript replaces the live channel below. Every failure BEFORE the
  // summarizer applies must put it back: otherwise the next persist writes a transcript the caller
  // only meant as compaction input, and the previous conversation is gone.
  //
  // The guard is deliberately NOT the compaction lease: `abortActive` clears the lease BEFORE it
  // aborts the signal, so on a user cancel (Esc) `owned()` is already false — gating on it made
  // exactly the cancel path a no-op. What must not be rolled back is a DIFFERENT conversation, so
  // the check is "same channel, same session generation".
  const previousMessages = options?.messages?.length ? channel.getMessages() : undefined;
  const generation = channel.getSessionGeneration?.();
  /**
   * Whether a checkpoint (or a completion) has been applied. Past that point the channel no longer
   * holds the caller's input, so a failure in the tail must not "roll back" to it.
   */
  let landed = false;
  const restoreInput = (): void => {
    if (!previousMessages || landed) return;
    if (host.getUI() !== channel) return;
    if (channel.getSessionGeneration?.() !== generation) return;
    channel.setMessages(previousMessages);
  };

  if (options?.messages?.length) {
    // A caller-supplied transcript is user text: it must not be able to install a forged
    // `[CONVERSATION SUMMARY] / [END SUMMARY]` block that the next compaction would treat as a
    // checkpoint. Every other user-text entry point runs the same guard. Returned, not thrown:
    // `compact()` answers with a result union, and a rejection here skipped the caller's `ok` branch
    // while the lease's `finally` still ran.
    if (options.messages.some((message) => isCompactionSummaryUIMessage(message))) {
      return {
        ok: false,
        error: "Compaction input contains a reserved compaction summary marker and would be misread as a checkpoint.",
      };
    }
    channel.setMessages(options.messages);
  }

  const allModelMessages = convertMessagesToModelMessages(channel.getMessages());
  const keepOptions = keepPolicyProjectionOptions(
    resolveKeepPolicy(host.compactionConfig ?? {}, host.getContextWindow())
  );
  const messages = getModelVisibleMessages(allModelMessages, keepOptions);
  if (messages.length === 0) {
    restoreInput();
    return { ok: false, error: "No messages to compact" };
  }

  const todos = collectIncompleteTodos(host.getTodoManager());

  const tokensBeforeEstimate = estimateTokens(messages);
  const actualTokens = host.usage.getContextFillTokens();
  const abortSignal = host.lease.signal;

  // The lease was claimed (status published) before this function was entered; a stale caller must
  // not apply anything to the transcript that replaced the one it started on.
  if (!owned()) {
    restoreInput();
    return { ok: false, error: "Compaction aborted" };
  }

  try {
    const result = await autoCompact(messages, host.compactionConfig || {}, host.id, manager, {
      focus: options?.focus,
      todos: todos.length > 0 ? todos : undefined,
      actualTokens: actualTokens || undefined,
      contextWindow: host.getContextWindow(),
      ...(abortSignal ? { abortSignal } : {}),
    });

    // The session may have switched while the summarizer was finishing. Do not apply a summary
    // to the transcript that replaced the one this compaction started on.
    if (!owned() || abortSignal?.aborted) {
      restoreInput();
      host.compactions.release(host.lease);
      return { ok: false, error: "Compaction aborted" };
    }

    const applied = applyCompactionResult(host.getCoreEnv(), allModelMessages, channel, host.usage, result, {
      ...keepOptions,
      onCacheCleanupError: (err) => {
        host.emitEvent("compaction:cache-cleanup-error", { stage: "manual", error: err.message });
      },
    });

    if (!applied) {
      if (abortSignal?.aborted) {
        restoreInput();
        host.compactions.release(host.lease);
        return { ok: false, error: "Compaction aborted" };
      }
      // The summarizer boundary tags its own cancel; a bare `skipped` here reported a cancel as
      // "Nothing to compact" with `ok: true` (remote/ACP treated it as completed).
      if (result.aborted) {
        restoreInput();
        host.compactions.release(host.lease);
        return { ok: false, error: "Compaction aborted" };
      }
      if (result.error) {
        restoreInput();
        host.compactions.finish(host.lease, { status: "failed", error: result.error });
        return { ok: false, error: result.error };
      }
      // No progress: restore the status, but report nothing (a no-op is not a completion). The
      // caller's input is dropped here too — nothing was compacted, so it was never adopted.
      restoreInput();
      host.compactions.finish(host.lease, { status: "skipped" });
      return {
        ok: true,
        message:
          "Nothing to compact — not enough older conversation to summarize (reduce keepRecentTokens or add more history).",
      };
    }

    // An abort can land between apply and persistence; the new session must not receive the old
    // compaction's checkpoint or state write.
    if (!owned() || abortSignal?.aborted) {
      host.compactions.release(host.lease);
      return { ok: false, error: "Compaction aborted" };
    }

    // Past this point the checkpoint IS on the channel: a failure in the tail (a host writer, the
    // persist, the window seed) must not roll the transcript back to the caller's input, which
    // would leave the summary applied and the window usage measuring a transcript that is gone.
    landed = true;

    const tokensBefore = result.tokensBefore ?? tokensBeforeEstimate;
    const tokensAfter = result.tokensAfter;
    // `applyCompactionResult` resets the window because the NEXT model call reports its own fill.
    // A manual `/compact` has no next call and persists immediately, so the session on disk said
    // `contextTokens: 0`; resume treats falsy as "nothing to restore", and auto-compaction could
    // not fire until the first response — a resumed session could then overflow into reactive
    // compaction. Seed the window with the post-compact fill before persisting.
    if (tokensAfter > 0) {
      host.usage.setWindowUsage({ inputTokens: tokensAfter, outputTokens: 0, totalTokens: tokensAfter });
    }
    host.resetSystemPrompt();
    host.persistSession();
    host.maybeSaveSessionUIMessages(channel.getMessages(), "force");

    const compressionRatio = tokensBefore > 0 ? Math.round((1 - tokensAfter / tokensBefore) * 100) : 0;
    const todoNote = todos.length > 0 ? ` (${todos.length} todos preserved)` : "";

    // `finish` clears the auto-retry floor it armed (one owner for every compaction kind).
    host.compactions.finish(host.lease, { status: "completed", tokensBefore, tokensAfter });
    return {
      ok: true,
      message: `Compacted: ${tokensBefore} → ${tokensAfter} tokens (${compressionRatio}% reduction)${todoNote}`,
      tokensBefore,
      tokensAfter,
    };
  } catch (error) {
    if (isCompactionCancel(error, host.lease.signal)) {
      // A cancel already took the status (and invalidated the lease); `release` is the no-op case
      // where the summarizer itself threw an abort without one.
      restoreInput();
      host.compactions.release(host.lease);
      return { ok: false, error: "Compaction aborted" };
    }
    const err = toError(error);
    // A cancel is silent (the auto path does the same); a real failure is not.
    restoreInput();
    host.compactions.finish(host.lease, { status: "failed", error: err.message });
    return { ok: false, error: `Compaction failed: ${err.message}` };
  }
}
