/**
 * Repeat-tool-call reminder — the middleware half of a condition + counter reminder.
 *
 * The decision and the text live in `agent/turn-context/reminder/repeat-reminder.ts`, next
 * to the todo nag, because both ask the window the same question. This module only does
 * what a middleware owns: resolve the section against the wire it was handed, then deliver
 * it through the shared synthetic-injection path (channel + wire in sync, persisted).
 */

import { resolveRepeatReminder } from "../../agent/turn-context/reminder";
import { captureSessionStaleness } from "../../agent/turn-context/session-staleness.js";
import { injectSyntheticMessages, nextSyntheticNonce } from "../../agent/turn-context/synthetic-injection.js";
import { TURN_CONTEXT_KINDS, formatContextSectionUserContent } from "../../agent/turn-context/turn-context-message.js";
import { defineMiddleware } from "../../runtime-types/middleware-phase.js";
import { utf8ByteLength } from "../../utils/bytes.js";

import type { AgentUIChannel } from "../../agent/ui/ui-channel.js";
import type { EmitAgentTelemetryFn } from "../telemetry/emit-agent-telemetry.js";
import type { ChatMiddleware, ModelMessage, UIMessage } from "@tanstack/ai";

export interface RepeatReminderMiddlewareDeps {
  /** Consecutive-repeat counts that trigger a reminder (default `DEFAULT_REPEAT_THRESHOLDS`). */
  thresholds?: number[];
  /** Tools that never count (default `DEFAULT_REPEAT_EXCLUDED_TOOLS`). */
  excludeTools?: string[];
  /** Max characters of the repeated arguments quoted in the detailed reminder. */
  argumentsPreviewChars?: number;
  /** Live access to the UI channel (to persist the synthetic reminder). */
  getUIChannel: () => AgentUIChannel | undefined;
  /** True while a session switch (unload → load) is in progress. */
  isSessionSwitching?: () => boolean;
  /** Persist the updated UI messages (no-op for subagents without a session store). */
  persistMessages: (next: UIMessage[]) => void;
  /** Timeline sink for the `context:inject` diagnostic row. */
  emitEvent?: EmitAgentTelemetryFn;
}

/**
 * Add-run loop hygiene: nudge the model out of identical tool-call loops.
 *
 * Runs on every model call and reads the loop straight off the wire, so a retry, an aborted
 * run, a compaction cut or a restore all produce the same answer. With no channel the nudge
 * is wire-only (transient), by the same contract as turn context.
 */
export function createRepeatReminderMiddleware(deps: RepeatReminderMiddlewareDeps): ChatMiddleware {
  return defineMiddleware("tools", {
    name: "repeat-reminder",
    onConfig: async (_ctx, config) => {
      const messages = config.messages as ModelMessage[];
      // Same staleness rule as the turn-context middleware (see the todo nag for why).
      const isStaleSession = captureSessionStaleness(deps.getUIChannel(), deps.isSessionSwitching);
      const resolved = resolveRepeatReminder(messages, {
        thresholds: deps.thresholds,
        excludeTools: deps.excludeTools,
        previewChars: deps.argumentsPreviewChars,
      });
      if (!resolved) return {};

      const content = formatContextSectionUserContent(resolved.section);
      // The kind is shared with the todo nag; the nonce only has to make the id unique, so an
      // identical chain at the same count in a later turn still lands as a new message.
      const kind = TURN_CONTEXT_KINDS.reminder;
      const ui = deps.getUIChannel();
      if (isStaleSession()) return {};
      if (!ui) {
        // No channel: transient wire-only injection (still a new array).
        deps.emitEvent?.("context:inject", {
          source: "repeat-reminder",
          kinds: [kind],
          bytes: utf8ByteLength(content),
          reason: "counter",
        });
        return { messages: [...messages, { role: "user", content }] };
      }

      const { messages: next, injected } = injectSyntheticMessages(
        messages,
        [{ kind, content, nonce: nextSyntheticNonce(ui.getMessages(), kind) }],
        { ui, persist: deps.persistMessages }
      );
      if (injected.length > 0) {
        deps.emitEvent?.("context:inject", {
          source: "repeat-reminder",
          kinds: [kind],
          bytes: utf8ByteLength(content),
          reason: "counter",
        });
      }
      return { messages: next };
    },
  });
}
