/**
 * Internal re-exports for core validation scripts (`pnpm validate:*`).
 * Not part of the public `@codent/core` package API.
 */

export * from "./dev/dev-agent.js";
export * from "./dev/dev-managers.js";
export * from "./dev/dev-models.js";

// Command safety (internal validation exports — not part of public API)
export { analyzeCommand, createAnalysisContext } from "./agent/tools/builtin/shell/safety/command-analyzer.js";
export { FileError } from "./env/types.js";
export { isAbortError, isTimeoutError } from "./runtime-types/abort.js";
export { createEpoch } from "./runtime-types/epoch.js";
export { SessionLease } from "./agent/session/session-lease.js";
// The mode read surface: validators build it over a real controller (or a fake) and assert the
// consumers below it, instead of reaching into the controllers themselves.
export { createModeState } from "./agent/mode/mode-state.js";
export { resolveAgentPolicyFacts } from "./agent/mode/policy-facts.js";
// State axes + projection; the matrix asserts the round-trip and the transition table.
export {
  deriveAgentState,
  hasVerdict,
  INITIAL_AGENT_STATE,
  isActiveState,
  isFaultOutcome,
  isTerminalState,
  projectAgentStatus,
  transition,
} from "./runtime-types/agent-state.js";
// The authorization pipeline and the declarative requirement shape it reads. Validators assert the
// stage order, deny precedence and fail-closed default against the real composer.
export { authorizeToolCall } from "./agent/approval/authorize-tool-call.js";
export { evaluateMutationApproval, isSensitiveMutationPath } from "./agent/approval/mutation-approval.js";
// `tool:before:*` runs once per call across the pipeline and the execution middleware.
export {
  emitToolBeforeHook,
  TOOL_GATE_FAILED_REASON,
  ToolBeforeHookLedger,
} from "./agent/extension/tool-before-hook.js";
export { classifyShell, isShellParsable } from "./agent/tools/builtin/shell/safety/command-parser.js";
export { tokenizeCommandString } from "./agent/tools/builtin/shell/safety/command-tokenizer.js";
// The runtime arm of the interceptor hook set: a hook that passes here but cannot match is a silent
// fail-open for a `tool:before:*` guard, so the grammar (including wildcard position) is asserted
// together with the matcher it is written for.
export { isInterceptorHook } from "./agent/extension/interceptor-hooks.js";
export { interceptorMatches } from "./agent/agent-event-bus/agent-event-bus.js";
// The extension UI bridge's owner filter: a subscription that forgets `agentId` pushes an identical
// context frame for every delegated child event, which is invisible except as traffic.
export { createExtensionUiBridge } from "./agent/extension/extension-ui-bridge.js";
export { walkTree, formatAsTree } from "./agent/tools/builtin/fs/tree-tool.js";
// Tool factories for behavioural validators. These live here (not in the published entry) so a
// validator can exercise the real tool code with a stubbed CoreEnv — the alternative is testing
// a replica, which is how a semantic regression (a deleted fallback rule) went unseen while the
// regex-based shell-ism check stayed green.
export { createGlobTool } from "./agent/tools/builtin/fs/glob-tool.js";
export { createGrepTool } from "./agent/tools/builtin/fs/grep-tool.js";
export { createReadFileTool } from "./agent/tools/builtin/fs/read-file-tool.js";
// `createTreeTool` / `createRunCommandTool` come through `./dev/dev-agent.js`; re-exporting them
// here as well is a duplicate export (and lint catches it).
// The remaining projection-declaring factories: `validate:model-output-idempotency` drives every
// registered projection, and it can only cover the ones this surface can create.
export { createGetCommandOutputTool } from "./agent/tools/builtin/shell/get-command-output-tool.js";
export { createKillCommandTool } from "./agent/tools/builtin/shell/kill-command-tool.js";
export { createWriteFileTool } from "./agent/tools/builtin/fs/write-file-tool.js";
export { createEditFileTool } from "./agent/tools/builtin/fs/edit-file-tool.js";
export { createDeleteFileTool } from "./agent/tools/builtin/fs/delete-file-tool.js";
export { createBeginSummaryTool } from "./agent/subagent/begin-summary-tool.js";
export {
  createSubagentTools,
  SUBAGENT_TOOL_NAMES,
  SUBAGENT_READ_ONLY_TOOL_NAMES,
} from "./agent/subagent/subagent-tools.js";
export { isProjectedModelContent } from "./agent/tools/runtime/projected-model-content.js";
// The per-file mutation queue leaks if it never drains: `validate:file-mutation-queue` reads its
// size to assert it does, which needs the module (not a replica of it).
export { fileMutationQueueSize, withFileMutationQueue } from "./agent/tools/builtin/fs/edit/mutation-queue.js";
// The declaration table the presentation registry falls back to: the boundary validator reads it as
// the declared categories (the definition sites are pinned to it by `validate:tool-presentation`).
export { BUILTIN_PRESENTATION } from "./agent/tools/presentation/builtin.js";
export { formatToolOutput } from "./agent/tools/presentation/format/output-format.js";
export { classifyServerFailure } from "./agent/lsp/extension.js";
export { execArgsCapture, canExecArgs } from "./agent/tools/builtin/shell/exec-args.js";
export { fileUriToPath, formatLocation } from "./agent/lsp/shared/format.js";
// `pathToFileUrl` already reaches this barrel through `dev-agent.ts` (the extension barrel re-exports
// it); a second explicit export made the barrel declare the same name twice, which fails `pnpm lint`.
export {
  evaluateCommandApproval,
  SUBAGENT_DENY_MESSAGE,
} from "./agent/tools/builtin/shell/safety/command-approval-policy.js";
export {
  envOverrideKeys,
  executionSelectingEnvKeys,
  envOverrideApprovalReason,
  inlineEnvAssignmentKeys,
  subagentEnvOverrideMessage,
} from "./agent/tools/builtin/shell/safety/env-override-safety.js";
export { commandPrefix, normalizedCommand } from "./agent/tools/builtin/shell/safety/command-arity.js";
export { defaultPath } from "./env";

