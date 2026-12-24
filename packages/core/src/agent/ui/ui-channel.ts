/* eslint-disable max-lines -- UI transcript channel: stream chunk processing, approval/tool result
   projection, retained bus wiring and turn-start marking all write the same chronological message
   SoT and share its ordering rules. Extracted pieces: duplicate-tool-calls.ts (reused-id result
   targeting), turn-start-marker.ts (wake turn mark), channel-write.ts (shared channel mutations),
   stream/* (chunk/text/suppression helpers). */
/**
 * TanStack StreamProcessor wrapper for subagent preview and non-useChat consumers.
 */

import { StreamProcessor } from "@tanstack/ai";

import { deliverContained } from "../../utils/contained-report.js";
import { generateId } from "../../utils/generate-id.js";
import { parseToolInput } from "../../utils/parse-tool-arguments.js";
import { applyToolApprovalDecision, applyToolDenialReason, approvalStamp } from "../stream/apply-tool-denial-reason.js";
import { stripEmptyAssistantShells } from "../stream/empty-assistant-shell.js";
import { type TaskSummaryStreamState } from "../stream/extract-assistant-text.js";
import { isToolCallPart, isToolPart } from "../stream/message-parts.js";
import { throwOnRunError } from "../stream/stream-errors.js";
import { shouldSuppressMessagesSnapshot } from "../stream/suppress-messages-snapshot.js";
import { shouldSuppressReplayedToolChunk } from "../stream/suppress-replayed-tool-chunks.js";
import { shouldSuppressStaleTextChunk } from "../stream/suppress-stale-text-chunks.js";
import { agentStreamKey, type AgentStreamHub } from "../stream-hub";
import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";
import { getBuiltinToolPresentation } from "../tools/presentation/builtin.js";
import { computeToolDisplay } from "../tools/presentation/compute-display.js";
import { isContextUIMessage } from "../turn-context/turn-context-message.js";

import {
  attachResultAtOccurrence,
  attachResultToLastCall,
  countToolCallOccurrences,
  hasDuplicateToolCall,
  patchLastToolCall,
  type PatchableMessage,
  type PatchableToolCallPart,
} from "./duplicate-tool-calls.js";
import { withTurnStartMark } from "./turn-start-marker.js";

import type { AgentEventBus } from "../agent-event-bus";
import type { ToolDisplayPayload, ToolPresentation } from "../tools/presentation/types.js";
import type { StreamChunk, StreamProcessorEvents, UIMessage as TanStackUIMessage, ContentPart } from "@tanstack/ai";

// ============================================================================
// Types
// ============================================================================

export type UIApprovalRequest =
  NonNullable<StreamProcessorEvents["onApprovalRequest"]> extends (args: infer A) => void ? A : never;

export type UICustomEventListener = NonNullable<StreamProcessorEvents["onCustomEvent"]>;

export interface AgentUIChannelOptions {
  initialMessages?: TanStackUIMessage[];
  onApprovalRequest?: (request: UIApprovalRequest) => void;
  onCustomEvent?: UICustomEventListener;
}

export interface ConsumeRunOptions {
  stream: AsyncIterable<StreamChunk>;
  /** Parent task tool call ID — summary text streams via {@link summaryHub}. */
  parentTaskToolCallId?: string;
  /**
   * Parent agent's summary stream hub. When set with task or compact ids,
   * TEXT deltas are appended after the stream is unlocked (begin_summary or compact).
   */
  summaryHub?: AgentStreamHub;
  /** Compact stream id when this run produces a compact summary. */
  compactId?: string;
  /** Phase label for the compact banner (multi-pass compaction). */
  compactLabel?: string;
  /**
   * Compaction run identity. When set and the hub snapshot already carries the
   * same epoch, this pass APPENDS to the existing stream instead of resetting.
   */
  compactEpoch?: string;
  /**
   * Hub generation captured when the producer started. A producer that began before a session
   * switch must not recreate a task/compact stream after `clearAll()`.
   */
  summaryGeneration?: number;
  onUpdate?: (messages: TanStackUIMessage[]) => void;
  /**
   * Extra staleness check for the run that produced this stream, evaluated per chunk alongside the
   * session generation.
   *
   * The generation only moves on a session switch COMMIT, so a run that was aborted (`Esc`) while a
   * tool was still resolving kept writing chunks into the channel AFTER the finalize + persist —
   * in-memory rows the disk never got, and a UI that disagreed with the session file. The caller
   * that owns the run token answers "is this run still current?".
   */
  isStale?: () => boolean;
}

type ApprovalListener = (request: UIApprovalRequest) => void;

function readToolCallName(chunk: StreamChunk): string | undefined {
  return chunk.type === "TOOL_CALL_START" ? chunk.toolCallName : undefined;
}

/**
 * Decision timestamp the patch put on the tool-call part carrying `approvalId`.
 *
 * Read from the array we just patched — never from the engine — so the value is
 * ours by construction: the engine keeps it only so the UI snapshot and the
 * persisted log agree, and `touchToolPart`/`setMessages` merge (never rebuild)
 * parts. `undefined` when no tool call carries `approvalId`.
 */
