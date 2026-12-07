/**
 * Apply a successful compaction result onto the UI channel.
 * Shared by auto-compaction middleware and CLI `/compact`.
 */

import { convertMessagesToModelMessages } from "@tanstack/ai";

import { toError } from "../../utils/errors.js";
import { cleanupOrphanedToolCache } from "../tools/shared/cache/tool-output-cache.js";
import { appendChannelMessages } from "../ui/channel-write.js";

import { extractCompactionSummaryBody } from "./compaction-summary.js";
import { deriveKeepRecentTokens } from "./keep-policy.js";
import { createCompactionSummaryUIMessage, getModelVisibleMessages } from "./message-chain-projection.js";
import { DEFAULT_SUMMARIZATION_CONTEXT_WINDOW } from "./summarization-budget.js";
import { estimateMessageTokens } from "./token-estimator.js";

import type { CompactionResult } from "./types.js";
import type { ResolvedCoreEnv } from "../../env";
import type { UsageTracker } from "../../runtime-types/hosts.js";
import type { AgentUIChannel } from "../ui/ui-channel.js";
import type { ModelMessage } from "@tanstack/ai";

export interface ApplyCompactionResultOptions {
  /** Called if orphaned tool-cache cleanup fails (non-fatal). */
  onCacheCleanupError?: (error: Error) => void;
  /** Token-budget keep policy (derived from the shared default window when unset). */
  keepRecentTokens?: number;
}

/**
 * Append a compaction summary checkpoint to the UI channel, reset window usage,
 * and clean orphaned tool-output caches for messages no longer on the wire.
 *
 * @returns true if result was applied; false if nothing to apply
 */
export function applyCompactionResult(
  env: ResolvedCoreEnv,
  _messages: ModelMessage[],
  channel: AgentUIChannel,
  usage: UsageTracker,
  result: CompactionResult,
  options?: ApplyCompactionResultOptions
): boolean {
  if (!result.compacted || !result.summary) {
    return false;
  }

  // The anchor travels WITH the checkpoint: the producer's own budget wins over the policy resolved
  // here, because only the producer knows which tail it actually kept (the reactive path resolves a
  // different number from the same session).
  const keepRecentTokens =
    result.keepRecentTokens ??
    options?.keepRecentTokens ??
    deriveKeepRecentTokens(DEFAULT_SUMMARIZATION_CONTEXT_WINDOW);
  const summaryUI = createCompactionSummaryUIMessage(result.summary, undefined, { keepRecentTokens });
  // Single safe channel-append entry (shared with synthetic injection): dedupes
  // by stable id, appends at the tail, and emits the same channel write path.
  appendChannelMessages(channel, [summaryUI]);
  usage.resetWindow();
  // Seed the window with the post-compact fill. The NEXT model call reports its own reading, but a
  // turn that ends before that call (Esc, an immediate stream failure, `/compact` persisting right
  // away) would persist `contextTokens: 0`, and resume treats falsy as "nothing to restore" — the
  // footer reads 0% and auto-compaction cannot fire until a response lands. Doing it HERE gives the
  // auto and manual paths one owner instead of the manual one alone (the auto path had the bug).
  if (result.tokensAfter > 0) {
    usage.setWindowUsage({ inputTokens: result.tokensAfter, outputTokens: 0, totalTokens: result.tokensAfter });
  }

  // Orphan cleanup must use post-append chronology (summary at end changes the wire window).
  const chronologic = convertMessagesToModelMessages(channel.getMessages());
  const visible = getModelVisibleMessages(chronologic, { keepRecentTokens });
  const visibleToolIds = collectToolCallIds(visible);
  const orphanCut = findOrphanedToolCut(chronologic, visibleToolIds);
  if (orphanCut > 0) {
    cleanupOrphanedToolCache(env, chronologic, orphanCut).catch((err) => {
      const error = toError(err);
      options?.onCacheCleanupError?.(error);
    });
  }

  return true;
}

/**
 * Apply reactive compaction: append the summary message onto the channel.
 * Tail continuity comes from in-chain look-back projection (not compactIndex).
 */
export function applyReactiveCompactionResult(
  env: ResolvedCoreEnv,
  messages: ModelMessage[],
  channel: AgentUIChannel,
  usage: UsageTracker,
  compactedMessages: ModelMessage[],
  options?: ApplyCompactionResultOptions
): boolean {
  if (compactedMessages.length === 0) return false;

  const summaryMsg = compactedMessages[0];
  if (!summaryMsg || summaryMsg.role !== "user") return false;

  const text =
    typeof summaryMsg.content === "string"
      ? summaryMsg.content
      : Array.isArray(summaryMsg.content)
        ? summaryMsg.content
            .map((part) => (part.type === "text" && "content" in part ? String(part.content) : ""))
            .join("")
        : "";

  // Strip markers if present — createCompactionSummaryUIMessage re-wraps.
  const body = extractCompactionSummaryBody(text);
  if (!body) return false;

  // Seed the window with the post-compact fill, exactly as the auto/manual path does. Reactive used
  // to pass 0, so `applyCompactionResult` skipped `setWindowUsage` (it only seeds a positive fill):
  // a retry that failed in the same turn then persisted `contextTokens: 0`, and resume treats falsy
  // as "nothing to restore" — the footer read 0% and auto-compaction could not fire until a later
  // response landed. The estimate is the summary plus the tail that survived, which is what the
  // next projection will actually send.
  const tokensAfter = compactedMessages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);

  return applyCompactionResult(
    env,
    messages,
    channel,
    usage,
    {
      compacted: true,
      tokensBefore: 0,
      tokensAfter,
      type: "reactive",
      summary: body,
    },
    options
  );
}

function collectToolCallIds(messages: ModelMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (msg.role === "tool" && msg.toolCallId) ids.add(msg.toolCallId);
  }
  return ids;
}

/**
 * Index just past the LAST tool result whose call id is not in the kept window.
 *
 * The kept window is the TAIL of the chronology, so the orphaned results are the HEAD prefix.
 * Returning the FIRST orphan (+1) made `cleanupOrphanedToolCache` treat every later prefix result
 * as still visible: only the first spilled file of a compaction was ever collected, and the rest
 * waited for the 7-day age sweep. Taking the last one spans the whole prefix. Under-deleting is
 * still possible (an id reused inside the kept window makes its older result "visible"), and that
 * is the safe direction.
 *
 * Exported for `validate:tool-output-cache` — the unit it pins is the boundary itself, and the
 * end-to-end path only surfaces it through file deletion.
 */
export function findOrphanedToolCut(messages: ModelMessage[], visibleToolIds: Set<string>): number {
  let cut = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "tool" && msg.toolCallId && !visibleToolIds.has(msg.toolCallId)) {
      cut = i + 1;
    }
  }
  return cut;
}
