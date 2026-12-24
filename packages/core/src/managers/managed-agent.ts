/* eslint-disable max-lines -- composition root; the justification is in the file header. */
/**
 * # ManagedAgent
 *
 * ## Why this file exceeds the 400-line rule (`.cursor/rules/040`)
 *
 * This is the **composition root** for one live agent: it owns the object graph
 * (services, controllers, channel, caches) and the identity/lifecycle state that
 * every other module reads through a host interface. The file is long because the
 * graph is wide, not because one responsibility is sprawling — and the graph is
 * wide because splitting it further would mean either duplicating the accessors or
 * introducing a second placeholder for most of them.
 *
 * Concretely, four questions a reviewer should ask before adding to this file:
 *
 * 1. **Is it a field cluster with one invariant?** Then it belongs in its own
 *    module behind a host interface, and this file only delegates.
 *    `agent/run/run-coordinator.ts` (run id / abort / timing),
 *    `agent/run/runner-wiring.ts` (runner cache + adapter + UI channel, where "change the
 *    tools without dropping the cached runner" must be unexpressible),
 *    `managers/compact-facet.ts`, `agent/session/session-restore.ts`,
 *    `agent/plan/plan-facet.ts` and `agent/run/run-lifecycle.ts` all exist for this reason.
 * 2. **Is it pure computation over inputs?** Then it belongs in `agent/**` (e.g.
 *    `agent/turn-context/*`, `agent/compaction/*`) — this file should call it, not
 *    contain it.
 * 3. **Is it a middleware/host seam?** Then it is a `getXxx: () => ...` accessor, and
 *    the implementation moves to the seam's consumer.
 * 4. **Is it policy that reads and writes this same object graph?** Then it stays
 *    here for now. This is the honest limit of the split: the remaining status /
 *    session / resource regions are not field moves, they *are* the graph's
 *    mutation surface. Extracting one means moving policy and re-validating
 *    concurrency behaviour. The 2026-10-10 tracker entry is an ARCHIVED snapshot
 *    (~1756 lines and two named regions); the file is now well over 3300 non-blank lines, so the
 *    honest next units are the seams named above — state publication
 *    (`status`/`state` batching), extension runtime access, and background-work
 *    ownership — each extracted with its concurrency contract, not as a field move.
 *
 * The disable above is deliberately unexplained-by-default in the linter and
 * justified here instead, because the previous one carried no justification at all
 * — which is how this file was marked "done" in the tracker at 514 lines and never
 * revisited at 1750.
 *
 * ## Accessor convention
 *
 * Reads are `getXxx()` / `setXxx()`; no property getters (see
 * `scripts/validate-accessor-convention.mjs`).
 */
import {
  convertMessagesToModelMessages,
  type LazyToolsConfig,
  type ModelMessage,
  type UIMessage as TanStackUIMessage,
} from "@tanstack/ai";

import { AutoModeController } from "../agent/approval/auto-mode-controller.js";
import { ToolApprovalTable } from "../agent/approval/tool-approval-table.js";
import { CompactionController, type CompactionLease } from "../agent/compaction/compaction-controller.js";
import { keepPolicyProjectionOptions, resolveKeepPolicy } from "../agent/compaction/keep-policy.js";
import { getModelVisibleMessages } from "../agent/compaction/message-chain-projection.js";
import { ToolCompactCache } from "../agent/compaction/tool-compact/tool-compact-cache.js";
import { WireProjectionCache } from "../agent/compaction/wire-projection-cache.js";
import { projectWireFromChannel } from "../agent/compaction/wire-projection.js";
import { readExtensionSummary } from "../agent/extension/extension-summary.js";
import { scopeExtensionOwnerId } from "../agent/extension/owner-id.js";
import { emitPromptSubmitHook } from "../agent/extension/prompt-submit-hook.js";
import {
  emitToolBeforeHook,
  ToolBeforeHookLedger,
  type ToolBeforeHookOutcome,
} from "../agent/extension/tool-before-hook.js";
import {
  backgroundWakeCause,
  COMMAND_JOB_KIND,
  SESSION_END_CANCELLED_MESSAGE,
  TASK_JOB_KIND,
  type BackgroundWakeCause,
} from "../agent/jobs/background-work.js";
import { JobTransitionTracker } from "../agent/jobs/job-transition-tracker.js";
import { ModeCoordinator } from "../agent/mode/mode-coordinator.js";
import { ModeFacet } from "../agent/mode/mode-facet.js";
import { SESSION_LOCK_TTL_MS } from "../agent/persistence/session-lock.js";
import { type SessionSaveReason } from "../agent/persistence/session-sync-tracker.js";
import { type SessionData } from "../agent/persistence/types.js";
import {
  beginPlanExecution as beginPlanExecutionHelper,
  cancelPlanExecution as cancelPlanExecutionHelper,
  completePlan as completePlanHelper,
  getPlanModeState as getPlanModeStateHelper,
  listWorkspacePlans as listWorkspacePlansHelper,
  loadPlanFromWorkspace as loadPlanFromWorkspaceHelper,
  savePlanToWorkspace as savePlanToWorkspaceHelper,
} from "../agent/plan/plan-facet.js";
import { PlanModeController } from "../agent/plan/plan-mode-controller.js";
import { isPlanModeForbiddenTool } from "../agent/plan/plan-tools.js";
import { AgentChatController } from "../agent/run/chat-controller.js";
import { RunCoordinator } from "../agent/run/run-coordinator.js";
import {
  abortManagedAgentRun,
  finalizeManagedAgentRun,
  prepareManagedAgentForRun,
} from "../agent/run/run-lifecycle.js";
import { RunnerWiring } from "../agent/run/runner-wiring.js";
import { SessionFacet } from "../agent/session/session-facet.js";
import { SessionLease } from "../agent/session/session-lease.js";
import { SessionLifecycleService, type SessionLifecycleReason } from "../agent/session/session-lifecycle-service.js";
import { createAgentStatusController, type AgentStatusController } from "../agent/state/agent-status-controller.js";
import { collectPendingInteractions } from "../agent/stream/tool-phase-utils.js";
import { AgentStreamHub } from "../agent/stream-hub/agent-stream-hub.js";
import {
  clearTaskRuns,
  discardRegisteredPrefork,
  peekSubagentRuns,
  peekTaskPreforkCoordinator,
} from "../agent/subagent/subagent-runs.js";
import { buildSubagentSummaries } from "../agent/subagent/subagent-summaries.js";
import { SUBAGENT_EXCLUDED_TOOL_NAMES } from "../agent/subagent/subagent-tool-sets.js";
import { createTaskWorkSource } from "../agent/subagent/task-work-source.js";
import { TurnContextController } from "../agent/turn-context/turn-context-controller.js";
import { type TurnContextSection } from "../agent/turn-context/turn-context-message.js";
import { UsageHistoryService } from "../agent/usage/usage-history-service.js";
import { UsageStore } from "../agent/usage/usage-store.js";
import { getEnv } from "../env";
import { supportsNativeResponsesComputerUse } from "../models/adapter/computer-tools.js";
import { trimBaseURL, type ModelStyle } from "../models/config/model-connection.js";
import { offerableReasoningEfforts } from "../models/types.js";
import { AGENT_EVENT_RUN_ID_PINNED } from "../runtime-types/agent-events.js";
import { DEFAULT_AGENT_MAX_ITERATIONS } from "../runtime-types/agent-limits.js";
import {
  coerceSettledOutcome,
  deriveAgentState,
  isFaultOutcome,
  isSettledCompletion,
  projectAgentStatus,
  transition,
  type AgentState,
  type AgentStateEventType,
  type AgentTransitionEvent,
} from "../runtime-types/agent-state.js";
import { isActiveStatus } from "../runtime-types/agent-status.js";
import { createEpoch, type Epoch } from "../runtime-types/epoch.js";
import { errorMessage } from "../utils/errors.js";
import { generateId } from "../utils/generate-id.js";
import { copyModelMessages } from "../utils/model-messages.js";
import { truncateText } from "../utils/text-truncation.js";

import { AgentConfigSchema } from "./agent-config.js";
import { AgentLogBinding } from "./agent-log-binding.js";
import { handleManagedReactiveCompact, runManualCompact, type ManualCompactHost } from "./compact-facet.js";
import { completeExtensionQuery, DEFAULT_EXTENSION_CALLS_PER_RUN, ExtensionLlmError } from "./extension-completion.js";
import { ExtensionFacet } from "./extension-facet.js";
import { ModelFacet } from "./model-facet.js";
import { RunFinalizer } from "./run-finalizer.js";
import { AgentCommandService } from "./services/agent-command-service.js";
import { AgentToolService } from "./services/agent-tool-service.js";
import { BackgroundWorkService, type BackgroundWorkChange } from "./services/background-work-service.js";
import { CompactionService } from "./services/compaction-service.js";
import { ExtensionRegistryService } from "./services/extension-registry-service.js";
import { MemoryService } from "./services/memory-service.js";
import { SessionService } from "./services/session-service.js";
import { forceKillChildProcesses, releaseAgentResources } from "./teardown-resources.js";
import { dispatchAgentTelemetry } from "./telemetry/emit-agent-telemetry.js";
import { UsageTracker } from "./telemetry/usage-tracker.js";
import { ToolFacet } from "./tool-facet.js";

import type { AgentConfig } from "./agent-config.js";
import type { AgentManager } from "./agent-manager.js";
import type { AgentEvent, AgentEventBus } from "../agent/agent-event-bus";
import type { AgentLog } from "../agent/agent-log";
import type { ApprovalRequirement } from "../agent/approval/approval-requirement.js";
import type { CodeModeExtensionConfig } from "../agent/code-mode";
import type { CompactionConfig, CompactionConfigInput } from "../agent/compaction/types.js";
import type { ComputerUseExtensionConfig } from "../agent/computer-use/extension.js";
import type { DispatchRank } from "../agent/dispatch-order.js";
import type {
  ExtensionCommand,
  ExtensionFactory,
  ExtensionLoader,
  ExtensionRunner,
  ExtensionToolDefinition,
} from "../agent/extension";
import type { PromptSubmitVerdict } from "../agent/extension/prompt-submit-hook.js";
import type {
  ExtensionContext,
  ExtensionLlmRequest,
  ExtensionLlmResult,
  ExtensionRuntimeAccess,
} from "../agent/extension/types.js";
import type { HooksExtensionOptions } from "../agent/hooks/extension.js";
import type { LspExtensionConfig } from "../agent/lsp";
import type { LspManager } from "../agent/lsp/lsp-manager.js";
import type { McpElicitHook, McpExtensionConfig, McpServerConfig } from "../agent/mcp";
import type { McpManager } from "../agent/mcp/manager.js";
import type { MemoryExtensionConfig } from "../agent/memory";
import type { MemoryManager } from "../agent/memory/memory-manager.js";
import type { ModeState } from "../agent/mode/mode-state.js";
import type { AgentPolicyFacts } from "../agent/mode/policy-facts.js";
import type { SessionStore } from "../agent/persistence/session-store.js";
import type { BeginPlanExecutionResult, PlanModeState } from "../agent/plan/plan-mode-controller.js";
import type { AgentRunner } from "../agent/runner/agent-runner.js";
import type { SessionPersistence } from "../agent/session/session-persistence.js";
import type { SkillRegistry, SkillsExtensionConfig } from "../agent/skills";
import type { PreforkDiscardCause } from "../agent/subagent/task-prefork.js";
import type { TodoManager } from "../agent/todo";
import type { ToolsRecord } from "../agent/tools/catalog/tool-set.js";
import type { ToolPresentation } from "../agent/tools/presentation/types.js";
import type { ToModelOutputFn } from "../agent/tools/runtime/contract.js";
import type { AgentToolConfig } from "../agent/tools/tool-config.js";
import type { AgentUIChannel } from "../agent/ui/ui-channel.js";
import type { ResolvedCoreEnv } from "../env";
import type { TextAdapterConfig } from "../models/adapter/adapter-factory.js";
import type { ModelInfo } from "../models/types.js";
import type { AgentRuntime } from "../runtime/agent-runtime.js";
import type {
  AgentEventPayloadMap,
  SessionDiagnosticArea,
  SessionSwitchReason,
} from "../runtime-types/agent-event-payloads.js";
import type { TelemetryEventType, EmitAgentTelemetryOptions, EmitPayloadArgs } from "../runtime-types/agent-events.js";
import type { AgentProfileId } from "../runtime-types/agent-profile.js";
import type { AgentRetryState } from "../runtime-types/agent-retry.js";
import type { AgentStatus, RunFinalizeReason } from "../runtime-types/agent-status.js";
import type {
  RestoredCommandSettlement,
  RestoredTaskSettlement,
  RunningBackgroundWork,
  SessionPersistAllowance,
} from "../runtime-types/session-host.js";
import type {
  QueuedMessageContent,
  AgentIterationState,
  AgentL1State,
  AgentSessionSubagentSummary,
  AgentMode,
  SessionInteractionsSnapshot,
  SessionJobsSnapshot,
  QueuedMessagesSnapshot,
  QueuedSubagentTask,
  WhenClearStatus,
} from "../runtime-types/session-payloads.js";

// ============================================================================
// Config
// ============================================================================

/**
 * `subagent:*` types that move work between seats but cannot change the retained snapshot.
 *
 * The snapshot carries rows AND the queue, so a queue change does refresh it — a discarded seat does
 * not (it has no row and never entered the queue). Kept as an exclusion set, so a new event type
 * refreshes by default.
 */
const NON_ROW_SUBAGENT_EVENTS: ReadonlySet<string> = new Set(["subagent:prefork-discarded"]);

/**
 * Args tuple for {@link ManagedAgent.emitEvent}: the payload is mandatory when its type has a
 * required field, so `emitEvent("job:changed")` no longer compiles into a `{}` frame.
 *
 * The options element is the SHARED `EmitAgentTelemetryOptions`, not a local copy: an envelope
 * override must mean the same thing whether a fact is emitted by the agent, a service or a
 * middleware — that is what lets an async producer name the session it belongs to.
 */
type EmitEventArgs<T extends TelemetryEventType> = EmitPayloadArgs<AgentEventPayloadMap[T]>;

export type ManagedAgentConfig<T = ManagedAgent> = AgentConfig & {
  name: string;
  /**
   * Auto-compaction settings, honoured by `agent-factory.ts` (`createCompactionConfig`).
   *
   * Reachable from hosts through `AgentSessionCreateOptions.compaction`. Omitted ⇒ the derived
   * `{ tokenThreshold: min(contextWindow, 400_000) }` (root agents only).
   */
  compaction?: CompactionConfigInput;
  /**
   * Constructor hook (`ManagedAgent` calls `config.setUp(instance)` at the end of its constructor and
   * returns the result).
   *
   * It runs BEFORE the object graph is wired — `buildManagedAgent` builds the toolset, attaches the
   * event bus and binds the log sink AFTER construction — so a hook cannot use tools or emit events.
   * (The log seam itself is live: entries written here are retained in the pending buffer and drained
   * into the first sink.) It is a construction-time replacement seam (and has no producer today).
   *
   * TODO(core-init): nothing in the repo sets it — no host, manager path, or validator. It works
   * when passed; it simply has no producer, so a customisation here is unreachable from every
   * product surface today.
   */
  setUp?: (instance: T) => T;
  /**
   * Answers an MCP server's `elicitation/create` request for this agent.
   *
   * Reachable from hosts through `AgentSessionCreateOptions.mcpElicit`. Supplying it is what lets
   * the MCP client advertise the `elicitation` capability at all: without a hook the handshake
   * claims nothing and the SDK answers a server's request with a protocol error (it refuses to
   * register a handler for an undeclared capability). Core ships no UI for this — answering means
   * showing one, and the UI is per host.
   */
  mcpElicit?: McpElicitHook;
  /** Profile id: selects the toolset AND is the log/task attribution tag. */
  profileId?: AgentProfileId;
  modelInfo?: ModelInfo;
  modelStyle?: ModelStyle;
  modelBaseURL?: string;
  modelApiKey?: string;
  /**
   * Skill directories. Relative paths resolve against CoreEnv `rootPath`.
   *
   * When SET, exactly these directories are scanned — the `AGENT_SKILL_DIRS` / `~/.agents/skills`
   * / `.agents/skills` defaults are NOT added. When unset, those defaults apply. Reachable from
   * hosts through `AgentSessionCreateOptions.skillDirs`; there is no CLI flag.
   */
  skillDirs?: string[];
  mcpConfigPath?: string;
  /**
   * Explicit MCP servers for this agent, replacing the config file when non-empty.
   * See `AgentSessionCreateOptions.mcpServers` — this is the same option one layer down.
   *
   * TODO(core-init): reachable from ACP and the agent server only. Neither the CLI TUI nor the
   * extension/playground adapters ever pass it (`session-bootstrap.ts` has no `mcpServers`), so
   * those hosts always fall back to `.agents/mcp.json`.
   */
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * Pre-resolved on-disk session id to adopt at bootstrap (before the restore), so a
   * reused/resumed session's id is fixed from the start. The full restore is still performed by
   * the caller via {@link ManagedAgent.restoreSession}. Root agents only.
   */
  initialSessionId?: string;
  /**
   * Whether {@link initialSessionId} came from an empty-session reservation this process wrote.
   *
   * The lease releases it on a failed claim/teardown; a resume target (never reserved here) is not
   * touched.
   */
  initialSessionReserved?: boolean;
  /** Stamp of the empty-session reservation written for {@link initialSessionReserved}. */
  initialSessionReservedAt?: number;
  agentDocFilenames?: string[];
  agentDocLoadOverride?: boolean;
  /**
   * Custom tools for subagents. When set, `spawnSubagent` will use these
   * instead of the default subagent tools. Pass `null` to clear all tools,
   * or omit to use the default read-only + web subagent tools.
   *
   * TODO(core-init): no host-level way to set this. `AgentSessionCreateOptions` has no
   * `subagentTools`, so only a programmatic `createManagedAgent` / `spawnSubagent` caller can —
   * in-repo that is the subagent runner's own override and tests. The DEFAULT set is built by
   * `toolset-factory` (explore profile); `spawnSubagent` applies this override on top of it.
   */
  subagentTools?: ToolsRecord | null;
  /**
   * Programmatic extension factories to load on bootstrap.
   * Each factory is called during agent initialization.
   */
  extensions?: Array<ExtensionFactory>;
  /**
   * Enable the built-in LSP extension (default: true). Set to `false` to disable
   * LSP tools (lsp_diagnostics, lsp_hover, ...) and slash commands. Pass an
   * object to fine-tune which tools are registered (see {@link LspExtensionConfig}).
   */
  lsp?: boolean | LspExtensionConfig;
  /**
   * Enable the built-in Skills extension (default: true). Set to `false` to disable
   * skill tools (list_skills, load_skill) and the available-skills index in turn
   * context. Pass an object to fine-tune behavior (see {@link SkillsExtensionConfig}).
   */
  skills?: boolean | SkillsExtensionConfig;
  /**
   * Enable the built-in Memory extension (default: true). Set to `false` to disable the whole
   * memory capability: tools (memory_list, memory_read, memory_write), the index in turn context,
   * per-turn relevance selection, and end-of-turn extraction. Pass an object to fine-tune behavior
   * (see {@link MemoryExtensionConfig}).
   */
  memory?: boolean | MemoryExtensionConfig;
  /**
   * Enable the built-in commit-attribution extension (default: true). It registers no tools and no
   * commands — only one line of turn context stating that every commit this agent creates ends with
   * the Codent trailer (`🤖 Generated with [Codent](…)` + `Co-Authored-By: Codent <noreply@codent.dev>`).
   *
   * Set to `false` for a host whose commits must not advertise the tool (the convention is product
   * policy, not a technical requirement).
   */
  commitAttribution?: boolean;
  /**
   * Enable the built-in hooks extension (default: true). It reads `.agents/hooks.json` (plus the
   * user-level `~/.codent/hooks.json`) and turns each entry into the interceptor it describes, so a
   * user can run a formatter after an edit, a linter before a commit, or refuse a dangerous command
   * without writing an extension.
   *
   * Set to `false` for a host that must not execute repo-controlled commands; pass
   * `{ path }` to add a config file the CoreEnv can read (on the Node host: the workspace, `~/.agents`,
   * or the read-only `~/.codent`).
   *
   * **Root agent only.** Extensions load for roots (`bootstrapRoot`), so a subagent's tool calls are
   * NOT gated by hooks — the config is inherited into the child for completeness, but nothing there
   * reads it.
   */
  hooks?: boolean | HooksExtensionOptions;
  /**
   * Extension model access limits (`ctx.llm`).
   *
   * Completions are budgeted **per user turn** (`currentRunId`), not per abort controller: a tool
   * phase mints a new controller inside the same run. Budget:
   * so one runaway extension cannot spend a session's whole budget in a single turn. The refusal is
   * reported once per run as `agent:extension-error`.
   */
  extensionLlm?: {
    /** Completions allowed per run (default 20). */
    callsPerRun?: number;
    /** Output-token cap applied when a caller does not set one (default 4096). */
    maxOutputTokens?: number;
  };
  /**
   * Enable the built-in MCP extension (default: true). Set to `false` to disable
   * MCP servers and their `mcp__<server>_<tool>` tools. Pass an object to fine-tune
   * behavior (see {@link McpExtensionConfig}).
   */
  mcp?: boolean | McpExtensionConfig;
  /**
   * Enable the built-in Code Mode extension (default: true). Set to `false` to
   * disable sandboxed TypeScript execution (`execute_typescript`). Pass an object
   * to fine-tune the exposed `external_*` tool subset and lazy behavior (see
   * {@link CodeModeExtensionConfig}). The extension degrades gracefully when the
   * host does not provide a `createIsolateDriver` capability.
   */
  codeMode?: boolean | CodeModeExtensionConfig;
  /**
   * Enable the built-in computer-use extension (default: true). Set to `false` to refuse the model
   * any screen access even on a host that can provide it.
   *
   * Presence is decided by the HOST, not by this flag: the extension is loaded only when
   * `CoreEnv.computer` exists (`@codent/node` reports it when the optional native addon loads AND a
   * display server answers), so a browser host, a container without `DISPLAY`, or a machine where the
   * OS refused accessibility gets no screen tools at all. Pass an object to cap the screenshot
   * history or the settle delay (see {@link ComputerUseExtensionConfig}).
   */
  computerUse?: boolean | ComputerUseExtensionConfig;
  /**
   * Tune lazy-tool discovery for top-level tools marked `lazy: true` (how much of
   * each lazy tool's description appears in the pre-discovery catalog). Defaults
   * to `{ includeDescription: 'none' }`. Only relevant when some tool is lazy.
   */
  lazyToolsConfig?: LazyToolsConfig;
  /**
   * Extra filesystem directories to scan for extensions (before env / defaults).
   * Relative paths resolve against CoreEnv `rootPath`.
   */
  extensionDirs?: string[];
  /** Explicit tool secrets / prefs (hosts pass; tools must not dig CoreEnv env bags). */
  toolConfig?: AgentToolConfig;
};

// ============================================================================
// ManagedAgent — composition root
// ============================================================================

/**
 * Copy the finalized iteration reading.
 *
 * It rides a broadcast payload (`agent:state`) that every observer receives, so a handler writing to
 * it must not reach the run's stored object — the same rule the live counter follows in
 * `readIteration`.
 */
function copyIterationState(state: AgentIterationState | null): AgentIterationState | null {
  return state ? { ...state } : null;
}

/**
 * The `error` field for an `agent:status` row.
 *
 * Only a fault carries it, and only when there is text: the log rule then attaches a structured
 * `entry.error`, so the timeline's failure row names its cause instead of only the transition.
 */
function statusError(status: AgentStatus, error: string): { error?: string } {
  return status === "error" && error.length > 0 ? { error } : {};
}

/** Options for {@link ManagedAgent.abort}. */
type ManagedAgentAbortOptions = { userCancel?: boolean; hadLiveRun?: boolean; skipSignalAbort?: boolean };

/**
 * Central runtime object. Owns composed services and orchestrates cross-service calls.
 * Individual services ({@link MemoryService}, {@link SessionService}, {@link RunCoordinator})
 * hold only their own state; they never reference each other.
 *
 * @deprecated Read state through {@link AgentSession} (`getSnapshot` / `dispatch` / `subscribe`)
 * instead of this object's fields. The class stays exported for the ambient manager and for core's
 * own composition; a host that imports it is holding the layer the Session contract exists to hide.
 */
