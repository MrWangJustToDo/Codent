/**
 * Shared session/agent payload types.
 *
 * These live under `runtime-types/` so domain modules (`src/agent/**`) can
 * reference them without importing `managers/**`. Manager modules re-export
 * them to preserve their existing public surface.
 */

import type { AgentProfileId } from "./agent-profile.js";
import type { AgentRetryState } from "./agent-retry.js";
import type { AgentState } from "./agent-state.js";
import type { AgentStatus } from "./agent-status.js";
import type { TokenUsage } from "./token-usage.js";
import type { ModelInfo, ReasoningEffort } from "../models/types.js";
import type { ContentPart } from "@tanstack/ai";

/** Active agent mode — mutually exclusive modes for the agent. */
export type AgentMode = "normal" | "auto" | "plan";

/**
 * Which status a reconcile may clear a transient wait INTO.
 *
 * Shared by the state controller, the session host port and the agent's reconcile entry point; it
 * used to be a local alias plus two hand-written literal unions, which drifted the moment one of
 * them gained a value.
 */
export type WhenClearStatus = "idle" | "running" | "completed";

/** L1 runtime status surface projected to AgentSession `state` channel. */
export interface AgentL1State {
  status: AgentStatus;
  /**
   * The same state as explicit axes. `status` stays the wire projection for compatibility; this is
   * the additive read model (see `runtime-types/agent-state.ts`).
   */
  state: AgentState;
  /** Agent display name (lets remote clients track renames via the state channel). */
  name: string;
  /**
   * Active on-disk session id, or null before one is allocated. Distinct from the
   * agent id: `session.resume` / `session.new` swap the disk session while the agent
   * keeps its identity, so this is the only way subscribers observe the switch.
   */
  sessionId: string | null;
  error: string;
  pendingApprovalCount: number;
  /** Present while a recoverable LLM failure is being retried (cleared once the stream recovers). */
  retry?: AgentRetryState | null;
  /** Active model id (informational; lets remote clients track model switches via the state channel). */
  model: string;
  modelEntryIndex?: number;
  modelEntryId?: string;
  /** Model metadata (incl. `reasoningConfig` / effort options) for UI display. */
  modelInfo: ModelInfo | null;
  /** Current reasoning-effort level (null = model default). */
  reasoningEffort: ReasoningEffort | null;
  /**
   * The last run's model finish reason (`stop`, `length`, `tool_calls`, …), or null before one.
   *
   * Travels on the state channel because it is only known when the run finishes — the same moment
   * the status flips — and a host needs it to distinguish a `max_tokens` stop from a natural end.
   */
  lastFinishReason: string | null;
  /**
   * The last FINALIZED turn's iteration reading (`iteration` resets to `{current: 0}` at finalize).
   *
   * A turn can end exactly at its budget, and the live `iteration` channel is cleared on the way
   * out — so a consumer that classifies the stop reason from the snapshot after the turn (ACP's
   * `max_turn_requests`) would always read `0` and report a budget cutoff as a natural end.
   */
  lastIteration: AgentIterationState | null;
  /**
   * Wall-clock duration of the last completed run, in ms (0 before any run finishes).
   *
   * Travels here for the same reason `model` and `reasoningEffort` do: a remote client caches a
   * snapshot and only refreshes it on connect/reconnect, so a field with no channel of its own
   * would show a stale value until then. The footer renders `Completed in 1.2s` from this, and
   * `lastStreamDurationMs` is set at the very END of a run — exactly the moment no other channel
   * fires — so without it the duration only appeared after an unrelated resync.
   */
  lastStreamDurationMs: number;
}

/**
 * Agent-loop progress for the CURRENT CHAT (one tool-phase pump). One iteration = one model turn
 * (TanStack middleware `onIteration`, 0-based on the wire → 1-based here).
 *
 * Not the run-scoped turn index: a chat pump starts a new `chat()` — and therefore a fresh counter
 * and budget — for every tool phase, so this reads `1/max` on each of them while `turn:start.turnIndex`
 * keeps counting the user turn (2, 3, …). The two scales are not interchangeable.
 */
