import { isInterceptorTimedOut } from "../../agent/agent-event-bus";
import { emitToolBeforeHook, ToolBeforeHookLedger } from "../../agent/extension/tool-before-hook.js";
import { BUILTIN_TOOL_NAMES } from "../../agent/tools/catalog/tool-names.js";
import { isAbortError, isCancelledOutputMarker } from "../../runtime-types/abort.js";
import { defineMiddleware } from "../../runtime-types/middleware-phase.js";
import { deniedToolOutput, isExtensionDeniedOutput } from "../../runtime-types/tool-denial.js";
import { errorMessage } from "../../utils/errors.js";
import { parseToolArguments } from "../../utils/parse-tool-arguments.js";

import { createStreamRunFence } from "./stream-run-fence.js";

import type { ExtensionRunner } from "../../agent/extension/runner.js";
import type { ToolAfterEvent } from "../../agent/extension/types.js";
import type { RunToken } from "../../agent/run/run-coordinator.js";
import type { ToolRunContext } from "../../agent/runner/run-context.js";
import type { EmitAgentTelemetryFn } from "../telemetry/emit-agent-telemetry.js";
import type { ChatMiddleware } from "@tanstack/ai";

export interface ExtensionsMiddlewareDeps {
  getExtensionRunner: () => ExtensionRunner | null;
  getSessionId: () => string | undefined;
  /** Run currency: a superseded stream must not emit tool events or run interceptors. */
  getRunToken?: () => RunToken | null;
  /** Shared with the authorization pipeline so `tool:before:*` runs once per call. */
  getToolBeforeHooks?: () => ToolBeforeHookLedger;
  emitEvent?: EmitAgentTelemetryFn;
  /**
   * The in-flight run's abort signal, so a tool throw can be classified as the user's abort
   * instead of a tool fault. Same accessor shape as the other middlewares' `getAbortSignal`.
   */
  getAbortSignal?: () => AbortSignal | undefined;
  /**
   * Whether an eager `agent:tool-start` is deferred for this call because the task
   * pre-fork already owns it (it emits the start when the run acquires a concurrency
   * slot). Without this, the eager start fires at the top of the tool phase — TanStack
   * runs tools in parallel — and the row times while a queued subagent merely waits.
   */
  isTaskToolStartDeferred?: (toolCallId: string) => boolean;
  /** Called when a `run_command` settles, so its live command preview can be marked ended. */
  onToolSettled?: (toolCallId: string) => void;
  /**
   * Whether this tool's calls are approval-gated (the engine decided on the ORIGINAL input before
   * this hook ever ran). Paired with the pre-forked `task` rule below, it is what makes an
   * argument rewrite safe to apply: a gated call cannot honour one, because "approved A, ran B"
   * would be indistinguishable from a legitimate call.
   */
  isApprovalGated?: (toolName: string) => boolean;
  /** Report a refused rewrite, so a policy rejection is not silent. */
  onArgRewriteRefused?: (toolName: string) => void;
  /**
   * Whether the LIVE tool under this name is the seeded built-in.
   *
   * Name equality is not identity: an extension may shadow `task`/`run_command`, and the rules
   * below (deferred start, argument-rewrite refusal) belong to the built-in implementation only.
   * Absent in standalone harnesses; those fall back to the static name check.
   */
  isIncumbentTool?: (toolName: string) => boolean;
}

/**
 * Whether an interceptor's `modifiedArgs` may replace this call's arguments.
 *
 * Two shapes refuse it, for different reasons and with the same verdict (run the original args):
 * an approval-gated tool had its approval + command-safety decision computed from the original
 * input, and a pre-forked `task` started its subagent on the original args at `TOOL_CALL_END` — a
 * rewrite would be silently ignored by the run while the model believes it took effect.
 */
function canRewriteArgs(deps: ExtensionsMiddlewareDeps, toolName: string): boolean {
  if (isIncumbentTask(deps, toolName)) return false;
  return deps.isApprovalGated?.(toolName) !== true;
}

/** The built-in `task` — not an extension tool that happens to carry the same name. */
function isIncumbentTask(deps: ExtensionsMiddlewareDeps, toolName: string): boolean {
  if (toolName !== BUILTIN_TOOL_NAMES.task) return false;
  return deps.isIncumbentTool?.(toolName) ?? true;
}