// Root-level modules
export { Emitter } from "./utils/emitter.js";
export { createEmitTelemetryFn } from "./managers/telemetry/emit-agent-telemetry.js";
export { AGENT_SESSION_CHANNELS, DEFAULT_AGENT_SESSION_CHANNELS } from "./agent-session/types.js";
export { createLocalAgentSession, sessionForSubagent } from "./agent-session/local-agent-session.js";
export { readLocalAgentSessionSnapshot } from "./agent-session/local-session-snapshot.js";
export { findLastToolCallPart, isSettledToolCallPart } from "./agent/stream/message-parts.js";
export { createLocalAgentSessionHost } from "./agent-session/local-agent-session-host.js";
export { branchSession, startNewDiskSession } from "./agent-session/session-lifecycle-commands.js";
export {
  createSequentialIdGenerator,
  generateId,
  generateInstanceToken,
  generateShortId,
  resetGeneratedIdsForTesting,
} from "./utils/generate-id.js";
export { toPosixPath, toPosixPathKey } from "./utils/posix-path.js";
export {
  hasParentTraversal,
  joinUnnormalizedPath,
  pathIsWithin,
  relativePathFromRoot,
  relativePathUnderPrefix,
} from "./utils/path-containment.js";
export { createKeyedSerializer } from "./utils/keyed-serializer.js";
export { createActivationGuard } from "./agent/extension/activation-guard.js";
export { BUILTIN_EXTENSION_IDS } from "./agent/extension/builtin-ids.js";
export { deniedToolOutput, EXTENSION_DENIED_REASON } from "./runtime-types/tool-denial.js";
export { syntheticCancelOutput } from "./runtime-types/abort.js";
export { interruptedRunToolOutput, truncatedToolCallOutput } from "./runtime-types/tool-truncation.js";
export { clearCoreEnv, getEnv, registerCoreEnv } from "./env";
export type { CoreEnv } from "./env";