export interface AgentIterationState {
  /** 1-based model-iteration index within the current chat (a chat pump resets it per phase); 0 when idle. */
  current: number;
  /** That `chat()`'s `maxIterations` budget; 0 when unknown — a per-chat ceiling, not `current`'s denominator. */
  max: number;
}

/**
 * A tool call paused for the user's approval decision.
 * Part of {@link SessionInteractionsSnapshot}.
 */
export interface PendingApprovalInteraction {
  approvalId: string;
  toolName: string;
  toolCallId: string;
}

/** A `ask_user` call awaiting the user's answer. Part of {@link SessionInteractionsSnapshot}. */
export interface PendingAskUserInteraction {
  toolCallId: string;
  question: string;
  options?: string[];
  multiSelect?: boolean;
}

/**
 * One pending interaction, in ask order — the union a host presents.
 *
 * {@link SessionInteractionsSnapshot.pending} is the ordered list; its first entry is the
 * interaction to show NOW. The two typed lists are views over the same scan, so "which wait is
 * current" has one answer here, not one per host.
 */
export type PendingInteractionEntry =
  ({ kind: "approval" } & PendingApprovalInteraction) | ({ kind: "clientTool" } & PendingAskUserInteraction);

/**
 * Pending user interactions derived from the conversation, projected onto the
 * retained `interaction` channel so hosts no longer each re-scan messages to
 * discover approvals / `ask_user` requests.
 *
 * **Both lists are in ASK order** (conversation order, earliest first), because a host takes
 * `[0]` as the question on screen: a batch must be answered first-come-first-served, which is also
 * the rule the status controller uses to pick between `waiting` and `awaiting_user`.
 */
export interface SessionInteractionsSnapshot {
  /**
   * Every pending interaction in ask order.
   *
   * `[0]` is the one the host presents now; answering it reveals the next. `approvals` / `askUser`
   * are typed views of this same scan (same entries, same order), so a host never has to decide
   * which kind is "more important" — the order already did.
   *
   * Optional because a publisher that predates the field sends nothing: hosts must then rebuild the
   * queue with `resolvePendingInteractions`, not guess a precedence themselves.
   */
  pending?: PendingInteractionEntry[];
  approvals: PendingApprovalInteraction[];
  askUser: PendingAskUserInteraction[];
}

/**
 * Lifecycle vocabulary shared by every background work kind.
 *
 * One union for both sources on purpose: the footer counts and colours them together, so a task and
 * a command that both ended badly must land in the same bucket. `exited` is the clean finish (a task
 * has no exit code, so it maps there too), `killed` is a stop someone asked for.
 */
export type SessionJobStatus = "running" | "exited" | "killed" | "failed";

/** Which background work source produced a row. */
export type BackgroundJobKind = "command" | "task";

/**
 * One background unit of work, as seen by a status surface.
 *
 * Deliberately summary-only (no output): the snapshot is projected onto the retained
 * `jobs` channel, so it crosses process boundaries and is replayed to late subscribers.
 * Output stays reachable via `get_command_output` / the job's log file, or — for a task — the
 * `task` tool result the completion was written back into.
 *
 * `kind` + `label` are what let both sources share this row (and the footer line built from it):
 * the alternative was a second, structurally identical type per source, which is exactly the drift
 * `validate:module-organization` exists to prevent.
 */
export interface SessionJobSummary {
  jobId: string;
  kind: BackgroundJobKind;
  /** Human label: the command line, or the task's description / prompt first line. */
  label: string;
  status: SessionJobStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  /**
   * The unit finished but its completion has not been handed to the message window yet.
   *
   * A status surface shows this as "waiting to be picked up" instead of dropping the row: the work
   * is over, and what it produced is still owed to the transcript. Derived from the source's
   * delivery flag rather than from a poll (`get_command_output` reads incremental output and does not
   * consume a completion), and never true for another session's row: this session's model can never
   * be handed it, so counting it would be a line that can never clear.
   */
  pendingPickup: boolean;
}

