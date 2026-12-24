/**
 * Built-in Code Mode extension — sandboxed TypeScript execution via
 * TanStack `ai-code-mode`.
 *
 * Provides:
 * - `execute_typescript` tool: run model-written TypeScript in a secure isolate,
 *   with a curated subset of agent tools exposed as `external_*` functions.
 * - `discover_tools` companion tool (only when some external tools are marked
 *   `lazy`), letting the model discover lazy tools on demand.
 * - Per-turn system-prompt guidance documenting the sandbox API + external_*
 *   bindings (progressive disclosure: lazy tools appear in a catalog, not as
 *   full type stubs).
 *
 * Binding names: every tool name is normalised to a legal JS identifier before it
 * reaches `createCodeMode` (see `binding-names.ts`). Upstream derives the binding
 * name verbatim, so a hyphenated name would otherwise emit an unusable stub — the
 * same bug fixed upstream in pi v0.99.2.
 *
 * Runtime-agnostic: the isolate backend is NOT imported here. The extension
 * feature-detects the optional CoreEnv capability `createIsolateDriver`. If the
 * host provides one (Node via `@tanstack/ai-isolate-node`, browser/WebContainer
 * hosts omit it), code mode is wired up; otherwise the extension degrades
 * gracefully (warns and registers nothing) with zero native deps in core.
 */
import { createCodeMode } from "@tanstack/ai-code-mode";

import { abortError } from "../../runtime-types/abort.js";
import { errorMessage } from "../../utils/errors.js";
import { resolveApprovalRequirement } from "../approval/approval-requirement.js";
import { BUILTIN_EXTENSION_ORDER } from "../dispatch-order.js";
import { BUILTIN_EXTENSION_IDS } from "../extension/builtin-ids.js";

import { normalizeBindingName, renameCodeModeTools } from "./binding-names.js";
import { projectCodeModeModelOutput, projectDiscoveryModelOutput } from "./model-output.js";

import type { ExtensionAPI, ExtensionToolDefinition, ToolCallResult } from "../extension/types.js";
import type { AnyServerTool, LazyToolsConfig, SchemaInput } from "@tanstack/ai";
import type { CodeModeTool } from "@tanstack/ai-code-mode";

// ============================================================================
// Config
// ============================================================================

/** Fine-grained configuration for the built-in code-mode extension. */
export interface CodeModeExtensionConfig {
  /**
   * Curated subset of agent tools to expose as `external_*` functions inside
   * the sandbox. Only server tools with an `execute` implementation are valid.
   * Defaults to an empty array (extension degrades if none provided).
   */
  tools?: Array<AnyServerTool>;
  /**
   * Names among `tools` to mark `lazy: true`. Lazy tools are kept out of the
   * system prompt's full type-stub documentation and listed in a Discoverable
   * APIs catalog instead (surfaced on demand via `discover_tools`). This keeps
   * the system prompt small — only a curated eager subset gets full stubs.
   */
  lazyToolNames?: string[];
  /** Execution timeout in milliseconds (default: 30000). */
  timeout?: number;
  /** Memory limit for the isolate in MB (default: 128). */
  memoryLimit?: number;
  /** Optional lazy-tool discovery config (defaults to `{ includeDescription: 'none' }`). */
  lazyToolsConfig?: LazyToolsConfig;
  /** Hard-disable the extension regardless of driver availability. */
  disabled?: boolean;
}

// ============================================================================
// Upstream console suppression
// ============================================================================

/**
 * `@tanstack/ai-code-mode` logs every failed run with a bare `console.error`
 * (`create-code-mode-tool.js`: `if (!result.success) console.error('[code-mode] …', payload)`),
 * and its payload is a multi-line object dump. That write lands on the process stream
 * outside the renderer, so under the TUI it splices raw text into Ink's frame and
 * scrambles the display.
 *
 * The same information is already returned to the model inside the tool result and is
 * also emitted as the `code_mode:execution_finished` custom event, so the console write is
 * pure duplication. Capture it during the call and re-route it through the extension
 * logger (which converges into the agent log) instead of the terminal.
 *
 * The upstream `finish()` runs inside the awaited `execute`, so restoring in `finally`
 * cannot leave the global console patched — unlike a patch scoped to extension activation,
 * which would double-log the success path for every host process.
 */
function formatLogArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(" ");
}

// ============================================================================
// Extension factory
// ============================================================================

/**
 * Bridge a TanStack server tool into an {@link ExtensionToolDefinition} so it
 * can be registered through `ctx.registerTool` (which re-wraps via
 * `defineServerTool`). Preserves name/description/schemas/execute.
 */
