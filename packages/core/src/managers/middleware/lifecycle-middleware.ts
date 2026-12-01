/**
 * Run lifecycle middleware — usage tracking and stream side-effects.
 *
 * Status transitions live in {@link createStatusMiddleware}.
 * Turn-level finalization (`finalizeRun`: clear turn context, `agent:stop`, memory extract)
 * is owned by {@link AgentChatController.pumpToolPhases} / detached runners — not per-`chat()` finish.
 */

import { defineMiddleware } from "../../runtime-types/middleware-phase.js";
import { extractTanStackProvider, extractTanStackUsage } from "../../runtime-types/token-usage.js";

import type { ToolRunContext } from "../../agent/runner/run-context.js";
import type { ModelPricing } from "../../models/types.js";
import type { UsageTracker } from "../../runtime-types";
import type { AgentIterationState } from "../../runtime-types/session-payloads.js";
import type { TokenUsage } from "../../runtime-types/token-usage.js";
import type { EmitAgentTelemetryFn } from "../telemetry/emit-agent-telemetry.js";
import type { ChatMiddleware } from "@tanstack/ai";

// ============================================================================
// Lifecycle middleware
// ============================================================================

/**
 * Provider id from the `provider/model` model-id convention
 * ("deepseek/deepseek-v4-flash-0731" → "deepseek"). The runtime pipeline never
 * surfaces a provider name — the OpenAI-base adapters map only token fields and
 * `rebuildTokenUsage` folds AG-UI `SpecTokenUsage[]` into a single object before
 * `onUsage` — so the model prefix is the only reliable source. Returns undefined
 * for bare model ids (no `/`).
 */
function providerFromModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : undefined;
}

export interface LifecycleMiddlewareDeps {
  usage: UsageTracker;
  getPricing: () => ModelPricing | null | undefined;
  /** The first reasoning chunk of a turn: the run-scoped turn it belongs to and the model. */
  onThinking?: (info: { iteration: number; model?: string }) => void;
  emitEvent?: EmitAgentTelemetryFn;
  /** Global usage-history hook: record each model iteration's tokens + cost. */
  recordUsage?: (input: { model?: string; usage: TokenUsage; costUsd: number; priced: boolean }) => void;
  /** Effective agent-loop budget for this run (surfaced as the iteration ceiling). */
  maxIterations?: number;
  /** Called at the start of each model iteration with 1-based progress. */
  onIteration?: (state: AgentIterationState) => void;
  /**
   * Identity of the owning user turn. `firstOutput` is per turn, not per `chat()`: a restart-style
   * retry (429, capability strip, reactive compact) re-enters the engine, and the first output of the
   * retried attempt is still the turn's first output.
   */
  getRunToken?: () => unknown;
  /**
   * Whether the attempt that just stopped is being retried/continued.
   *
   * TanStack ≥ 1.4.1 runs `onFinish` when the consumer stops at `RUN_FINISHED` (the max_tokens
   * break). 1.4.0 ran nothing there, and this row reports ONE request — the replacement attempt
   * emits its own, so a row for the abandoned attempt would be a duplicate of the same turn.
   */
  isAttemptRecovering?: () => boolean;
}