export class ManagedAgent {
  // ============================================================================
  // Identity
  // ============================================================================

  /**
   * Instance id — an agent *bound to one conversation*: the conversation-scoped state below
   * (the UI channel, `SessionData`, todos, queues, usage) and beside it (`planMode`, `approvals`)
   * lives on this instance, which is why `/resume` re-binds it instead of creating a second one.
   * Process-scoped: re-minted on restart, so it is NOT a correlation key — the disk session is
   * (`AgentSessionSnapshot.activeSessionId`). See ARCHITECTURE.md §1.7.
   */
  readonly id: string;
  name: string;
  /**
   * Single source of truth for agent configuration (AgentConfig fields + agent
   * extras like name/id/modelInfo/skillDirs). Validated through
   * {@link AgentConfigSchema} at construction; mutated in place by
   * {@link updateConfig} so all runtime readers (`run-agent`, snapshots) see
   * updates immediately.
   */
  readonly config: ManagedAgentConfig;

  // ============================================================================
  // L1 state + local emitter
  // ============================================================================

  /** Lifecycle — hosts read via getter; mutate through {@link setStatus}. */
  private currentStatus: AgentStatus;
  /** Model adoption / metadata / compaction-budget facet. */
  private readonly modelFacet: ModelFacet;
  /** Explicit axes behind {@link currentStatus}; `transitionStatus` is the writer. */
  private agentState: AgentState = deriveAgentState("idle");
  /** Tools awaiting user approval in the current run (set by approval middleware). */
  private pendingApprovalCount: number;
  /** Nesting depth of a session restore (see `beginSessionRestore`). */
  private sessionRestoreDepth = 0;
  /** Session adopted by the current restore transaction's tail (cleared at transaction edges). */
  private sessionRestoreTailSession: SessionData | null = null;
  /**
   * Channel revision the retained `interaction` snapshot was last derived from.
   *
   * Pending approvals / `ask_user` live in the transcript, so the snapshot can only change with it.
   * Recomputing on every state transition walked every message part twice, several times per turn —
   * the most expensive thing a status change did on a long session, and it could not observe a new
   * answer anyway. `-1` (no UI channel yet) always recomputes.
   */
  private interactionsRevision = -1;
  /** Set by {@link markDestroyed}: late async continuations must not start work on a dead runtime. */
  private destroyed = false;
  /**
   * Session generation captured when the UI channel is detached (teardown / explicit detach).
   *
   * Keeping the number on the agent lets `captureEpoch` stay independent of the channel binding:
   * teardown releases the channel (approval subscription + bus retained provider) instead of
   * pinning the old agent graph for the life of the process. Destroyed agents still return a
   * non-comparable sentinel so even an epoch captured AFTER destroy is never current.
   */
  private finalSessionGeneration: number | undefined;
  /** Session-transition state coalescing: publish one L1 frame after unload/load commits. */
  private stateBatchDepth = 0;
  private stateBatchPending = false;
  /** The status the batch started from; the net move is emitted once at the end. */
  private stateBatchStartStatus: AgentStatus | null = null;
  private stateBatchStatusPending = false;
  /**
   * The last transition event that moved the status inside the batch.
   *
   * `endStateBatch` publishes ONE merged row, so it has to say *what* moved: reporting every batch as
   * `reset` labelled a `reset → interrupt` (status `aborted`) and a session unload as "reset", and
   * consumers that classify by `event` counted cancels and failures as resets.
   */
  private stateBatchLastEvent: AgentStateEventType | null = null;
  /** The wait established by the last status move in the batch (if any). */
  private stateBatchWait: "approval" | "question" | undefined;

  // ============================================================================
  // Composed services / controllers
  // ============================================================================

  /** Composed services — each owns only its domain state */
  readonly usage: UsageTracker;
  readonly memory: MemoryService;
  readonly session: SessionService;
  /** Global (cross-session) LLM usage persistence — contribution-graph source. */
  readonly usageHistory: UsageHistoryService;
  readonly run: RunCoordinator;
  /** `tool:before:*` outcomes shared by the authorization pipeline and the execution middleware. */
  private readonly toolBeforeHooks = new ToolBeforeHookLedger();

  /** Session ownership/identity state machine (see `agent/session/session-lease.ts`). */
  readonly sessionLease: SessionLease;
  /** Cached live accessors handed to extensions (`ctx.llm`, run/session facts). */
  private extensionRuntime: ExtensionRuntimeAccess | null = null;
  /**
   * Extension completion budgets per run id. A late completion from an older run charges its own
   * bucket instead of resetting the current run's counter; bounded LRU keeps memory bounded.
   */
  private readonly extensionLlmBudgets = new Map<string, { count: number; reported: boolean }>();
  readonly statusController: AgentStatusController;
  /** End-of-run sequence (outcome → persist → finalize → turn summary). */
  readonly runFinalizer: RunFinalizer;
  /** Plan mode (read-only planning → execute). Root agents only; subagents leave phase off. */
  readonly planMode: PlanModeController;
  /** Auto mode — automatically approve tool approval prompts. Cleared on reset / `/new`. */
  readonly autoMode: AutoModeController;
  /** Plan/auto mutual exclusion + mode persistence/restore. */
  readonly mode: ModeCoordinator;
  /** Session-backed tool-approval interrupt table. */
  private approvals: ToolApprovalTable;

  // ============================================================================
  // Tools / registries / extensions
  // ============================================================================

  tools: ToolsRecord;
  /** Unified per-agent tool service (built-ins + extension registrations). */
  readonly toolService: AgentToolService;
  private todoManager: TodoManager | null;
  private mcpManager: McpManager | null = null;
  /** Live LSP manager (a handle for the synchronous teardown kill; replaced on session restart). */
  private lspManager: LspManager | null = null;
  private skillRegistry: SkillRegistry | null = null;
  log: AgentLog;
  /** Workspace log sink lifetime (bind once / flush-on-destroy). */
  private readonly logBinding: AgentLogBinding;
  /** Extension / tool / integration registration domain (todo, MCP, skills, extensions). */
  readonly extensions: ExtensionRegistryService;

  // ============================================================================
  // Agent tree + timestamps
  // ============================================================================

  parentId?: string;
  /** Disk session this child belongs to; set by `spawnSubagent` for session-scoped subagent rows. */
  private sessionScopeId?: string;
  parentTaskId?: string;
  childIds: string[];
  createdAt: number;
  updatedAt: number;

  // ============================================================================
  // Run / UI / model wiring
  // ============================================================================

  /**
   * Runner cache + text adapter + UI channel, as one cluster: the cached
   * {@link AgentRunner} is only valid for the config it was built from, so the
   * cache and its invalidation rule live together (see
   * `managed-agent-runner-wiring.ts`).
   */
  private readonly runnerWiring: RunnerWiring;

  /** Package-internal TanStack runner wiring — not part of the host-facing surface. */
  resolveTextAdapter?: () => TextAdapterConfig | null | Promise<TextAdapterConfig | null>;
  /** Live command/task/compact streams for the session `summary` / `tool` projection. */
  private readonly streamHub: AgentStreamHub;
  private chatController?: AgentChatController;
  /**
   * Compaction ownership: the single home for the current compaction's generation, its status
   * (`compacting` and what it returns to), its start/complete/error events, and the manual
   * summarizer's `AbortController`. Auto / reactive / manual all go through it, so a producer
   * cannot bump ownership without also owning the restore — which is how the agent used to get
   * stuck in `compacting`.
   */
  readonly compactions: CompactionController;
  /** Per-agent background work ownership: one facade, two sources (commands + tasks). */
  private backgroundWork?: BackgroundWorkService;
  /**
   * Signature of the pending set that already produced a wake turn.
   *
   * The pump's `finally` re-checks after every turn. If delivery cannot be recorded (a read-only
   * workspace makes `markDelivered` fail), the same completion stays pending forever and each turn
   * woke another paid turn with byte-identical content. A wake is only scheduled when the set
   * changes; a refused wake (parked/planning) does not record the signature, so it can retry later.
   */
  private backgroundWakeSignature: string | null = null;
  /** The command source handle (tools' `AgentCommandPort`, registry, `<background_jobs>` pointer). */
  private commandService?: AgentCommandService;
  /**
   * Why the next promptless turn exists (`job` / `task` / `reminder`), recorded by whoever starts it
   * and consumed once by `run:wake`. A refused wake never records, so a later reminder cannot inherit
   * someone else's cause.
   */
  private pendingWakeCause?: BackgroundWakeCause;
  /**
   * Fingerprints (`style|model|baseURL`) for which the endpoint rejected the native Responses
   * `computer` tool. Kept per model/endpoint so a switch can try again, while returning to a model
   * that already rejected it stays on the portable function schema.
   */
  private nativeComputerUseRejectedFor = new Set<string>();
  /** Set by AgentManager to route events to listeners. */
  dispatchEvent?: (event: AgentEvent) => void;
  /** Scoped unified event bus for this agent (set by the factory). */
  private eventBus?: AgentEventBus;
  /** Listeners notified when the scoped bus is attached/replaced (e.g. early subscribers). */
  private readonly eventBusAttachedListeners = new Set<() => void>();
  /** Disposers for the retained providers this agent registers on its scoped bus. */
  private retainedDisposers: Array<() => void> = [];
  /** Owning manager — set when registered via {@link AgentManager.createManagedAgent}. */
  manager?: AgentManager;
  /** Deferred bootstrap telemetry for hosts that must restore/init chat before session:start. */
  private bootstrapEvents?: () => Promise<void>;
  /**
   * Runtime this agent belongs to (env + model provider) — set by the factory from the
   * owning manager. `undefined` means the ambient runtime (legacy single-instance hosts).
   */
  runtime?: AgentRuntime;
  modelInfo: ModelInfo | null;

  // ============================================================================
  // Compaction / session sync
  // ============================================================================

  private compaction: CompactionService;
  /** Shared channel → wire projection cache (see `getWireProjectionCache`). */
  private wireProjectionCache: WireProjectionCache | null = null;
  private toolCompactCache: ToolCompactCache;
  /**
   * Last published `subagents` row list, for de-duplication.
   *
   * A child's status beats (thinking → responding → running) each republish the whole table, and
   * a turn also ends with a `subagent:*` frame: four parallel tasks produced hundreds of identical
   * full-table SSE frames per turn. The rows are small, so serializing them is cheaper than the
   * frame it suppresses.
   */
  private lastSubagentsSignature: string | null = null;
  /** Last published `session:jobs` snapshot (see {@link publishBackgroundWork}). */
  private lastJobsSignature: string | null = null;
  /**
   * Last published retained snapshot, for de-duplication.
   *
   * `publishStateChange` is called for every status flip AND for unrelated state changes (todo,
   * extensions, errors), so it used to re-send byte-identical `agent:state` / `session:mode`
   * frames — hundreds per session over SSE. The subagent list already dedupes this way; these are
   * the other two high-frequency snapshots.
   */
  private lastStateSignature: string | null = null;
  private lastModeSignature: string | null = null;
  private lastToolPresentationSignature: string | null = null;
  /**
   * Background rows' previous status + first-seen run, for the `job:changed` transitions.
   *
   * The two facts are one piece of state (a row id's history across publishes), so they live in one
   * owner rather than as two maps on the composition root; see {@link JobTransitionTracker}.
   */
  private readonly jobTransitions = new JobTransitionTracker();
  /** In-flight reservation releases by session id, so teardown can await the same write once. */
  private readonly reservationReleases = new Map<string, Promise<void>>();
  readonly sessionPersistence: SessionPersistence;
  /** Session identity + tracker facet (persistence, setSessionData, placeholders). */
  private readonly sessionFacet: SessionFacet;
  /** Plan/auto/approval-policy facet (owns the coordinator-facing view). */
  private readonly modeFacet: ModeFacet;
  /** Tool registry/presentation/decorator facet. */
  private readonly toolFacet: ToolFacet;
  /** Extension registry read surface. */
  private readonly extensionFacet: ExtensionFacet;
  /** Session switch/reset transaction owner (stop producers, clear transient state). */
  readonly sessionLifecycle: SessionLifecycleService;

  // ============================================================================
  // Run lifecycle flags + timing
  // ============================================================================

  // Run lifecycle flags/timing moved to RunCoordinator (this.run) — methods below delegate.

  // ============================================================================
  // Prompt / turn context
  // ============================================================================

  /** Prompt + dynamic turn-context state (frozen prefix, admission, instruction detection). */
  private readonly turnContext: TurnContextController;

  constructor(
    config: ManagedAgentConfig,
    init: {
      id?: string;
      log: AgentLog;
      tools: ToolsRecord;
      todoManager: TodoManager | null;
      parentId?: string;
      /** Runtime this agent belongs to (env + provider); undefined = ambient. */
      runtime?: AgentRuntime;
      usage?: UsageTracker;
      memory?: MemoryService;
      session?: SessionService;
      usageHistory?: UsageHistoryService;
      compaction?: CompactionService;
    }
  ) {
    // Core mints the id, or takes the one core itself assigned to a spawned subagent (`init.id`, e.g.
    // `subagent_…`). A host cannot choose one: `ManagedAgentConfig` has no `id` — an id a host could
    // set is an id a host would correlate against, and this one is per-process (the disk session is
    // the correlation key; ARCHITECTURE.md §1.7).
    this.id = init.id ?? generateId("agent");
    // Runner cache / adapter / UI channel are one cluster (see managed-agent-runner-wiring.ts).
    this.runnerWiring = new RunnerWiring({
      getEventBus: () => this.eventBus,
      onApprovalRequest: (request) => {
        this.approvals.upsert({
          id: request.approvalId!,
          toolCallId: request.toolCallId!,
          status: "pending",
        });
      },
    });
    this.name = config.name;
    // Single source of truth: shallow-copy the agent extras, then overlay the
    // zod-parsed AgentConfig subset (validation + defaults, e.g. maxIterations).
    this.config = { ...config, ...AgentConfigSchema.parse(config) };
    this.log = init.log;
    this.logBinding = new AgentLogBinding({
      getLog: () => this.log,
      getCoreEnv: () => this.getCoreEnv(),
      attachViaManager: (log, options) => this.manager?.getLogExtension()?.attachSink(log, options),
      // A build that failed before the sink was bound drops its bootstrap buffer with the object.
      // stderr is the only reader there for a browser/ACP host, so the loss is reported on the one
      // channel the session still has.
      onEntriesDropped: (info) => {
        const detail = info.stage === "closed" ? "(log closed after teardown)" : "(no sink bound)";
        this.emitEvent("session:save-error", {
          target: "agent log",
          error:
            `dropped ${info.count} buffered log entr${info.count === 1 ? "y" : "ies"} ${detail}` +
            (info.capDropped ? ` (+${info.capDropped} cap-overflowed)` : ""),
        });
      },
    });
    this.tools = init.tools;
    this.toolService = new AgentToolService(this.tools);
    this.todoManager = init.todoManager ?? null;
    // Always its own service, never injectable. It holds per-agent extension state that cannot be
    // shared: the AgentToolService's owner stacks, a single `ExtensionRunner` slot, and extension
    // commands. Two agents sharing one would overwrite each other's tool objects and handlers, not
    // just their presentation descriptors — and the owner-id scoping applied at this boundary
    // cannot help, because the later agent's `setExtensionRunner` replaces the first agent's runner
    // outright. Keeping it un-injectable makes "one registry per agent" unexpressible rather than
    // merely conventional. MCP / todo / skill state lives on this agent, not the extension service.
    this.extensions = new ExtensionRegistryService(this.toolService);
    this.extensionFacet = new ExtensionFacet({ getRegistry: () => this.extensions });
    this.parentId = init.parentId;
    this.runtime = init.runtime;
    this.usage = init.usage ?? new UsageTracker();
    // A child's usage is part of the parent's `subagents` row, and nothing else republishes that row
    // for token accrual: the retained channel is rebuilt on status/phase events, so a long `task`
    // kept its spawn-time numbers until the next flip (a reconnecting client then saw the whole run
    // land at once). The tracker is the only place that knows the numbers moved.
    this.usage.setChangeListener(() => {
      if (!this.parentId) return;
      this.manager?.getAgent(this.parentId)?.refreshSubagents();
    });
    this.memory =
      init.memory ??
      new MemoryService((type, data) => {
        // The service owns the memory telemetry; it is constructed here so the sink is the
        // agent's own emitter (extensions cannot emit bus events, and the memory extension is
        // only the trigger for selection).
        this.emitEvent(type, data);
      });
    this.session = init.session ?? new SessionService();
    // Cross-process lock identity: the agent id alone is not unique across processes (two hosts both
    // name their root "main"), so `SessionLock` composes it with a per-process instance id.
    this.session.setLockOwner(this.id);
    // A cross-process lock can be taken over after a stale window (long event-loop block, paused
    // debugger). The heartbeat notices it; without a handler the takeover was silent and this process
    // kept appending to the same log. `SessionService` refuses writes from here on; this row says why.
    this.session.setLockLostHandler((sessionId, reason) => {
      const cause =
        reason === undefined
          ? `another process took it over (stale for over ${Math.ceil(SESSION_LOCK_TTL_MS / 1000)}s)`
          : `the lock handover failed (${errorMessage(reason)})`;
      const message =
        `Lost the cross-process lock on session ${sessionId}: ${cause}. ` +
        `Writes are paused until that process closes; the next message retries the lock.`;
      // ONE event. `session:save-error` is channel-backed (hosts surface it) AND log-backed, while
      // the `session:diagnostic` beside it had no channel and existed only so the timeline would
      // say the same sentence — two rows, one fact, and a reader could not tell whether the lock
      // was lost twice. The message already names the session, so the diagnostic's `details` added
      // nothing.
      this.emitEvent("session:save-error", { target: "session", error: message });
    });
    this.sessionFacet = new SessionFacet(this);
    this.sessionPersistence = this.sessionFacet.persistence;
    // The store resolves the runtime env when bound, else ambient lazily at first write.
    this.usageHistory = init.usageHistory ?? new UsageHistoryService(new UsageStore(this.runtime?.env));
    this.run = new RunCoordinator();
    this.sessionLease = new SessionLease(this.id, {
      acquire: (sessionId, ownerId) => this.manager?.acquireSessionOwnership(sessionId, ownerId) ?? true,
      release: (sessionId, ownerId) => this.manager?.releaseSessionOwnership(sessionId, ownerId),
      releaseReservation: (sessionId, expectedReservedAt) => {
        const catalog = this.session.getCatalog();
        if (!catalog) return Promise.resolve();
        const pending = catalog.releaseReservation(sessionId, expectedReservedAt).catch(() => undefined);
        this.reservationReleases.set(sessionId, pending);
        void pending.then(() => {
          if (this.reservationReleases.get(sessionId) === pending) this.reservationReleases.delete(sessionId);
        });
        return pending;
      },
      onCommit: () => {
        // A generation bump invalidates anything holding the previous transcript. Both this and
        // `onAdopt` may bump during one switch (restore adopts, then commits); that is deliberate —
        // the value is only ever compared for EQUALITY by stale-run guards, never used as a delta
        // counter, and skipping either bump would let a late writer append to the wrong transcript.
        this.getUI()?.advanceSessionGeneration();
      },
      onAdopt: (_sessionId, uiMessages) => {
        if (uiMessages) this.sessionFacet.resetSessionSyncTracker(uiMessages);
        // The transcript was replaced, so a run still unwinding belongs to the old one. This is
        // also the ONLY boundary for a same-id `/resume`: `commit()` is idempotent for the session
        // that is already active (it must not advance twice for a plain re-commit), so without this
        // the generation stayed put and late tool chunks from the aborted run could append to the
        // transcript that had just been restored — and be persisted with it.
        this.getUI()?.advanceSessionGeneration();
      },
    });
    this.modelFacet = new ModelFacet({
      // `config` is mutated in place (Object.assign) and `runtime` is assigned before this facet is
      // constructed, so capturing both keeps live values without property getters (forbidden on
      // ManagedAgent by the accessor convention).
      config: this.config,
      usage: this.usage,
      runtime: this.runtime,
      getModelInfo: () => this.modelInfo,
      applyModelInfo: (info) => {
        this.modelInfo = info;
      },
      setModel: (next, options) => this.setModel(next, options),
      getCompactionConfig: () => this.getCompactionConfig(),
      refreshState: () => this.refreshState(),
      invalidateRunner: () => {
        // The text adapter also captures modelInfo (reasoning echo, structured output, pricing), so
        // it must be dropped together with the runner when late metadata arrives.
        this.setTextAdapter(undefined);
        this.invalidateRunner();
      },
      emitEvent: (type, payload) => this.emitEvent(type, payload as never),
      emitDiagnostic: (area, message, options) =>
        this.emitDiagnostic(area, message, options as Parameters<typeof this.emitDiagnostic>[2]),
    });
    this.childIds = [];
    this.createdAt = Date.now();
    this.updatedAt = Date.now();
    this.statusController = createAgentStatusController({
      getStatus: () => this.getStatus(),
      getAgentState: () => this.agentState,
      transition: (event) => this.transitionStatus(event),
      setStatus: (status, trigger) => this.setStatus(status, trigger),
      getError: () => this.getError(),
      setError: (error) => this.setError(error),
      setPendingApprovalCount: (count) => this.setPendingApprovalCount(count),
      // Same transcript the retained `interactions` projection reads, so the count and the list
      // can never describe two different states.
      getMessages: () => this.getUI()?.getMessages() ?? [],
      // Identity, not name: a server tool that shadows `ask_user` is not the wait the status names.
      isClientTool: (toolName) => this.isClientTool(toolName),
      setFinishReason: (reason) => {
        this.run.setLastFinishReason(reason);
      },
      // The controller is built before `this.mode`; the callback is read per call, at runtime.
      shouldAutoApprove: () => this.mode.shouldAutoApprove(),
      emitEvent: (type, ...args) => this.emitEvent(type, ...args),
      beginStateBatch: () => this.beginStateBatch(),
      endStateBatch: () => this.endStateBatch(),
    });
    this.compactions = new CompactionController({
      getStatus: () => this.getStatus(),
      getAgentState: () => this.agentState,
      transition: (event) => this.transitionStatus(event),
      setStatus: (status, trigger) => this.setStatus(status, trigger),
      setError: (error) => this.setError(error),
      emitEvent: (type, ...args) => this.emitEvent(type, ...args),
    });
    this.runFinalizer = new RunFinalizer({
      status: this.statusController,
      getStatus: () => this.getStatus(),
      getAgentState: () => this.agentState,
      getError: () => this.getError(),
      getAbortReason: () => this.run.getAbortReason(),
      finalizeRun: (reason, options) => this.finalizeRun(reason, options),
      captureFinalIteration: () => this.run.setLastIterationState(this.run.getIterationState()),
      discardPreforkRuns: (cause) => this.discardPreforkRuns(cause),
      emitEvent: (type, ...args) => this.emitEvent(type, ...args),
      usage: this.usage,
    });

    this.planMode = new PlanModeController({
      getTodoManager: () => this.getTodoManager(),
      getCoreEnv: () => this.getCoreEnv(),
      // A plan artifact is written from a fire-and-forget callback; the guard keeps a write that
      // resolves after a session switch from landing in the target.
      captureStaleness: () => this.captureStaleness(),
      emitEvent: (type, ...args) => this.emitEvent(type, ...args),
      onPhaseChange: () => {
        this.invalidateRunner();
        this.emitStateChange();
        // A background completion refused while plan mode was `ready`/`planning` was never
        // re-armed; leaving those phases re-checks pending work so an idle session wakes.
        void this.wakeForBackgroundWork();
      },
      // Every phase transition is session state. `enablePlan`/`setAuto` already persist through
      // `ModeCoordinator`; execute/retro/complete/cancel reach here instead.
      persist: () => this.persistSession(),
    });
    // A mode switch is session state (autoMode is persisted with every save), so
    // emit it live AND persist: otherwise a toggle that is not followed by another
    // turn/state change is lost on the next launch.
    this.autoMode = new AutoModeController((enabled) => {
      // `session:mode` is a retained projection (an explicit `false` in the log table), so the
      // append-only record of this switch is its own event. Without it the timeline cannot explain
      // why a stretch of approvals needed no human — in one session 595 of 665.
      this.emitEvent("mode:change", { field: "auto", auto: enabled });
      this.emitStateChange();
      this.persistSession();
    });
    this.modeFacet = new ModeFacet({ getMode: () => this.mode, getModeState: () => this.getModeState() });
    this.mode = new ModeCoordinator({
      planMode: this.planMode,
      autoMode: this.autoMode,
      persist: () => this.persistSession(),
    });
    this.approvals = new ToolApprovalTable({
      onResolved: (resolution) => {
        this.emitEvent("agent:tool-approval-resolved", {
          tool_call_id: resolution.toolCallId,
          approval_id: resolution.approvalId,
          tool_name: resolution.toolName,
          decision: resolution.decision,
          ...(resolution.reason ? { reason: resolution.reason } : {}),
          ...(resolution.source ? { source: resolution.source } : {}),
        });
      },
    });

    // ============================================================================
    // L1 state + local emitter (inline inits)
    // ============================================================================
    this.currentStatus = "idle";
    this.run.setError("");
    this.pendingApprovalCount = 0;

    // ====================================================================================
    // (Tools / registries / extensions init moved into ExtensionRegistryService)
    // ====================================================================================

    // ============================================================================
    // Run / UI / model wiring (inline inits)
    // ============================================================================
    this.streamHub = new AgentStreamHub();
    this.modelInfo = null;

    // ============================================================================
    // Compaction / session sync (inline inits)
    // ============================================================================
    this.compaction = init.compaction ?? new CompactionService();
    this.toolCompactCache = new ToolCompactCache();
    this.toolFacet = new ToolFacet({
      getToolService: () => this.toolService,
      getTools: () => this.tools,
      getToolCompactCache: () => this.toolCompactCache,
    });

    // ============================================================================
    // (Run lifecycle flags + timing inits moved into RunCoordinator)
    // ============================================================================

    // ============================================================================
    // Prompt / turn context (owned by the controller)
    // ============================================================================
    this.turnContext = new TurnContextController({
      agentId: this.id,
      getConfig: () => this.config,
      getCoreEnv: () => this.getCoreEnv(),
      getSessionId: () => this.getSessionData()?.id,
      getModeState: () => this.mode.getState(),
      getExtensionRunner: () => this.extensions.getExtensionRunner(),
      getParentId: () => this.parentId,
      onPromptBefore: (input) => this.emitEvent("prompt:before", input),
      invalidateRunner: () => this.invalidateRunner(),
      emitDiagnostic: (area, message, options) => this.emitDiagnostic(area, message, options),
    });

    this.sessionLifecycle = new SessionLifecycleService(
      {
        lease: this.sessionLease,
        run: {
          run: this.run,
          statusController: this.statusController,
          stopActiveRun: (reason) => this.stopActiveRun(reason),
          peekQueuedInput: () => this.getChatController()?.getQueuedMessages() ?? { steer: [], followUp: [] },
          clearQueuedInput: () => this.clearQueuedMessages(),
          abortManualCompaction: (reason) => {
            // Do NOT clear the auto-compact retry floor here: this runs in every unload, including
            // a failed `/resume` whose recovery re-opens the same session. The floor is cleared at
            // a committed session reset (`resetTransientState`), not on teardown.
            this.compactions.abortForTeardown(reason);
          },
          cascadeAbortToChildren: (reason) => this.cascadeAbortToChildren(reason),
          discardPreforkRuns: () => this.discardPreforkRuns(),
          resetRunOutcome: () => this.resetRunOutcome(),
          clearErrorAndRetry: () => {
            this.setError("");
            this.run.setRetryState(null);
          },
          clearPendingApprovals: () => {
            // Route through the one setter so the state frame is emitted; a bare field write left
            // the snapshot/ACP badge on the old count whenever this ran outside a state batch.
            this.setPendingApprovalCount(0);
          },
          syncInteractionStateFromUIMessages: (messages) => this.syncInteractionStateFromUIMessages(messages),
        },
        transcript: {
          sessionPersistence: this.sessionPersistence,
          getSessionData: () => this.getSessionData(),
          setSessionData: (data) => this.setSessionData(data),
          setDisplayName: (name) => this.setDisplayName(name),
          getSessionStore: () => this.getSessionStore(),
          awaitPersistIdle: () => this.session.awaitPersistIdle(),
          getTranscriptMessages: () => this.getUI()?.getMessages() ?? [],
          advanceSessionGeneration: () => {
            this.getUI()?.advanceSessionGeneration();
          },
          // Cross-process exclusivity after a commit: `/new` never passes through the restore read,
          // so the session it just created would otherwise stay unlocked while another process could
          // resume it. Idempotent for the restore path (it already holds the id).
          lockSession: (sessionId) => this.session.lockSession(sessionId),
          getChatController: () => this.getChatController(),
          emitSessionNew: (sessionId, reason) => this.emitEvent("session:new", { sessionId, reason }),
          emitSessionSwitch: (fromSessionId, toSessionId, messageCount, reason) =>
            // The departure belongs to the session being left, so the envelope must say so: the log is
            // one workspace-scoped file that is never re-pointed, and without the explicit id the
            // envelope default would stamp the TARGET (the adoption already ran), making the line
            // contradict its own payload.
            this.emitEvent(
              "session:switch",
              { fromSessionId, toSessionId, messageCount, reason },
              { sessionId: fromSessionId }
            ),
          refreshState: () => this.refreshState(),
          refreshSubagents: () => this.refreshSubagents(),
          beginStateBatch: () => this.beginStateBatch(),
          endStateBatch: () => this.endStateBatch(),
          beginSessionRestore: () => this.beginSessionRestore(),
          endSessionRestore: () => this.endSessionRestore(),
          resetSessionSyncTracker: () => this.resetSessionSyncTracker(),
          resetIterationProgress: () => this.resetIterationProgress(),
        },
        mode: {
          mode: this.mode,
          approvals: this.approvals,
          resetTurnContext: () => this.turnContext.resetTurnState(),
          resetMediaHydrationMisses: () => this.setMediaHydrationMisses(0),
        },
        sidecars: {
          getCompaction: () => this.compaction,
          clearCompactionRetryFloor: () => this.compactions.clearAutoRetryFloor(),
          memory: this.memory,
          usage: this.usage,
          streamHub: this.streamHub,
          getTodoManager: () => this.getTodoManager(),
          getToolCompactCache: () => this.getToolCompactCache(),
          clearExtensionUi: () => this.getExtensionRunner()?.clearUISlots(),
          clearExtensionSessionNotices: () => this.getExtensionRunner()?.clearSessionNotices(),
          // Task phase records and pre-fork seats belong to the conversation being left.
          clearTaskRuns: () => clearTaskRuns(this),
          clearToolBeforeHooks: () => this.toolBeforeHooks.clear(),
          // The agents behind those tasks too: `autoDestroy: false` keeps a finished task for its
          // preview, so a switch is the only point that can release the child (UI channel, log sink,
          // tool state) without destroying a preview the user is still looking at.
          destroyChildAgents: (reason) => {
            const manager = this.manager;
            if (!manager || this.childIds.length === 0) return;
            for (const childId of [...this.childIds]) {
              try {
                manager.destroyAgent(childId);
              } catch (error) {
                this.emitDiagnostic("session", "Failed to destroy a subagent during a session switch", {
                  level: "warn",
                  data: { childId, reason },
                  error: String(error),
                });
              }
            }
          },
          // The teardown is asynchronous even though `destroyAgent` is not (extension deactivate,
          // MCP/LSP shutdown, log flush). The switch awaits it so the leaving session's child teardown
          // has FINISHED before the target is presented — otherwise a late `subagent:destroyed` row
          // re-appears in the new timeline. Note what that buys and what it does not: the rows are
          // emitted AFTER the session pointer moved, so their envelope carries the NEW session id (only
          // the snapshot is corrected, by the `refreshSubagents` that follows). Waiting is about
          // ordering, not attribution.
          //
          // Bounded but manager-wide (`settleTeardowns` awaits every in-flight teardown, not just these
          // children): a concurrent slow teardown can delay a switch up to the per-step ceiling. Scoping
          // it per destroyed child would need the coordinator to track teardowns by agent id.
          settleChildTeardowns: () => this.manager?.settleTeardowns?.() ?? Promise.resolve(),
          resetBackgroundWork: (reason) => {
            // Drop the facade whole: its sources are closed/generation-bumped by `reset()`, and the
            // next session builds a fresh pair (same lifecycle the command registry always had).
            // Return the promise: the switch transaction awaits it before completing (a re-resume
            // must not race a late job-record deletion).
            //
            // Only a REAL switch reaches this: a same-session reload keeps the facade, its rows and
            // the dedupe map, because they describe the conversation that stays active.
            const work = this.backgroundWork;
            this.backgroundWork = undefined;
            this.commandService = undefined;
            this.backgroundWakeSignature = null;
            this.jobTransitions.clear();
            if (!work) return Promise.resolve();
            return work.reset(reason).catch((error: unknown) => {
              this.emitDiagnostic("jobs", "Failed to reset background work", {
                level: "warn",
                data: { reason },
                error: String(error),
              });
            });
          },
          // Runs AFTER the switch resolves (the facade is dropped by the reset, and a wake is refused
          // mid-switch). It rebuilds the facade, restores un-notified records and starts the wake turn.
          resumeBackgroundWork: () => this.resumeBackgroundWork(),
          warn: (message, data, options) =>
            this.emitEvent(
              "session:diagnostic",
              {
                area: "session",
                message,
                level: "warn",
                ...(typeof data?.error === "string" ? { error: data.error } : {}),
                ...(data ? { details: diagnosticDetails(data) } : {}),
              },
              options?.sessionId ? { sessionId: options.sessionId } : undefined
            ),
        },
      },
      {
        onTransactionStart: () => this.clearSessionRestoreTail(),
        onTransactionEnd: () => this.clearSessionRestoreTail(),
      }
    );

    if (config.setUp) {
      return config.setUp(this);
    }

    return this;
  }