function findApprovalDecisionTime(messages: TanStackUIMessage[], approvalId: string): number | undefined {
  // Approval ids are request-scoped (`call_0` is reused across turns), so scan from the END and
  // read the live part. Starting at the first match stamped a NEW decision with an old turn's
  // timestamp (or dropped the caller's `decidedAt` when that old part had none).
  for (let m = messages.length - 1; m >= 0; m -= 1) {
    const message = messages[m];
    if (message.role !== "assistant") continue;
    for (let p = message.parts.length - 1; p >= 0; p -= 1) {
      const part = message.parts[p];
      if (!isToolCallPart(part) || part.approval?.id !== approvalId) continue;
      return approvalStamp(part.approval);
    }
  }
  return undefined;
}

function readTextMessageId(chunk: StreamChunk): string | undefined {
  if (chunk.type !== "TEXT_MESSAGE_START") return undefined;
  const record = chunk as { messageId?: string };
  return typeof record.messageId === "string" && record.messageId.length > 0 ? record.messageId : undefined;
}

function readTextDelta(chunk: StreamChunk): string | undefined {
  if (chunk.type !== "TEXT_MESSAGE_CONTENT") return undefined;
  const record = chunk as { delta?: unknown };
  return typeof record.delta === "string" ? record.delta : undefined;
}

// ============================================================================
// AgentUIChannel
// ============================================================================

/**
 * Converts agent run streams into observable TanStack {@link UIMessage} snapshots.
 * InteractiveChat and Worker UI runs attach this via `ensureUIChannel` / `runAgentOnce`.
 */
export class AgentUIChannel {
  private readonly processor: StreamProcessor;
  /** Unified event bus for the owning agent (session `messages` projection). */
  private eventBus?: AgentEventBus;
  private retainDisposer?: () => void;
  private toolPresentationResolver: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation;
  private builtinToolResolver?: (name: string) => boolean;

  /** @internal Attach the agent's scoped unified event bus. */
  setEventBus(bus: AgentEventBus): void {
    if (this.eventBus === bus && this.retainDisposer) return;
    this.retainDisposer?.();
    this.retainDisposer = undefined;
    this.eventBus = bus;
    this.retainDisposer = bus.retain("session:messages", () => [...(this.getMessages() ?? [])] as never);
  }
  detachEventBus(): void {
    this.retainDisposer?.();
    this.retainDisposer = undefined;
    this.eventBus = undefined;
  }

  /** @internal Bind this channel to its owning agent's tool presentations. */
  setToolPresentationResolver(resolver: (name: string) => ToolPresentation | undefined): void {
    this.toolPresentationResolver = resolver;
  }

  /** @internal Whether the live tool under `name` is still the seeded built-in. */
  setToolBuiltinResolver(resolver: (name: string) => boolean): void {
    this.builtinToolResolver = resolver;
  }

  /** Resolve a tool presentation through the owning agent, with the global registry as fallback. */
  resolveToolPresentation(name: string): ToolPresentation | undefined {
    return this.toolPresentationResolver(name);
  }

  /** Whether the built-in inline summary may describe this tool (not an extension shadow). */
  canRenderWithBuiltin(name: string): boolean {
    return this.builtinToolResolver?.(name) ?? true;
  }
  private readonly approvalListeners = new Set<ApprovalListener>();
  private readonly customEventListeners = new Set<UICustomEventListener>();
  private parentTaskToolCallId?: string;
  private summaryHub?: AgentStreamHub;
  private compactId?: string;
  private compactLabel?: string;
  private compactEpoch?: string;
  private summaryGeneration?: number;
  private activeSummaryKey?: string;
  private onUpdate?: (messages: TanStackUIMessage[]) => void;
  private summaryStreamState: TaskSummaryStreamState = { summaryPhaseUnlocked: false };
  /**
   * Message ids whose TEXT must be suppressed: the run-boundary snapshot (ids that already existed
   * when the run started) plus any failed-attempt id dropped mid-run. Late/replayed TEXT chunks
   * referencing these must be dropped (see shouldSuppressStaleTextChunk): TanStack >= 0.53
   * `resumeAssistantState` would otherwise reopen the completed assistant row and append to it.
   * Refreshed at every run boundary (consumeRun / setMessages / clearMessages); the ONE mid-run
   * addition is `discardFailedAttemptText`, so a late chunk from the dead attempt cannot recreate the
   * row that was just removed.
   */
  private historicalMessageIds: Set<string> = new Set();
  /**
   * Session generation. `clearMessages` (and a restore, through
   * {@link advanceSessionGeneration}) advances it so a run that started before a
   * session switch cannot append its late chunks to the new transcript.
   */
  private sessionGeneration = 0;
  /**
   * Monotonic owner id for the active `consumeRun`. A force-submit starts a new run on the SAME
   * session generation, so generation equality cannot tell an abandoned stream whose late result
   * must be ignored from the live one.
   */
  private streamRunSeq = 0;
  /** Active agent-loop turn assistant message (per-turn streaming scope). */
  private currentTurnMessageId?: string;
  /** The next materialized assistant message OPENS a turn (a wake has no user message). */
  private pendingTurnStart = false;
  /** Monotonic revision bumped on every messages change (wire projection cache). */
  private revision = 0;

