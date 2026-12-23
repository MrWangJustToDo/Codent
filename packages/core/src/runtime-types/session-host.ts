/**
 * Ports for the managed-session persistence helpers.
 *
 * The helpers (`getSessionPersistInput`, `restoreManagedSession`, `saveSessionUIMessages`) live in
 * `agent/session/`; this hub owns the callbacks they need from the owning agent. It is a port hub:
 * the manager-side collaborators are type-only so the domain layer can depend on this file without
 * an `agent → managers` edge. One of the five `runtime-types` port modules allowed to name
 * `managers/` (enforced by `validate-layer-boundaries`).
 */

import type { ModeCoordinator } from "../agent/mode/mode-coordinator.js";
import type { ModeState } from "../agent/mode/mode-state.js";
import type { PlanModeController, PlanModeState } from "../agent/plan/plan-mode-controller.js";
import type { ResolvedCoreEnv } from "../env";
import type { EmitAgentTelemetryFn } from "./agent-events.js";
import type { Epoch } from "./epoch.js";
import type { WhenClearStatus } from "./session-payloads.js";
import type { ToolApprovalTable } from "../agent/approval/tool-approval-table.js";
import type { ToolCompactCache } from "../agent/compaction/tool-compact/tool-compact-cache.js";
import type { SessionData } from "../agent/persistence/types.js";
import type { TodoManager } from "../agent/todo";
import type { ToolDisplayPayload } from "../agent/tools/presentation/types.js";
import type { AgentUIChannel } from "../agent/ui/ui-channel.js";
import type { SessionService } from "../managers/services/session-service.js";
import type { UsageTracker } from "../managers/telemetry/usage-tracker.js";
import type { TextAdapterConfig } from "../models/adapter/adapter-factory.js";
import type { ModelInfo, ModelStyle, ReasoningEffort } from "../models/types.js";
import type { UIMessage, UIMessage as TanStackUIMessage } from "@tanstack/ai";

/** Explicit reasons a write may bypass the "switch in flight" gate (never the epoch currency check). */
export type SessionPersistAllowance = "session-switch" | "session-restore";

/** Dispatch-time options for one `SessionService.persistSession` request. */
export interface SessionPersistDispatchOptions {
  coalesceUiMessages?: boolean;
  /**
   * Explicit reason whitelist for a write that legitimately lands while a switch is in flight:
   * the leaving transcript's final flush (`session-switch`) and the restore's own post-adoption
   * state writes (`session-restore`). Normal writes omit it and are refused while unstable.
   */
  allowDuringSwitch?: SessionPersistAllowance;
  /** Session id captured at dispatch (required for thunk inputs to guard against a switch). */
  sessionId?: string;
  /** Epoch captured at dispatch, so a lazily-resolved thunk cannot borrow the target's epoch. */
  epoch?: Epoch;
}

export interface SessionPersistInput {
  usage: UsageTracker;
  todoManager: TodoManager | null;
  /** Current plan-mode snapshot; null/undefined when off. */
  planMode?: PlanModeState | null;
  /** Auto-approve (skip all tool approvals) flag. */
  autoMode?: boolean;
  /** Reasoning effort level to persist with this session. */
  reasoningEffort?: ReasoningEffort;
  /**
   * Identity captured when the write was requested.
   *
   * Passed to the async auto-title so a `/new`/`/resume` during the side query can drop its usage
   * and name write without comparing session ids (see `runtime-types/epoch.ts`).
   */
  epoch?: Epoch;
  /**
   * The run that requested this write (see `generateSessionTitle`'s side-query rows). Explicit
   * `null` pins "no run" so an async title started while idle is not stamped with a newer run.
   */
  runId?: string | null;
  resolveTextAdapter?: () => TextAdapterConfig | null | Promise<TextAdapterConfig | null>;
  emitEvent?: EmitAgentTelemetryFn;
  /**
   * Report a title attempt's outcome (`session:title`).
   *
   * Injected as a fact emitters rather than an `AgentLog`: a failed title used to be written as a
   * `side-query` warning, so "no title" and "the model call broke" were one row and neither said the
   * title was missing.
   */
  emitSessionTitle?: (payload: { ok: boolean; name?: string; error?: string }, sessionId?: string) => void;
  /**
   * Invoked when the async auto-title resolves, so the agent can broadcast the
   * new display name (the title lands on `SessionData.name` first).
   */
  onTitleResolved?: (name: string) => void;
  uiMessages?: UIMessage[];
  /**
   * Session the caller intended to write. A queued persist may run after a `/resume`/`/new`
   * has adopted a different session; refusing the stale target prevents the old transcript (or
   * mode/todo state) from landing in the new session.
   */
  sessionId?: string;
}

/** The model actually in force after adopting (or rejecting) a persisted selection. */
export interface AppliedPersistedModel {
  /** Whether the effective model/style differs from the one the agent was created with. */
  changed: boolean;
  /**
   * The model to record on the session. This is the persisted id when it is still offered, or the
   * fallback (`config.model`) when the catalog no longer lists it — recording the requested id in
   * that case is what made every later resume repeat the same fallback.
   */
  model: string;
  modelStyle?: ModelStyle;
  modelEntryIndex?: number;
  modelEntryId?: string;
}

/** One settled background-task result, keyed by its `task` tool call. */
export interface RestoredTaskSettlement {
  /** The exact value the settle wrote into the part (see `SubagentRuns` ledger). */
  output: unknown;
  display?: ToolDisplayPayload;
  /**
   * 0-based occurrence of the `task` tool-call part this row belongs to.
   *
   * Provider tool-call ids are reused, so a bare id can match several parts in one restored
   * transcript; the occurrence keeps a settled older invocation from overwriting a newer part.
   */
  partOccurrence?: number;
}