export function createLifecycleMiddleware(deps: LifecycleMiddlewareDeps): ChatMiddleware<ToolRunContext> {
  let thinkingEmitted = false;
  let startTime = 0;
  // Per-round timer: reset on each RUN_STARTED so tok/s counts only pure model
  // time (tool execution between rounds is excluded from the denominator).
  let roundStart = 0;
  // Per-call observability captured for the `llm:response` timeline entry.
  let firstTokenAt = 0;
  let lastModel: string | undefined;
  let lastProvider: string | undefined;
  let lastRoundUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  } = { inputTokens: 0, outputTokens: 0 };
  let lastIteration = 0;
  /**
   * Model turns seen since the run token last changed — the index `iteration` and `turn:start`
   * report.
   *
   * Counted in `onIteration`, the only hook that fires exactly once per model call. Neither of the
   * two alternatives works: `ctx.iteration` is the ENGINE's counter and is 0 at `onStart` (upstream
   * assigns it in `beforeModel`, after `runOnStart`), and counting `onStart` would count *chats* —
   * a pump starts one chat per tool phase, so it happens to match, while a worker's single chat
   * with many iterations would report 1 forever.
   *
   * Consequence worth knowing: a restart-style retry (429 / capability strip / reactive compact) is
   * another model call and takes the next index. `agent:retry` is the event that marks it.
   */
  let turnsInRun = 0;
  /** Model calls this ONE `chat()` covered (1 for a pump, N for a worker's loop). */
  let chatIterations = 0;
  let turnsRunToken: unknown;
  let lastRoundElapsedMs = 0;
  let lastReasoningTokens = 0;
  let lastCostUsd = 0;
  // Turn/message boundary state (see `turn:end` / `message:*` in the event registry).
  let turnIndex = 0;
  let turnToolCalls = 0;
  let turnClosed = false;
  /** Whether `turn:start` was emitted for the current chat (it is emitted per model call). */
  let turnOpen = false;
  let runFirstOutput = false;
  let runToken: unknown;
  let messageStarted = false;
  let messageId = "";
  let messageFirstOutput = false;
  let messageToolCalls = 0;

  return defineMiddleware("observe", {
    name: "lifecycle",
    onIteration: (_ctx, info) => {
      // This — not `onStart` — is the turn boundary: `onStart` fires once per `chat()` while this
      // fires once per model call, so the index here is the run-scoped one.
      // One read: the run token is the same value for both the turn counter and `firstOutput`.
      const token = deps.getRunToken?.() ?? null;
      if (token !== turnsRunToken) {
        turnsRunToken = token;
        turnsInRun = 0;
      }
      turnsInRun += 1;
      chatIterations += 1;
      lastIteration = turnsInRun;
      const index = turnsInRun;
      // Progress keeps the ENGINE's 0-based counter: `max` is that engine's budget, so a run-scoped
      // index would report `60/50` for a turn that crossed tool phases.
      deps.onIteration?.({ current: info.iteration + 1, max: deps.maxIterations ?? 0 });
      turnIndex = index;
      turnToolCalls = 0;
      turnClosed = false;
      messageStarted = false;
      messageId = "";
      messageToolCalls = 0;
      // Per-user-turn identity for `firstOutput` (a retried attempt keeps the same run id).
      if (token !== runToken) {
        runToken = token;
        runFirstOutput = false;
      }
      deps.emitEvent?.("turn:start", { turnIndex: index, chatMaxIterations: deps.maxIterations ?? 0 });
      turnOpen = true;
    },
    onStart: (ctx) => {
      thinkingEmitted = false;
      // One chat can cover many model calls (a worker's loop); `llm:response` reports the count.
      chatIterations = 0;
      startTime = Date.now();
      roundStart = startTime;
      firstTokenAt = 0;
      lastModel = ctx.model;
      // Reset here too: this request announces turn 1 of a new run, but the counter still holds the
      // previous run's total until the first `onIteration` of this chat.
      const requestToken = deps.getRunToken?.() ?? null;
      if (requestToken !== turnsRunToken) {
        turnsRunToken = requestToken;
        turnsInRun = 0;
      }
      // The turn this chat is about to run. Assigning it here (not only in `onIteration`) is what
      // keeps a chat that ends BEFORE its first iteration honest: early termination, a pending tool
      // phase and the upstream error path all reach `onFinish` without an iteration, and the
      // response would otherwise report the previous turn's number.
      lastIteration = turnsInRun + 1;

      deps.emitEvent?.("llm:request", {
        model: ctx.model,
        // Sticky from the previous iteration; falls back to the model-id prefix
        // for the first request of a run (usage never carries a provider here —
        // see {@link providerFromModel}).
        provider: lastProvider ?? providerFromModel(ctx?.model),
        // The turn this request is about to run: `onIteration` fires after `onStart` (upstream
        // runs `runOnStart` once per chat, before its first iteration), so the counter still holds
        // the previous turn's value here. `llm:response` reports the index the turn actually got.
        turnIndex: turnsInRun + 1,
        messagesCount: ctx.messages.length,
        toolsCount: ctx.toolNames?.length ?? 0,
      });
    },
    onChunk: (ctx, chunk) => {
      // TanStack fires RUN_STARTED once per model iteration (each LLM stream),
      // so this marks the start of a new round for per-round timing.
      if (chunk.type === "RUN_STARTED") {
        roundStart = Date.now();
        firstTokenAt = 0;
      }

      if (
        !thinkingEmitted &&
        (chunk.type === "REASONING_MESSAGE_START" || chunk.type === "REASONING_MESSAGE_CONTENT")
      ) {
        thinkingEmitted = true;
        if (!firstTokenAt) firstTokenAt = Date.now();
        deps.onThinking?.({ iteration: lastIteration, ...(lastModel ? { model: lastModel } : {}) });
      }

      // ---- assistant message boundaries ----
      if (
        chunk.type === "TEXT_MESSAGE_START" ||
        chunk.type === "REASONING_MESSAGE_START" ||
        chunk.type === "TOOL_CALL_START"
      ) {
        if (!messageStarted) {
          messageStarted = true;
          messageId =
            (chunk as { messageId?: string }).messageId ??
            (ctx as { currentMessageId?: string } | undefined)?.currentMessageId ??
            `turn-${turnIndex}`;
          messageFirstOutput = !runFirstOutput;
          runFirstOutput = true;
          deps.emitEvent?.("message:start", {
            role: "assistant",
            messageId,
            firstOutput: messageFirstOutput,
          });
        }
      }
      if (chunk.type === "TOOL_CALL_START") {
        turnToolCalls += 1;
        messageToolCalls += 1;
      }
      if (chunk.type === "RUN_FINISHED") {
        // A turn paused for approval / `ask_user` gets a second, interrupt-shaped RUN_FINISHED for the
        // same iteration. Closing twice would report a suspended turn as finished.
        if (turnClosed) return chunk;
        // A chat can end before its first model call (early termination, a pending tool phase, a
        // failed start). It never opened a turn, so there is nothing to close — emitting here used
        // the PREVIOUS turn's index (0 for the first) and produced a `turn:end` with no `turn:start`.
        if (!turnOpen) return chunk;
        turnClosed = true;
        turnOpen = false;
        const finishReason = (chunk as { finishReason?: string }).finishReason ?? null;
        deps.emitEvent?.("turn:end", { turnIndex, finishReason, toolCalls: turnToolCalls });
        if (messageStarted) {
          deps.emitEvent?.("message:end", {
            role: "assistant",
            messageId,
            firstOutput: messageFirstOutput,
            toolCalls: messageToolCalls,
            finishReason,
          });
          messageStarted = false;
        }
      }

      if (!firstTokenAt && chunk.type === "TEXT_MESSAGE_CONTENT") {
        firstTokenAt = Date.now();
      }

      return chunk;
    },
    onUsage: (ctx, usage) => {
      const parsed = extractTanStackUsage(usage);
      lastRoundUsage = parsed;
      // AG-UI SpecTokenUsage[] entries carry a provider; keep the extractor as
      // the preferred source (future-proof) and fall back to the model prefix.
      lastProvider = extractTanStackProvider(usage) ?? providerFromModel(ctx?.model) ?? lastProvider;
      const pricing = deps.getPricing();
      deps.usage.updateWindowUsage(parsed, pricing);
      // onUsage fires once per model iteration (each RUN_FINISHED). Record this
      // round's wall-clock (since RUN_STARTED) + output tokens independently so
      // multi-iteration runs accumulate an accurate aggregate tok/s. Falls back
      // to the run start for rounds that never saw a RUN_STARTED.
      const roundElapsed = Date.now() - roundStart;
      deps.usage.addLlmCall(roundElapsed, parsed.outputTokens);
      lastRoundElapsedMs = roundElapsed;
      lastReasoningTokens = deps.usage.getLastCallReasoningTokens();
      lastCostUsd = deps.usage.getLastCallCostUsd();
      // `priced` is the fact `costUsd` cannot carry: 0 is also a real price (a local model).
      deps.recordUsage?.({
        model: ctx.model ?? lastModel,
        usage: parsed,
        costUsd: lastCostUsd,
        priced: pricing != null,
      });
    },
    onFinish: (_ctx, info) => {
      if (deps.isAttemptRecovering?.()) return;
      // Rounds are already recorded per-iteration in onUsage; nothing to add
      // here. Emit telemetry with the overall run duration.
      // This ROW is one request. `window.outputTokens` accumulates across iterations/turns, so
      // pairing it with the last sample's input/cache described no real call; report the last
      // round's own numbers (the window totals stay on the usage channel).
      deps.emitEvent?.("llm:response", {
        model: lastModel,
        provider: lastProvider,
        turnIndex: lastIteration,
        // How many model calls this ONE chat covered. 1 for a tool-phase pump, N for a worker's
        // single-chat loop — without it a 50-iteration subagent looked like one call.
        chatIterations,
        finishReason: info.finishReason ?? undefined,
        inputTokens: lastRoundUsage.inputTokens,
        outputTokens: lastRoundUsage.outputTokens,
        cacheReadTokens: lastRoundUsage.cacheReadTokens ?? 0,
        cacheWriteTokens: lastRoundUsage.cacheWriteTokens ?? 0,
        reasoningTokens: lastReasoningTokens,
        costUsd: lastCostUsd,
        roundElapsedMs: lastRoundElapsedMs,
        firstTokenMs: firstTokenAt > 0 ? firstTokenAt - roundStart : undefined,
        durationMs: Date.now() - startTime,
      });
    },
  });
}