function toExtensionTool(tool: AnyServerTool): ExtensionToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: (tool.inputSchema ?? {}) as SchemaInput,
    outputSchema: tool.outputSchema as SchemaInput | undefined,
    execute: async (input, options) => {
      const signal = options.abortSignal;
      signal?.throwIfAborted();
      // Forward the run's context so the nested tool executes against the SAME runtime env it was
      // registered for. Dropping it made `defineServerTool` fall back to the process-ambient env —
      // the wrong workspace when two runtimes share a process, and a hard error when the host only
      // builds a `CodentAgent` and never registers an ambient env.
      const runContext = options.coreEnv ? { agentId: options.agentId, coreEnv: options.coreEnv } : undefined;
      // `execute_typescript` runs a sandbox, so there is no global console interception here:
      // upstream receives the extension logger through its `debug` option instead.
      const run = tool.execute?.(input, {
        toolCallId: options.toolCallId,
        abortSignal: signal,
        ...(runContext ? { context: runContext } : {}),
      });
      if (!run) return {} as ToolCallResult;
      if (!signal) return ((await run) ?? {}) as ToolCallResult;

      // The upstream isolate tool (ai-code-mode) ignores the abort signal, so an
      // Esc would otherwise wait out the isolate timeout. Race it: reject the
      // tool call promptly on abort and let the isolate be disposed normally.
      let onAbort: (() => void) | undefined;
      try {
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => {
            // Keep the ABORT SHAPE through the one constructor: the settled tool part only keeps
            // `{ error: message }`, and the UI's cancel predicate recognises `AbortError`/`aborted`
            // — a bare string was classified as a failure. `cause` copies the reason rather than
            // renaming it: that object is shared with every other abort observer, and mutating its
            // name would make a real failure look like a cancel.
            const reason = signal.reason;
            reject(
              abortError(reason instanceof Error ? reason.message : "Aborted", {
                cause: reason instanceof Error ? reason : undefined,
              })
            );
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });
        const result = await Promise.race([run, aborted]);
        return (result ?? {}) as ToolCallResult;
      } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

/**
 * Create the built-in code-mode extension. Load it via the extension runner in
 * agent-factory alongside LSP / Skills / Memory / MCP.
 */