  /** Channel generation for cheap wire-projection fingerprints. */
  getRevision(): number {
    return this.revision;
  }

  /** Current session generation captured by a run before it starts. */
  getSessionGeneration(): number {
    return this.sessionGeneration;
  }

  /** Invalidate chunks from runs belonging to the session being left (restore/new). */
  advanceSessionGeneration(): void {
    this.sessionGeneration += 1;
  }

  constructor(options: AgentUIChannelOptions = {}) {
    if (options.initialMessages?.length) {
      this.historicalMessageIds = new Set(options.initialMessages.map((message) => message.id));
    }
    this.processor = new StreamProcessor({
      initialMessages: options.initialMessages,
      events: {
        onMessagesChange: (messages) => this.handleMessagesChange(messages),
        onApprovalRequest: (request) => {
          options.onApprovalRequest?.(request);
          for (const listener of this.approvalListeners) {
            // Contained like every other dispatcher (see `utils/contained-report.ts`): the local
            // `catch {}` was the one listener path with no report and no async handling, so a
            // broken subscriber vanished and an async one became an unhandled rejection.
            deliverContained(listener, [request]);
          }
        },
        onCustomEvent: (eventType, data, context) => {
          options.onCustomEvent?.(eventType, data, context);
          for (const listener of this.customEventListeners) {
            deliverContained(listener, [eventType, data, context]);
          }
        },
      },
    });
  }

  getMessages(): TanStackUIMessage[] {
    return this.processor.getMessages();
  }

  setMessages(messages: TanStackUIMessage[]): void {
    this.processor.setMessages(messages);
    this.historicalMessageIds = new Set(messages.map((message) => message.id));
  }

  /** Clear an armed wake-turn mark at a transcript restore/adopt boundary (never on mid-run patches). */
  clearPendingTurnStart(): void {
    this.pendingTurnStart = false;
  }

  /** Copy-on-write processor patch that does NOT refresh the run-boundary snapshot (`historicalMessageIds`). */
  patchMessages(messages: TanStackUIMessage[]): void {
    this.processor.setMessages(messages);
  }

  clearMessages(): void {
    // The session generation advances at the lease commit, not here: the switch owns the boundary,
    // and advancing in both places would make the generation skip a value.
    this.processor.clearMessages();
    this.historicalMessageIds = new Set();
    this.pendingTurnStart = false;
  }

  addUserMessage(content: string | ContentPart[], id?: string): TanStackUIMessage {
    return this.processor.addUserMessage(content, id);
  }

  /**
   * Record an approval decision on the channel: decision status, denial reason,
   * and the decision timestamp (the single time value shared by the log and the
   * in-memory approval table). Returns the decision time.
   *
   * The time is resolved BEFORE anything is handed to the engine (reusing the
   * approval's own stamp when it already has one), and only the already-patched
   * array is read back afterwards — never `processor.getMessages()`. The engine
   * is where we write the patch (its `StreamProcessor` owns the UI snapshot);
   * it is not where we ask for the value.
   */
  addToolApprovalResponse(
    approvalId: string,
    approved: boolean,
    reason?: string,
    decidedAt?: number,
    options?: { overwrite?: "deny" }
  ): number {
    const before = this.processor.getMessages() as TanStackUIMessage[];
    // Resolve the time here: the decision is made now, and an approval that
    // already carries a time keeps it.
    const at = findApprovalDecisionTime(before, approvalId) ?? decidedAt ?? Date.now();
    const next = applyToolApprovalDecision(before, approvalId, approved, {
      reason,
      decidedAt: at,
      ...(options?.overwrite ? { overwrite: options.overwrite } : {}),
    });
    let patched = next;
    if (!approved) {
      // Model-facing denial result (idempotent: keeps an existing one).
      patched = applyToolDenialReason(next, approvalId, reason, options?.overwrite);
    }
    // The UI snapshot and the session log must see the same parts; one write for both.
    this.processor.setMessages(patched);
    return at;
  }

  addToolResult(toolCallId: string, output: unknown, error?: string): void {
    // Provider ids are request-scoped and reused (`call_0`), so the transcript can hold several calls
    // sharing one id. The SDK's updater matches the FIRST part in EVERY message — answering a reused
    // id would overwrite a previous turn's result and attach a second result to it, while the live
    // call stayed unanswered. With a duplicate present, write the LAST call (and only its message)
    // instead; a unique id keeps the SDK as the only writer, which also routes a child-owned call to
    // its child processor (this channel cannot reach that).
    if (!hasDuplicateToolCall(this.getMessages(), toolCallId)) {
      this.processor.addToolResult(toolCallId, output, error);
      return;
    }
    const next = attachResultToLastCall(this.getMessages(), toolCallId, output, error);
    if (next) this.processor.setMessages(next);
    else this.processor.addToolResult(toolCallId, output, error);
  }