// Agent-log crash/exit guards (internal validation exports)
export {
  installAgentLogProcessGuards,
  registerExtensionExitFlush,
  flushExtensionExitFlushesSync,
} from "./agent/agent-log/lifecycle-guards.js";
// ============================================================================
// Built-in LSP extension (internal validation exports — not part of public API)
// ============================================================================
// The grammar manifest is the single source of truth for which `.wasm` files the
// Node host must ship. `packages/codent` copies exactly these into its tarball
// (see `scripts/copy-tree-sitter-grammars.mjs`), so a language added to
// `LANGUAGE_TO_GRAMMAR` reaches the published package without a second edit.
export { LANGUAGE_TO_GRAMMAR } from "./agent/tree-sitter/parser-manager.js";
// ============================================================================
// Extension runtime access (internal validation exports — not part of public API)
// ============================================================================
// `ExtensionRunner` / `createLifecycleMiddleware` / `createAgentEventBus` are already re-exported by
// the dev modules above; only the extension-runtime additions live here.
export { BUILTIN_EXTENSION_ORDER } from "./agent/dispatch-order.js";
// The built-in origin marker: validators must be able to build a REAL built-in (the equal-order
// tie-break is set from this marker, never from the numeric order).
export { isBuiltinExtension, markBuiltinExtension } from "./agent/extension/builtin-origin.js";
export { completeExtensionQuery } from "./managers/extension-completion.js";
export { ExtensionLlmError } from "./agent/extension/extension-llm-error.js";
export { copyModelMessages } from "./utils/model-messages.js";
export { parseJsonValue, resolveContentParts } from "./utils/stringified-content-parts.js";
// Crash-safe whole-file write: the symlink/rename policy is asserted directly, because a bad
// fallback silently replaces a link instead of writing through it.
export { writeFileAtomic } from "./utils/atomic-write.js";

// Already reachable through the published entry (`formatDuration`); re-exported here so every
// validator import stays on `dist/dev.mjs`.
export { formatDuration } from "./agent/tools/presentation/format/duration.js";
export { createCodeModeExtension } from "./agent/code-mode/extension.js";
// Binding-name normalisation: a validator must exercise the real helper against the
// real upstream `createCodeMode`, not a replica of the rename rule.
export { normalizeBindingName, renameCodeModeTools } from "./agent/code-mode/binding-names.js";
// The curated binding subset the agent actually wires up: the validator asserts the prompt is
// built from the real list, not a copy that can drift from `agent-bootstrap`.
export { CODE_MODE_LAZY_TOOL_NAMES, CODE_MODE_TOOL_NAMES } from "./agent/code-mode/curated-tools.js";

// Computer use. The extension is one provider-agnostic capability (tool call + vision) over an
// optional `CoreEnv.computer`; the validator drives it with a fake driver, so the assertions hold on
// a headless CI box that could never open a display.
export {
  COMPUTER_ACTION_TOOL,
  COMPUTER_SCREENSHOT_TOOL,
  capScreenshotHistory,
  createComputerUseExtension,
} from "./agent/computer-use/extension.js";
export { COMPUTER_ACTIONS, MAX_WAIT_MS, performComputerAction } from "./agent/computer-use/actions.js";
export { SCREENSHOT_MARKER, screenModelParts } from "./agent/computer-use/screenshot.js";

// MCP client wiring. `validate:mcp-client` asserts the exact options the manager sends — approval
// derivation, the capability set on the wire, and what an elicit answer becomes — instead of a
// replica of that wiring, which is how a guard stops guarding.
export { mcpClientOptions, deriveNeedsApproval } from "./agent/mcp/manager.js";
export { resolveServerPolicy, MCP_APPROVAL_MODES } from "./agent/mcp/types.js";
export { describeInputRequired } from "./agent/mcp/prefer-multimodal-content.js";
// `/mcp` is the only place a user learns a server's policy, and its columns are new: asserted rather
// than eyeballed, because a status line that lies about `enabled` is the bug this change fixes.
export { formatMcpStatus } from "./agent/mcp/extension.js";
// Config loading is asserted for its per-server tolerance: one bad entry must cost one server, not
// the whole file (which is how a single `"approval": "alwayss"` used to hide every MCP tool).
export { loadMcpConfig } from "./agent/mcp/config.js";

// Cross-process session exclusivity. A lock file is only verifiable against a real filesystem (the
// heartbeat IS its mtime), so the validator drives the production class over a temp root.
export {
  SESSION_LOCK_TTL_MS,
  SessionLock,
  SessionLockController,
  SessionLockedError,
  throwIfLockedByAnotherProcess,
} from "./agent/persistence/session-lock.js";
export { prepareManagedAgentForRun } from "./agent/run/run-lifecycle.js";
export { sessionLockPath } from "./agent/persistence/types.js";