/** One live background task invocation (`partOccurrence` disambiguates reused tool-call ids). */
export interface LiveBackgroundTask {
  toolCallId: string;
  partOccurrence?: number;
}

/** One terminal background-command snapshot, keyed by jobId for same-session restore replay. */
export interface RestoredCommandSettlement {
  status: "exited" | "failed" | "killed";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  logPath: string | null;
}

/** Background work still running in the live agent, used to protect same-session restore repairs. */
export interface RunningBackgroundWork {
  commandJobIds: ReadonlySet<string>;
  taskToolCalls: readonly LiveBackgroundTask[];
}

export interface SessionHost {
  getUI?: () => AgentUIChannel | undefined;
  /** Capture the session/run generation before an async write (see `runtime-types/epoch.ts`). */
  captureEpoch?: () => Epoch;
  /**
   * The run that produced the write, so an async side query (auto-title) pins its rows to the turn
   * that asked instead of the telemetry fallback's "current run" (which may be a later turn).
   */
  getCurrentRunId?: () => string | null;
  /** The restored transcript was adopted: reset the persistence baseline against it. */
  onSessionAdopted?: (uiMessages: TanStackUIMessage[]) => void;
  usage: UsageTracker;
  getTodoManager: () => TodoManager | null;
  /** Owning runtime's env, so plan files are read under the runtime root. */
  getCoreEnv: () => ResolvedCoreEnv;
  planMode: PlanModeController;
  /** Single mode read surface (mode reads must not inspect the controllers directly). */
  getModeState: () => ModeState;
  /** Mode owner; optional for hosts that only need the plan/auto fields below. */
  mode?: ModeCoordinator;
  isAutoModeEnabled: () => boolean;
  setAutoModeEnabled: (enabled: boolean) => void;
  /** Read the agent's current reasoning-effort config (for persistence). */
  getReasoningEffort: () => ReasoningEffort | undefined;
  /**
   * Metadata of the model currently configured (capabilities / offered depths). Optional: a
   * host without it cannot validate a restored effort, so the value is kept (permissive).
   */
  getModelInfo?: () => ModelInfo | null;
  /** Set reasoning-effort config (restore path). Optional — older hosts may omit. */
  setReasoningEffort?: (effort: ReasoningEffort | undefined) => void;
  session: SessionService;
  getApprovals: () => ToolApprovalTable;
  getToolCompactCache: () => ToolCompactCache;
  /** Input schema of a registered tool (restore classifies `{}` against it). */
  getToolInputSchema?: (toolName: string) => unknown;
  /**
   * Whether the HOST answers this tool (`ask_user`), by identity. Optional for older hosts; the
   * restore settle falls back to the static client-tool table when absent.
   */
  isClientTool?: (toolName: string) => boolean;
  /**
   * Settled `run_in_background` task results this agent still holds for `sessionId`.
   *
   * The restore writes a cancel marker onto every `status: "running"` task part, because a part left
   * running would spin forever. A SAME-session resume keeps the background ledger alive, so a task
   * that finished but whose part was overwritten by a sibling batch's write-back still has its real
   * result here — replaying it is what stops a completed task from being recorded as "cancelled
   * because the session ended" for good (the repair pass only rewrites running handles).
   *
   * Optional for structural hosts; absent ⇒ the cancel marker is written (the previous behaviour).
   */
  getSettledBackgroundTasks?: (sessionId: string) => ReadonlyMap<string, readonly RestoredTaskSettlement[]>;
  /**
   * Terminal background-command snapshots this agent still holds for `sessionId`.
   *
   * A command that finished during the unload/read window is no longer "running", so the live set
   * cannot protect it; replaying its real terminal state here avoids overwriting its part with the
   * session-ended marker while the notification reports the real outcome.
   */
  getSettledBackgroundCommands?: (sessionId: string) => ReadonlyMap<string, RestoredCommandSettlement>;
  /**
   * Background command jobs / tasks still RUNNING for `sessionId`.
   *
   * A same-session reload keeps the registries alive, so the restore repair pass must leave those
   * running tool parts untouched instead of marking them "session ended".
   */
  getRunningBackgroundWork?: (sessionId: string) => RunningBackgroundWork;
  resolveTextAdapter?: () => TextAdapterConfig | null | Promise<TextAdapterConfig | null>;
  emitEvent: EmitAgentTelemetryFn;
  /** Update the agent's display name (broadcast via the state channel). */
  setDisplayName?: (name: string) => void;
  /** Re-emit the L1 state snapshot (after swapping the on-disk session id). */
  refreshState?: () => void;
  /** Persist current state only (no transcript) — used when a restore corrects the model. */
  persistSession?: (options?: { allowDuringSwitch?: SessionPersistAllowance; runId?: string | null }) => void;
  /** Adopt the model a resumed session was saved with (no-op under remote-provider). */
  applyPersistedModel?: (next: {
    model: string;
    modelStyle?: ModelStyle;
    modelEntryIndex?: number;
    modelEntryId?: string;
  }) => AppliedPersistedModel & { preservePersistedRecord?: boolean };
  /** Re-resolve capabilities / context window / pricing for the configured model. */
  refreshModelMetadata?: () => Promise<void>;
  /** Record how many `media://` refs the restore could not hydrate (`0` clears it). */
  setMediaHydrationMisses?: (count: number) => void;
  /** Drop steer/follow-up queues without clearing the transcript (no-op before initChat). */
  clearQueuedMessages: () => void;
  /** Reconcile approval / ask_user pause from restored UIMessages. */
  syncInteractionStateFromUIMessages: (
    messages: TanStackUIMessage[],
    options?: { whenClear?: WhenClearStatus }
  ) => void;
}

export type { SessionData };