  /** Answer a specific occurrence of a reused id without refreshing the run-boundary snapshot. */
  addToolResultAtOccurrence(toolCallId: string, occurrence: number | undefined, output: unknown, error?: string): void {
    const messages = this.getMessages();
    const total = countToolCallOccurrences(messages, toolCallId);
    if (occurrence === undefined || occurrence < 0 || occurrence >= total || occurrence === total - 1) {
      this.addToolResult(toolCallId, output, error);
      return;
    }
    const next = attachResultAtOccurrence(messages, toolCallId, occurrence, output, error);
    if (next) this.patchMessages(next);
    else this.addToolResult(toolCallId, output, error);
  }

  /**
   * Attach the core-rendered display payload to that tool call's part.
   *
   * Host-facing only: `uiMessageToModelMessages` copies a fixed set of fields, so an
   * extra top-level field on the part never reaches the model wire.
   */
  attachToolDisplay(toolCallId: string, display: ToolDisplayPayload): void {
    // Copy-on-write patch of the processor's array ONLY (not channel-level `setMessages`): that one
    // also refreshes the run-boundary snapshot (`historicalMessageIds`), and doing so mid-run makes
    // `shouldSuppressStaleTextChunk` drop every remaining TEXT delta of the assistant message that
    // is still streaming — the tool call is normally mid-message, so the model's text after the
    // tool would be lost. `addToolApprovalResponse` patches the processor for the same reason.
    // The SAME target `addToolResult` writes. Patching every part carrying the id gave an older
    // turn's completed row the NEW call's summary — output from turn 1, display from turn 2 — and
    // the channel is what gets persisted, so the wrong pair outlived the session.
    const messages = this.getMessages();
    const next = hasDuplicateToolCall(messages, toolCallId)
      ? patchLastToolCall(messages, toolCallId, { display })
      : patchToolCallParts(messages, (part) => (part.id === toolCallId ? { ...part, display } : undefined));
    if (next) this.processor.setMessages(next);
  }

  subscribeApprovalRequests(listener: ApprovalListener): () => void {
    this.approvalListeners.add(listener);
    return () => {
      this.approvalListeners.delete(listener);
    };
  }

  subscribeCustomEvents(listener: UICustomEventListener): () => void {
    this.customEventListeners.add(listener);
    return () => {
      this.customEventListeners.delete(listener);
    };
  }

  /**
   * Reset channel history after a failed run: drop stale partial tool rows /
   * summary text, keep the seeded task prompt, and optionally append a synthetic
   * assistant message describing the failure.
   *
   * Used by subagent runners so a failed (non-aborted) run does not leave stale
   * work in the preview — while still keeping the prompt so the detail view never
   * spins forever on an empty transcript (e.g. 429 retries exhausted). Aborted
   * runs intentionally keep partial work.
   */
  failRun(errorMessage?: string): void {
    // Keep ALL leading user messages — subagent channels may hold leading
    // synthetic <ctx kind=...> user messages around the real task prompt, so
    // keeping only the first user message could drop the prompt itself.
    const kept: TanStackUIMessage[] = [];
    for (const message of this.getMessages()) {
      if (message.role !== "user") break;
      kept.push(message);
    }

    if (errorMessage) {
      kept.push({
        id: generateId("msg"),
        role: "assistant",
        parts: [{ type: "text", content: `⚠️ Task failed: ${errorMessage}` }],
        createdAt: new Date(),
      });
    }

    this.setMessages(kept);
    this.currentTurnMessageId = undefined;
    this.endSummaryStream();
  }