  // ============================================================================
  // Status & events
  // ============================================================================

  /** Host-facing status (read-only; use {@link setStatus} to mutate). */
  getStatus(): AgentStatus {
    return this.currentStatus;
  }

  /** Host-facing UI channel when present (read-only; package-internal {@link setUIChannel}). */
  getUI(): AgentUIChannel | undefined {
    return this.runnerWiring.getUI();
  }

  getError(): string {
    return this.run.getError();
  }

  getPendingApprovalCount(): number {
    return this.pendingApprovalCount;
  }

  getStreamStartedAt(): number {
    return this.run.getStreamStartedAt();
  }

  setStreamStartedAt(value: number): void {
    this.run.setStreamStartedAt(value);
  }

  getLastStreamDurationMs(): number {
    return this.run.getLastStreamDurationMs();
  }

  /** Model finish reason of the last completed run, or null before one. */
  getLastFinishReason(): string | null {
    return this.run.getLastFinishReason();
  }

  /**
   * Legacy status writer (host compatibility, plus `compaction-start`'s `compacting` phase when a host
   * supplies no transition function).
   *
   * `@internal` — new writers use {@link transitionStatus}. Rebuilding the axes from a projection is
   * lossy by nature (it cannot see `resumeRun`/`resumeOutcome` behind a live compaction lease), so
   * a destroyed agent — the one state that must never be resurrected — refuses it outright, and
   * `compacting` is accepted only from `compaction-start` (the lease has already been claimed).
   */
  setStatus(status: AgentStatus, event?: AgentStateEventType): void {
    if (this.destroyed) return;
    const decision = this.resolveStatusWrite(status, event);
    switch (decision.kind) {
      case "noop":
        return;
      case "transition":
        this.transitionStatus(decision.event);
        return;
      case "ignore":
        this.emitDiagnostic("session", decision.reason, { level: "warn", data: decision.data });
        return;
      case "rebuild":
        this.agentState = decision.next;
        this.applyStatus(status, event);
        return;
      default: {
        // Exhaustive: a new decision kind must be handled here instead of silently doing nothing.
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
  }

  /**
   * What a legacy status write means in AXIS terms — the one place that decides.
   *
   * `AgentStatus` is a lossy projection of `AgentState`, so three things cannot be rebuilt from it:
   * a pending wait, a live compaction lease, and "verdict + pending question". The writer therefore
   * drives the transition that expresses the intent, refuses the write with a diagnostic, or
   * rebuilds the axes from the projection. Keeping the decision here (instead of interleaved with
   * the write) makes the precedence order readable; `setStatus` only applies the verdict.
   *
   * A rebuild is still needed for `running` / `thinking` / `responding`: the transition table has no
   * event that produces `run: "streaming", stream: "none"` (only `prepare`, which parks at
   * `preparing`, and `stream-chunk`, which records a stream phase), so `deriveAgentState` remains
   * the only faithful mapping for those three.
   */
  private resolveStatusWrite(
    status: AgentStatus,
    event?: AgentStateEventType
  ):
    | { kind: "noop" }
    | { kind: "ignore"; reason: string; data: Record<string, string | number | null> }
    | { kind: "transition"; event: AgentTransitionEvent }
    | { kind: "rebuild"; next: AgentState } {
    // A wait is an AXIS, not a rebuildable projection. `deriveAgentState("waiting")` produces
    // `busy/streaming/wait:approval`, and the `resume` that clears the wait leaves `streaming`
    // behind — a phantom `running` with no pump (Esc, `/compact` and background wake all refuse
    // it). Routing through the transition keeps the axes legal and makes the clear a real `resume`.
    // A pending QUESTION keeps precedence — the same rule `syncApprovals` / `reconcileFromUIMessages`
    // apply; falling through lets the question guard below refuse it with its own diagnostic.
    if (status === "waiting" && this.agentState.wait !== "question") {
      if (this.agentState.wait === "approval") return { kind: "noop" };
      return { kind: "transition", event: { type: "pause", wait: "approval" } };
    }
    if (status === "awaiting_user") {
      if (this.agentState.wait === "question") return { kind: "noop" };
      return { kind: "transition", event: { type: "pause", wait: "question" } };
    }
    // `compacting` is a LEASE state, not a projection a legacy writer may invent. The phase ends
    // only through the lease owner, and every recovery path is lease-preconditioned, so a write
    // that named it without a claim produced an agent nothing could un-stick. `compaction-start`
    // is the one sanctioned writer, and it must still find the claimed lease.
    if (status === "compacting" && (event !== "compaction-start" || !this.compactions.isRunning())) {
      return {
        kind: "ignore",
        reason: "Ignored a status write outside the compaction lease",
        data: { status, event: event ?? null, reason: "compacting requires a claimed lease" },
      };
    }
    // A live compaction lease owns `run`, `outcome` and the `resume*` fields, which
    // `deriveAgentState` cannot express. A write that NAMES `compaction-end` IS the end of the
    // lease, so its rebuild is the intended exit (the restore fields are spent there).
    if (this.agentState.run === "compacting" && status !== "compacting" && event !== "compaction-end") {
      return {
        kind: "ignore",
        reason: "Ignored a status write during compaction",
        data: { status, reason: "compaction lease owns the run phase" },
      };
    }
    // A question outlives a verdict by design (`fail`/`interrupt` keep the wait), and the rebuild
    // cannot express "verdict + pending question". Applying the outcome through the state machine
    // preserves both; rebuilding would drop the prompt or lose the verdict.
    if (this.agentState.wait === "question") {
      if (status === "error") return { kind: "transition", event: { type: "fail", error: this.getError() } };
      if (status === "aborted") return { kind: "transition", event: { type: "interrupt" } };
      // `settle` keeps the wait unless `clearWait`: the turn is over, the prompt is still owed.
      if (status === "completed") return { kind: "transition", event: { type: "settle", result: "completed" } };
      return {
        kind: "ignore",
        reason: "Ignored a status write that would drop a pending question",
        data: { status, wait: this.agentState.wait },
      };
    }
    const next = deriveAgentState(status);
    if (this.agentState.wait === "approval" && next.wait === "none" && next.outcome === "none") {
      return {
        kind: "ignore",
        reason: "Ignored a status write that would drop a pending wait",
        data: { status, wait: this.agentState.wait },
      };
    }
    // A settled fault is final — the rule `coerceSettledOutcome` enforces on the transition path,
    // which a projection rebuild cannot see. `reset` and a `compaction-end` after `setError("")`
    // (the manual repair the compaction controller performs) are the explicit escapes.
    const repaired = event === "reset" || event === "teardown" || (event === "compaction-end" && !this.getError());
    // A completed turn's verdict is final too: a rebuild must not rewrite it as a fault or cancel.
    // A NON-terminal write (`running` for the next turn) stays allowed after a normal completion;
    // after a settled fault the only escape is `event: "reset"`.
    const rewritesCompletion = isSettledCompletion(this.agentState) && isFaultOutcome(next.outcome);
    if (!repaired && (rewritesCompletion || coerceSettledOutcome(this.agentState, next.outcome) !== next.outcome)) {
      return {
        kind: "ignore",
        reason: "Ignored a status write that would rewrite a settled verdict",
        data: { status, outcome: this.agentState.outcome },
      };
    }
    return { kind: "rebuild", next };
  }

  /**
   * The one state writer: apply a closed-set event, project `AgentStatus`, publish the change.
   *
   * An illegal event is recorded through diagnostics and leaves the axes untouched (production
   * never corrupts state on a missed path); tests assert the strict throw directly on `transition`.
   */
  transitionStatus(event: AgentTransitionEvent): AgentStatus {
    const next = transition(this.agentState, event, {
      strict: false,
      onReject: (reason) => {
        this.emitDiagnostic("session", "Rejected state transition", {
          level: "warn",
          data: { reason, event: event.type },
        });
      },
    });
    // The event's message has ONE owner: the run coordinator, which is what the L1 frame's `error`
    // is built from. `AgentState` used to mirror it instead, which is how a `fail` event's text
    // reached the axes while the frame itself reported an empty error (and why a clearing `setError`
    // could leave a stale message behind on the axes).
    //
    // Keyed on the VERDICT the transition actually produced, not on "the field is present": a
    // `settle`/`stream-end` carrying a message but `result: "completed"` must not invent a fault on a
    // healthy run — the guard the old `setError` mirror had, which moving the write here dropped.
    const eventError: unknown = "error" in event ? event.error : undefined;
    if (typeof eventError === "string" && next.outcome === "error") this.run.setError(eventError);
    this.agentState = next;
    const status = projectAgentStatus(next);
    this.applyStatus(status, event.type, next.wait === "none" ? undefined : next.wait);
    return status;
  }

  /** The explicit axes behind the current status (read-only). */
  getAgentState(): AgentState {
    return this.agentState;
  }

  private applyStatus(status: AgentStatus, stateEvent?: AgentStateEventType, wait?: "approval" | "question"): void {
    const prev = this.currentStatus;
    if (status === "completed" || status === "aborted" || status === "error") {
      this.recordStreamDuration();
      // Terminal — any in-flight retry visibility is over.
      this.run.setRetryState(null);
    }
    this.currentStatus = status;
    // Timeline: an actual transition is a fact, so it is published as one (`agent:status`).
    // Whether that fact earns a row is the log policy's decision (`event-log-specialized`),
    // not this setter's: the pump's mechanical transitions — the approval bracket, chunk-derived
    // status, reconcile — are already described by the events that caused them, and suppressing
    // them here is what keeps the timeline from being 31% status lines.
    // A state batch (session unload → load) publishes ONE final L1 frame after adoption. Emitting
    // the intermediate `agent:status` transitions here made push consumers observe statuses the
    // committed snapshot never contains — and the frames describe the session being left while
    // they are delivered after/during the switch. The switch's own row records the transition.
    if (prev !== status) {
      if (this.stateBatchDepth === 0) {
        this.emitEvent("agent:status", {
          from: prev,
          to: status,
          ...(stateEvent ? { event: stateEvent } : {}),
          ...(wait ? { wait } : {}),
          ...statusError(status, this.getError()),
        });
      } else {
        // One NET status row is emitted by `endStateBatch`: intermediate transitions describe the
        // session being left and would be delivered after that session was replaced.
        this.stateBatchStatusPending = true;
        // `null`, not "keep the previous value": a later status move with no event must not label
        // the merged row with an older transition's cause.
        this.stateBatchLastEvent = stateEvent ?? null;
        this.stateBatchWait = wait;
      }
    }
    this.emitStateChange();
  }

  /** Track the active run id for log run-scoping (see RunLifecycleHost). */
  setCurrentRunId(runId: string | null): void {
    this.run.setCurrentRunId(runId);
  }

  getCurrentRunId(): string | null {
    return this.run.getCurrentRunId();
  }

  /** Snapshot wall-clock duration for the current turn into lastStreamDurationMs. */
  recordStreamDuration(): void {
    this.run.recordStreamDuration();
  }

  setError(error: string): void {
    this.run.setError(error);
    // No axes mirror: `errorMessage` used to be copied onto `AgentState` here and in four transition
    // branches, and nothing ever read it — `getError()` reads the run coordinator. A second copy of
    // the same fact only had a way to drift.
    this.emitStateChange();
  }

  /**
   * Record the pending-approval count.
   *
   * A derived value, not independent state: every writer derives it from the transcript
   * (`countPendingToolApprovals`) or, at request time, from the engine's own batch — the one moment
   * the parts may not be in the channel yet.
   *
   * One place sets a literal: `markDestroyed` zeroes the field, because a destroyed agent has no
   * interaction surface left to answer. Any other literal write is a bug (it was the shape that
   * made a parked approval invisible to the badge).
   */
  setPendingApprovalCount(count: number): void {
    this.pendingApprovalCount = count;
    this.emitStateChange();
  }

  getRetry(): AgentRetryState | null {
    return this.run.getRetryState();
  }

  /** @internal Used by stream recovery to surface retry progress to hosts. */
  setRetry(retry: AgentRetryState | null): void {
    this.run.setRetryState(retry);
    this.emitStateChange();
  }

  /**
   * App host API — pause agent status while a client tool (e.g. `ask_user`) waits for user input.
   * Core does not infer this from messages; the UI sets it when opening/closing client-tool flows.
   */
  setClientToolWaiting(active: boolean): "applied" | "switching" | "compacting" | "destroyed" {
    if (this.destroyed) return "destroyed";
    // A switch is unload → load: the waiting flag describes the turn being replaced, and setting
    // it after the target is adopted would park the new session on a question it never asked.
    if (this.isSessionSwitching()) return "switching";
    // A compaction owns the status. `/compact` is refused while a real client tool is pending, so
    // a flag arriving now is stale host state; applying it moves `compacting → awaiting_user`,
    // where the compaction can neither restore its status (it no longer owns the field) nor clear
    // the wait — and `shouldDeferMidRunQueue` would then defer every later message forever.
    if (this.compactions.isRunning()) return "compacting";
    this.statusController.setClientToolWaiting(active);
    return "applied";
  }

  /** @internal Re-assert a pending `ask_user` wait after the run finalizes. */
  syncPendingWait(messages: TanStackUIMessage[]): void {
    this.statusController.syncPendingQuestionWait(messages);
  }

  /** Sync approval / client-tool pause status from loaded UIMessages (e.g. session resume). */
  syncInteractionStateFromUIMessages(messages: TanStackUIMessage[], options?: { whenClear?: WhenClearStatus }): void {
    if (options?.whenClear === "running") {
      this.statusController.reconcileWithPolicy(messages, "during-run");
      return;
    }
    if (options?.whenClear === "completed") {
      this.statusController.reconcileWithPolicy(messages, "after-chat-run");
      return;
    }
    this.statusController.reconcileWithPolicy(messages, "idle-clear");
  }

  /** Rename the display name and notify state-channel subscribers (session rename command). */
  setDisplayName(name: string): void {
    this.name = name;
    this.emitStateChange();
  }

  /**
   * Re-emit the L1 state snapshot. Call after swapping the on-disk session
   * (`session.resume` / `session.new`) so live subscribers observe the new
   * `sessionId` without waiting for the next unrelated state change.
   */
  refreshState(): void {
    this.emitStateChange();
  }

  /** L1 status snapshot for Emitter / Session projection. */
  getL1State(): AgentL1State {
    return {
      status: this.currentStatus,
      // The AXES object is copied: the payload is broadcast to every observer, and the status
      // machine mutates it in place, so a handler writing `payload.state.run = "idle"` would edit the
      // agent's state machine. `lastIteration` is copied below for the same reason (ACP reads it);
      // `modelInfo` stays shared because it is replaced wholesale, never mutated.
      state: { ...this.agentState },
      name: this.name,
      sessionId: this.getSessionData()?.id ?? null,
      error: this.getError(),
      pendingApprovalCount: this.pendingApprovalCount,
      // Copied for the same reason as `state`: this payload reaches every observer, and the retry
      // object is the run's own. `modelInfo` below stays shared on purpose — it is replaced wholesale
      // by `setModelInfo` and never mutated in place, so it has a read-only contract rather than a
      // copy.
      ...(this.run.getRetryState() ? { retry: { ...this.run.getRetryState()! } } : {}),
      model: this.config.model,
      modelEntryIndex: this.config.modelEntryIndex,
      modelEntryId: this.config.modelEntryId,
      modelInfo: this.modelInfo,
      reasoningEffort: this.config.reasoningEffort ?? null,
      lastFinishReason: this.run.getLastFinishReason(),
      lastIteration: copyIterationState(this.run.getLastIterationState()),
      // Set at the end of a run, so it has to ride the state event that follows the status flip.
      lastStreamDurationMs: this.getLastStreamDurationMs(),
    };
  }

  /**
   * Pending approvals / `ask_user` derived from the current conversation.
   * Projected onto the retained `interaction` channel so hosts stop re-scanning
   * messages to discover what the agent is waiting on.
   */
  readInteractions(): SessionInteractionsSnapshot {
    const messages = this.getChatController()?.getMessages() ?? this.getUI()?.getMessages() ?? [];
    // One ordered scan; the two typed lists are views of it, so `pending[0]`, `approvals[0]` and
    // the status rule (`firstPendingInteraction`) all name the same interaction.
    const pending = collectPendingInteractions(messages, (toolName) => this.isClientTool(toolName));
    const approvals: SessionInteractionsSnapshot["approvals"] = [];
    const askUser: SessionInteractionsSnapshot["askUser"] = [];
    for (const entry of pending) {
      if (entry.kind === "approval") {
        const { kind: _kind, ...rest } = entry;
        approvals.push(rest);
      } else {
        const { kind: _kind, ...rest } = entry;
        askUser.push(rest);
      }
    }
    return { pending, approvals, askUser };
  }

  /** Current agent-loop progress (1-based iteration vs budget); `{current:0}` when idle. */
  readIteration(): AgentIterationState {
    const state = this.run.getIterationState();
    // Copied: the payload goes to every observer, and the run mutates this object in place. A
    // handler writing to it would corrupt the live counter (and `lastIteration`, which ACP reads).
    return state ? { ...state } : { current: 0, max: this.config.maxIterations ?? DEFAULT_AGENT_MAX_ITERATIONS };
  }

  /**
   * Background command jobs owned by this agent, summarized for a status surface.
   * Projected onto the retained `jobs` channel so the built-in jobs extension (and
   * remote clients) see the current list without polling the registry.
   *
   * Reads through the lazy registry, which would mint an empty one — so with no
   * registry the answer is an explicit empty list instead.
   */
  readJobs(): SessionJobsSnapshot {
    return { jobs: this.backgroundWork?.list() ?? [] };
  }

  /**
   * Settled `run_in_background` task results this agent still holds for `sessionId`.
   *
   * The restore asks for this BEFORE writing the "session ended" marker onto a running task part:
   * a same-session resume keeps the ledger, so a task whose result never reached its part can still
   * be replayed. Scoped by the row's `ownerSessionId` — a cross-session switch still has the leaving
   * session's rows in the ledger at restore time, and replaying those would put one conversation's
   * result into another's transcript.
   */
  getSettledBackgroundTasks(sessionId: string): ReadonlyMap<string, readonly RestoredTaskSettlement[]> {
    const grouped = new Map<string, RestoredTaskSettlement[]>();
    const runs = peekSubagentRuns(this);
    if (!runs) return new Map();
    // Keep EVERY settled invocation for a reused toolCallId, each with its part occurrence: a bare
    // toolCallId map only held the latest one and mis-applied it to the wrong restored part.
    for (const run of runs.backgroundRows()) {
      if (run.ownerSessionId !== sessionId) continue;
      if (run.status === "running" || run.output === undefined) continue;
      const entry: RestoredTaskSettlement = {
        output: run.output,
        ...(run.display ? { display: run.display } : {}),
        ...(run.partOccurrence !== undefined ? { partOccurrence: run.partOccurrence } : {}),
      };
      const list = grouped.get(run.toolCallId);
      if (list) list.push(entry);
      else grouped.set(run.toolCallId, [entry]);
    }
    const settled = new Map<string, readonly RestoredTaskSettlement[]>();
    for (const [toolCallId, list] of grouped) settled.set(toolCallId, list);
    return settled;
  }

  /**
   * Terminal background-command snapshots still held by this agent for `sessionId`.
   * Scoped to the live session and non-creating; absent service ⇒ nothing to replay.
   */
  getSettledBackgroundCommands(sessionId: string): ReadonlyMap<string, RestoredCommandSettlement> {
    return this.commandService?.settledForSession(sessionId) ?? new Map();
  }

  /**
   * Background commands/tasks still RUNNING in this agent for `sessionId`.
   *
   * A same-session `/resume` reload keeps the background registries alive; the restore repair pass
   * asks for these sets so it leaves still-running tool parts untouched instead of rewriting them
   * to "session ended" while the ledger can still settle them.
   */
  getRunningBackgroundWork(sessionId: string): RunningBackgroundWork {
    const commandJobIds = new Set<string>();
    const taskToolCalls: Array<{ toolCallId: string; partOccurrence?: number }> = [];
    const work = this.backgroundWork;
    // `BackgroundWorkService.list()` filters commands by the CURRENT owner session; only report
    // them when that owner is the requested session (a cross-session target must not inherit them).
    if (work && this.getSessionData()?.id === sessionId) {
      for (const row of work.list()) {
        if (row.status === "running" && row.kind === COMMAND_JOB_KIND) commandJobIds.add(row.jobId);
      }
    }
    const runs = peekSubagentRuns(this);
    if (runs) {
      for (const run of runs.backgroundRows()) {
        if (run.ownerSessionId === sessionId && run.status === "running") {
          taskToolCalls.push({
            toolCallId: run.toolCallId,
            ...(run.partOccurrence !== undefined ? { partOccurrence: run.partOccurrence } : {}),
          });
        }
      }
    }
    return { commandJobIds, taskToolCalls };
  }

  /**
   * Child-agent list for the retained `subagents` channel.
   *
   * Same projection as the snapshot's `subagents` field, and the reason it needs a channel at all:
   * `subagent:created` / `subagent:destroyed` carry a single id, so off-process a task row could
   * never be added or removed — the list only moved on a full snapshot refetch.
   */
  readSubagents(): { subagents: AgentSessionSubagentSummary[]; queued: QueuedSubagentTask[] } {
    // One snapshot for both: the rows describe child work, and a waiting `task` is child work that
    // has no row yet. They used to be two retained events on different channels, which is how the
    // queue ended up as the only retained value on an append-only channel.
    return {
      subagents: buildSubagentSummaries(this, this.manager),
      queued: peekTaskPreforkCoordinator(this)?.queueSnapshot() ?? [],
    };
  }

  /**
   * Record the agent-loop iteration progress for the current run and project it
   * onto the retained `iteration` channel. Called by the lifecycle middleware at
   * each model-iteration boundary.
   * @internal
   */
  setIterationProgress(state: AgentIterationState): void {
    this.run.setIterationState(state);
    // Copied: the payload reaches every observer, and the run holds this exact object (it mutates
    // it as the loop advances). A handler writing to `event.payload` would corrupt the live counter
    // and `lastIteration`, which ACP reads for its stop reason.
    this.eventBus?.emit("agent:iteration", { ...state });
  }

  /** Clear retained run progress and publish the idle value (`current: 0`). */
  resetIterationProgress(): void {
    // The turn's phase budget belongs to the conversation that spent it. A `/resume` swaps the
    // transcript without going through the controller's `clearTranscript` (that is `/new`), so the
    // session-scoped reset is where both paths must agree.
    this.getChatController()?.resetTurnBudget();
    // finalizeRun and resetTransientState can both reach a terminal/reset path;
    // only publish when there is progress to clear.
    if (this.run.getIterationState() === null) return;
    this.run.setIterationState(null);
    this.eventBus?.emit("agent:iteration", this.readIteration());
  }

  /**
   * Clear the completed-run surface that is not part of SessionData.
   *
   * A new/restored conversation must not inherit the previous session's finish reason or
   * "completed in" duration; both are L1 state fields and are otherwise only overwritten
   * by the next run's start/finish.
   */
  resetRunOutcome(): void {
    this.run.setLastFinishReason(null);
    this.run.setLastIterationState(null);
    this.run.resetLastStreamDuration();
    // Session-scoped, like the fields above: a wake cause set for a turn that ended (or was
    // switched away) before reaching `run:wake` must not label the NEXT session's first wake.
    // It lives on the agent, not on `RunCoordinator`, which is how it survived `/new` and `/resume`.
    this.pendingWakeCause = undefined;
  }

  /**
   * Coalesce L1 state publication across a session unload/load transaction.
   *
   * The individual reset/restore steps still update their own channels, but `state` is
   * committed once after the target session has been adopted. A nested begin/end pair is
   * counted, so an outer host transaction can safely wrap a lifecycle operation.
   *
   * Scope: FRAMES only. The axes move through their intermediate values while the transaction runs,
   * so a host that polls `getSnapshot()` mid-switch can still observe them (e.g. the `aborted` an
   * in-flight unload writes before `resetToIdle`). That is a snapshot-vs-frame difference, not a
   * second write.
   * @internal
   */
  beginStateBatch(): void {
    if (this.stateBatchDepth === 0) {
      this.stateBatchStartStatus = this.currentStatus;
      this.stateBatchStatusPending = false;
      this.stateBatchLastEvent = null;
      this.stateBatchWait = undefined;
    }
    this.stateBatchDepth += 1;
  }

  /** End a state batch and publish the final L1 frame if anything changed. @internal */
  endStateBatch(): void {
    if (this.stateBatchDepth === 0) return;
    this.stateBatchDepth -= 1;
    if (this.stateBatchDepth > 0) return;
    const start = this.stateBatchStartStatus;
    const statusChanged = this.stateBatchStatusPending;
    // Attribution for the merged row: the last transition that actually moved the status. If that
    // move named no event, the field is absent rather than a fabricated `reset` — "we cannot say"
    // is not evidence of a reset (the setter stores `null` on an event-less move).
    const stateEvent = this.stateBatchLastEvent ?? undefined;
    const stateWait = this.stateBatchWait;
    this.stateBatchStartStatus = null;
    this.stateBatchStatusPending = false;
    this.stateBatchLastEvent = null;
    this.stateBatchWait = undefined;
    // A net status move is still a timeline fact (`error`/`aborted` are NOTABLE_STATUSES even when
    // the switch's own row exists). One merged row, attributed to the transition that produced it.
    if (statusChanged && start !== null && start !== this.currentStatus) {
      this.emitEvent("agent:status", {
        from: start,
        to: this.currentStatus,
        ...(stateEvent ? { event: stateEvent } : {}),
        ...(stateWait ? { wait: stateWait } : {}),
        ...statusError(this.currentStatus, this.getError()),
      });
    }
    if (!this.stateBatchPending) return;
    this.stateBatchPending = false;
    this.publishStateChange();
  }

  private emitStateChange(): void {
    if (this.stateBatchDepth > 0) {
      this.stateBatchPending = true;
      return;
    }
    this.publishStateChange();
  }

  private publishStateChange(): void {
    // L1 state and mode flow exclusively through the scoped bus (`agent:state`
    // retained, `session:mode` projected) — see unified-agent-event-bus.
    const state = this.getL1State();
    const stateSignature = JSON.stringify(state);
    if (stateSignature !== this.lastStateSignature) {
      this.lastStateSignature = stateSignature;
      this.eventBus?.emit("agent:state", state);
    }
    const mode = this.readModeProjection();
    const modeSignature = JSON.stringify(mode);
    if (modeSignature !== this.lastModeSignature) {
      this.lastModeSignature = modeSignature;
      this.eventBus?.emit("session:mode", mode);
    }
    // A CHILD's status/usage row lives in the PARENT's retained `subagents` list. Child state used
    // to publish only `agent:state`, which the parent session projection drops (`acceptEvent`
    // forwards only `subagent:*`), so an off-process reader kept the spawn-time status/usage until
    // the next phase event. Status transitions are bounded per turn; the parent's own state needs
    // no row rebuild.
    if (this.parentId) this.manager?.getAgent(this.parentId)?.refreshSubagents();
    // Approvals / ask_user pause also surface through emitStateChange (status +
    // pending-count transitions), so keep the retained interaction snapshot fresh.
    this.publishInteractions();
  }

  /**
   * Publish the retained interaction snapshot.
   *
   * Usually driven by a transcript change (that is where approvals and questions appear), so an
   * unchanged revision is a no-op. `force` is for the one other input the snapshot depends on: which
   * tool implementations are live (`isClientTool`), which a shadow toggle changes with no new message.
   */
  private publishInteractions(options: { force?: boolean } = {}): void {
    const revision = this.getUI()?.getRevision();
    if (!options.force && revision !== undefined && revision === this.interactionsRevision) return;
    this.interactionsRevision = revision ?? -1;
    this.eventBus?.emit("session:interaction", this.readInteractions());
  }

  /**
   * Session id an event from this agent should carry.
   *
   * A subagent has no session data of its own — it runs inside the parent's session (the timeline is workspace-wide) —
   * so the parent's id is the truthful answer. The old fallback stamped the CHILD'S AGENT ID into
   * `sessionId` (two different identifier spaces), which made a subagent's events claim a session
   * that does not exist. `undefined` (bootstrap, before a session is minted) omits the field.
   */
  getEventSessionId(): string | undefined {
    // A child runs inside the parent's session, but "the parent's live session" changes on a
    // switch while the child's settle rows belong to the session it was spawned in. `sessionScopeId`
    // is captured at spawn, so it is the truthful attribution for the child's whole lifetime
    // (equal to the parent's live id unless a switch happened).
    if (this.parentId) {
      const scope = this.getSessionScopeId();
      if (scope) return scope;
      return this.manager?.getAgent(this.parentId)?.getSessionData()?.id;
    }
    // `initialSessionId` is the on-disk target fixed before a session is adopted (resume/reuse).
    // Bootstrap runs before the placeholder exists, so without this fallback every extension /
    // MCP / memory row emitted during construction carried no session id.
    return this.getSessionData()?.id ?? this.config.initialSessionId;
  }

  /**
   * Envelope identity for this agent, consulted by the bus when an emitter supplied none.
   *
   * `runId` comes from the run coordinator and `sessionId` from the disk session (a subagent
   * reports its parent's, which is the session it actually runs inside). Both are agent state, so
   * resolving them here means a direct `bus.emit` and a `emitEvent` funnel produce the same
   * envelope — the property the old seam's `setRun` state used to fake.
   */
  getEventContext(): { runId?: string; sessionId?: string } {
    const runId = this.getCurrentRunId();
    const sessionId = this.getEventSessionId();
    return {
      ...(runId ? { runId } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  }

  /**
   * Record a subsystem note as a `session:diagnostic` event.
   *
   * The emitting code knows *what* happened and how severe it is; the policy owns the category and
   * whether a row exists at all. That split is the point of this change — the twelve sites it
   * replaced each picked their own level, category and wording, so "what do we record" could only be
   * answered by grepping for `log.`.
   */
  emitDiagnostic(
    area: SessionDiagnosticArea,
    message: string,
    options?: {
      level?: "debug" | "info" | "warn" | "error";
      /** Shallow detail fields; the event payload calls them `details` (never an open bag). */
      data?: Record<string, string | number | boolean | null | readonly number[]>;
      error?: string;
      /** Explicit run pin (`null` = none) for async diagnostics. */
      runId?: string | null;
    }
  ): void {
    this.emitEvent(
      "session:diagnostic",
      {
        area,
        message,
        ...(options?.level ? { level: options.level } : {}),
        ...(options?.data ? { details: options.data } : {}),
        ...(options?.error ? { error: options.error } : {}),
      },
      options?.runId !== undefined ? { runId: options.runId } : undefined
    );
  }

  emitEvent<T extends TelemetryEventType>(type: T, ...args: EmitEventArgs<T>): void;
  emitEvent(
    type: TelemetryEventType,
    payload?: AgentEventPayloadMap[TelemetryEventType],
    options?: EmitAgentTelemetryOptions
  ): void {
    // The restore adopts the persisted model/effort before the commit; both writers emit
    // synchronously, with the sink already on the target but the envelope still on the departure.
    // Those rows described a change the target never made — suppress them (the restore's own
    // `session:restore` row carries the final model/effort).
    if (this.sessionRestoreDepth > 0 && (type === "model:change" || type === "mode:change")) return;
    // Default the parent link to this agent's own parent: a child's events up-flow into the parent's
    // scope, and without this the envelope dropped `parentId` for everything except the explicit
    // `subagent:*` emits — so an extension could not tell a child's turn from its own by envelope alone.
    // The loose dispatch is reached directly: this implementation is what the generic `(type,
    // payload)` plumbing calls, and it cannot satisfy the per-event conditional tuple.
    // An explicit `parentId: undefined` key must not ERASE the derived link: a conditionally-built
    // options object does exactly that with a spread, and the parent session then drops the frame.
    const envelope =
      this.parentId === undefined || options?.parentId !== undefined
        ? options
        : { ...options, parentId: this.parentId };
    dispatchAgentTelemetry(this, type, payload, envelope);

    // Any `subagent:*` transition can change a child row, which is what the retained `subagents`
    // summary carries — that refresh lives in `dispatchEvent` (the ONE dispatch point every
    // telemetry path reaches), not here: `deps.emitEvent` is the bound telemetry fn, which
    // bypassed this method entirely and left the middleware to patch the snapshot by hand.
  }

  /**
   * Republish the retained `subagents` list for this agent's scope.
   * @internal
   */
  refreshSubagents(): void {
    const snapshot = this.readSubagents();
    const signature = JSON.stringify(snapshot);
    if (signature === this.lastSubagentsSignature) return;
    this.lastSubagentsSignature = signature;
    this.eventBus?.emit("session:subagents", snapshot);
  }

  /**
   * Attach this agent's scoped unified event bus and propagate it to owned
   * domain objects (session channel projections + retained values).
   * @internal Wired by `agent-factory` during construction.
   */
  setEventBus(bus: AgentEventBus, options: { force?: boolean } = {}): void {
    // Same-bus re-attach is a no-op for ORDINARY callers: `initChat` and repeated wiring would
    // otherwise re-register every retained provider as a new arrow function, which `retain()` reports
    // as "provider was replaced" (and its per-type dedupe then hides a real second owner for the rest
    // of the scope's life).
    //
    // `force` exists for the one caller that MUST re-register: `AgentManager.rebindLiveAgent` runs
    // after a failed build shared this agent's bus. That build called `setEventBus` first, so the
    // retained providers now close over a DESTROYED agent — re-binding is the only thing that puts
    // the live agent's snapshots back. (Skipping it left `agent:state` reporting `destroyed` and every
    // other channel frozen at the failed build's values, for every later subscriber and reconnect.)
    if (!options.force && this.eventBus === bus) return;
    // Release this agent's previous retained providers before re-registering (a forced rebind on the
    // same bus must not leave the old entries in the scope's retained map and warn "replaced").
    this.disposeRetainedProviders();
    this.eventBus = bus;
    this.usage.setEventBus(bus);
    this.streamHub.setEventBus(bus);
    this.planMode.setEventBus(bus);
    const todoManager = this.getTodoManager();
    if (todoManager) {
      todoManager.setEventBus(bus);
    } else {
      // A subagent has no TodoManager, but `session:todos` is a retained channel for every session.
      // Without a provider a default `subscribe()` warns ("declared retained but no provider") and
      // never receives an initial frame; an empty list is the truthful snapshot.
      this.retainedDisposers.push(bus.retain("session:todos", () => ({ items: [], title: null })));
    }
    if (this.chatController) {
      this.chatController.setEventBus(bus);
    }
    // ONE owner for the queues snapshot: the managed agent reads the chat controller when it exists
    // and reports an empty queue when it does not (a subagent never initializes one). Retaining it in
    // `AgentChatController.setEventBus` as well meant `initChat` — which runs AFTER this — replaced
    // the provider, which `retain` correctly reports as a second owner.
    this.retainedDisposers.push(
      bus.retain("session:queues", () => this.chatController?.getQueuedMessages() ?? { steer: [], followUp: [] })
    );
    this.retainedDisposers.push(bus.retain("agent:state", () => this.getL1State()));
    this.retainedDisposers.push(bus.retain("session:mode", () => this.readModeProjection()));
    this.retainedDisposers.push(
      bus.retain("session:extensions", () => readExtensionSummary(this.extensions.getExtensionRunner()))
    );
    this.retainedDisposers.push(
      bus.retain("session:tool-presentation", () => ({ descriptors: this.getToolPresentationCatalog() }))
    );
    this.retainedDisposers.push(bus.retain("session:mcp", () => this.readMcpStatusPayload()));
    this.retainedDisposers.push(bus.retain("session:interaction", () => this.readInteractions()));
    this.retainedDisposers.push(bus.retain("agent:iteration", () => this.readIteration()));
    this.retainedDisposers.push(bus.retain("session:jobs", () => this.readJobs()));
    // Carries the queue too: a waiting `task` has no subagent yet, so it appears in neither a row nor
    // `agent:tool-start`, and this retained snapshot is what a late subscriber reads it from.
    this.retainedDisposers.push(bus.retain("session:subagents", () => this.readSubagents()));
    // Route telemetry through this agent's scoped bus (up-flows to the root
    // observer / Event→Log bridge) instead of the process-wide root bus.
    // A new bus has no subscribers that saw the old frames; do not suppress its first snapshot.
    // Every retained projection has a dedupe signature now, so reset the whole set — missing one
    // left its first frame on the new bus suppressed until the row happened to change.
    this.lastStateSignature = null;
    this.lastModeSignature = null;
    this.lastToolPresentationSignature = null;
    this.lastSubagentsSignature = null;
    this.lastJobsSignature = null;
    this.jobTransitions.clear();
    this.interactionsRevision = -1;
    this.dispatchEvent = (event) => {
      const runIdPinned =
        (event as unknown as { [AGENT_EVENT_RUN_ID_PINNED]?: boolean })[AGENT_EVENT_RUN_ID_PINNED] === true;
      bus.emit(event.type as never, event.payload as never, {
        ts: event.ts,
        agentId: event.agentId,
        ...(event.parentId !== undefined ? { parentId: event.parentId } : {}),
        ...(event.sessionId !== undefined ? { sessionId: event.sessionId } : {}),
        ...(event.runId !== undefined ? { runId: event.runId } : runIdPinned ? { runId: null } : {}),
      });
      // Any `subagent:*` transition can change a child row, which is what the retained `subagents`
      // summary carries. This is the ONE dispatch point every telemetry path reaches — the bound
      // `deps.emitEvent` (`createEmitTelemetryFn`) and `ManagedAgent.emitEvent` both land here,
      // so a middleware cannot publish a subagent transition that updates the channel but not the
      // snapshot. The prefork middleware used to re-publish by hand for exactly that reason.
      //
      // The event is emitted by the CHILD but the rows describe the PARENT's children, so resolve
      // the parent and refresh its scope; a root agent refreshes itself. `subagent:prefork-discarded`
      // moves work between seats without changing the snapshot. Every OTHER `subagent:*` refreshes,
      // so a new event type is covered by default instead of silently leaving rows stale.
      if (event.type.startsWith("subagent:") && !NON_ROW_SUBAGENT_EVENTS.has(event.type)) {
        const parent = this.parentId ? this.manager?.getAgent(this.parentId) : this;
        parent?.refreshSubagents();
      }
    };
    for (const listener of [...this.eventBusAttachedListeners]) {
      try {
        listener();
      } catch {
        // A subscriber's rewiring failure must not prevent bus attachment.
      }
    }
  }

  /** @internal Scoped unified event bus (undefined before factory wiring). */
  getEventBus(): AgentEventBus | undefined {
    return this.eventBus;
  }

  /**
   * Notify when the scoped bus is attached (or force-rebound). Early session subscribers use this
   * to wire their channel projection once the bus exists instead of staying silent forever.
   */
  onEventBusAttached(listener: () => void): () => void {
    this.eventBusAttachedListeners.add(listener);
    return () => {
      this.eventBusAttachedListeners.delete(listener);
    };
  }

  /** Release every retained provider this agent and its domain objects registered on the bus. */
  private disposeRetainedProviders(): void {
    for (const dispose of this.retainedDisposers) {
      try {
        dispose();
      } catch {
        // Best-effort: a throwing disposer must not block releasing the rest.
      }
    }
    this.retainedDisposers = [];
    this.usage.detachEventBus();
    this.planMode.detachEventBus();
    this.getTodoManager()?.detachEventBus();
  }

  /** Derived mode projection payload (plan phase + auto mode). */
  private readModeProjection(): { mode: AgentMode; autoMode: boolean } {
    return { mode: this.getAgentMode(), autoMode: this.getModeState().snapshot().auto };
  }

  getSessionData(): SessionData | null {
    return this.sessionFacet.getSessionData();
  }

  /**
   * Ensure in-memory session data exists (allocates a stable `ses_` id without
   * writing to disk). See {@link SessionService.ensureSessionData}.
   */
  ensureSessionData(): SessionData | null {
    return this.session.ensureSessionData();
  }

  /**
   * Take the cross-process lock for the session this agent is on.
   *
   * `/new` and `/resume` already hand the lock over after their commit; a plain startup did not,
   * so the first session it wrote stayed unlocked while another process could resume and append to
   * the same log. Throws `SessionLockedError` when that process exists.
   * @internal
   */
  async lockSession(sessionId: string): Promise<void> {
    await this.session.lockSession(sessionId);
  }

  // ============================================================================
  // Config & resources
  // ============================================================================

  updateConfig(updates: Partial<AgentConfig>): void {
    // Mutate the single config object in place (AgentConfigSchema strips the
    // agent extras, so only the AgentConfig subset is overlaid).
    Object.assign(this.config, AgentConfigSchema.parse({ ...this.config, ...updates }));
  }

  /**
   * Adopt the model a resumed session was persisted with.
   *
   * The persisted model is a CLIENT choice (it is what `/models` last wrote), so it stands —
   * unless this runtime's catalog does not offer it. Then the model the session already runs
   * (`config.model`, resolved at bootstrap) is the fallback, because a resume that reintroduces an
   * id the provider refuses would fail on the first request rather than degrade. Under
   * remote-provider the STYLE is not adopted: the server owns it, and a persisted `anthropic`
   * style against an OpenAI-style proxy is a hard error. The same applies to a fallback on any
   * plane: a persisted style belongs to the model it was saved with, so it is not carried onto a
   * model the runtime kept.
   *
   * A no-op when the effective model already matches the live config.
   *
   * @returns the effective selection: `changed` says whether the runtime actually moved (the caller
   * then re-resolves metadata — a resumed session's persisted model is not in the bootstrap
   * `modelInfo`, so adopting it without re-resolving left capabilities "unknown" and the context
   * window unset); `model`/`modelStyle` are what should be recorded on the session, which is the
   * fallback when the persisted id is no longer offered.
   */
  applyPersistedModel(next: {
    model: string;
    modelStyle?: ModelStyle;
    modelEntryIndex?: number;
    modelEntryId?: string;
  }): {
    changed: boolean;
    model: string;
    modelStyle?: ModelStyle;
    modelEntryIndex?: number;
    modelEntryId?: string;
    preservePersistedRecord?: boolean;
  } {
    return this.modelFacet.applyPersistedModel(next);
  }

  /**
   * Resolve the metadata (capabilities, context window, pricing) for the model that is currently
   * configured, and adopt it.
   *
   * Called after a resumed session adopts a different model. `setModel` without `modelInfo`
   * deliberately resets to "unknown" (the safe reading), but on RESUME the metadata is
   * recoverable — models.dev is consulted through the same lookup `/models` uses. Without this,
   * a resume silently disabled the pre-send multimodal strip (unknown = permissive) and dropped
   * the context window (so the compaction trigger lost its clamp).
   *
   * Best-effort: an offline lookup keeps bootstrap metadata when it already describes this model,
   * and clears it only when it describes a different one.
   */
  refreshModelMetadata(): Promise<void> {
    return this.modelFacet.refreshModelMetadata();
  }

  /** Current reasoning-effort level, or undefined when unset (model default). */
  getReasoningEffort(): AgentConfig["reasoningEffort"] {
    return this.config.reasoningEffort;
  }

  /**
   * Set the reasoning-effort level and invalidate the cached runner so the next
   * run rebuilds {@link AgentRunner} with the new `modelOptions`.
   *
   * The persisted value is a *record* of the state a message was produced under (see
   * `SessionData.reasoningEffort`), not a session-owned setting: `/models` chooses it together
   * with the model, and this only stamps the transcript being written.
   */
  setReasoningEffort(effort: AgentConfig["reasoningEffort"]): void {
    const previous = this.config.reasoningEffort;
    this.updateConfig({ reasoningEffort: effort });
    this.invalidateRunner();
    this.persistSession();
    this.emitStateChange();
    // Same reason as the auto toggle: the retained `session:mode` projection is not in the log, so
    // an append-only row is the only record that the depth changed. Only on an actual change — the
    // restore path and `/models` both call this even when the value is unchanged.
    if (previous !== effort) {
      this.emitEvent("mode:change", {
        field: "effort",
        auto: this.getModeState().snapshot().auto,
        ...(effort ? { reasoningEffort: effort } : {}),
      });
    }
  }

  /** Replace the model metadata. Pass `null` to clear it (unknown model). */
  setModelInfo(info: ModelInfo | null): void {
    this.modelFacet.setModelInfo(info);
  }

  getModelInfo(): ModelInfo | null {
    return this.modelInfo;
  }

  /**
   * Effective model metadata for final consumers: the stored metadata with the active catalog
   * entry's explicit `supportsComputerUse` overlaid (without mutating stored metadata).
   */
  getEffectiveModelInfo(): ModelInfo | null {
    return this.modelFacet.effectiveModelInfo();
  }

  /**
   * Switch the agent's model at runtime without rebuilding the session.
   *
   * Updates the frozen model config, drops the cached text adapter so the next
   * run resolves the new model, and persists — the conversation history and
   * live session are preserved. Only the provided fields are changed; omitted
   * ones keep their current value.
   *
   * Under remote-provider the switch is honoured like any other: the adapter is rebuilt from
   * `config.model`, so the new id is what the proxy receives. What that plane constrains is the
   * CATALOG, not the seat of the decision — a switch to an id the provider does not advertise is
   * refused by the proxy (`model_not_allowed`), which is why the callers that can see the catalog
   * (`/models`, `applyPersistedModel`, `resolveModelConfigFromProvider`) resolve the choice through
   * `selectModel` first.
   */
  setModel(
    next: {
      model?: string;
      modelStyle?: ModelStyle;
      modelBaseURL?: string;
      modelEntryIndex?: number;
      modelEntryId?: string;
      modelApiKey?: string;
      providerMode?: AgentConfig["providerMode"];
      modelInfo?: ModelInfo | null;
    },
    options?: {
      /**
       * Skip the `model:change` event. Used by the persisted-model adoption path, which reports a
       * fallback under its own wording (the requested id vs the one that was actually kept).
       */
      emitChange?: boolean;
    }
  ): void {
    const previous = { model: this.config.model, style: this.config.modelStyle };
    const updates: Partial<AgentConfig> = {};
    if (next.model !== undefined) updates.model = next.model;
    if (next.modelStyle !== undefined) updates.modelStyle = next.modelStyle;
    if (
      next.model !== undefined ||
      next.modelBaseURL !== undefined ||
      next.modelStyle !== undefined ||
      next.modelApiKey !== undefined ||
      next.providerMode !== undefined ||
      next.modelEntryIndex !== undefined ||
      next.modelEntryId !== undefined
    ) {
      updates.modelEntryIndex = next.modelEntryIndex;
      updates.modelEntryId = next.modelEntryId;
    }
    if (next.modelBaseURL !== undefined) {
      updates.modelBaseURL = next.modelBaseURL;
      if (trimBaseURL(next.modelBaseURL.trim()) !== trimBaseURL(this.config.modelBaseURL?.trim() ?? "")) {
        updates.modelApiKey = "";
      }
    }
    if (next.modelStyle !== undefined && next.modelStyle !== this.config.modelStyle) updates.modelApiKey = "";
    if (next.modelApiKey !== undefined) updates.modelApiKey = next.modelApiKey;
    if (next.providerMode !== undefined) updates.providerMode = next.providerMode;
    if (Object.keys(updates).length > 0) {
      this.updateConfig(updates);
    }

    if (next.modelInfo) {
      this.modelFacet.setModelInfo(next.modelInfo);
      // Always replace (including "no price known"): `if (pricing) setPricing(...)` left the
      // PREVIOUS model's rate in place after a switch to an unpriced model, so every later call
      // was billed at a rate that model does not have.
      this.usage.setPricing(next.modelInfo.pricing ?? null);
      this.usage.setCapabilities(next.modelInfo.capabilities);
    } else {
      // No metadata for the new model (unknown id / offline) means "unknown", not
      // "same as the previous model": keeping the old gate would strip media the
      // new model accepts (old `[]`) or send media it rejects (old `[vision]`).
      // `undefined` restores the permissive default.
      this.modelFacet.setModelInfo(null);
      this.usage.setPricing(null);
      this.usage.setCapabilities(undefined);
    }

    // The strip was armed for the PREVIOUS model's capabilities (or widened after its endpoint
    // rejected media). The next wire build re-derives it for the new model, so drop the old decision
    // rather than carrying a rejection the new model may not share.
    this.run.resetWireOverrideForTurn();

    // A reasoning level belongs to the model it was chosen for: an explicit `high` carried onto a
    // model that advertises no levels is forwarded to the adapter anyway (`run-agent` passes
    // `config.reasoningEffort ?? defaultEffort`), so the request either fails upstream or silently
    // means something else. `/models` exists to make model + depth ONE decision; a switch that keeps
    // the old depth defeats that. Only an EXPLICIT level is dropped — `undefined` (the model default)
    // is already correct, and clearing it would be a no-op.
    //
    // The predicate is the STRICT rule (`offerableReasoningEfforts`): `supportedReasoningEfforts`
    // falls back to every known level when a model advertises none, which is right for validating a
    // hand-typed level but would report "supports high" for a model with no thinking depth at all.
    if (
      this.config.reasoningEffort !== undefined &&
      !offerableReasoningEfforts(this.modelInfo ?? undefined).includes(this.config.reasoningEffort)
    ) {
      this.updateConfig({ reasoningEffort: undefined });
      // `setReasoningEffort` cannot record this later: it compares against the value just cleared and
      // stays silent, so without this row the timeline says the model changed and never says its
      // depth did. Same `emitChange` gate as the `model:change` below.
      if (options?.emitChange !== false) {
        this.emitEvent("mode:change", {
          field: "effort",
          auto: this.getModeState().snapshot().auto,
        });
      }
    }

    // The switch itself is the fact. Without this, `/models` success was invisible in the timeline:
    // the only trace was the next `llm:request`, so "why did the answers change" had no answer.
    // `from` is the pre-switch model, so a style-only change still reads as one decision.
    if (options?.emitChange !== false) {
      const model = next.model ?? previous.model;
      const style = next.modelStyle ?? previous.style;
      if (model !== previous.model || style !== previous.style) {
        this.emitEvent("model:change", {
          from: previous.model,
          to: model,
          ...(style ? { style } : {}),
        });
      }
    }

    // Keep new on-disk sessions (`/new`, session.new) on the switched model.
    //
    // `updateConfig` above already applied the new values, so a field the caller OMITTED must read
    // back as its CURRENT value — not `?? "openai"` / `?? "unknown"`. The old fallbacks wrote those
    // literals into the session record, and a later `/resume` adopted them: a remote-session host
    // sends `model` alone (its catalog entry owns the style), so the record became `style: openai`
    // and the resume-facing request used the OpenAI adapter against an Anthropic baseURL.
    if (updates.model !== undefined || updates.modelStyle !== undefined || "modelEntryIndex" in updates) {
      // `config.modelStyle` is normally resolved at construction; when a host supplied only
      // `modelInfo`, the style lives on the model metadata (`agent-factory` applies the same chain).
      // The `?? "openai"` is the final default for a model with no declared style at all.
      this.session.setModelConfig(
        updates.modelStyle ?? this.config.modelStyle ?? this.modelInfo?.style ?? "openai",
        updates.model ?? this.config.model,
        this.config.modelEntryIndex,
        this.config.modelEntryId
      );
    }

    // Drop the cached adapter + runner so the next run re-resolves the model.
    this.setTextAdapter(undefined);
    this.invalidateRunner();
    this.persistSession();
    this.emitStateChange();
  }

  /** Canonical model messages from the UI channel only. */
  getCanonicalFromUI(): ModelMessage[] {
    const uiMessages = this.getUI()?.getMessages() ?? [];
    if (uiMessages.length === 0) return [];
    return convertMessagesToModelMessages(uiMessages);
  }

  /**
   * Messages sent to the LLM after in-chain compaction summary projection.
   *
   * Projects through {@link projectWireFromChannel} — the **same** function the compaction middleware
   * uses per model call — so a manual `/compact`, a reactive compact, or memory extraction sees the
   * same compaction WINDOW (summary + keep policy) the model is built from. Keeping a second
   * implementation here is what would let the two drift.
   *
   * It is the window BEFORE the wire-only stages: `tool-compact` (`toModelOutput`),
   * `message-transform` and `wire-recovery` run inside the chat pipeline and are not applied here.
   * That is deliberate for a summarizer (it wants the untruncated result) but it means a transformer
   * that redacts or replaces content for the model does not affect these readers — the same narrower
   * view `ctx.getMessages()` documents.
   */
  getMessagesForLLM(canon?: ModelMessage[]): ModelMessage[] {
    // An explicit base (a pre-projected chain) bypasses the channel entirely.
    if (canon) {
      return getModelVisibleMessages(
        canon,
        keepPolicyProjectionOptions(resolveKeepPolicy(this.compaction.getConfig() ?? {}, this.modelInfo?.contextWindow))
      );
    }

    // Teardown detaches the UI channel before extension `session:shutdown` / `deactivate` run, so
    // fall back to the chat controller's channel: it is the SAME transcript and it survives until
    // the chat controller is disposed (without this, `ctx.getMessages()` read `[]` during shutdown).
    const channel = this.getUI() ?? this.getChatController()?.getUIChannel();
    if (!channel) return [];

    return projectWireFromChannel(
      channel,
      this.compaction.getConfig(),
      this.modelInfo?.contextWindow,
      this.getWireProjectionCache()
    );
  }

  /**
   * Wire-projection cache owned by the agent, so every projection site (middleware and
   * `getMessagesForLLM`) shares one cache and one fingerprint contract.
   */
  getWireProjectionCache(): WireProjectionCache {
    this.wireProjectionCache ??= new WireProjectionCache();
    return this.wireProjectionCache;
  }

  /** Drop the projection cache (transcript cleared / replaced). */
  invalidateWireProjection(): void {
    this.wireProjectionCache?.invalidate();
  }

  /**
   * Re-publish the extensions summary after a runtime load / enable / disable.
   *
   * The runner calls this through `onExtensionStateChanged`, so the notification belongs to the
   * state transition rather than to whichever dispatch command happened to trigger it.
   */
  publishExtensionState(): void {
    this.getEventBus()?.emit("session:extensions", readExtensionSummary(this.extensions.getExtensionRunner()));
  }

  /**
   * Re-publish the MCP status row (`session:mcp`).
   *
   * The enabled state of the MCP extension IS MCP availability: its `deactivate` shuts every client
   * down and clears the manager's server list. Only bootstrap and `/mcp refresh` used to emit the
   * row, so a long-lived subscriber (panel, remote client) kept reading "connected, N tools" for a
   * manager that had just been shut down, while a freshly-read snapshot showed nothing — the two
   * disagreed until the next refresh.
   *
   * Published on every extension state change rather than filtered by extension id: core keeps no
   * registry of built-in extension ids, the payload is a small retained snapshot, and one redundant
   * frame is cheaper than a row that lies about a capability that is gone.
   */
  publishMcpState(): ReturnType<ManagedAgent["readMcpStatusPayload"]> {
    const payload = this.readMcpStatusPayload();
    this.getEventBus()?.emit("session:mcp", payload);
    return payload;
  }

  private readMcpStatusPayload() {
    return this.getMcpManager()?.getStatusPayload() ?? { servers: [] };
  }

  setLog(c: AgentLog): void {
    this.log = c;
  }

  /** @internal Defer bootstrap telemetry until the host has restored the session/chat. */
  setBootstrapEvents(events: () => Promise<void>): void {
    this.bootstrapEvents = events;
  }

  private bootstrapEventsStarted = false;
  private bootstrapEventsEmitted = false;

  /** @internal Record that `session:bootstrap` began (a destroy during it still needs shutdown). */
  markBootstrapEventsStarted(): void {
    this.bootstrapEventsStarted = true;
  }

  /** @internal Record that `session:bootstrap` ran, so teardown pairs `session:shutdown`. */
  markBootstrapEventsEmitted(): void {
    this.bootstrapEventsStarted = true;
    this.bootstrapEventsEmitted = true;
  }

  /** Whether `session:bootstrap` has been emitted (or started) for this agent. */
  hasEmittedBootstrapEvents(): boolean {
    return this.bootstrapEventsEmitted || this.bootstrapEventsStarted;
  }

  /** @internal Emit bootstrap telemetry exactly once, after host restore. */
  async emitBootstrapEvents(): Promise<void> {
    const events = this.bootstrapEvents;
    if (!events) return;
    this.bootstrapEvents = undefined;
    // `emitSessionBootstrapEvents` marks start/emitted after the interception; marking start here
    // too covers a custom deferred closure and a destroy landing during the awaited interception.
    this.markBootstrapEventsStarted();
    await events();
  }

  /**
   * Pair `session:shutdown` with an emitted `session:bootstrap` (a session whose bootstrap never
   * ran gets no shutdown edge). Returns undefined when nothing should be emitted.
   * @internal
   */
  emitSessionShutdownIfBootstrapped(runner = this.getExtensionRunner()): Promise<void> | undefined {
    if (!this.hasEmittedBootstrapEvents() || !runner) return undefined;
    return runner.emitSessionShutdown(this.id);
  }

  getLog(): AgentLog {
    return this.log;
  }

  /**
   * Bind the workspace log sink. Called once by the factory; later session changes do not re-point
   * the file (entries carry `sessionId`/`run` themselves).
   */
  bindLogSink(): void {
    this.logBinding.bind();
  }

  /**
   * SessionHost adoption hook: the restored transcript is now the active one, so its persistence
   * baseline is reset against the repaired messages. Separate from `lease.commit` because a
   * bootstrap restore may adopt the session the manager already committed.
   */
  onSessionAdopted(uiMessages: TanStackUIMessage[]): void {
    this.sessionRestoreTailSession = this.getSessionData();
    this.sessionLease.adopt({ uiMessages });
  }

  /**
   * Teardown hook: release the session claim and, when this agent owned it, the empty-session
   * reservation. Awaited by the lifecycle coordinator so the store write lands before exit.
   */
  async releaseSessionLease(): Promise<void> {
    const sessionId = this.sessionLease.getSessionId();
    const reserved = this.sessionLease.isReserved();
    const reservedAt = this.sessionLease.getReservedAt();
    this.sessionLease.release();
    if (reserved && sessionId) {
      try {
        const pending = this.reservationReleases.get(sessionId);
        if (pending) await pending;
        else await this.session.getCatalog()?.releaseReservation(sessionId, reservedAt);
      } catch {
        // Best-effort: the reservation expires on its own.
      }
    }
  }

  /** Land buffered entries, release this agent's sink reference, then unregister the guard. */
  async flushLogOnDestroy(): Promise<void> {
    await this.logBinding.flushOnDestroy();
  }

  /** Teardown phase 1 (keep the sink open so lease-release diagnostics can still be written). */
  async flushLogBeforeTeardown(): Promise<void> {
    await this.logBinding.flushBeforeTeardown();
  }

  /** Teardown phase 2: close the seam and detach the sink (after ownership release). */
  async closeLogAfterTeardown(): Promise<void> {
    await this.logBinding.closeAfterTeardown();
  }

  getTodoManager(): TodoManager | null {
    return this.todoManager;
  }

  getApprovals(): ToolApprovalTable {
    return this.approvals;
  }

  getCompaction(): CompactionService {
    return this.compaction;
  }

  setMemoryManager(manager: MemoryManager): void {
    this.memory.setManager(manager);
  }

  getMemoryManager(): MemoryManager | null {
    return this.memory.getManager();
  }

  setSessionStore(
    store: SessionStore,
    sessionConfig: { modelStyle: string; model: string; modelEntryIndex?: number; modelEntryId?: string }
  ): void {
    this.session.setStore(store, sessionConfig);
  }

  getSessionStore(): SessionStore | null {
    return this.session.getStore();
  }

  /**
   * Adopt session data for the *active* on-disk session.
   *
   * This is the single write point for "which session is active". The workspace timeline does not
   * move with it (entries carry `sessionId`), so no log binding happens here.
   */
  setSessionData(data: SessionData): void {
    this.sessionFacet.setSessionData(data);
  }

  /**
   * Adopt the stand-in for a session that is about to be restored.
   *
   * Same as {@link setSessionData} for identity/log routing, but every persist dispatched while it is
   * active is refused — the transcript it stands for has not been read yet, so it is not a save
   * target. @internal Used by the agent factory.
   */
  setSessionDataPlaceholder(data: SessionData): void {
    this.sessionFacet.setSessionDataPlaceholder(data);
  }

  /**
   * Persist `uiMessages` when an explicit trigger fires and the fingerprint changed.
   * Reasons: see `SessionSaveReason` (`user-message` | `client-tool-result` | `pump-complete` |
   * `force` | `session-switch`), via {@link saveSessionUIMessages}.
   * Fire-and-forget — dehydrate + disk write happen in the background.
   */
  maybeSaveSessionUIMessages(uiMessages: TanStackUIMessage[], reason: SessionSaveReason): Promise<boolean> | undefined {
    return this.sessionFacet.maybeSaveSessionUIMessages(uiMessages, reason);
  }

  /**
   * Force-persist the transcript and report whether it landed.
   *
   * The background completion push needs the verdict (it may only mark a unit delivered after the
   * row is on disk), and a retry after a failed write has no new content to queue — so this bypasses
   * the fingerprint short-circuit instead of relying on a second `maybeSave`.
   */
  persistSessionUIMessagesNow(uiMessages: TanStackUIMessage[]): Promise<boolean> {
    return this.sessionFacet.persistSessionUIMessagesNow(uiMessages);
  }

  /**
   * Force-persist session `uiMessages` (slash commands such as `/new`).
   * Fire-and-forget — dehydrate + disk write happen in the background.
   */
  saveSessionUIMessages(uiMessages: TanStackUIMessage[]): void {
    this.sessionFacet.saveSessionUIMessages(uiMessages);
  }

  /** Reset fingerprint tracking after restore, clear, or new chat bootstrap. */
  resetSessionSyncTracker(uiMessages?: TanStackUIMessage[]): void {
    this.sessionFacet.resetSessionSyncTracker(uiMessages);
  }

  /**
   * Persist model state only (usage, todos). Does not write `uiMessages`.
   *
   * The explicit allowance is limited to a restore that has already ADOPTED its target: the
   * post-adoption model/effort correction runs while the switch transaction is still settling.
   * Before adoption the restore's pause gate refuses writes regardless, and ordinary callers never
   * receive the allowance. There is deliberately no ambient "last restore adopted" fallback: it
   * could outlive the transaction and let a later `/new`/`/resume` write pass the unstable-epoch gate
   * under a stale restore reason.
   */
  persistSession(options?: { allowDuringSwitch?: SessionPersistAllowance; runId?: string | null }): void {
    this.sessionFacet.persistSession(options);
  }

  /**
   * @internal Whether `session` is the one adopted by the CURRENT restore transaction's tail.
   *
   * The post-commit effort/metadata correction may run before the switch transaction settles; this
   * token tells it "still our transaction" versus a later `/new`/`/resume` switch whose unload window
   * still has the same SessionData active. The window is started on adoption and cleared when the
   * lifecycle transaction starts or settles.
   */
  isSessionRestoreTailActive(session: SessionData): boolean {
    return this.sessionRestoreTailSession === session;
  }

  private clearSessionRestoreTail(): void {
    this.sessionRestoreTailSession = null;
  }

  /** Awaitable state persist; used by rename/title where the caller reports success after disk. */
  persistSessionNow(runIdOverride?: string | null): Promise<boolean> {
    return this.sessionFacet.persistSessionNow(runIdOverride);
  }

  /**
   * Finalize a user turn / detached run — persist session, clear turn memory, optionally extract memories, emit `agent:stop`.
   * Owned by {@link AgentChatController} / subagent runners (not per-`chat()` middleware).
   * Memory extraction runs only when `reason === "finished"`. Idempotent per turn until {@link resetTurnLifecycle}.
   */
  finalizeRun(reason: RunFinalizeReason, options: { detached?: boolean } = {}): void {
    // Nothing to finalize: the turn already settled. Everything below is run-scoped state, so a
    // late caller (the idle `forceSubmit` path used to reach here) must not touch it — the old
    // order erased `lastIteration` (the reading ACP classifies as `max_turn_requests`) and reset
    // the retained iteration channel before the idempotency guard rejected the finalize.
    if (!this.run.canFinalizeTurn()) return;
    // A wake cause that never reached a promptless turn's `run:wake` (aborted before prepare)
    // must not survive into the next turn.
    this.pendingWakeCause = undefined;
    // Keep the reading before the reset: the turn may have ended exactly at its budget, and the
    // stop reason is classified AFTER finalize (ACP). `captureFinalIteration` already put it on the
    // terminal frame; this stays as the fallback for a direct `finalizeRun` caller.
    this.run.setLastIterationState(this.run.getIterationState());
    // A terminal turn (or an abort) must not leave the retained `iteration` channel
    // reporting the last model turn of the run.
    this.resetIterationProgress();
    finalizeManagedAgentRun(this, reason, options);
    // Belt-and-suspenders for callers that reached `finalizeRun` without `captureFinalIteration`
    // (e.g. the pump's direct stop path). `publishStateChange` de-dupes an unchanged L1 signature,
    // so the normal path does not add a second frame.
    this.emitStateChange();
  }

  /** Call at the start of a chat pump or detached run so finalize can run once for that turn. */
  resetTurnLifecycle(): void {
    this.run.resetTurnLifecycle();
  }

  /**
   * Claim turn finalization. @returns false when already finalized for this turn.
   * @internal Used by {@link finalizeManagedAgentRun}.
   */
  beginTurnFinalize(): boolean {
    return this.run.beginTurnFinalize();
  }

  setAgentDocContent(content: string, source?: string): void {
    this.turnContext.setAgentDocContent(content, source);
  }

  /** Evaluate the session-history gate once, at agent creation. */
  async primeSessionHistoryGate(): Promise<void> {
    await this.turnContext.primeSessionHistoryGate();
  }

  getAgentDocContent(): string {
    return this.turnContext.getAgentDocContent();
  }

  /** Source of the loaded agent doc (`AGENTS.md` / `CLAUDE.md`); empty when none. */
  getAgentDocSource(): string {
    return this.turnContext.getAgentDocSource();
  }

  setSkillRegistry(t: SkillRegistry): void {
    if (!this.skillRegistry) this.skillRegistry = t;
  }

  getSkillRegistry(): SkillRegistry | null {
    return this.skillRegistry;
  }

  setMcpManager(m: McpManager): void {
    if (!this.mcpManager) this.mcpManager = m;
  }

  getMcpManager(): McpManager | null {
    return this.mcpManager;
  }

  /** @internal Record the live LSP manager (see `LspExtensionConfig.onManager`). */
  setLspManager(manager: LspManager): void {
    this.lspManager = manager;
  }

  getLspManager(): LspManager | null {
    return this.lspManager;
  }

  getExtensionRunner(): ExtensionRunner | null {
    return this.extensionFacet.getRunner();
  }

  /**
   * Live accessors for the extension runtime (`ctx.signal`, `ctx.getMessages()`, `ctx.llm`, …).
   *
   * One cached object: every accessor resolves through `this` at call time, so the extension side can
   * hold it across runs without ever observing a stale fact.
   */
  getExtensionRuntime(): ExtensionRuntimeAccess {
    if (this.extensionRuntime) return this.extensionRuntime;

    const host = {
      usage: this.usage,
      emitDiagnostic: (
        area: "extension",
        message: string,
        options?: {
          level?: "debug" | "info" | "warn";
          data?: Record<string, unknown>;
          error?: string;
          runId?: string | null;
        }
      ) =>
        this.emitDiagnostic(area, message, {
          ...(options?.level ? { level: options.level } : {}),
          ...(options?.data ? { data: diagnosticDetails(options.data) } : {}),
          ...(options?.error ? { error: options.error } : {}),
          ...(options?.runId !== undefined ? { runId: options.runId } : {}),
        }),
      emitSideQuery: (
        type: "side-query:mode" | "side-query:error",
        payload: Record<string, unknown>,
        options?: { runId?: string | null }
      ) => this.emitEvent(type, payload as never, { runId: options?.runId ?? null }),
      getCurrentRunId: () => this.getCurrentRunId(),
      captureEpoch: () => this.captureEpoch(),
      resolveTextAdapter: () => this.resolveTextAdapter?.() ?? null,
      getExtensionConnection: () => ({
        ...(this.config.modelStyle ? { style: this.config.modelStyle } : {}),
        ...(this.config.modelBaseURL ? { baseURL: this.config.modelBaseURL } : {}),
        ...(this.config.modelApiKey ? { apiKey: this.config.modelApiKey } : {}),
      }),
      getExtensionCatalog: () => this.runtime?.readModels()?.entries,
      resolveEnvModelInfo: (model: string, style: ModelStyle) => this.runtime?.resolveEnvModelInfo?.(model, style),
      getExtensionSignal: () => this.extensionRunSignal(),
      getExtensionModel: () => this.config.model || this.getModelInfo()?.id,
      getExtensionMaxOutputTokens: () => this.config.extensionLlm?.maxOutputTokens,
      consumeExtensionBudget: (extensionId: string, runIdOverride?: string | null) =>
        this.consumeExtensionLlmBudget(extensionId, runIdOverride),
      refundExtensionBudget: (runToken: string | null) => this.refundExtensionLlmBudget(runToken),
    };

    this.extensionRuntime = {
      sessionId: () => this.getSessionData()?.id ?? null,
      sessionName: () => this.getSessionData()?.name || null,
      // A destroyed agent is not idle: the `teardown` transition projects `idle` (run/wait/outcome
      // are all cleared), so the status alone cannot answer this. Without the flag a host holding a
      // reference saw "idle, writable" on a torn-down graph. A compaction lease that recorded a fault
      // while still owning `run` also projects `error`/`aborted`; `hasActiveWork` includes the lease.
      isIdle: () => !this.destroyed && !this.hasActiveWork(),
      mode: () => this.getAgentMode(),
      model: () => this.config.model || this.getModelInfo()?.id,
      signal: () => this.extensionRunSignal(),
      messages: () => copyModelMessages(this.getMessagesForLLM()),
      contextUsage: () => {
        const limitTokens = this.usage.getTokenLimit();
        // The footer hides the segment at a non-positive limit; reporting `{ fill, 0 }` would make a
        // consumer's percentage `Infinity` instead of "unknown".
        if (limitTokens <= 0) return undefined;
        return { fillTokens: this.usage.getContextFillTokens(), limitTokens };
      },
      systemPrompt: () => this.getSystemPrompt() ?? "",
      complete: (extensionId: string, request: ExtensionLlmRequest): Promise<ExtensionLlmResult> =>
        completeExtensionQuery(host, extensionId, request),
    };
    return this.extensionRuntime;
  }

  /**
   * The current run's abort signal — and only that.
   *
   * `currentAbortController` survives a finished run (it is cleared on session reset, not at run end),
   * so returning it unconditionally made `ctx.signal` truthy while idle and, after a user abort,
   * handed every idle `ctx.llm` call an already-aborted signal. A destroyed agent also reports
   * `isIdle() === false` (by flag) and no signal — there is no run to cancel.
   */
  private extensionRunSignal(): AbortSignal | undefined {
    // Only a live run exposes a signal. `prepareRunPhase` flips the status to `running` BEFORE
    // `prepareForRun` runs (so the `before_agent_start` / memory-selection completions already see
    // it), and `beginRun()`→`setupAbortController()` still holds the PREVIOUS run's controller —
    // returning that would hand an extension an already-aborted signal. Keeping the predicate on
    // the active-work fact is what makes `isIdle()` and `signal()` agree, including a compaction
    // lease whose fault projection no longer reads as active.
    if (this.hasActiveWork()) return this.run.currentAbortController?.signal;
    return undefined;
  }

  /**
   * Whether the agent currently holds real work: an active projected status (live run or parked
   * wait) OR a live compaction lease, which owns the run phase even when a fault outcome projects
   * `error`/`aborted`.
   */
  hasActiveWork(): boolean {
    return isActiveStatus(this.getStatus()) || this.compactions.isRunning();
  }

  /** The live context of the extension that owns a command (commands are dispatched by the session). */
  getExtensionContextForCommand(name: string): ExtensionContext | undefined {
    return this.extensionFacet.getContextForCommand(name);
  }

  /**
   * Count one `ctx.llm` call against the current run's budget.
   *
   * Keyed by the run's abort signal rather than reset by the run lifecycle: a fresh controller means a
   * fresh run, and no lifecycle wiring is needed for a limit that is only ever read here.
   */
  private consumeExtensionLlmBudget(extensionId: string, runIdOverride?: string | null): string | null {
    // Keyed by the user turn (`currentRunId`), not by the abort controller: tool phases mint a new
    // controller inside one turn (which reset the counter mid-turn), and an idle call has no run to
    // charge. Idle completions are bounded by the output-token cap instead — a command the user typed
    // is not a runaway loop. The override pins the STARTING run captured before adapter resolution.
    const runId = runIdOverride !== undefined ? runIdOverride : this.getCurrentRunId();
    if (runId === null) return null;
    let bucket = this.extensionLlmBudgets.get(runId);
    if (bucket) {
      // Refresh LRU position for an active run.
      this.extensionLlmBudgets.delete(runId);
    } else {
      bucket = { count: 0, reported: false };
    }
    this.extensionLlmBudgets.set(runId, bucket);
    while (this.extensionLlmBudgets.size > 64) {
      const oldest = this.extensionLlmBudgets.keys().next().value;
      if (oldest === undefined || oldest === runId) break;
      this.extensionLlmBudgets.delete(oldest);
    }
    const limit = this.config.extensionLlm?.callsPerRun ?? DEFAULT_EXTENSION_CALLS_PER_RUN;
    if (bucket.count >= limit) {
      if (!bucket.reported) {
        bucket.reported = true;
        this.emitEvent(
          "agent:extension-error",
          {
            extensionId,
            phase: "model-access",
            error: `Extension model budget exhausted (${limit} completions per run).`,
          },
          { runId }
        );
      }
      throw new ExtensionLlmError(
        "budget-exceeded",
        `Extension model budget exhausted: ${limit} completions are allowed per run.`
      );
    }
    bucket.count += 1;
    return runId;
  }

  /** Return one budget slot after an attempt that was not billed (see `refundExtensionBudget`). */
  private refundExtensionLlmBudget(runToken: string | null): void {
    // The completion can outlive the turn that charged it. Refund the bucket that actually charged
    // the slot, never whichever run happens to hold the current counter.
    if (runToken === null) return;
    const bucket = this.extensionLlmBudgets.get(runToken);
    if (!bucket) return;
    if (bucket.count > 0) bucket.count -= 1;
  }

  getExtensionLoader(): ExtensionLoader | null {
    return this.extensionFacet.getLoader();
  }

  /**
   * Register a tool on THIS agent.
   *
   * `extensionId` (the caller's own id, defaulting to the agent id) is scoped to this agent
   * inside the registry. The same extension loaded onto two agents in one process produces the
   * same extension id twice, and the two entries must stay independent — they describe tools in
   * two different agents' tool sets, and a disable on one agent has to leave the other alone.
   */
  registerTool(
    def: ExtensionToolDefinition,
    extensionId = this.id,
    rank?: DispatchRank,
    options: { publishCatalog?: boolean; builtin?: boolean } = {}
  ): void {
    this.extensions.registerTool(def, {
      tools: this.tools,
      ownerId: this.scopedOwnerId(extensionId),
      // Core-shipped extension → the tool may use the built-in presentation table and folds its
      // `text` like a built-in. Decided by the runner from the API object, never by `order`.
      ...(options.builtin ? { builtin: true } : {}),
      warn: (message) => this.emitDiagnostic("tool", message, { level: "warn" }),
      onToolsChanged: () => {
        this.setRunnerConfigKey(undefined);
        // Do NOT clear `toolCompactCache` here. A projection belongs to the implementation that
        // PRODUCED the result, and the cache key is (toolCallId, messageIndex, content) with an exact
        // source compare — so a new call misses and a replaced tool is picked up on its own. Clearing
        // instead re-projected the whole history through the NEW definition: after an extension
        // shadowed `read_file`, earlier read results were formatted by the extension's
        // `toModelOutput` (and vice versa on disable), rewriting the model-visible prefix.
        //
        // The rule has exactly two exceptions, and they are not this one: a DECORATOR change
        // (tool-facet.ts) and a session restore (session-restore.ts) DO clear, because in both the
        // same implementation's output must be re-read (the decorator wraps every formatter; a
        // restored session has no cache to trust). Registration is not such a case.
        if (options.publishCatalog !== false) this.publishToolPresentationCatalog();
      },
      agentId: this.id,
      rank,
      getExtensionContext: () => this.extensions.getExtensionRunner()?.contextFor(extensionId),
    });
  }

  /**
   * Unregister a tool previously added by an extension (used when disabling).
   *
   * Removes this owner's entries for the name and re-derives what is live, so whatever the name
   * meant before the extension loaded comes back — an earlier extension's tool, or the built-in
   * it shadowed. One code path covers both "this extension owned it" and "this extension was
   * buried under a newer one", which is why the runner needs no ownership test of its own.
   */
  unregisterExtensionTool(name: string, extensionId = this.id, options: { publishCatalog?: boolean } = {}): void {
    this.extensions.unregisterExtensionTool(name, {
      tools: this.tools,
      ownerId: this.scopedOwnerId(extensionId),
      warn: (message) => this.emitDiagnostic("tool", message, { level: "warn" }),
      onToolsChanged: () => {
        this.setRunnerConfigKey(undefined);
        // See `registerTool`: historical projections stay with the implementation that produced them.
      },
    });
    // Batch point: disabling one extension unregisters N tools, and a catalog publish each time
    // re-serialized every descriptor N times. The caller publishes once when it owns the batch.
    if (options.publishCatalog !== false) this.publishToolPresentationCatalog();
  }

  /**
   * Namespace an extension owner id to this agent.
   *
   * Each agent owns its tool registry, so a bare extension id can still be ambiguous for the
   * paths that feed one `defineServerTool` object to two agents: the default owner is the tool
   * name, and `createTools()` runs per agent. Two agents would then share an owner string and a
   * disable on one would release the other's claim. Scoping the id keeps them apart.
   *
   * `:` separates the two halves; a generated agent id is unique per agent, so the scoped id is
   * too. Owner ids are matched by string equality only — nothing parses them back apart.
   */
  private scopedOwnerId(extensionId: string): string {
    return scopeExtensionOwnerId(this.id, extensionId);
  }

  /** Publish the current presentation catalog (tool set changed). */
  publishToolPresentationCatalog(): void {
    const descriptors = this.getToolPresentationCatalog();
    // One batch + one dispatch call can both land here for the same change (extension enable /
    // disable). The retained channel only needs the newest shape, so skip an identical frame.
    const signature = JSON.stringify(descriptors);
    if (signature === this.lastToolPresentationSignature) return;
    this.lastToolPresentationSignature = signature;
    this.getEventBus()?.emit("session:tool-presentation", { descriptors });
    // Which pending calls are questions depends on the LIVE registry (`isClientTool`), so a shadow
    // toggle changes the interaction snapshot even though the transcript did not move.
    this.publishInteractions({ force: true });
  }

  /** Unregister a command previously added by an extension (used when disabling). */
  getExtensionCommands(): ExtensionCommand[] {
    return this.extensionFacet.getCommands();
  }

  setCompactionConfig(config: CompactionConfig): void {
    this.emitDiagnostic("compaction", "Setting compaction config", {
      level: "debug",
      data: { tokenThreshold: config.tokenThreshold },
    });
    this.compaction.setConfig(config);
    this.modelFacet.syncCompactionBudget();
  }

  getCompactionConfig(): CompactionConfig | null {
    return this.compaction.getConfig();
  }

  getToolCompactCache(): ToolCompactCache {
    return this.toolCompactCache;
  }

  /**
   * Input schema of a registered tool.
   *
   * The restore path classifies a persisted call against it: an `{}` payload for a tool that
   * requires a property is a truncated call, and without the schema the same shape was read as
   * "session interrupted" (a different verdict for the same row than the live boundary).
   */
  getToolInputSchema(toolName: string): unknown {
    return this.toolService.getToolsRecord()[toolName]?.inputSchema;
  }

  /**
   * Validate a host-submitted CLIENT-tool result against the tool's declared `outputSchema`.
   *
   * Server tools are validated by the engine's own structured-output gate; a client tool's result
   * arrives from the host instead, so nothing checked it. A third-party ACP client (or a remote
   * `addToolResult`) could persist any shape and hand it to the model — `ask_user` declares
   * `question` / `answer` / `hasOptions`, and a missing `answer` used to arrive as an empty answer
   * with no diagnostic at all.
   */
  validateClientToolResult(toolName: string, output: unknown): { ok: true } | { ok: false; error: string } {
    const schema = this.toolService.getToolsRecord()[toolName]?.outputSchema as
      | {
          safeParse?: (value: unknown) => {
            success: boolean;
            error?: { issues?: { path?: (string | number)[]; message?: string }[] };
          };
        }
      | undefined;
    if (!schema || typeof schema.safeParse !== "function") return { ok: true };
    const parsed = schema.safeParse(output);
    if (parsed.success) return { ok: true };
    const first = parsed.error?.issues?.[0];
    const path = first?.path?.length ? `${first.path.join(".")}: ` : "";
    return { ok: false, error: `${path}${first?.message ?? "does not match the tool's output schema"}` };
  }

  getSystemPrompt(): string | undefined {
    return this.turnContext.getSystemPrompt();
  }

  /** Alias for the cacheable system prompt prefix (before per-turn dynamic segment). */
  getFrozenSystemPrompt(): string | undefined {
    return this.turnContext.getFrozenSystemPrompt();
  }

  /** Collect `before_agent_start` interceptors + turn-context providers for this user turn. */
  async collectExtensionPromptHooks(prompt: string): Promise<void> {
    await this.turnContext.collectExtensionPromptHooks(prompt);
  }

  clearTurnContext(): void {
    this.memory.clearTurnContext();
    this.turnContext.clearTurnContext();
  }

  /** Drop a just-disabled extension's sections and append its notice to the current turn. */
  clearExtensionTurnContext(extensionId: string, notice?: string): void {
    this.turnContext.clearExtensionSections(extensionId, notice);
  }

  resetSystemPrompt(): void {
    this.turnContext.resetSystemPrompt();
  }

  /** Build the ordered dynamic turn-context sections for the current user turn. */
  async getDynamicTurnContextSections(): Promise<TurnContextSection[]> {
    return this.turnContext.getDynamicTurnContextSections();
  }

  /** Live command/task/compact stream hub for hosts and child-run projections. */
  getStreamHub(): AgentStreamHub {
    return this.streamHub;
  }

  /** @internal Bind a child agent to the parent's disk session for task-panel filtering. */
  setSessionScopeId(sessionId: string | undefined): void {
    this.sessionScopeId = sessionId;
  }

  /** @internal Disk session this child belongs to (undefined for legacy/ambient children). */
  getSessionScopeId(): string | undefined {
    return this.sessionScopeId;
  }

  /**
   * Release resources acquired before this agent reached the manager registry.
   * Used only by the bootstrap failure path; a registered agent is torn down through
   * {@link AgentManager} / lifecycle instead (which also releases ownership and scopes).
   */
  async disposeBuiltResources(): Promise<void> {
    // Same resources, same order as `LifecycleCoordinator.destroy`: children are killed before
    // anything else (a build that fails after `activate` must not orphan an MCP/LSP child), and
    // memory/todo are disposed AFTER `destroyAll` so a `deactivate` hook never reads a disposed
    // manager. `releaseAgentResources` repeats the child kill; it is idempotent.
    try {
      forceKillChildProcesses(this);
    } catch {
      // Best-effort teardown.
    }
    try {
      this.markDestroyed();
    } catch {
      // Best-effort teardown.
    }
    // The failed-build path never reaches LifecycleCoordinator.destroy, which is the normal owner
    // of this release; dispose it here or its bus subscription pins the scope / dead build.
    try {
      this.getStreamHub().dispose();
    } catch {
      // Best-effort teardown.
    }
    try {
      // Pair the bootstrap edge: only an agent that emitted `session:bootstrap` gets a shutdown
      // edge.
      const shutdown = this.emitSessionShutdownIfBootstrapped();
      if (shutdown) await shutdown;
      await this.getExtensionRunner()?.destroyAll();
    } catch {
      // Best-effort teardown.
    }
    try {
      // Extensions are gone: release the session-facing UI surface that their shutdown/deactivate
      // hooks still needed to read (`ctx.getMessages()` / retained channels).
      this.releaseSessionSurface();
    } catch {
      // Best-effort teardown.
    }
    try {
      // Same order as the registered path: a debounced index refresh lands BEFORE `dispose()` cancels
      // its timer. Without this a bootstrap failure silently dropped that write.
      await this.getMemoryManager()?.flushPendingIndex?.();
    } catch {
      // Best-effort teardown.
    }
    try {
      releaseAgentResources(this);
    } catch {
      // Best-effort teardown.
    }
    try {
      await this.destroyBackgroundWork();
    } catch {
      // Best-effort teardown.
    }
    try {
      // Close the writer and hand the cross-process lock back. The lock is now taken inside
      // `host.create` (after registration), so a failure here on the build path would otherwise
      // leave `<id>.session.lock` behind until its TTL.
      await this.session.close();
    } catch {
      // Best-effort teardown.
    }
    try {
      // Flush AND close/detach: unregistered build cleanup has no later lease-release phase that
      // would need the sink to stay open.
      await this.flushLogOnDestroy();
    } catch {
      // Best-effort teardown.
    }
  }

  /** Record why a promptless turn is starting (called by whoever enqueues it). */
  setPendingWakeCause(cause: BackgroundWakeCause): void {
    this.pendingWakeCause = cause;
  }

  /** The effective model style the adapter resolves from this agent's config/metadata. */
  private effectiveModelStyle(): ModelStyle {
    return this.config.modelStyle ?? this.modelInfo?.style ?? "openai";
  }

  private nativeComputerUseKey(style: ModelStyle): string {
    return `${style}\u0000${this.config.model}\u0000${this.config.modelBaseURL ?? ""}\u0000${String(
      this.modelFacet.supportsComputerUseForActiveModel(style) ?? "auto"
    )}`;
  }

  /**
   * Whether the current model/endpoint may receive the native Responses `computer` tool.
   *
   * Only the Responses path uses a hosted computer tool; Anthropic gates on its own model
   * capability list and other styles are always portable function tools, so they return false here
   * rather than being recorded as rejected. For Responses the default is the portable function
   * schema unless the model metadata explicitly says computer use is supported or the endpoint is
   * official OpenAI/Azure with a known GA computer-use model.
   */
  canUseNativeComputerUse(): boolean {
    const style = this.effectiveModelStyle();
    if (style !== "responses") return false;
    const supportsComputerUse = this.modelFacet.supportsComputerUseForActiveModel(style);
    const supported = supportsNativeResponsesComputerUse({
      style,
      model: this.config.model,
      baseURL: this.config.modelBaseURL,
      modelInfo: { supportsComputerUse },
    });
    if (!supported) return false;
    return !this.nativeComputerUseRejectedFor.has(this.nativeComputerUseKey(style));
  }

  /** Remember that this model/endpoint rejected native computer use; rebuild without it. */
  markNativeComputerUseUnsupported(): void {
    const style = this.effectiveModelStyle();
    this.nativeComputerUseRejectedFor.add(this.nativeComputerUseKey(style));
  }

  /** Read and clear the wake cause — `run:wake` is the one consumer, so it reads once. */
  takePendingWakeCause(): BackgroundWakeCause | undefined {
    const cause = this.pendingWakeCause;
    this.pendingWakeCause = undefined;
    return cause;
  }

  /**
   * The command source of the trunk, built on first use.
   *
   * Resolving it always ensures the facade exists first: a source's changes have nowhere to go unless
   * something is listening, and the tool surface only ever asks for this port. Building the source
   * alone is exactly how a finished job would end up with no `job:changed`, no footer row and no wake.
   */
  getCommandService(): AgentCommandService {
    // A destroyed runtime must not mint a source: the lazy `registry()` registers a process-wide
    // `CommandJobRegistry` that nobody owns or destroys, and `run_in_background` on an outlived pump
    // could start a real child process. Callers are either inside a live pump (a clear failure is
    // correct) or guarded — the background pointer skips this accessor when the agent is destroyed.
    if (this.isDestroyed()) throw new Error("Agent has been destroyed");
    this.getBackgroundWork();
    return this.buildCommandService();
  }

  /** The command source itself — the one place its options (env + owner) are defined. */
  private buildCommandService(): AgentCommandService {
    if (!this.commandService) {
      this.commandService = new AgentCommandService({
        env: () => this.getCoreEnv(),
        ownerSessionId: () => this.getSessionData()?.id,
      });
    }
    return this.commandService;
  }

  /**
   * The ONE background-work entry point for this agent.
   *
   * Creating it registers both sources (commands + tasks) on the trunk, so every question a host asks
   * — the `jobs` snapshot, the undelivered completions, the session-switch reset, the destroy — has a
   * single implementation here regardless of which kind produced the row. The facade is dropped (not
   * reopened) by {@link resetBackgroundWork}; the next session builds a fresh one.
   */
  getBackgroundWork(): BackgroundWorkService {
    if (this.backgroundWork) return this.backgroundWork;
    const work = new BackgroundWorkService({
      onChange: (change) => this.publishBackgroundWork(change),
      onError: (message, error) => this.emitDiagnostic("jobs", message, { level: "warn", error: errorMessage(error) }),
    });
    // Assigned before the sources are registered: registering wires a sink, and a source that
    // notified during that wiring would otherwise re-enter this method with no facade to find.
    this.backgroundWork = work;
    // A destroyed runtime must not mint a source: `buildCommandService()` registers a process-wide
    // `CommandJobRegistry` that nobody owns or destroys (the same reason `resumeBackgroundWork()`
    // refuses). It is still reachable from a pump that outlived the teardown barrier, so it gets a
    // source-less facade that answers empty instead of resurrecting work.
    if (this.isDestroyed()) return work;
    work.register(this.buildCommandService());
    work.register(createTaskWorkSource(this));
    return work;
  }

  /**
   * Publish a background-work change: one append-only row per transition, the retained snapshot, and
   * the idle wake when something actually ended. Both kinds come through here, which is why the log,
   * the footer and the wake cannot disagree about what happened.
   */
  private publishBackgroundWork({ jobs, finished }: BackgroundWorkChange): void {
    for (const { row, previousStatus, startedIn } of this.jobTransitions.diff(jobs, this.getCurrentRunId())) {
      this.emitEvent(
        "job:changed",
        {
          jobId: row.jobId,
          kind: row.kind,
          label: row.label,
          status: row.status,
          ...(previousStatus !== undefined ? { previousStatus } : {}),
          exitCode: row.exitCode,
        },
        // Pin the run, INCLUDING "no run" (`null`): an explicit runId suppresses the live-run
        // fallback (`emit-agent-telemetry`), so a unit first seen outside a run is not stamped with
        // whichever later run happens to be current when it ends.
        { runId: startedIn ?? null }
      );
    }
    // Signature-deduped like every other retained channel (`session:subagents`,
    // `agent:state`, `session:mode`): a source change can carry an unchanged snapshot (a restore,
    // an evict, the empty reset on a session switch), and every subscriber — including each remote
    // SSE client and ACP — used to receive a byte-identical frame for it.
    const signature = JSON.stringify(jobs);
    if (signature !== this.lastJobsSignature) {
      this.lastJobsSignature = signature;
      this.eventBus?.emit("session:jobs", { jobs });
    }
    if (finished.length > 0) {
      // The kind of what just ended is known HERE (the rows carry it), while the pump-exit path only
      // sees what is still pending. Passing it keeps this publication exact; the other caller keeps
      // the fallback.
      void this.wakeForBackgroundWork(backgroundWakeCause(jobs, finished));
    }
  }

  /**
   * Rebuild the facade for the just-adopted session, then wake it for any undelivered completion.
   *
   * A session switch drops the facade (`resetBackgroundWork`), and `wakeForBackgroundWork` never
   * mints one (it must not resurrect the leaving session's rows). Once the transaction has
   * committed, building the facade is the normal "next session builds a fresh one" lifecycle, and
   * `pending()` restores the target's on-disk records — including `notified: false` completions the
   * previous process never delivered.
   */
  resumeBackgroundWork(): void {
    if (this.parentId) return;
    // A host can still hold a session reference after teardown; `session.resume` on it is refused
    // by the lifecycle service, whose `finally` then calls this. Building a facade here would mint
    // a fresh `AgentCommandService` → `CommandJobRegistry` (registered in the process-wide
    // `liveRegistries`) that nobody owns or destroys, pinning the whole env chain.
    if (this.isDestroyed()) return;
    this.getBackgroundWork();
    // A fresh session (or a resumed one) must be allowed to wake for its own pending set even if
    // that set's ids happen to match the previous wake's signature.
    this.backgroundWakeSignature = null;
    void this.wakeForBackgroundWork();
  }

  /**
   * Deliver finished background work to a session that is not running.
   *
   * The notification itself belongs to `background-middleware`, which injects it at the next model
   * call — so work that finishes while the agent is idle would wait for the user to type before anyone
   * saw the result. An idle session is therefore WOKEN: the pump starts a turn, the middleware injects
   * the notification at its first `onConfig`, and the model reports back. Nothing is delivered here;
   * this only supplies the missing reason to start a turn (one delivery path, one formatter, for both
   * kinds).
   *
   * A live pump or a session parked on the user keeps the old behavior — the notification rides along
   * with the next model call of that same turn (`wakeForBackgroundCompletion` answers false). Never
   * for a subagent: it has no user, and a worker turn belongs to its parent.
   *
   * Called from two places, because the finish can land in either window: the change publication
   * (idle), and the chat pump's exit (work that ended after that pump's last model call — otherwise
   * nothing would ever re-check). Both paths peek only; delivery stays the middleware's.
   *
   * The cause describes whichever completion is actually pending (a task reads as `task` on the pump's
   * path too, which has no change publication to learn it from). A caller that already knows passes
   * its own — the publication does, from the rows that just reached a terminal state.
   */
  async wakeForBackgroundWork(cause?: BackgroundWakeCause): Promise<void> {
    if (this.parentId) return;
    const chat = this.chatController;
    // The facade that reported this finish — never re-created here: a session switch drops the field
    // while its sources are still winding down, and minting a new one would restore the previous
    // session's rows into the new (or leaving) one.
    const work = this.backgroundWork;
    if (!chat || !work) return;
    // The peek is an await: a switch may commit while it runs. The facade identity catches the
    // reset (a new session builds a new facade), and the epoch catches the window before that
    // reset — without both, the target session could be woken for the leaving session's rows.
    const epoch = this.captureEpoch();
    try {
      // Peek, do not mark: delivery (and the delivered flag) stays the middleware's.
      const pending = await work.pending();
      if (this.backgroundWork !== work || !epoch.isCurrent()) return;
      if (pending.length === 0) {
        this.backgroundWakeSignature = null;
        return;
      }
      const signature = pending
        .map((completion) => `${completion.kind}:${completion.id}`)
        .sort()
        .join("|");
      // Delivery failures leave the same set pending; do not wake again for it.
      if (signature === this.backgroundWakeSignature) return;
      const woke = chat.wakeForBackgroundCompletion(cause ?? (pending[0]?.kind === TASK_JOB_KIND ? "task" : "job"));
      if (woke) this.backgroundWakeSignature = signature;
    } catch (error) {
      this.emitDiagnostic("jobs", "Background completion wake skipped", { level: "warn", error: errorMessage(error) });
    }
  }

  // ============================================================================
  // Auto-approve mode (skip all tool approvals)
  // ============================================================================

  getToolBeforeHooks(): ToolBeforeHookLedger {
    return this.toolBeforeHooks;
  }

  /** Drop the `tool:before:*` verdict cache — a new turn's call ids are not the last turn's. */
  clearToolBeforeHooks(): void {
    this.toolBeforeHooks.clear();
  }

  /**
   * `prompt:submit` — the veto a hook gets over a user message (see
   * `agent/extension/prompt-submit-hook.ts`).
   *
   * The identity (`agentId` / `sessionId`) is folded in here because no controller owns both. A host
   * without extensions has no runner, and a subagent has none either — extensions load for roots — so
   * it resolves to "no verdict", which admits the message.
   */
  async runPromptSubmitHook(input: { prompt: string }): Promise<PromptSubmitVerdict> {
    const runner = this.getExtensionRunner();
    if (!runner) return { skip: false };
    return emitPromptSubmitHook(runner, {
      prompt: input.prompt,
      agentId: this.id,
      ...(this.getEventSessionId() ? { sessionId: this.getEventSessionId() } : {}),
    });
  }

  /**
   * Run (or join) the `tool:before:*` interception for one call.
   *
   * The authorization pipeline calls this before an approval prompt; the extensions middleware
   * calls the ledger again and reads the same outcome, so an interceptor's side effects happen
   * exactly once.
   */
  async runToolBeforeHook(toolCallId: string, toolName: string, args: unknown): Promise<ToolBeforeHookOutcome> {
    const runner = this.getExtensionRunner();
    if (!runner) return { skip: false };
    return this.toolBeforeHooks.runOnce(toolCallId, () =>
      emitToolBeforeHook(runner, {
        toolCallId,
        toolName,
        args,
        // Same accessor as the event envelope: parent session for a subagent, initialSessionId
        // during bootstrap, omitted only when neither is known.
        sessionId: this.getEventSessionId(),
      })
    );
  }

  /** Single mode read surface (plan phase, auto, approval policy, tool availability). */
  getModeState(): ModeState {
    return this.mode.getState();
  }

  /**
   * The policy snapshot an authorization decision is made from.
   *
   * Mode facts come from `ModeState`; profile/capabilities are the agent's own, so a subagent's
   * read-only profile denies a tool the root would be allowed to run.
   */
  getPolicyFacts(): AgentPolicyFacts {
    const profile = this.config.profileId ?? (this.parentId ? "explore" : "root");
    const unavailable = new Set<string>();
    if (profile === "explore") for (const name of SUBAGENT_EXCLUDED_TOOL_NAMES) unavailable.add(name);
    // The authorization gate must see the same plan-mode boundary as the offered list: an editing
    // tool hidden from the model is denied if it is called anyway, not asked and then blocked by
    // the plan middleware.
    if (this.getModeState().toolAvailability().restrictsMutations) {
      for (const name of Object.keys(this.tools)) {
        if (isPlanModeForbiddenTool(name, (tool) => this.getToolPresentation(tool))) unavailable.add(name);
      }
    }
    return this.mode.getPolicyFacts({
      profile,
      isSubagent: Boolean(this.parentId),
      capabilities: this.modelInfo?.capabilities ?? null,
      unavailableTools: unavailable,
    });
  }

  isAutoModeEnabled(): boolean {
    return this.modeFacet.autoEnabled();
  }

  setAutoModeEnabled(enabled: boolean): void {
    this.modeFacet.setAuto(enabled);
  }

  /**
   * Whether pending tool approvals should be auto-approved this turn.
   * True when auto mode is on, or plan mode is building a seeded plan.
   */
  shouldAutoApprovePendingTools(): boolean {
    return this.modeFacet.shouldAutoApprove();
  }

  /**
   * Return the current agent mode.
   * Plan mode takes priority over auto mode; normal is the fallback.
   */
  getAgentMode(): AgentMode {
    return this.modeFacet.getMode();
  }

  /**
   * Set the agent to an explicit mode. Modes are mutually exclusive:
   * setting auto exits plan; setting plan exits auto; normal clears both.
   * @returns the resulting mode
   */
  setAgentMode(mode: AgentMode): AgentMode {
    return this.modeFacet.setMode(mode);
  }

  /** Cycle normal → auto → plan → normal. @returns the resulting mode */
  cycleAgentMode(): AgentMode {
    return this.modeFacet.cycle();
  }

  // ============================================================================
  // Plan mode
  // ============================================================================

  enablePlanMode(): void {
    this.mode.enablePlan();
  }

  disablePlanMode(): void {
    this.mode.disablePlan();
  }

  getPlanModeState(): PlanModeState {
    return getPlanModeStateHelper(this);
  }

  beginPlanExecution(options: { sendSteer?: boolean } = {}): BeginPlanExecutionResult {
    return beginPlanExecutionHelper(this, options);
  }

  cancelPlanExecution(): boolean {
    return cancelPlanExecutionHelper(this);
  }

  async savePlanToWorkspace(nameHint?: string): Promise<{ ok: boolean; path?: string; error?: string }> {
    return savePlanToWorkspaceHelper(this, nameHint);
  }

  async loadPlanFromWorkspace(
    name: string
  ): Promise<{ ok: boolean; path?: string; error?: string; stepCount?: number }> {
    return loadPlanFromWorkspaceHelper(this, name);
  }

  completePlan(): { ok: boolean; error?: string } {
    return completePlanHelper(this);
  }

  async listWorkspacePlans(): Promise<string[]> {
    return listWorkspacePlansHelper(this);
  }

  // ============================================================================
  // Run orchestration (ManagedAgent coordinates services)
  // ============================================================================

  /** Mark the next prepareForRun as a mid-turn continuation (queued steer / tool phase). */
  markNextPrepareAsContinuation(): void {
    this.run.markNextPrepareAsContinuation();
  }

  /** Continuation draining a follow-up still runs extension prompt hooks for that message. */
  markNextPrepareAsPromptContinuation(): void {
    this.run.markNextPrepareAsPromptContinuation();
  }

  /** The next prepare starts a turn nobody prompted (a background-completion wake). */
  markNextPrepareAsNewTurn(): void {
    this.run.markNextPrepareAsNewTurn();
  }

  clearPrepareAsNewTurn(): void {
    this.run.clearPrepareAsNewTurn();
  }

  /** Clear a leftover continuation mark (e.g. on turn finalize). */
  clearPrepareAsContinuation(): void {
    this.run.clearPrepareAsContinuation();
  }

  /** Consume and clear the continuation flag for prepareForRun. */
  consumePrepareAsContinuation(): boolean {
    return this.run.consumePrepareAsContinuation();
  }

  /** Consume and clear the follow-up continuation flag. */
  consumePrepareAsPromptContinuation(): boolean {
    return this.run.consumePrepareAsPromptContinuation();
  }

  /** Consume and clear the "starts a new turn without a prompt" flag for prepareForRun. */
  consumePrepareAsNewTurn(): boolean {
    return this.run.consumePrepareAsNewTurn();
  }

  /** This pump already wrote prompt rows for the queued input it drained (see RunCoordinator). */
  markNextPreparePromptRowsEmitted(): void {
    this.run.markNextPreparePromptRowsEmitted();
  }

  clearPreparePromptRowsEmitted(): void {
    this.run.clearPreparePromptRowsEmitted();
  }

  consumePreparePromptRowsEmitted(): boolean {
    return this.run.consumePreparePromptRowsEmitted();
  }

  async prepareForRun(options: {
    prompt?: string;
    messages?: Array<TanStackUIMessage | ModelMessage>;
    abortSignal?: AbortSignal;
  }) {
    await prepareManagedAgentForRun(this, options);
  }

  shouldTriggerAutoCompact(messages?: ModelMessage[]): boolean {
    // The context fill, not `window.inputTokens`: an exclusive upstream reports only the
    // cache-miss part there, which would keep the trigger from ever firing.
    return this.compaction.shouldTriggerAutoCompact({
      contextFillTokens: this.usage.getContextFillTokens(),
      messages,
      contextWindow: this.modelInfo?.contextWindow,
    });
  }

  /**
   * Register a tool-scoped AbortController so {@link abort} cancels in-flight
   * HTTP work (e.g. webfetch / websearch) alongside the main run controller.
   */
  addPendingAbortController(abortController: AbortController): void {
    this.run.addPendingAbortController(abortController);
  }

  removePendingAbortController(abortController: AbortController): void {
    this.run.removePendingAbortController(abortController);
  }

  /**
   * Cancel the current run. Aborts {@link RunCoordinator.currentAbortController}
   * (the same identity wired into TanStack `chat` by {@link prepareForRun}) and
   * any pending tool controllers.
   */
  abort(reason?: string, options: ManagedAgentAbortOptions = {}): void {
    // Snapshot "was there a run to interrupt" BEFORE the compaction branch writes the verdict:
    // `abortForUserCancel` records `aborted` for an auto/reactive lease, and the shared abort path
    // would then read a settled turn and drop the `agent:abort` row — the signal `agent:abort`
    // observers (memory selection discard) run on. A manual `/compact` has no run of its own, so
    // its cancel must not mint one.
    const settledBefore = isFaultOutcome(this.agentState.outcome);
    const manualCompaction = this.compactions.ownsManual();
    const hadLiveRun = options.hadLiveRun ?? (!settledBefore && !manualCompaction && isActiveStatus(this.getStatus()));
    // A user stop leaves the terminal verdict to `interrupt` below; a teardown restores the phase
    // because no run remains to publish one.
    if (options.userCancel) this.compactions.abortForUserCancel(reason ?? "user-cancelled");
    else this.compactions.abortForTeardown(reason ?? "aborted");
    // Cancelling a manual `/compact` must not abort the PREVIOUS completed turn's controller: it is
    // still held by finalize-time memory extraction (`currentAbortController` survives run end).
    const skipSignalAbort = options.skipSignalAbort ?? manualCompaction;
    abortManagedAgentRun(this, reason, { hadLiveRun, skipSignalAbort });
    // A stopped run must not keep pumping: `pumpToolPhases` only checks `token.isCurrent` after
    // the stream, so without this an aborted/destroyed agent still ran plan sync, auto-approve and
    // the command-safety round trip (a real CoreEnv call on a remote workspace), and could enter
    // another `executeStream`.
    this.run.invalidateCurrentRun();
    // Detach the completed/aborted controller's listeners: in particular the external parent-run
    // abort signal, whose closure otherwise holds this (possibly destroyed) agent until the parent
    // replaces its own signal.
    this.run.cancelAbortController();
    // Invalidate alone was only half of the stop. The controller's pump depth is released by the
    // same step that invalidates the token (`interruptCurrentRun`), so a caller that reached this
    // method directly left `pumpDepth > 0` with no pump to decrement it — the agent then read as
    // "running" forever and every later message parked in a queue nothing drains.
    this.chatController?.releaseRunBookkeeping();
    this.cascadeAbortToChildren(reason);
    // A cancelled tool may never reach `onAfterToolCall`, so its command preview has no chance
    // to be marked ended. Settle every command stream here; completed previews remain available
    // for remount, and the bounded prune can now evict them.
    //
    // This is a deliberate stop, not a drain: a chunk that the transport delivers after abort is
    // ignored by the ended stream. The tool result (and the command job's durable log) still owns
    // the final output; only the live preview loses an abort-race tail.
    this.streamHub.endAllCommands();
    // Drop the pre-forked `task` runs this agent started, HERE and not only at the stream's terminal
    // hooks — a run can be abandoned while `chat()` is not running at all.
    //
    // TanStack's `onAbort` fires from inside a `chat()` invocation (its run loop's `finally`), and a
    // wait ENDS that invocation: a run abandoned while paused for an approval or a client tool
    // reaches no terminal hook, so middleware-only discarding leaves the eager runs registered —
    // streaming on until some later run discards them and reports them as its own orphans. See
    // {@link discardRegisteredPreforkRuns} for the other seats that abandon a run this way.
    // `cascadeAbortToChildren` above is the precedent for touching child bookkeeping from here.
    this.discardPreforkRuns();
  }

  /**
   * Abort actively running child subagents so a parent stop (server/extension
   * hosts dispatching stop directly, force-submit) does not leave detached
   * tasks streaming in the background. Idle/completed children are untouched.
   */
  private cascadeAbortToChildren(reason?: string): void {
    const manager = this.manager;
    if (!manager || this.childIds.length === 0) return;
    for (const childId of [...this.childIds]) {
      const child = manager.getAgent(childId);
      if (!child) continue;
      // A background task is not the run's to stop. Its parity is a background command: Esc leaves it
      // running and its own completion still arrives; `SubagentRuns.reset()` (the session-switch
      // transaction) is what ends it. Without this, one Esc would kill work the caller was explicitly
      // told would keep running. Match by CHILD ID against detached seats, not by the reused
      // provider taskCallId: a new foreground task reusing the id has its own child that must be
      // stopped, while the older background child must keep running.
      if (peekTaskPreforkCoordinator(this)?.isDetachedChild(childId)) continue;
      const status = child.getStatus();
      // Core's predicate, not a hand-written list: `waiting` / `awaiting_user` are active waits, and
      // a literal subset silently skipped a parked child when a new wait kind was added (it stayed
      // listed by `activeSubagents` but was neither aborted nor notified).
      if (!isActiveStatus(status)) continue;
      try {
        child.abort(reason ?? "parent-aborted");
      } catch {
        // Never let a cascade failure break the parent's own abort path.
      }
    }
  }

  /**
   * Throw away the eager `task` runs this agent started, reporting what each discard orphaned.
   *
   * For the seats that abandon a run without reaching (or after deferring) a stream terminal hook. A
   * run left behind is not idle: it keeps streaming into whatever transcript comes next, and is later
   * reported as an orphan of a run that never spawned it.
   *
   * The seats are listed here as one inventory because they do not share a call path:
   *
   * - `abort()` — the funnel for every run abort (Esc / force-submit via `interruptCurrentRun`, the
   *   local-session dispatch stop, `AgentManager.destroyAgent`). A session switch reaches it too when
   *   the run is PAUSED: `stopIfActive` treats a registered pre-fork as "still active" and
   *   interrupts, because those subagents can still be writing into the channel being replaced;
   * - `reset()` — a session switch or `/new` rewinds the run state through
   *   `RunCoordinator.resetRunState` without an agent abort, so neither a stream hook nor `abort()`
   *   runs. (`resetRunState` does abort the eager run's controller, which stops the subagent, but the
   *   registry record survives and is misreported by a later run.)
   * - the pump finalizing a turn (`AgentChatController.pumpToolPhases`, cause `"run-finish"`) — the
   *   one case the `onFinish` hook defers and nothing follows: the hook sees a pending tool call and
   *   keeps the pre-forks for the tool phase that will join them, but a call that cannot run (truncated
   *   arguments, cancelled by `cancelIncompleteToolCalls`) is never joined by anything, so the turn's
   *   own end is what has to collect them.
   *
   * Non-creating: an agent that never pre-forked anything allocates nothing and reports nothing.
   *
   * @param cause why the run ended, recorded on each discard (`"run-abort"` for the abort/reset seats,
   * `"run-finish"` for a turn that ended without joining them).
   */
  discardPreforkRuns(cause: PreforkDiscardCause = "run-abort"): void {
    const coordinator = peekTaskPreforkCoordinator(this);
    if (!coordinator || coordinator.foregroundSize === 0) return;
    discardRegisteredPrefork(this, cause, (discard) => {
      this.emitEvent("subagent:prefork-discarded", {
        toolCallId: discard.toolCallId,
        cause: discard.cause,
        subagentIds: discard.subagentIds,
      });
    });
  }

  isAbortError(err: unknown): boolean {
    return this.run.isAbortError(err);
  }

  /** Current run abort signal — lets compaction helpers cancel their summarizer. */
  getAbortSignal(): AbortSignal | undefined {
    return this.run.currentAbortController?.signal;
  }

  async handleReactiveCompact(error: unknown, manager: AgentManager): Promise<boolean> {
    return handleManagedReactiveCompact(this, error, manager);
  }

  /** Model input context window in tokens, if known (compaction keep policy). */
  getContextWindow(): number | undefined {
    return this.modelInfo?.contextWindow ?? undefined;
  }

  /**
   * Resolved workspace env for this agent: its runtime's env, or the ambient env.
   *
   * Returns the already-resolved object instead of re-resolving it on every read: the assembly is
   * done once (`registerCoreEnv` / `AgentRuntime`), and rebuilding it here gave every tool and
   * middleware a fresh object — so identity-keyed caches either missed forever or had to fall back
   * to a weaker key (the tree-sitter parser cache could only key by root path, which two runtimes
   * over the same workspace share).
   */
  getCoreEnv(): ResolvedCoreEnv {
    return this.runtime?.env ?? getEnv();
  }

  /**
   * Capture a staleness check for work that resolves after its session may have been switched.
   *
   * Used by the plan API (`/mode load` awaits a disk read) and by {@link PlanModeController}'s
   * fire-and-forget artifact write — the same two-fact guard the background/turn-context
   * middlewares use.
   *
   * @internal Implemented for the plan host seam; not part of the host-facing API surface.
   */
  captureStaleness(): () => boolean {
    // The epoch carries BOTH facts the old helper encoded: the session/lifecycle generation covers
    // "commit happened", and `isSessionSwitching` covers "unload/load admitted but not committed"
    // — a disk read that resolves inside that window is stale too.
    const epoch = this.captureEpoch();
    return () => !epoch.isStable();
  }

  /**
   * Capture the current session/lifecycle/run identity for an async continuation.
   *
   * The one entry point for "will this still belong to the same session when it resolves?" —
   * persistence, side queries, background wake and subagent settlement all capture here instead
   * of comparing session ids or calling `isSessionSwitching()` after an `await`.
   */
  captureEpoch(): Epoch {
    return createEpoch({
      // A destroyed agent is never current — INCLUDING for an epoch captured AFTER destroy. A
      // fixed sentinel such as MAX_SAFE_INTEGER compares equal to itself, so a late capture after
      // teardown passed `isCurrent()`; NaN never equals anything, making both pre-destroy captures
      // (generation G vs NaN) and post-destroy captures (NaN === NaN is false) stale. The final
      // generation is kept on the agent because teardown detaches the UI channel.
      getSessionGeneration: () => {
        if (this.isDestroyed()) return Number.NaN;
        return this.getUI()?.getSessionGeneration() ?? this.finalSessionGeneration ?? 0;
      },
      getLifecycleGeneration: () => this.getChatController()?.getLifecycleEpoch() ?? 0,
      getRunToken: () => this.run.getRunToken(),
      isSessionSwitching: () => this.isSessionSwitching(),
    });
  }

  /**
   * Bracket a restore so the model/effort adoption does not emit change rows into the target log.
   * Internal to the session lifecycle; nesting-safe because a failed load re-opens the departure
   * through the same restore path.
   */
  private beginSessionRestore(): void {
    this.sessionRestoreDepth += 1;
  }

  private endSessionRestore(): void {
    this.sessionRestoreDepth = Math.max(0, this.sessionRestoreDepth - 1);
  }

  /**
   * Kill this agent's background work and drop the facade (no-op if none was ever created).
   *
   * Called on destroy so a disposed runtime leaks neither child processes (command jobs) nor
   * streaming subagents (background tasks).
   */
  destroyBackgroundWork(): Promise<void> {
    const work = this.backgroundWork;
    this.backgroundWork = undefined;
    this.commandService = undefined;
    this.backgroundWakeSignature = null;
    this.jobTransitions.clear();
    // No command-source fallback: the source is only ever built through the facade
    // (`getCommandService()` ensures it first), and the two fields are dropped together, so
    // "a source without a facade" does not exist.
    return work?.destroy() ?? Promise.resolve();
  }

  /**
   * Deny pending approvals because nothing can answer them after teardown.
   *
   * Called twice by design: once at the very top of `LifecycleCoordinator.destroy` (while the bus
   * scope and registry entry still resolve the agent, so the refusal is observable) and once from
   * {@link markDestroyed} (the bootstrap-failure path calls that directly). The second call finds no
   * pending approval and emits nothing, so the derived count and the channel cannot disagree.
   * @internal
   */
  denyPendingApprovalsForTeardown(): void {
    const chat = this.getChatController();
    if (!chat) return;
    try {
      // Teardown is neither a user cancel nor an answered prompt: the session is going away while
      // the approval is still pending. Naming that keeps the transcript from claiming the user
      // rejected a question they never saw.
      chat.denyPendingApprovals(SESSION_END_CANCELLED_MESSAGE);
    } catch (error) {
      this.emitDiagnostic("session", "Failed to deny pending approvals during teardown", {
        level: "warn",
        error: errorMessage(error),
      });
    }
  }

  /**
   * Mark this runtime as torn down. @internal Called by `LifecycleCoordinator.destroy` before the
   * abort, so a producer that is unwinding asynchronously (a compaction's `finally`, a queued pump)
   * can tell "the user stopped this run" from "there is no runtime to resume".
   */
  markDestroyed(): void {
    this.destroyed = true;
    this.finalSessionGeneration = this.getUI()?.getSessionGeneration() ?? this.finalSessionGeneration;
    // A destroyed agent is not "idle, writable, with N approvals pending". `teardown` projects
    // `idle` from the cleared axes, so the status alone cannot express it; `isIdle()` checks this
    // flag too, and the snapshot carries `state.lifecycle: "destroyed"`.
    //
    // Nothing can answer an interaction after teardown, so the approvals are DENIED first: a
    // `pending` row persisted here is what made a resumed session park on a question nobody asked
    // (its turn is gone, and no pump path owns denying it). After the deny the derived count is
    // consistent again, and this is still the one place allowed to zero it outright. A runtime with
    // no chat controller has no transcript-level approval to deny (nothing was ever projected), so
    // the zero below is the whole answer there.
    this.denyPendingApprovalsForTeardown();
    this.pendingApprovalCount = 0;
    if (this.run.getError()) this.run.setError("");
    // Stop the fire-and-forget memory extraction loop (it writes through a manager this teardown
    // disposes).
    try {
      this.memory.dispose();
    } catch {
      // Best-effort teardown.
    }
    // Go through the ONE state writer: `teardown` is the transition a destroyed agent accepts, and
    // routing it through `transitionStatus` keeps the destroyed guard / diagnostics / single
    // publication point in force (a direct `applyStatus` bypassed all three).
    this.transitionStatus({ type: "teardown" });
    // A destroyed runtime has no in-flight retry to report: the terminal-status branch of
    // `applyStatus` is unreachable here (teardown projects `idle`), so clear it explicitly.
    this.run.setRetryState(null);
  }

  /**
   * Release the bus-retained providers (and any remaining UI channel binding).
   *
   * Deliberately separate from {@link markDestroyed}: extension `session:shutdown` / `deactivate`
   * read the transcript through `ctx.getMessages()`, and retained channels stay replayable until
   * extension teardown finishes. The registered teardown clears the channel early (extension
   * transcript reads go through the chat-controller fallback); retained providers are still live
   * until this runs after `destroyAll()`. `setUIChannel(undefined)` is idempotent and also covers
   * the unregistered build-cleanup path.
   */
  releaseSessionSurface(): void {
    this.disposeRetainedProviders();
    this.setUIChannel(undefined);
  }

  /** Whether {@link markDestroyed} ran. */
  isDestroyed(): boolean {
    return this.destroyed;
  }

  /**
   * Manual context compaction (AgentSession `compact` / `/compact`).
   * Requires {@link manager} to be set (bootstrap always attaches it for root agents).
   *
   * The lease is claimed here and released in the `finally`; the status, the events and the
   * summarizer's abort signal all belong to {@link CompactionController}. A user Esc arrives
   * through `compactions.cancel(...)` (see `AgentChatController.stop`).
   *
   * Input typed while it runs queues (`shouldDeferMidRunQueue`); the `finally` releases it through
   * {@link AgentChatController.resumeAfterCompaction}.
   */
  async compact(options?: { focus?: string; messages?: TanStackUIMessage[] }): Promise<
    | {
        ok: true;
        message: string;
        tokensBefore?: number;
        tokensAfter?: number;
      }
    | { ok: false; error: string }
  > {
    if (this.destroyed) {
      return { ok: false, error: "Agent has been destroyed" };
    }
    const manager = this.manager;
    if (!manager) {
      return { ok: false, error: "AgentManager required for compact" };
    }
    // A resume/new is unload → load: the transcript this would summarize is about to be replaced
    // (and in the restore half the pump is already stopped and the status is idle). Drop the
    // request rather than running it against the leaving channel or the target before its commit.
    if (this.isSessionSwitching()) {
      return { ok: false, error: "Session is switching — try again when it finishes" };
    }
    // A compaction in flight is its own answer, and it must be asked FIRST: `isRunActive()` below
    // includes `compactions.isRunning()`, so checking it first reported a second `/compact` as
    // "the agent is running" — telling the caller to stop a run that does not exist.
    if (this.compactions.isRunning()) {
      return { ok: false, error: "Compaction already in progress" };
    }
    // Same predicate the session dispatch uses. A manual compaction is only legal on a settled
    // agent: started beside a live pump it writes its checkpoint into a half-finished turn, and
    // started from a parked approval/client tool the restored status would contradict the still
    // pending interaction. Dispatch checked this; a programmatic host could bypass it.
    if (this.getChatController()?.isRunActive()) {
      return { ok: false, error: "Cannot compact while the agent is running — stop it first." };
    }
    const lease = this.compactions.begin("manual");
    if (!lease) {
      // `isRunning()` was checked above, so this is NOT "already in progress": the state machine
      // refused `compaction-start` (a run phase that cannot be preempted, a pending wait, a
      // destroyed agent). Saying "already in progress" sent the user looking for a run that does
      // not exist.
      return { ok: false, error: "Cannot compact now — the agent is not in a state that accepts a compaction." };
    }
    try {
      return await runManualCompact(createManualCompactHost(this, lease), manager, options);
    } finally {
      // Idempotent: the producer already finished/released on every normal path. This is the safety
      // net for a throw between `begin` and the producer's own terminal call, so the agent cannot be
      // left in `compacting`.
      this.compactions.release(lease);
      // Input typed during the compaction queued (see `shouldDeferMidRunQueue`); hand it to the
      // pump now, or it would wait for another keystroke. A cancelled compaction cleared its queue
      // in `stop()`, so this is a no-op there. A destroyed runtime has no pump to hand it to: the
      // abort above drops this lease, so without this guard teardown would drain the queue and
      // start a turn on an agent that is no longer registered (status `running` → `error`, and a
      // write attempted against the session that was just closed).
      if (!this.destroyed) {
        this.getChatController()?.resumeAfterCompaction();
        // A background unit that finished while the lease owned the agent was refused a wake
        // (`shouldDeferQueue` reads the lease), and `resumeAfterCompaction` drains only USER input.
        // With no pump in flight its completion had no path back to a model call, so it waited for
        // the user's next keystroke — the one case the "an idle session is woken" rule missed.
        void this.wakeForBackgroundWork();
      }
    }
  }

  /**
   * Count of `media://` refs the most recent restore could not hydrate (0 = none).
   *
   * The transcript keeps those refs — the files may come back — but the wire cannot carry them:
   * `wire-recovery` swaps each one for a text placeholder so a provider never receives a scheme it
   * cannot fetch. Agent-scoped rather than run-scoped because the condition belongs to the restored
   * history, not to one turn.
   */
  private unhydratedMediaCount = 0;

  /** @internal Record the hydration misses of a restore (`0` clears the flag). */
  setMediaHydrationMisses(count: number): void {
    this.unhydratedMediaCount = Number.isFinite(count) && count > 0 ? count : 0;
  }

  /** @internal Whether the current transcript still holds un-hydratable `media://` refs. */
  hasUnhydratedMedia(): boolean {
    return this.unhydratedMediaCount > 0;
  }

  async restoreSession(sessionId: string, reason: SessionSwitchReason = "resume"): Promise<SessionData> {
    return this.sessionLifecycle.resume(sessionId, reason);
  }

  /** The registered tool's declarative approval requirement (the pipeline reads this). */
  getApprovalRequirement(toolName: string): ApprovalRequirement | undefined {
    return this.toolFacet.getApprovalRequirement(toolName);
  }

  isToolNeedsApproval(toolName: string): boolean {
    return this.toolFacet.isToolNeedsApproval(toolName);
  }

  /** Agent-local model-output shaping; the live tool entry wins. */
  getToolModelOutput(toolName: string): ToModelOutputFn | undefined {
    return this.toolFacet.getToolModelOutput(toolName);
  }

  /**
   * RENDERING predicate: may a built-in-only renderer handle this row?
   *
   * Answers `true` when nothing is registered under the name (a historical row whose tool was
   * unregistered), which is what keeps the local and remote rendering of a restored session
   * agreeing. Policy/identity decisions must use {@link isIncumbentTool} instead.
   */
  isBuiltinTool(toolName: string): boolean {
    return this.toolFacet.isBuiltinTool(toolName);
  }

  /**
   * Whether the HOST answers this tool (a client tool) rather than the server.
   *
   * Identity, not name: a server tool that shadows `ask_user` must not be parked on as a question or
   * accept a host result. The pump predicates take this as their classifier; the static
   * client-tool table is only the fallback for a name nothing is registered under.
   */
  isClientTool(toolName: string): boolean {
    return this.toolFacet.isClientTool(toolName);
  }

  /**
   * EXACT identity: is the LIVE implementation under `name` the one this agent was seeded with?
   *
   * Read by the task pre-fork, plan-mode `run_command` and the extensions middleware's
   * `modifiedArgs` refusal: an extension that shadows `task`/`run_command` must not be treated as
   * the built-in, and a name with no live registration is not the built-in either.
   */
  isIncumbentTool(toolName: string): boolean {
    return this.toolFacet.isIncumbentTool(toolName);
  }

  /**
   * Agent-local tool presentation; the live tool entry wins.
   *
   * The built-in table is a fallback for a CORE implementation — the tool the agent was SEEDED with,
   * or one a core-shipped extension registered (see `agent/extension/builtin-origin.ts` for the list).
   * Never for a third-party tool that merely shares a name: an extension may register a write tool
   * called `read_file` and declare no presentation, and borrowing the built-in's descriptor would
   * (a) let plan mode classify it as read-only (the fail-closed rule needs "unknown ⇒ editing") and
   * (b) render its output through a formatter written for a different schema, producing confident
   * but false summaries. Ownership comes from the extension marker, not from `order`.
   */
  getToolPresentation(toolName: string): ToolPresentation | undefined {
    return this.toolFacet.getToolPresentation(toolName);
  }

  /** Register a decorator on this agent's tool service (owner-scoped). */
  registerToolOutputDecorator(
    toolName: string,
    fn: Parameters<AgentToolService["registerDecorator"]>[1],
    ownerId = this.id,
    options?: { followIncumbent?: boolean; followName?: boolean }
  ): () => void {
    return this.toolFacet.registerToolOutputDecorator(toolName, fn, ownerId, options);
  }

  /**
   * Remove every decorator belonging to an owner (extension disable/destroy).
   *
   * `ownerId` is required on purpose. The default used to be this agent's bare id, which never matches
   * an EXTENSION's decorators: those are registered under
   * `scopeExtensionOwnerId(agentId, extensionId)`. A caller that relied on the default therefore
   * removed nothing and still looked successful.
   */
  removeToolOutputDecoratorOwner(ownerId: string): void {
    this.toolFacet.removeToolOutputDecoratorOwner(ownerId);
  }

  /** Presentation catalog for this agent's live tools, not the process-wide union. */
  getToolPresentationCatalog() {
    return this.toolFacet.getToolPresentationCatalog();
  }

  /** Create or replace the core-owned main chat session (StreamProcessor + run loop). */
  initChat(manager: AgentManager, initialMessages?: TanStackUIMessage[]): AgentChatController {
    this.chatController = new AgentChatController(this, manager, initialMessages);
    if (this.eventBus) this.chatController.setEventBus(this.eventBus);
    this.resetSessionSyncTracker(initialMessages);
    return this.chatController;
  }

  getChatController(): AgentChatController | undefined {
    return this.chatController;
  }

  /** Drop steer/follow-up queues without clearing the transcript. Returns what was dropped. */
  clearQueuedMessages(): QueuedMessagesSnapshot {
    return this.chatController?.clearQueuedMessages() ?? { steer: [], followUp: [] };
  }

  /** Take back the last queued message (see `AgentChatController.popQueuedMessage`). */
  popQueuedMessage(): { kind: "steer" | "followUp"; content: QueuedMessageContent } | null {
    return this.chatController?.popQueuedMessage() ?? null;
  }

  /**
   * Stop the in-flight run if one exists (session switch).
   *
   * Safe when idle: `stopIfActive` is a no-op unless a pump is live or an eager `task` run is still
   * registered — a PAUSED run's subagents can still be writing into the channel being replaced — so
   * a plain resume fires no spurious abort.
   */
  stopActiveRun(reason = "session-switch"): void {
    this.chatController?.stopIfActive(reason);
  }

  /** Whether a session switch is in flight (interactions are dropped while it runs). @internal */
  isSessionSwitching(): boolean {
    if (this.sessionLifecycle.isTransitioning()) return true;
    // A subagent has no own session switch; the parent root's transaction invalidates its write
    // target too (the child channel/persist belongs to the leaving conversation).
    if (this.parentId) return this.manager?.getAgent(this.parentId)?.isSessionSwitching?.() === true;
    return false;
  }

  /**
   * Stop every producer that can still write a session-scoped stream before a session switch.
   *
   * Clearing the stream hub is not enough: a serial `task` child has no controller registered on
   * the root run, and a manual compaction is not a chat pump. `stopActiveRun` covers a live pump /
   * registered pre-fork; the explicit cascade reaches children that were started outside that
   * surface, and `endAllCommands` settles the root's command previews. Call this before
   * `clearAll()`.
   */
  stopForSessionSwitch(reason: SessionLifecycleReason = "session-switch"): void {
    this.sessionLifecycle.stop(reason);
  }

  /**
   * Reset transient state without rotating the transcript.
   *
   * @internal A building block, not a user action: it does NOT take the switch lock. Running it
   * inside a `new`/`resume` transaction cleared the TARGET session's approvals/mode/usage while the
   * restore was still writing, and left a background-job reset nobody awaited. During a switch the
   * transaction owns the reset, so this refuses (`false`) instead of interleaving.
   *
   * @returns whether the reset ran.
   */
  reset(reason: SessionLifecycleReason = "session-switch"): boolean {
    if (this.sessionLifecycle.isTransitioning()) {
      // Observable rather than silent: a host that calls this as "force clear" during a switch must
      // be able to tell that the transaction owns the reset and it did not run.
      this.emitEvent("session:diagnostic", {
        area: "session",
        level: "debug",
        message: "Reset refused: a session switch is in flight",
      });
      return false;
    }
    this.emitEvent("session:reset", {
      reason,
      previousStatus: this.getStatus(),
      hadTodos: this.getTodoManager()?.hasTodos() ?? false,
    });
    this.sessionLifecycle.reset(reason);
    return true;
  }

  // ============================================================================
  // Package-internal runner / adapter / UI wiring
  // ============================================================================

  /** @internal Used by run-agent / stream recovery. */
  getRunner(): AgentRunner | undefined {
    return this.runnerWiring.getRunner();
  }

  /** @internal */
  setRunner(runner: AgentRunner | undefined): void {
    this.runnerWiring.setRunner(runner);
  }

  /** @internal */
  getRunnerConfigKey(): string | undefined {
    return this.runnerWiring.getRunnerConfigKey();
  }

  /** @internal */
  setRunnerConfigKey(key: string | undefined): void {
    this.runnerWiring.setRunnerConfigKey(key);
  }

  /** @internal Invalidate cached AgentRunner (tools / plan phase / prompt changed). */
  invalidateRunner(): void {
    this.runnerWiring.invalidateRunner();
  }

  /** @internal */
  getTextAdapter(): TextAdapterConfig | undefined {
    return this.runnerWiring.getTextAdapter();
  }

  /** @internal */
  setTextAdapter(adapter: TextAdapterConfig | undefined): void {
    this.runnerWiring.setTextAdapter(adapter);
  }

  /** @internal Wire chat / subagent UI channel (hosts read via {@link getUI}). */
  setUIChannel(ui: AgentUIChannel | undefined): void {
    // A destroyed agent allocates nothing — but detaching to undefined must still work so teardown
    // can release the approval subscription and the bus-retained provider. `ensureUIChannel` can
    // run after teardown (a late producer in the pre-fork/subagent window), and re-binding a
    // channel there revived a graph nobody would release.
    if (this.destroyed && ui !== undefined) return;
    if (ui === undefined) {
      const current = this.getUI();
      if (current) this.finalSessionGeneration = current.getSessionGeneration();
    }
    ui?.setToolPresentationResolver((name) => this.getToolPresentation(name));
    // The display fallback is keyed by name; only a core implementation (or an unregistered
    // historical name, "cannot tell") may drive it. One predicate with `AgentSession.isBuiltinTool`.
    ui?.setToolBuiltinResolver((name) => this.isBuiltinTool(name));
    this.runnerWiring.setUIChannel(ui);
  }
}

/** Build the {@link ManualCompactHost} adapter for one agent. */ export function createManualCompactHost(
  managed: ManagedAgent,
  lease: CompactionLease
): ManualCompactHost {
  return {
    id: managed.id,
    getUI: () => managed.getUI(),
    usage: managed.usage,
    getTodoManager: () => managed.getTodoManager(),
    compactions: managed.compactions,
    lease,
    compactionConfig: managed.getCompaction().getConfig(),
    getContextWindow: () => managed.getContextWindow(),
    getCoreEnv: () => managed.getCoreEnv(),
    resetSystemPrompt: () => managed.resetSystemPrompt(),
    persistSession: () => managed.persistSession(),
    maybeSaveSessionUIMessages: (messages, reason) => managed.maybeSaveSessionUIMessages(messages, reason),
    emitEvent: (type, ...args) => managed.emitEvent(type, ...args),
  };
}

/** JSON form of a nested diagnostic value, bounded and never throwing. */
function jsonDiagnosticValue(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    if (typeof json === "string") return truncateText(json, 2000);
  } catch {
    // A cyclic / throwing `toJSON` value falls back to the old behaviour rather than failing a log.
  }
  return truncateText(String(value), 2000);
}

/**
 * Keep diagnostic `details` shallow and JSON-safe.
 *
 * The event payload forbids `Record<string, unknown>` (it is written to the entry verbatim, so a
 * nested value bypassed the size cap). Two adapters still receive an open record from a host port;
 * this is where that ends — scalars pass, numeric arrays pass, anything else becomes its text.
 */
function diagnosticDetails(
  data: Record<string, unknown>
): Record<string, string | number | boolean | null | readonly number[]> {
  const out: Record<string, string | number | boolean | null | readonly number[]> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
    } else if (Array.isArray(value) && value.every((entry) => typeof entry === "number")) {
      out[key] = value as number[];
    } else {
      // A nested object is DATA, not a label: `String(value)` printed `[object Object]`, so the
      // extension-completion diagnostic lost every field of its `usage` (tokens/cost). Serialize
      // it instead, bounded — `session:diagnostic` details are summarized again downstream.
      out[key] = jsonDiagnosticValue(value);
    }
  }
  return out;
}
