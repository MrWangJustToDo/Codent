/**
 * The four ports a session switch depends on.
 *
 * The old `SessionLifecycleHost` was a 38-member view of the whole agent: run control, transcript,
 * modes, sidecars and lease all in one object. That made every switch test construct an agent and
 * hid which subsystem a step actually touched. These ports group the same callbacks by owner; the
 * transaction reads like the phase it is in. One of the five `runtime-types` port modules allowed
 * to name `managers/` (type-only, enforced by `validate-layer-boundaries`).
 */

import type { SessionSwitchReason } from "./agent-event-payloads.js";
import type { QueuedMessagesSnapshot } from "./session-payloads.js";
import type { ToolApprovalTable } from "../agent/approval/tool-approval-table.js";
import type { ModeCoordinator } from "../agent/mode/mode-coordinator.js";
import type { SessionStore } from "../agent/persistence/session-store.js";
import type { SessionData } from "../agent/persistence/types.js";
import type { AgentChatController } from "../agent/run/chat-controller.js";
import type { RunCoordinator } from "../agent/run/run-coordinator.js";
import type { SessionLease } from "../agent/session/session-lease.js";
import type { SessionPersistence } from "../agent/session/session-persistence.js";
import type { AgentStatusController } from "../agent/state/agent-status-controller.js";
import type { AgentStreamHub } from "../agent/stream-hub/agent-stream-hub.js";
import type { TodoManager } from "../agent/todo";
import type { CompactionService } from "../managers/services/compaction-service.js";
import type { MemoryService } from "../managers/services/memory-service.js";
import type { UsageTracker } from "../managers/telemetry/usage-tracker.js";
import type { UIMessage } from "@tanstack/ai";

/** Stop/abort/reset the run and its visible status. */
export interface SessionRunPort {
  readonly run: RunCoordinator;
  readonly statusController: AgentStatusController;
  stopActiveRun(reason: string): void;
  /**
   * The queue as it is right now. Captured SYNCHRONOUSLY at the start of the switch's stop half:
   * a still-live pump can drain the queue during a preceding await, and restoring an earlier
   * snapshot would deliver the same message twice.
   */
  peekQueuedInput(): QueuedMessagesSnapshot;
  /** Drop input queued while busy — a teardown has no turn to deliver it to. */
  clearQueuedInput(): QueuedMessagesSnapshot;
  abortManualCompaction(reason: string): void;
  cascadeAbortToChildren(reason?: string): void;
  discardPreforkRuns(): void;
  resetRunOutcome?(): void;
  clearErrorAndRetry(): void;
  clearPendingApprovals(): void;
  syncInteractionStateFromUIMessages?(messages: UIMessage[]): void;
}

/** Session data, persistence, log sink and the host-facing transcript/state publications. */
export interface SessionTranscriptPort {
  readonly sessionPersistence: SessionPersistence;
  getSessionData(): SessionData | null;
  setSessionData(data: SessionData): void;
  /** Mirror the adopted session's display name onto the live agent (optional for structural hosts). */
  setDisplayName?(name: string): void;
  getSessionStore(): SessionStore | null;
  /**
   * Take the cross-process lock for the session this runtime is now on (see `session-lock.ts`).
   *
   * Optional: a duck-typed / embedded persistence double may not own one, and the lock degrades to
   * the in-process claim exactly as an absent fs capability does.
   */
  lockSession?(sessionId: string): Promise<void>;
  awaitPersistIdle(): Promise<void>;
  /**
   * The live channel's messages — the one thing {@link SessionLifecycleService} force-writes before
   * a switch replaces the transcript.
   *
   * Optional: a structural host (a validator's double) may not expose a channel at all, and the
   * flush is best-effort by definition.
   */
  getTranscriptMessages?(): UIMessage[];
  /**
   * Advance the transcript generation without replacing the transcript. Used by a same-id reload
   * that deliberately kept the live copy (a failed flush): `SessionLease.commit` is idempotent for
   * the active id, so `onAdopt` — the normal same-id bump — never runs.
   */
  advanceSessionGeneration?(): void;
  getChatController(): AgentChatController | undefined;
  emitSessionNew(sessionId: string, reason: "session-new"): void;
  emitSessionSwitch(
    fromSessionId: string,
    toSessionId: string,
    messageCount: number,
    reason?: SessionSwitchReason
  ): void;
  refreshState(): void;
  refreshSubagents?(): void;
  beginStateBatch?(): void;
  endStateBatch?(): void;
  beginSessionRestore?(): void;
  endSessionRestore?(): void;
  resetSessionSyncTracker(): void;
  resetIterationProgress(): void;
}

/** Plan/auto state, approvals and per-turn context — the conversation's policy state. */
export interface SessionModePort {
  readonly mode: ModeCoordinator;
  readonly approvals: ToolApprovalTable;
  resetTurnContext(): void;
  resetMediaHydrationMisses(): void;
}

/** Everything the switch ends or rebuilds beside the transcript: work, tools, children, logs. */
export interface SessionSidecarPort {
  getCompaction(): CompactionService;
  /** Drop the auto-compact failure retry floor (lives on CompactionController, not the service). */
  clearCompactionRetryFloor?(): void;
  readonly memory: MemoryService;
  readonly usage: UsageTracker;
  readonly streamHub: AgentStreamHub;
  getTodoManager(): TodoManager | null;
  getToolCompactCache?(): { clear(): void };
  clearExtensionUi?(): void;
  /** Drop extension lifecycle notices that describe the conversation being left. */
  clearExtensionSessionNotices?(): void;
  destroyChildAgents(reason: string): void;
  /**
   * Wait for the teardowns `destroyChildAgents` started.
   *
   * `destroyAgent` is synchronous but its teardown is not (extension deactivate, MCP/LSP shutdown,
   * log flush), so a switch that did not await it carried the leaving session's `subagent:destroyed`
   * rows and shutdown diagnostics into the new transcript. Optional for structural hosts.
   */
  settleChildTeardowns?(): Promise<void>;
  clearTaskRuns(): void;
  /** Drop per-call `tool:before:*` outcomes from the conversation being left. */
  clearToolBeforeHooks?(): void;
  /**
   * Drop the session's background work and its facade.
   *
   * Only a REAL switch calls this. A same-session reload (bootstrap restore, `/resume` onto the
   * current id) keeps the facade, its rows and the lifecycle dedupe state, because they describe
   * the conversation that stays active — killing them turned a reload into a silent cancel of
   * running jobs and detached tasks.
   */
  resetBackgroundWork(reason: string): Promise<void> | void;
  resumeBackgroundWork?(): void;
  warn?(message: string, data?: Record<string, unknown>, options?: { sessionId?: string }): void;
}

export interface SessionRuntime {
  readonly lease: SessionLease;
  readonly run: SessionRunPort;
  readonly transcript: SessionTranscriptPort;
  readonly mode: SessionModePort;
  readonly sidecars: SessionSidecarPort;
}
