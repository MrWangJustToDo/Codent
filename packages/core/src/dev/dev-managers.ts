/**
 * Internal validation exports — manager / runtime orchestration modules.
 * Aggregated by `dev.ts`; not part of the public API.
 */

export {
  ACTIVE_STATUSES,
  STICKY_STATUSES,
  isActiveStatus,
  isBusyStatus,
  isParkedStatus,
  isStickyStatus,
  isTerminalStatus,
  isWakeableStatus,
} from "../runtime-types/agent-status.js";
export { createAgentEventBus, AGENT_EVENT_META } from "../agent/agent-event-bus/index.js";
export type { AgentEvent, AgentEventBus, AgentEventType } from "../agent/agent-event-bus/index.js";
export { bridgeTelemetryToAgentLog } from "../agent/log/event-log-bridge.js";
export { summarizePayload } from "../agent/log/payload.js";
export { redactLogValue, redactSecrets } from "../agent/log/redaction.js";
export { DEFAULT_EVENT_LOG_RULES, SPECIALIZED_EVENT_LOG } from "../agent/log/event-log-rules.js";
export { SPECIALIZED_EVENT_LOG_TYPES, SPECIALIZED_EVENT_LOG_HANDLERS } from "../agent/log/event-log-specialized.js";
export { createLogExtension } from "../agent/log/extension.js";
export {
  emitAgentTelemetry,
  getDroppedTelemetryEventCount,
  resetDroppedTelemetryEventCount,
} from "../managers/telemetry/emit-agent-telemetry.js";
export { UsageTracker } from "../managers/telemetry/usage-tracker.js";
export { UsageStore } from "../agent/usage/usage-store.js";
// The one convention-aware reading of prompt/total tokens, so a validation can assert a
// display surface against the rule rather than against a formatted string.
export { promptTokensOf, totalTokensOf } from "../runtime-types/token-usage.js";
export { AgentChatController } from "../agent/run/chat-controller.js";
export { RunFinalizer, countToolCalls } from "../managers/run-finalizer.js";
export { ApprovalDecisionCoordinator } from "../agent/approval/approval-decision-coordinator.js";
export { ModeCoordinator } from "../agent/mode/mode-coordinator.js";
export { SessionPersistence } from "../agent/session/session-persistence.js";
export { SessionCatalog } from "../agent/session/session-catalog.js";
export { SessionOwnership } from "../agent/session/session-ownership.js";
export { AgentRegistry } from "../managers/agent-registry.js";
export { LifecycleCoordinator } from "../managers/lifecycle-coordinator.js";
export { AgentEventBusScope } from "../managers/agent-event-bus-scope.js";
export { AgentLogBinding } from "../managers/agent-log-binding.js";
export {
  AgentBootstrap,
  createBootstrapReport,
  recordExtensionError,
  recordExtensionResult,
} from "../managers/agent-bootstrap.js";
export { AutoModeController } from "../agent/approval/auto-mode-controller.js";
export { TurnContextController } from "../agent/turn-context/turn-context-controller.js";
export { abortManagedAgentRun, finalizeManagedAgentRun } from "../agent/run/run-lifecycle.js";
export { AgentManager } from "../managers/agent-manager.js";
export { buildManagedAgent } from "../managers/agent-factory.js";
export { ManagedAgent } from "../managers/managed-agent.js";
export { completePlan, loadPlanFromWorkspace } from "../agent/plan/plan-facet.js";
export { RunnerWiring } from "../agent/run/runner-wiring.js";
export { RunCoordinator, type RunToken } from "../agent/run/run-coordinator.js";
export { CompactionService } from "../managers/services/compaction-service.js";
export { SessionService } from "../managers/services/session-service.js";
export { SessionLifecycleService } from "../agent/session/session-lifecycle-service.js";
export { isSessionUnloadIncomplete } from "../agent/session/session-unload-failure.js";
export { MemoryService } from "../managers/services/memory-service.js";
export { ExtensionRegistryService } from "../managers/services/extension-registry-service.js";
export { AgentCommandService } from "../managers/services/agent-command-service.js";
export { formatCommandBody } from "../managers/services/agent-command-service.js";
export { parseJobLogFooter } from "../agent/tools/builtin/shell/jobs/output-log.js";
export { resolveTextAdapterForManaged } from "../managers/run-agent.js";
export {
  armCapabilityStrip,
  extractRetryAfterSeconds,
  isTransientRetryableError,
  retryDelayMs,
  runStreamWithRecovery,
  tryCapabilitySanitizeRetry,
} from "../managers/run-stream-recovery.js";
export { createTaskPreforkMiddleware } from "../managers/middleware/task-prefork-middleware.js";
export {
  createEarlyToolResultUiMiddleware,
  createExtensionsMiddleware,
  createLifecycleMiddleware,
  instrumentMiddlewareLog,
} from "../managers/middleware";
export { createStatusMiddleware } from "../managers/middleware/status-middleware.js";
export { createApprovalResumeMiddleware } from "../managers/middleware/approval-resume-middleware.js";
export {
  buildTurnContextSections,
  buildProjectInstructionsSection,
} from "../agent/turn-context/prompt-builder.js";
export {
  systemPromptsFromFrozen,
  buildFrozenSystemPrompt,
} from "../agent/prompt/frozen-system-prompt.js";
export { createPromptCacheMiddleware } from "../managers/middleware/prompt-cache-middleware.js";
// Exported for `validate:middleware-order`, which drives the real pipeline assembly
// instead of duplicating the factory list (see that script's section 1).
export { buildAgentRunner } from "../managers/run-agent.js";