  /**
   * Reset the ATTEMPT-scoped UI state before a restart-style stream retry.
   *
   * Not the message history — with one exception, {@link discardFailedAttemptText}: the history is
   * not a preview. `compaction.onConfig` re-projects the wire from this channel on every attempt, so
   * dropping rows here did not clear "stale work" — it deleted the model's context and forced the
   * retry to redo it. That is exactly what happened to subagents: a task that had completed five
   * tool calls before a network drop came back as a fresh exploration, while a root agent, which
   * never had this reset, resumed from the same five results. A trailing text-only assistant message
   * is the one row that is genuinely attempt-scoped: it is an answer the retry re-streams from the
   * start, and keeping it duplicated the aborted prefix into the retried turn, the session file and
   * every later wire.
   *
   * What IS attempt-scoped, and therefore reset here:
   * - the failed attempt's trailing text-only assistant message (see above);
   * - the summary text streamed into the task / compact banner — the retry re-streams it from the
   *   start, so keeping the old text would splice two attempts into one line;
   * - the phase unlock that gates that text;
   * - the in-flight assistant message id.
   *
   * Unlike {@link failRun}, the active summary hub subscription is **not** ended — {@link consumeRun}
   * still owns that lifecycle.
   */
  resetRetryUiState(): void {
    this.discardFailedAttemptText();
    this.currentTurnMessageId = undefined;

    if (this.summaryHub && !this.summaryGenerationCurrent()) {
      // A retry from a session that was cleared must not recreate its banner.
      this.activeSummaryKey = undefined;
      this.summaryStreamState = { summaryPhaseUnlocked: false };
      return;
    }

    if (this.summaryHub && this.parentTaskToolCallId && !this.compactId) {
      this.summaryHub.reset({
        source: "task",
        toolCallId: this.parentTaskToolCallId,
        ...(this.summaryGeneration !== undefined ? { generation: this.summaryGeneration } : {}),
      });
      this.activeSummaryKey = agentStreamKey("task", this.parentTaskToolCallId);
      this.summaryStreamState = { summaryPhaseUnlocked: false };
      return;
    }

    if (this.summaryHub && this.compactId) {
      // Stream restart within a pass: always reset (the retried LLM stream
      // re-emits from scratch), keeping epoch/label so later passes append.
      this.summaryHub.reset({
        source: "compact",
        compactId: this.compactId,
        ...(this.compactLabel ? { label: this.compactLabel } : {}),
        ...(this.compactEpoch ? { epoch: this.compactEpoch } : {}),
        ...(this.summaryGeneration !== undefined ? { generation: this.summaryGeneration } : {}),
      });
      this.activeSummaryKey = agentStreamKey("compact", this.compactId);
      this.summaryStreamState = { summaryPhaseUnlocked: true };
      return;
    }

    this.summaryStreamState = { summaryPhaseUnlocked: false };
  }

  /**
   * Drop the failed attempt's trailing TEXT-ONLY assistant message, then arm a fresh one.
   *
   * The retry restarts the model call from the run-boundary wire, so text streamed before the
   * failure is not progress: keeping it left the aborted prefix at the head of the retried answer —
   * in the channel, in the persisted transcript, and (on every later turn) in the wire. Two shapes
   * are deliberately NOT dropped:
   *
   * - a message carrying a tool call (its parts and results are the progress the retry resumes
   *   from, which is the case the "never touch the history" rule was written for);
   * - a message that predates this run. `resetRetryUiState` is also reached on a channel whose tail
   *   already holds a finished answer (a wake turn runs with the previous assistant message last; a
   *   switch can hand a new transcript to a stale retry), and deleting that row is not "discarding
   *   an abandoned attempt" — it rewrites the user's transcript, which then breaks the store's
   *   append-only path and rewrites the whole session file. The run-boundary snapshot is exactly
   *   "ids that existed before this run", so it answers this without new state.
   *
   * The dead attempt's id is added to that snapshot afterwards: its late chunks must be suppressed
   * rather than recreate the row we just removed. (A retry always carries a fresh id — the engine
   * generates one per request — so this cannot swallow the retry's own text.)
   *
   * A reactive-compact retry is not covered, by design: it appends the new SUMMARY (a `user` row)
   * before the restart, so the tail is not an assistant row and there is nothing to drop — the
   * pre-cut rows it kept are the checkpoint's, not an abandoned attempt's.
   *
   * ONE consequence worth knowing: if the aborted prefix was already persisted (a turn-context or
   * background injection calls `persistUIMessagesNow`), removing it from the channel makes the next
   * write a non-prefix change, so `SessionStore` rewrites the whole `session.jsonl` instead of
   * appending. That is a cost, not a correctness problem — the duplicate row is gone from the file.
   */
  private discardFailedAttemptText(): void {
    this.dropTrailingAttemptText();
    // The retry's first chunk must start a NEW assistant message; the processor keeps its active id
    // across attempts, so without this the retried text appends to the aborted one (or, when the
    // aborted row was dropped, to whatever part still holds the id).
    this.processor.prepareAssistantMessage();
  }

  /**
   * The drop half of {@link discardFailedAttemptText}: find the attempt's trailing text row and
   * remove it, restoring the one fact that must survive — the wake-turn marker.
   */
  private dropTrailingAttemptText(): void {
    const messages = this.getMessages();
    // Walk back past synthetic `<ctx kind=…>` user rows. A middleware may append one AFTER the
    // aborted text (the failed attempt's own `onConfig` runs after its stream starts), and stopping at
    // it would leave the prefix in place. The CONTENT predicate is the shared one (`isContextUIMessage`
    // — the same test compaction and the turn-context readers use); an id-shape test would miss a row
    // restored from an older id form, which is exactly the row this has to walk past.
    let index = messages.length - 1;
    while (index >= 0) {
      const message = messages[index];
      if (message.role === "assistant") break;
      if (isContextUIMessage(message)) {
        index -= 1;
        continue;
      }
      return;
    }
    const target = messages[index];
    if (!target || this.historicalMessageIds.has(target.id) || target.parts.some((part) => isToolPart(part))) {
      return;
    }
    this.processor.setMessages([...messages.slice(0, index), ...messages.slice(index + 1)]);
    this.historicalMessageIds.add(target.id);
    // A wake turn's first output carries `metadata.turnStart` (a turn with no user message). Dropping
    // it without moving the mark forward would fold the retry's answer into the PREVIOUS turn on a
    // host that groups by that mark (ACP's one-id-per-turn). `consumeRun`'s tail clears a mark that
    // never lands, so re-arming cannot leak.
    const marked = (target.metadata as { turnStart?: boolean } | undefined)?.turnStart === true;
    if (marked) this.pendingTurnStart = true;
  }