export function createCodeModeExtension(options: CodeModeExtensionConfig = {}): ExtensionAPI {
  return {
    id: BUILTIN_EXTENSION_IDS.codeMode,
    // Built-ins are the baseline: they run first in interceptor/transformer chains and lose a
    // same-name tool to a user extension. Loading last must not mean "runs last, wins".
    order: BUILTIN_EXTENSION_ORDER,
    name: "Code Mode",
    version: "1.0.0",
    description: "Sandboxed TypeScript execution (TanStack ai-code-mode)",

    async activate(ctx) {
      // Every early return here reports WHY the extension has no capability, so the runner can
      // settle it `inactive` instead of `active`. Returning `void` after registering nothing made
      // the panel show "enabled" with zero tools, and `disabledContent` (the surface that exists to
      // explain a missing feature) could never appear. The warn log stays: the reason has to be in
      // `agent.log` whether or not a host renders the panel.
      if (options.disabled) {
        return { inactive: "disabled by configuration (createCodeModeExtension({ disabled: true }))" };
      }

      // Feature-detect the isolate backend (optional CoreEnv capability).
      let driver;
      try {
        driver = await ctx.coreEnv.createIsolateDriver?.();
      } catch (err) {
        const reason = `Code Mode disabled: createIsolateDriver failed — ${errorMessage(err)}`;
        ctx.logger.warn(reason);
        return { inactive: reason };
      }

      if (!driver) {
        // A host that does not provide the capability (browser / WebContainer) has NO fault to report:
        // it degrades by design, and the bootstrap summary already counts this as disabled. `warn`
        // made every playground boot look like something needed fixing.
        const reason =
          "Code Mode disabled: no isolate driver provided by this host (CoreEnv.createIsolateDriver). execute_typescript not registered.";
        ctx.logger.info(reason);
        return { inactive: reason };
      }

      const requestedTools = options.tools ?? [];
      // Approval-gated tools can never be exposed: `@tanstack/ai-code-mode` >= 1.0 refuses the
      // whole config outright ("Code Mode cannot expose tools that require approval"), because a
      // sandbox `external_*` call runs a tool's raw `execute` and cannot raise the host approval
      // interrupt. The previous `allowApprovalTools` opt-in therefore has no reachable behaviour
      // and was removed rather than kept as a flag that only throws during activation.
      const approvalGated = requestedTools.filter((tool) => resolveApprovalRequirement(tool).requiresApproval);
      const tools = requestedTools.filter((tool) => !resolveApprovalRequirement(tool).requiresApproval);
      if (approvalGated.length > 0) {
        ctx.logger.warn(
          `Code Mode: skipped approval-gated tool(s) because the sandbox bypasses the approval chain: ${approvalGated
            .map((tool) => tool.name)
            .join(", ")}`
        );
      }
      if (tools.length === 0) {
        const reason = "Code Mode disabled: no external tools provided. execute_typescript not registered.";
        ctx.logger.warn(reason);
        return { inactive: reason };
      }

      // Mark the requested tools lazy so only the curated eager subset gets full
      // type stubs in the system prompt. Normalise binding names first (before the
      // lazy check keys off `t.name`), so the lazy set is expressed in the same
      // identifier space the sandbox actually exposes.
      const lazyNames = new Set((options.lazyToolNames ?? []).map(normalizeBindingName));
      const { tools: renamedTools, renames } = renameCodeModeTools(tools, ctx.logger);
      if (renames.size > 0) {
        ctx.logger.info(
          `Code Mode: normalised ${renames.size} binding name(s) to legal identifiers — ${[...renames]
            .map(([from, to]) => `${from} → ${to}`)
            .join(", ")}`
        );
      }
      // Resolve lazy membership through the original names: a collision-disambiguated binding
      // (`<binding>_<hash>`) no longer equals the normalised original, which silently dropped the
      // lazy flag for those tools. Map each original to its final binding before testing.
      const lazyBindings = new Set<string>();
      for (const tool of tools) {
        const normalized = normalizeBindingName(tool.name);
        if (!lazyNames.has(normalized)) continue;
        lazyBindings.add(renames.get(tool.name) ?? normalized);
      }
      const codeModeTools = renamedTools.map((t) =>
        lazyBindings.has(t.name) ? { ...t, lazy: true } : t
      ) as Array<CodeModeTool>;

      const { tool, discoveryTool, systemPrompt } = createCodeMode({
        driver,
        tools: codeModeTools,
        timeout: options.timeout,
        memoryLimit: options.memoryLimit,
        lazyToolsConfig: options.lazyToolsConfig,
        // Route upstream diagnostics through the extension logger. The default logger writes to
        // the process console, which corrupts Ink's frame and, under parallel tool execution,
        // cannot be scoped back to the code-mode call that produced it.
        debug: {
          logger: {
            debug: (message, meta) => ctx.logger.info(formatLogArgs([message, meta])),
            info: (message, meta) => ctx.logger.info(formatLogArgs([message, meta])),
            warn: (message, meta) => ctx.logger.warn(formatLogArgs([message, meta])),
            error: (message, meta) => ctx.logger.error(formatLogArgs([message, meta])),
          },
          errors: true,
          tools: false,
          provider: false,
          output: false,
          middleware: false,
          agentLoop: false,
          config: false,
          request: false,
          sandbox: false,
        },
      });

      // `external_*` bindings call a tool's RAW execute, bypassing its own `toModelOutput`, so
      // media a script returns arrives wrapped as `{ success, result: { type: "image", base64 } }`.
      // Lift it back to multimodal parts here or the model only ever sees base64 text.
      //
      // `present` is declared here, not left to the built-in fallback table: that table is only
      // consulted for an *incumbent* tool (`ManagedAgent.getToolPresentation`), and these are
      // extension-registered. An undeclared tool is treated as workspace-editing (fail-closed), so
      // plan mode used to withhold both `execute_typescript` and the only lazy-tool discovery
      // entry — a display omission silently became a capability boundary.
      ctx.registerTool({
        ...toExtensionTool(tool),
        present: { category: "commands" },
        toModelOutput: ({ output }) => projectCodeModeModelOutput(output),
      });
      if (discoveryTool) {
        ctx.registerTool({
          ...toExtensionTool(discoveryTool),
          present: { category: "searches" },
          toModelOutput: projectDiscoveryModelOutput,
        });
      }

      // Inject code-mode guidance each turn as its own context section. Disabled
      // content keeps the model informed that the tools are gone.
      ctx.registerContextProvider({
        content: () => systemPrompt,
        disabledContent: () =>
          "Code Mode extension is disabled — sandboxed TypeScript execution (execute_typescript) is unavailable.",
      });
    },
  };
}