export { MODELS_DEV_COST_FIELDS, MODELS_DEV_MODEL_FIELDS } from "../provider/models-dev/types.js";
export { deriveCapabilities } from "../provider/models-dev/parse.js";
export { fetchModelsDev } from "../provider/models-dev/cache.js";
export { lookupModelFromModelsDev } from "../provider/models-dev/lookup.js";
export { parseModelsDevModel, resolveReasoningEchoField, shouldEchoReasoning } from "../provider/models-dev/parse.js";
export { MODEL_CAPABILITIES } from "../models/types.js";

// Drives `validate:capability-unknown-vs-none`: the `undefined` (unknown) vs `[]` (declared
// none) distinction has to survive the metadata merge, and that merge is only reachable here.
export { resolveModelConfig } from "../models/config/model-connection.js";
export { MODEL_CAPABILITY_FLAGS } from "../agent/extension/types.js";

export {
  CANONICAL_MIDDLEWARE_ORDER,
  createBackgroundMiddleware,
  createCompactionMiddleware,
  createRepeatReminderMiddleware,
  createTodoReminderMiddleware,
  createMessageTransformMiddleware,
  createWireRecoveryMiddleware,
  createPlanModeMiddleware,
  createStepBudgetMiddleware,
  buildStepBudgetNotice,
  stepBudgetThreshold,
  STEP_BUDGET_MIN_NOTICE,
  createToolCompactMiddleware,
  createTurnContextMiddleware,
  sortMiddlewaresByPhase,
  MIDDLEWARE_PHASE_RANK,
} from "../managers/middleware/index.js";
export { CONTINUATION_PROMPT, MAX_TRUNCATION_CONTINUATIONS } from "../managers/stream-recovery/max-tokens-continue.js";
export {
  createTruncationState,
  handleMaxTokensTruncation,
  readTruncationProgress,
} from "../managers/stream-recovery/max-tokens-continue.js";
export { createAgentStatusController, AgentStatusController } from "../agent/state/agent-status-controller.js";
export { CompactionController } from "../agent/compaction/compaction-controller.js";
// The `ManagedAgent` end of the reactive path (gates, retry budget, event pair, status
// unwind). `validate:reactive-compact` drives this against a fake host, because the
// helper-only coverage it had before could not see a broken gate or a stuck status.
export { handleManagedReactiveCompact } from "../managers/compact-facet.js";

// Tool presentation (internal validation exports): pure descriptor helpers over the static
// built-in table plus a supplied resolver.
export { describeToolPresentations, presentationFromInfo } from "../agent/tools/presentation/describe.js";
// Extension callback budget (the interceptor label / nested-timeout distinction is asserted against
// these): the class is the ONLY way to produce the shape the bus compares by label.
export { CallbackTimeoutError } from "../agent/extension/callback-timeout.js";
export { getBuiltinToolPresentation } from "../agent/tools/presentation/builtin.js";
// The name registry a host consults before the built-in fallback: a marked-but-not-built-in tool
// (`mcp__…`) must still answer `false` here, which is what keeps the table from describing it.
// The row rule a host branches on — asserted alongside the MCP descriptor it consumes.
export { keepsCompactRow } from "../agent/tools/presentation/row-rules.js";
export { AgentToolService } from "../managers/services/agent-tool-service.js";
export { createTools } from "../agent/tools";
export { buildToolset } from "../managers/toolset-factory.js";
export { resolveToolsRecord } from "../agent/tools/catalog/tool-set.js";
export { deriveCancelVerdict, whenClearForReconcilePolicy } from "../agent/state/agent-run-outcome.js";
export {
  applyRestoredSessionChatState,
  getSessionPersistInput,
  restoreManagedSession,
  saveSessionUIMessages,
} from "../agent/session/session-restore.js";
export { dispatchLocalAgentSessionCommand } from "../agent-session/local-session-dispatch.js";
export { getDefaultSkillDirs } from "../agent/skills/skill-dirs.js";