  private summaryGenerationCurrent(): boolean {
    return !this.summaryHub || this.summaryHub.isCurrentGeneration(this.summaryGeneration);
  }

  /**
   * Arm the next assistant message as a turn boundary (a turn with no user message).
   *
   * Called at the run boundary, before the first chunk; one-shot, so a multi-phase turn does not
   * split its own answer. See {@link TurnStartMarker} for why the mark exists at all.
   */
  markTurnStart(): void {
    this.pendingTurnStart = true;
  }

  /** Process a single stream chunk (for incremental bridge during the managed run). */
  processChunk(chunk: StreamChunk, generation = this.sessionGeneration): void {
    // A run from the session being left must not append after clear/restore. The
    // generation is captured by consumeRun; direct callers default to the current one.
    if (generation !== this.sessionGeneration) return;
    // Engine snapshots must not replace the chronological channel (summary-first
    // wire, or ordinary interrupt rebuilds that drop approval/state).
    if (shouldSuppressMessagesSnapshot(chunk)) {
      return;
    }
    // No snapshot repair here: the branch above has already returned for MESSAGES_SNAPSHOT, and
    // `repairMessagesSnapshotChunk` is a no-op for every other chunk type. Legacy stringified
    // snapshots are repaired on the restore path (`repairStringifiedMultimodalUIMessages`).
    if (shouldSuppressReplayedToolChunk(this.getMessages(), chunk)) {
      return;
    }
    // TanStack >= 0.53 resumeAssistantState: a late chunk with a historical
    // messageId re-opens the completed assistant message and appends to it.
    // Drop those (late chunks after abort/finalize, or replays of rendered
    // content) so stale text cannot resurrect old rows. The predicate is the
    // run-boundary snapshot (historicalMessageIds), NOT the live messages
    // array — within a run the first TEXT chunk materializes its message
    // immediately, so live-membership would suppress every legitimate delta
    // of the active message (and after abort + resend, the new reply too).
    if (shouldSuppressStaleTextChunk(this.historicalMessageIds, chunk)) {
      return;
    }
    this.trackSummaryStreamPhase(chunk);
    this.appendSummaryDelta(chunk);
    this.processor.processChunk(chunk);
  }

  /** Finalize an incrementally processed stream. */
  finalizeStream(): void {
    this.processor.finalizeStream();
    const cleaned = stripEmptyAssistantShells(this.processor.getMessages());
    if (cleaned.length !== this.processor.getMessages().length) {
      this.processor.setMessages(cleaned);
    }
    // Safety net for the tool paths the early-result middleware does not see
    // (batched tool phase, replayed results): attach each completed call's display
    // payload once, here, before the turn becomes historical.
    //
    // The resolver already falls back to the built-in table for tools the agent was seeded with.
    // A second `?? getBuiltinToolPresentation(name)` here would hand that descriptor to a shadowing
    // extension tool that deliberately declared none — the very case the agent-side resolver stops.
    const withDisplay = attachMissingToolDisplays(
      this.getMessages(),
      (name) => this.resolveToolPresentation(name),
      (name) => this.canRenderWithBuiltin(name)
    );
    if (withDisplay) this.processor.setMessages(withDisplay);
    // End of run: everything now materialized becomes historical for the next
    // one (matters when the next stream is fed via processChunk directly).
    this.historicalMessageIds = new Set(this.getMessages().map((message) => message.id));
  }