/** Background jobs started by this agent (mirrors the retained `jobs` channel). */
export interface SessionJobsSnapshot {
  jobs: SessionJobSummary[];
}

/**
 * One `task` call waiting for a concurrency slot.
 *
 * A waiting task has no subagent yet, so it is not a row: it appears only in the `subagents`
 * snapshot's `queued` list (and in the `subagent:queue` event an extension may observe).
 */
export interface QueuedSubagentTask {
  toolCallId: string;
  /** The task's own label, when known — what the row shows while it waits. */
  description?: string;
}

/**
 * A child agent (a `task` delegation or an internal worker), as a status surface sees it.
 *
 * Lives here rather than in `agent-session/types.ts` because the projection `ManagedAgent` → row is
 * defined in `managers/**`, and a manager cannot import the host-facing `agent-session/` layer. The
 * session re-exports it, so the public name is unchanged.
 */
export interface AgentSessionSubagentSummary {
  id: string;
  status: AgentStatus;
  name?: string;
  /** Display label derived from spawn description when available. */
  description?: string;
  parentTaskToolCallId?: string;
  /**
   * Task-level phase machine for the delegated run this row wraps
   * (running → summary | limit | error); see TaskRunState. Absent for a non-task row.
   * `limit` is a budget cutoff, NOT a natural finish — a row that ends there must
   * not read as one (the subagent's own `status` is `completed` in both cases,
   * because the run neither errored nor was cancelled).
   */
  taskPhase?: "running" | "summary" | "limit" | "error";
  /** Execution profile (root/explore/internal); useful for distinguishing internal workers. */
  profile?: AgentProfileId;
  /**
   * Last sampled usage when this row was republished (status/phase transitions), not a live feed.
   * A child's per-call `session:usage` is not forwarded to the parent session; a host that needs
   * real-time numbers subscribes to the child session directly.
   */
  usage?: UsageChangeSnapshot;
}

/** Content accepted by the steer / follow-up queues. */
export type QueuedMessageContent = string | ContentPart[];

export interface QueuedMessagesSnapshot {
  steer: QueuedMessageContent[];
  followUp: QueuedMessageContent[];
}

/** Payload-carrying usage view for Emitter / AgentSession `usage` channel. */
export interface UsageChangeSnapshot {
  total: TokenUsage;
  window: TokenUsage;
  percent: number;
  /**
   * True context-window fill in tokens (uncached + cached prompt).
   *
   * `window.inputTokens` alone is not the fill: an exclusive upstream (Anthropic/DeepSeek
   * native) reports only the cache-miss part there, while an inclusive one (OpenAI, gateways)
   * reports the whole prompt. Hosts that render "how full is the window" must use this,
   * never `window.inputTokens` — see `UsageTracker.getContextFillTokens()`.
   */
  contextFillTokens: number;
  /**
   * Billed prompt tokens across the session lifetime — the denominator for cache share.
   *
   * Not `total.inputTokens`, which under an exclusive upstream (Anthropic/DeepSeek native)
   * holds only the cache-miss part, so `cacheRead / inputTokens` reads as >100% (observed
   * at 428.5%). See `UsageTracker.getBilledInputTokens()`.
   */
  billedInputTokens: number;
  /**
   * Cache-miss share of the lifetime billed prompt — the honest "Input (uncached)" figure.
   *
   * `total.inputTokens` cannot serve as it: on an inclusive upstream (OpenAI, gateways) that field
   * holds the WHOLE prompt, so a session at 99.6% cache read printed 44.3M as "uncached" where
   * 0.2M was. `billedInputTokens - cacheRead - cacheWrite` is exact under both conventions because
   * all three are accumulated from the same per-sample readings. See
   * `UsageTracker.getUncachedInputTokens()`.
   */
  uncachedInputTokens: number;
  tokenLimit: number;
  cost: number;
  /** Cumulative wall-clock time of measured main-loop LLM calls (ms). */
  llmDurationMs: number;
  /** Output tokens generated by the measured main-loop LLM calls (basis for tok/s). */
  llmOutputTokens: number;
}
