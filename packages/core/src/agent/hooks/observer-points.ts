/**
 * Config points backed by an event the run ALREADY emits.
 *
 * This is what "hooks are event-based" means in practice: `agent:stop` and
 * `compaction:<kind>-start` are already published to observers, so a hook SUBSCRIBES to them. No
 * controller learns that hooks exist, there is no second payload to keep in step with the one
 * observers see, and there is no dispatch call to forget when a new compaction kind appears.
 *
 * `subagent:stop` is a FILTER on `agent:stop` rather than an event of its own: child scopes up-flow to
 * the parent, and the envelope's `parentId` is the only difference.
 */

import { errorMessage } from "../../utils/errors.js";

import { hooksFor } from "./config.js";
import { formatHookNote } from "./payload.js";
import { logFailure } from "./run-hook.js";
import { compactionKindFromEvent, OBSERVER_HOOK_POINTS, OBSERVER_HOOK_SOURCES, hookInjection } from "./types.js";

import type { HooksConfig } from "./config.js";
import type { ContextSink } from "./hook-notes.js";
import type { HookEventContext, HookRunResult, ResolvedHook } from "./payload.js";
import type { ObserverHookPoint } from "./types.js";
import type { CoreEnv, CoreEnvPath } from "../../env";
import type { ObservableExtensionEvent } from "../extension/event-visibility.js";
import type { ExtensionContext } from "../extension/types.js";

/**
 * Config points that are backed by an event the run ALREADY emits.
 *
 * This is the shape most "run a command at moment X" requests actually want: the moment is already
 * published to observers, so a hook subscribes to it. No controller learns that hooks exist, there is
 * no second payload to keep in step with the observer payload, and no dispatch call to forget
 * when a new kind of compaction is added.
 *
 * `subagent:stop` is a FILTER on `agent:stop` rather than an event of its own: child scopes up-flow,
 * and the envelope's `parentId` is what distinguishes a child's stop from the root's.
 */
export function registerEventBacked(
  ctx: ExtensionContext,
  config: HooksConfig,
  deps: {
    env: CoreEnv;
    path: CoreEnvPath;
    cwd: string;
    runHook: (hook: ResolvedHook, context: HookEventContext) => Promise<HookRunResult>;
    context: ContextSink;
    logger: ExtensionContext["logger"];
    signal: AbortSignal;
  }
): void {
  // Group by SOURCE event, not by config point: `agent:stop` and `subagent:stop` are two filters on
  // one emission (child scopes up-flow), so subscribing per point would put two observers on the same
  // event and run their filters twice.
  const bySource = new Map<ObservableExtensionEvent, HookPointBinding[]>();
  for (const point of OBSERVER_HOOK_POINTS) {
    const hooks = hooksFor(config, point);
    if (hooks.length === 0) continue;
    for (const source of OBSERVER_HOOK_SOURCES[point]) {
      const bindings = bySource.get(source) ?? [];
      bindings.push({ point, hooks });
      bySource.set(source, bindings);
    }
  }

  for (const [source, bindings] of bySource) {
    ctx.events.observe(source, (event) => {
      if (deps.signal.aborted) return;
      for (const { point, hooks } of bindings) {
        if (!bindingApplies(point, event)) continue;
        const eventContext = buildObservedContext(point, source, event, deps.cwd);
        for (const hook of hooks) {
          if (deps.signal.aborted) return;
          // Observer dispatch is fire-and-forget: a settled turn or a claimed compaction must never
          // wait on a shell command, so even a synchronous hook runs off the emitter.
          void deps
            .runHook(hook, eventContext)
            .then((result) => {
              if (result.aborted) return;
              logFailure(deps.logger, result);
              if (deps.signal.aborted) return;
              if (hookInjection(hook.entry) !== "context") return;
              const note = formatHookNote([result]);
              if (note !== undefined) deps.context.push(note);
            })
            .catch((error: unknown) => {
              if (!deps.signal.aborted) deps.logger.warn(`hooks: ${point} hook failed (${errorMessage(error)})`);
            });
        }
      }
    });
  }
}

/** One config point bound to one source event. */
interface HookPointBinding {
  point: ObserverHookPoint;
  hooks: ResolvedHook[];
}

/**
 * Whether this config point applies to this emission.
 *
 * `subagent:stop` is `agent:stop` from a CHILD: the envelope's `parentId` is the only difference, and
 * it is what keeps the two points from both firing on every stop.
 */
function bindingApplies(point: ObserverHookPoint, event: { parentId?: string }): boolean {
  const isChild = typeof event.parentId === "string";
  if (point === "agent:stop") return !isChild;
  if (point === "subagent:stop") return isChild;
  // `compact:before` is root-only too: extensions load for roots, and a child's compaction up-flows
  // to the parent's bus. Without this filter a root config hook fired for every subagent compaction.
  return !isChild;
}

/** Map the observer payload onto the hook payload (identity + the fields the point is about). */
function buildObservedContext(
  point: ObserverHookPoint,
  source: string,
  event: { agentId?: string; sessionId?: string; parentId?: string; payload?: unknown },
  cwd: string
): HookEventContext {
  const kind = compactionKindFromEvent(source);
  const payload = event.payload as { outcome?: unknown; cause?: unknown } | undefined;
  return {
    event: point,
    cwd,
    ...(event.agentId ? { agentId: event.agentId } : {}),
    ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    ...(event.parentId ? { parentId: event.parentId } : {}),
    ...(kind === undefined ? {} : { kind }),
    ...(typeof payload?.outcome === "string" ? { outcome: payload.outcome } : {}),
    ...(typeof payload?.cause === "string" ? { cause: payload.cause } : {}),
  };
}