  /**
   * Consume a TanStack {@link StreamChunk} stream and return final messages.
   */
  async consumeRun(options: ConsumeRunOptions): Promise<TanStackUIMessage[]> {
    const generation = this.sessionGeneration;
    this.beginSummaryStream(options);
    // TanStack >= 0.53: getActiveAssistantMessageId() gained a fallback over ALL
    // retained messageStates, but finalizeStream() only clears activeMessageIds.
    // Our consumeRun is incremental (never calls processor.process()), so without
    // a per-run reset a new turn whose first content chunk carries no usable id
    // (tool-first response without preceding text, or client-tool result replay)
    // resumes the PREVIOUS turn's assistant message and appends the new output
    // there — i.e. above the just-sent user message. prepareAssistantMessage()
    // clears stream state while keeping messages, restoring 0.48 semantics where
    // the fallback only saw the (cleared) active set.
    this.processor.prepareAssistantMessage();
    // Run boundary: everything materialized up to now is historical for this
    // run. Stale-chunk suppression keys off this snapshot so in-run deltas of
    // the active message are never mistaken for late/replayed chunks.
    this.historicalMessageIds = new Set(this.getMessages().map((message) => message.id));

    // One staleness predicate for the whole method: the generation alone let a run that was aborted
    // mid-tool keep writing chunks after its turn had been finalized and persisted.
    const isStale = (): boolean => generation !== this.sessionGeneration || options.isStale?.() === true;
    // Run OWNERSHIP, not just generation: a force-submit invalidates this run and starts a NEW one on
    // the same transcript, so a late chunk from the abandoned stream must not finalize/strip the new
    // run's in-flight assistant message. A newer `consumeRun` bumps the sequence.
    const runSeq = ++this.streamRunSeq;
    const ownsStream = (): boolean => runSeq === this.streamRunSeq;
    let streamFinalized = false;
    const finalizeOwned = (): void => {
      if (streamFinalized || !ownsStream() || generation !== this.sessionGeneration) return;
      streamFinalized = true;
      this.finalizeStream();
    };
    const finishStale = (): TanStackUIMessage[] => {
      // Same generation + still the owner: this is an aborted run, not a replaced transcript. Run
      // the terminal cleanup so an empty assistant shell from a first-chunk abort is not persisted.
      // When a newer run owns the channel, touching it would finalize THAT run's message.
      finalizeOwned();
      return this.getMessages();
    };

    try {
      for await (const chunk of throwOnRunError(options.stream)) {
        if (isStale()) return finishStale();
        this.processChunk(chunk, generation);
        this.stampPendingTurnStart();
      }
      // A clear/restore during the stream invalidates finalization too: finalizeStream
      // would strip/attach rows on the transcript that has just replaced this run's.
      if (isStale()) return finishStale();
      finalizeOwned();
      return this.getMessages();
    } finally {
      // The throw path (an abort surfaced as RUN_ERROR) skips `finishStale`; finalize here when this
      // run still owns the transcript so the empty shell is stripped before the pump persists. No-op
      // after a normal/finishStale finalize, and never touches a newer run's channel.
      finalizeOwned();
      // Do not clear a newer run's summary subscription (same generation, different run).
      if (ownsStream()) {
        // An armed mark that never found a message (the turn produced nothing) must not leak onto
        // the next run's first message.
        this.pendingTurnStart = false;
        this.endSummaryStream(generation);
      }
    }
  }

  /** Stamp the run's first assistant message for an armed turn (see {@link TurnStartMarker}). */
  private stampPendingTurnStart(): void {
    if (!this.pendingTurnStart) return;
    const next = withTurnStartMark(this.getMessages(), this.historicalMessageIds);
    if (!next) return;
    this.pendingTurnStart = false;
    this.processor.setMessages(next);
  }

  private beginSummaryStream(options: ConsumeRunOptions): void {
    this.parentTaskToolCallId = options.parentTaskToolCallId;
    this.summaryHub = options.summaryHub;
    this.compactId = options.compactId;
    this.compactLabel = options.compactLabel;
    this.compactEpoch = options.compactEpoch;
    this.summaryGeneration = options.summaryGeneration ?? options.summaryHub?.getGeneration();
    this.onUpdate = options.onUpdate;
    this.summaryStreamState = { summaryPhaseUnlocked: false };
    this.currentTurnMessageId = undefined;
    this.activeSummaryKey = undefined;

    // Compact summarizer: unlock immediately. First pass of a compaction run
    // resets the banner; same-epoch follow-up passes APPEND so sequential
    // phases read as one continuous stream (run-subagent injects [label]
    // separators between them).
    if (this.summaryHub && this.compactId) {
      if (!this.summaryGenerationCurrent()) {
        this.activeSummaryKey = undefined;
        return;
      }
      this.summaryStreamState = { summaryPhaseUnlocked: true };
      const key = agentStreamKey("compact", this.compactId);
      const continuing = Boolean(this.compactEpoch) && this.summaryHub.getSnapshot(key)?.epoch === this.compactEpoch;
      if (!continuing) {
        this.summaryHub.reset({
          source: "compact",
          compactId: this.compactId,
          ...(this.compactLabel ? { label: this.compactLabel } : {}),
          ...(this.compactEpoch ? { epoch: this.compactEpoch } : {}),
          ...(this.summaryGeneration !== undefined ? { generation: this.summaryGeneration } : {}),
        });
      }
      this.activeSummaryKey = key;
    }
  }