export function createExtensionsMiddleware(deps: ExtensionsMiddlewareDeps): ChatMiddleware<ToolRunContext> {
  // Per-stream modified results: a superseded stream's late callback must not write into the
  // stash the newer stream reads at `onToolPhaseComplete`. A standalone harness may pass an
  // undefined/primitive context; keep one fallback bucket for that case so set/get agree.
  const fallbackStream = {};
  const streamKey = (ctx: unknown): object => (typeof ctx === "object" && ctx !== null ? ctx : fallbackStream);
  const modifiedByStream = new WeakMap<object, Map<string, unknown>>();
  const modifiedFor = (ctx: unknown): Map<string, unknown> => {
    const key = streamKey(ctx);
    let map = modifiedByStream.get(key);
    if (!map) {
      map = new Map();
      modifiedByStream.set(key, map);
    }
    return map;
  };
  const fence = createStreamRunFence(deps.getRunToken);
  // A standalone middleware (validators, ad-hoc hosts) keeps its own ledger; production injects
  // the agent's so the authorization pipeline and this seam share one outcome.
  const toolBeforeHooks = deps.getToolBeforeHooks?.() ?? new ToolBeforeHookLedger();

  return defineMiddleware("tools", {
    name: "extensions",
    onStart: (ctx) => {
      fence.capture(ctx);
    },
    onBeforeToolCall: async (ctx, hookCtx) => {
      if (fence.isSuperseded(ctx)) return;
      // A pre-forked `task` emits its own start when it is admitted (see task-prefork);
      // emitting here too would start the row's clock while a queued run still waits.
      const deferStart =
        isIncumbentTask(deps, hookCtx.toolName) && deps.isTaskToolStartDeferred?.(hookCtx.toolCallId) === true;
      if (!deferStart) {
        deps.emitEvent?.("agent:tool-start", {
          tool_name: hookCtx.toolName,
          tool_call_id: hookCtx.toolCallId,
          tool_input: hookCtx.args,
        });
      }

      const runner = deps.getExtensionRunner();
      if (!runner) return;

      // The authorization pipeline may already have run this hook (before the approval prompt).
      // `runOnce` joins that outcome instead of emitting a second time.
      const outcome = await toolBeforeHooks.runOnce(hookCtx.toolCallId, () =>
        emitToolBeforeHook(runner, {
          toolCallId: hookCtx.toolCallId,
          toolName: hookCtx.toolName,
          args: hookCtx.args,
          sessionId: deps.getSessionId(),
        })
      );

      if (outcome.skip) {
        // A marker, not `{ error }`: the row is rendered by `formatToolOutput`, which must be able
        // to tell "an extension refused this" from "the tool failed" without reading a schema the
        // refusal does not have. `cancelled: false` keeps it out of the cancel rendering.
        return { type: "skip", result: deniedToolOutput(outcome.reason) };
      }

      if (outcome.modifiedArgs !== undefined) {
        // An approval-gated call was already decided on `hookCtx.args`; a preforked `task` already
        // started on them. Rewriting now cannot be honoured honestly, so keep the original args.
        if (!canRewriteArgs(deps, hookCtx.toolName)) {
          deps.onArgRewriteRefused?.(hookCtx.toolName);
          return;
        }
        return {
          type: "transformArgs",
          args: outcome.modifiedArgs,
        };
      }

      return;
    },
    onAfterToolCall: async (ctx, info) => {
      if (fence.isSuperseded(ctx)) return;
      // Only run_command owns command stream snapshots. Calling this for every tool would grow the
      // hub's closed-id tombstone set with read_file/grep/task ids that can never have a stream.
      if (info.toolName === BUILTIN_TOOL_NAMES.runCommand) deps.onToolSettled?.(info.toolCallId);

      // Lifecycle bus always fires; ExtensionEventBus interception is optional.
      if (info.ok) {
        deps.emitEvent?.("agent:tool-end", {
          tool_name: info.toolName,
          tool_call_id: info.toolCallId,
          duration_ms: info.duration,
          ok: true,
          tool_output: info.result,
          // `info.ok` only means the tool RETURNED — a tool that catches its own abort
          // returns normally (`run_command` settles with `cancelled: true` + partial
          // stdout, `task` with `aborted: true`), so the return alone cannot tell a
          // cancel from a success. Read the verdict off the output, the same marker
          // the render layer uses, so one semantic does not get two readers.
          cancelled: isCancelledOutputMarker(info.result),
          // An extension refusal is also a normal return (`onBeforeToolCall` → `skip`), so it
          // arrives here with `ok: true`. Its marker is separate from the cancel one because a
          // refusal never ran and must not be reported as either "executed" or "cancelled".
          denied: isExtensionDeniedOutput(info.result),
        });
      } else {
        deps.emitEvent?.("agent:tool-error", {
          tool_name: info.toolName,
          tool_call_id: info.toolCallId,
          duration_ms: info.duration,
          error: errorMessage(info.error),
          // A user abort reaches here as a throw, indistinguishable from a fault unless we
          // ask the run's signal. Consumers counting failures must not count cancels, and
          // the log bridge must not report one as an error.
          cancelled: isAbortError(info.error, deps.getAbortSignal?.()),
        });
      }

      const runner = deps.getExtensionRunner();
      if (!runner) return;

      const eventBus = runner.getEventBus();

      if (info.ok) {
        const eventType = `tool:after:${info.toolName}` as const;
        const event: ToolAfterEvent = {
          type: eventType,
          payload: {
            toolName: info.toolName,
            // Parsed, like `tool:before`'s `args`. The raw JSON string used to arrive here, so an
            // extension reading `event.payload.args.path` got `undefined` from `tool:after` and an
            // object from `tool:before`. A truncated argument payload stays the raw string, which is
            // the only information available for it.
            args: parseToolArguments(info.toolCall.function.arguments),
            // Interceptors observe a DETACHED copy when one is listening: a tool result is stored
            // on the channel (and persisted to the session log) immediately afterwards, so an
            // in-place edit of the "shared mutable" payload used to rewrite durable history. The
            // supported way to change what the model sees is `modifiedResult`.
            result: eventBus.hasInterceptors(eventType) ? cloneForInterceptors(info.result) : info.result,
            durationMs: info.duration,
          },
          defaultReturn: undefined,
        };
        await eventBus.intercept(event);

        // If an interceptor set modifiedResult, stash it for onToolPhaseComplete — the phase hook is
        // the single apply point for every held modification (see the middleware header).
        //
        // Not when the chain timed out: the handler may still be running and can write the field
        // after the bus cleared it. A half-executed interceptor is not evidence of a decision.
        if (!isInterceptorTimedOut(event) && event.payload.modifiedResult !== undefined) {
          modifiedFor(ctx).set(info.toolCallId, event.payload.modifiedResult);
        }
      } else {
        await eventBus.intercept({
          type: `tool:error:${info.toolName}`,
          payload: {
            toolName: info.toolName,
            // Parsed, like `tool:before`'s `args`. The raw JSON string used to arrive here, so an
            // extension reading `event.payload.args.path` got `undefined` from `tool:after` and an
            // object from `tool:before`. A truncated argument payload stays the raw string, which is
            // the only information available for it.
            args: parseToolArguments(info.toolCall.function.arguments),
            error: errorMessage(info.error),
          },
          defaultReturn: undefined,
        });
      }
    },
    // Runs before TanStack builds the tool-result messages for the model's next turn
    // (buildToolResultChunks). Mutating info.results[].result here rewrites what the
    // model sees. Clear the per-run stash afterwards.
    // A run that aborts/errors inside the tool phase never reaches onToolPhaseComplete, so its
    // interceptor-modified results (potentially large payloads) would stay in the per-agent map
    // for the life of the process — and their ids can never match a later result.
    onAbort: (ctx) => {
      if (fence.isSuperseded(ctx)) return;
      modifiedFor(ctx).clear();
      toolBeforeHooks.clear();
    },
    onError: (ctx) => {
      if (fence.isSuperseded(ctx)) return;
      modifiedFor(ctx).clear();
      toolBeforeHooks.clear();
    },
    onToolPhaseComplete: async (ctx, info) => {
      if (fence.isSuperseded(ctx)) return;
      toolBeforeHooks.clear();
      const modifiedResults = modifiedFor(ctx);
      if (modifiedResults.size === 0) return;
      for (const result of info.results) {
        const modified = modifiedResults.get(result.toolCallId);
        if (modified !== undefined) {
          result.result = modified;
        }
      }
      modifiedResults.clear();
    },
  });
}

/**
 * Detach a tool result before handing it to interceptors.
 *
 * `structuredClone` is the cheap, correct guard for the shapes tool results actually have (plain
 * JSON data). A non-cloneable payload (a host object a tool attached) falls back to the original:
 * that restores the old behaviour for that tool rather than dropping the interceptor's view.
 */
function cloneForInterceptors(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}