  private endSummaryStream(generation = this.sessionGeneration): void {
    if (generation !== this.sessionGeneration) return;
    if (this.summaryHub && this.activeSummaryKey && this.summaryGenerationCurrent()) {
      this.summaryHub.end(
        this.activeSummaryKey,
        this.summaryGeneration === undefined ? undefined : this.summaryGeneration
      );
    }
    this.parentTaskToolCallId = undefined;
    this.summaryHub = undefined;
    this.compactId = undefined;
    this.compactLabel = undefined;
    this.compactEpoch = undefined;
    this.summaryGeneration = undefined;
    this.activeSummaryKey = undefined;
    this.onUpdate = undefined;
    this.summaryStreamState = { summaryPhaseUnlocked: false };
    this.currentTurnMessageId = undefined;
  }

  private trackSummaryStreamPhase(chunk: StreamChunk): void {
    const messageId = readTextMessageId(chunk);
    if (messageId) {
      this.currentTurnMessageId = messageId;
    }

    if (!this.summaryHub || !this.parentTaskToolCallId || this.compactId) return;
    if (!this.summaryGenerationCurrent()) return;

    const toolName = readToolCallName(chunk);
    if (toolName !== BUILTIN_TOOL_NAMES.beginSummary) return;

    this.summaryStreamState = { summaryPhaseUnlocked: true };
    this.summaryHub.reset({
      source: "task",
      toolCallId: this.parentTaskToolCallId,
      ...(this.summaryGeneration !== undefined ? { generation: this.summaryGeneration } : {}),
    });
    this.activeSummaryKey = agentStreamKey("task", this.parentTaskToolCallId);
  }

  private appendSummaryDelta(chunk: StreamChunk): void {
    if (!this.summaryHub || !this.activeSummaryKey) return;
    if (!this.summaryStreamState.summaryPhaseUnlocked) return;
    if (!this.summaryGenerationCurrent()) return;
    const delta = readTextDelta(chunk);
    if (!delta) return;
    this.summaryHub.append(this.activeSummaryKey, delta, {
      epoch: this.compactEpoch,
      ...(this.summaryGeneration !== undefined ? { generation: this.summaryGeneration } : {}),
    });
  }

  private handleMessagesChange(messages: TanStackUIMessage[]): void {
    this.revision += 1;
    this.onUpdate?.(messages);
    // Session `messages` projection — the bus is the single change mechanism.
    //
    // A shallow copy, like the retained provider above: the payload is documented read-only, and a
    // host that sorts/patches its first frame must not edit the channel's own array (the next
    // persist would write the mutation to disk). The copy is O(n) over references, not content.
    this.eventBus?.emit("session:messages", [...messages]);
    // Summary streaming is driven by TEXT_MESSAGE_CONTENT chunks in processChunk —
    // do not diff UIMessage snapshots (that caused mid-stream flicker).
  }
}

/**
 * Attach the core-rendered display payload to completed tool-call parts that lack one.
 *
 * The early-result middleware covers the sequential tool path; batched results and
 * replayed chunks materialize only when the run finalizes. Runs once per turn and is
 * idempotent (a part that already has a payload is left untouched), so restored
 * sessions keep the payload they were persisted with — no history rewrite.
 */
function attachMissingToolDisplays(
  messages: TanStackUIMessage[],
  resolveToolPresentation: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation,
  canRenderWithBuiltin: (name: string) => boolean = () => true
): TanStackUIMessage[] | null {
  return patchToolCallParts(messages, (part) => {
    if (!part.name || part.display) return undefined;
    // Output means the call finished. Gating on `part.state` used two values from the UI vocabulary
    // (`output-available` / `output-error`) that a TanStack part never carries, so a batched/replayed
    // result that still reads `input-complete` never got its display — the exact case this pass
    // exists for. The display renderer owns cancel/`success:false` wording; the app's row layer
    // folds the resulting state separately.
    if (part.output === undefined) return undefined;

    // `input` is the engine's parsed field; while a call streams only `arguments` exists. One helper
    // for both, so a restored/streaming row shows the same parameters as the approval gate saw.
    const input = parseToolInput(part);

    const display = computeToolDisplay(part.name, part.output, input, resolveToolPresentation, canRenderWithBuiltin);
    return display ? { ...part, display } : undefined;
  });
}

/**
 * Copy-on-write patch of tool-call parts.
 *
 * Returns a new array when at least one part was replaced, `null` otherwise — the two callers
 * differ only in the predicate/replacement (per-call attach vs finalize-time backfill), and both
 * used to carry their own copy of the map/touched/changed skeleton.
 */
function patchToolCallParts<M extends PatchableMessage>(
  messages: M[],
  replace: (part: PatchableToolCallPart) => PatchableToolCallPart | undefined
): M[] | null {
  let changed = false;
  const next = messages.map((message) => {
    const parts = message.parts;
    if (!parts?.length) return message;

    let touched = false;
    const patched = parts.map((part) => {
      if (part?.type !== "tool-call") return part;
      const replacement = replace(part);
      if (!replacement || replacement === part) return part;
      touched = true;
      return replacement;
    });
    if (!touched) return message;

    changed = true;
    return { ...message, parts: patched } as M;
  });

  return changed ? next : null;
}
