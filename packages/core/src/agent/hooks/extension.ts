/**
 * Built-in `codent-hooks` extension — the declarative half of the interceptor API.
 *
 * A user who wants "format after every edit" today has to author a TypeScript extension, register it
 * through `--extension-dirs`, and discover that a `.ts` extension also needs a loader flag. This
 * extension reads `.agents/hooks.json` and turns each entry into the interceptor it describes, so the
 * three things people actually ask for (format after an edit, lint before a commit, refuse a
 * dangerous command) are one-line config.
 *
 * Boundaries that are decisions, not omissions:
 *
 * - **Root agent only.** Extensions load for roots (`bootstrapRoot`), so a subagent's tool calls are
 *   not gated here. A subagent's toolset is already read-only + project-scoped + no background/env
 *   overrides, and closing the rest needs a manager-level guard — a separate change, deliberately not
 *   faked by inheriting the config (which does happen and changes nothing).
 * - **Gates fail closed.** `tool:before` defaults to `onError: "deny"`: a guard that approves when its
 *   own command crashed is not a guard, and the pipeline already refuses a call whose gate produced no
 *   verdict (`TOOL_GATE_FAILED_REASON`).
 * - **No approval channel.** A hook can refuse a call; it can never allow one the agent's policy
 *   denied. That asymmetry is what makes shipping a repo-controlled config file acceptable.
 * - **Notes ride the tool result, like LSP diagnostics.** `_hookNotes` is set on `modifiedResult`
 *   (the model-facing copy) and a tool-output decorator appends it, because the fs tools rebuild
 *   their model text in `toModelOutput` and would drop an extra field. The middleware persists that
 *   copy, so a note stays in the conversation (and reappears on resume) — the same lifecycle as
 *   `_lspDiagnostics`.
 */

import { defaultPath } from "../../env";
import { errorMessage } from "../../utils/errors.js";
import { BUILTIN_EXTENSION_ORDER } from "../dispatch-order.js";
import { BUILTIN_EXTENSION_IDS } from "../extension/builtin-ids.js";
import { STATIC_INTERCEPTOR_HOOKS } from "../extension/interceptor-hooks.js";

import { hooksFor, loadHooksConfig } from "./config.js";
import { createContextSink, registerNotes, withHookNote } from "./hook-notes.js";
import { registerEventBacked } from "./observer-points.js";
import { abortedHookResult, formatHookNote, hookApplies } from "./payload.js";
import { executeHook, gateReason, logFailure } from "./run-hook.js";
import { HookRunStats } from "./run-stats.js";
import { registerHooksCommand } from "./status-command.js";
import { hookFailurePolicy, hookInjection, HOOK_GATE_BUDGET_MS } from "./types.js";

import type { HooksConfig } from "./config.js";
import type { ContextSink } from "./hook-notes.js";
import type { HookEventContext, HookRunResult, ResolvedHook } from "./payload.js";
import type { CoreEnv, CoreEnvPath } from "../../env";
import type { CommandResult } from "../../env/types.js";
import type { StaticInterceptorHook } from "../extension/interceptor-hooks.js";
import type { ExtensionAPI, ExtensionContext } from "../extension/types.js";

/** The built-in's id: names the extensions panel entry and the `hooks` switch. */
export const HOOKS_EXTENSION_ID = BUILTIN_EXTENSION_IDS.hooks;

/** Options a host may pass. */
export interface HooksExtensionOptions {
  /** Extra config file: absolute, `~/...`, or relative to the workspace root (CoreEnv readable roots). */
  path?: string;
  /** Command runner; injected by the validator so a test never spawns a real shell. */
  runCommand?: (
    command: string,
    options: { cwd: string; env: Record<string, string>; timeout: number; signal?: AbortSignal }
  ) => Promise<CommandResult>;
}

/** Payload fields the static hook points carry, read defensively (they differ per point). */
function readStaticPayload(payload: unknown): { agentId?: string; sessionId?: string; prompt?: string } {
  const record = (payload ?? {}) as Record<string, unknown>;
  return {
    ...(typeof record.agentId === "string" ? { agentId: record.agentId } : {}),
    ...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
    ...(typeof record.prompt === "string" ? { prompt: record.prompt } : {}),
  };
}

/** Create the built-in hooks extension. */
export function createHooksExtension(options: HooksExtensionOptions = {}): ExtensionAPI {
  /**
   * Per-activation cancellation.
   *
   * Hook commands are fire-and-forget (`void runHook(...)`) on the observer points and awaited on
   * the gates, so a command started by an older incarnation could still be running when the
   * extension is disabled or the agent is torn down — writing into a log sink that is already
   * closed (where the failure row is silently dropped). Aborting at deactivate stops it with the
   * agent; `inFlight` is what makes `deactivate` wait for the ones that are already past the
   * point of no return.
   */
  let lifecycle = new AbortController();
  let inFlight = new Set<Promise<unknown>>();
  return {
    id: HOOKS_EXTENSION_ID,
    order: BUILTIN_EXTENSION_ORDER,
    name: "Hooks",
    version: "1.0.0",
    description:
      "Runs shell commands declared in .agents/hooks.json at agent lifecycle points (format after edit, lint before commit, refuse a command)",
    async activate(ctx) {
      // A re-enable is a NEW incarnation: the previous controller was aborted by its deactivate,
      // and reusing it would make every later hook fail instantly.
      lifecycle = new AbortController();
      // Capture THIS incarnation's signal: the closure below outlives a later re-enable, so reading
      // the mutable `lifecycle.signal` after an await would observe the next activation's signal.
      const signal = lifecycle.signal;
      inFlight = new Set();
      const env = ctx.coreEnv;
      const config = await loadHooksConfig(env, {
        rootPath: env.rootPath,
        ...(await resolveHomedir(env)),
        ...(options.path === undefined ? {} : { extraPath: options.path }),
      });
      // One warning per problem, on purpose: a config that silently drops an entry is the failure
      // mode this whole surface exists to avoid.
      for (const problem of config.problems) ctx.logger.warn(`hooks: ${problem}`);
      // Every point goes through this one wrapper, so `/hooks` sees gates, tool observers and
      // event-backed points without each of them remembering to record. Created BEFORE the
      // empty-config early return so `/hooks` still registers and can show the problems/starter
      // file (returning `inactive` here tore the command down — the one time users need it most).
      const stats = new HookRunStats();
      if (config.hooks.length === 0) {
        registerHooksCommand(ctx, { config, stats });
        return;
      }
      // One line at LOAD, not only on failure: "did my file load at all?" is the first question, and
      // a workspace where the file was silently ignored (wrong directory, project vs ~/.codent) used
      // to be indistinguishable from one with no hooks.
      const perPoint = new Map<string, number>();
      for (const hook of config.hooks) perPoint.set(hook.entry.event, (perPoint.get(hook.entry.event) ?? 0) + 1);
      const breakdown = [...perPoint].map(([event, count]) => `${event} x${count}`).join(", ");
      ctx.logger.info(
        `hooks: ${config.hooks.length} entr${config.hooks.length === 1 ? "y" : "ies"} active` +
          ` (${breakdown})${config.sources.length > 0 ? ` from ${config.sources.join(", ")}` : ""}`
      );

      const path = env.path ?? defaultPath;
      const cwd = await resolveCwd(env);
      const runCommand = options.runCommand ?? ((command, runOptions) => env.runCommand(command, runOptions));

      const runHook = async (hook: ResolvedHook, context: HookEventContext) => {
        // A disabled/destroyed activation must not start new hook commands (they would write
        // payload files into the workspace after teardown).
        if (signal.aborted) return abortedHookResult(hook);
        const run = executeHook({
          hook,
          context,
          env,
          path,
          cwd,
          runCommand,
          signal,
          logger: ctx.logger,
        });
        inFlight.add(run);
        try {
          const result = await run;
          // Do not relabel a completed real result as aborted just because deactivate raced the
          // continuation: executeHook already classified a cancelled command as `aborted`.
          if (!result.aborted) stats.record(hook, result);
          return result;
        } finally {
          inFlight.delete(run);
        }
      };
      // `inject: "context"` is the ONLY channel the non-tool points may write to: a turn-context
      // section is delivered with the next turn and cannot break the wire's tool-call pairing, which
      // a synthesised message (or a rewrite of an existing one) can.
      const context = createContextSink(ctx, config);

      registerGates(ctx, config, { env, path, cwd, runHook, context, logger: ctx.logger, signal });
      registerObservers(ctx, config, { env, path, cwd, runHook, context, logger: ctx.logger, signal });
      registerEventBacked(ctx, config, { env, path, cwd, runHook, context, logger: ctx.logger, signal });
      registerNotes(ctx, config);
      // Diagnostics for the user, not just the log: a config that loads 8 entries where 3 never
      // match (or one that always exits 1) looks identical to a working setup from the outside.
      registerHooksCommand(ctx, { config, stats });
    },
    /**
     * Cancel what this activation started.
     *
     * Abort first, then wait: `CoreEnv.runCommand` resolves on the signal, and the contract already
     * caps a hook at 10 s (gate) / 30 s (observer), so this cannot hang teardown.
     */
    async deactivate() {
      lifecycle.abort();
      await Promise.allSettled([...inFlight]);
    },
  };
}

/**
 * The per-turn edges that are interceptor points (`before_agent_start` / `session:*`).
 *
 * Derived from the closed set minus `prompt:submit`, which has its own gate registration because it
 * reads a verdict. The observer-backed config points (`agent:stop` / `subagent:stop` /
 * `compact:before`) are not interceptors at all — they subscribe to events the run already emits, so
 * no controller calls us.
 */
const EDGE_INTERCEPTOR_POINTS = STATIC_INTERCEPTOR_HOOKS.filter(
  (hook): hook is Exclude<StaticInterceptorHook, "prompt:submit"> => hook !== "prompt:submit"
);

/**
 * `prompt:submit` — the one lifecycle veto a config hook gets.
 *
 * `exit 2` (or `onError: "deny"`) refuses the message; anything else fails OPEN, including a crashed
 * or timed-out command. That asymmetry is deliberate: the message is the user's own text and the
 * transcript has not received it yet, so a false block loses it irrecoverably, while a false admit
 * only lets one message through.
 */
function registerPromptGate(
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
  const hooks = hooksFor(config, "prompt:submit");
  if (hooks.length === 0) return;

  ctx.registerInterceptor("prompt:submit", async (event) => {
    const payload = event as {
      payload: { prompt: string; agentId: string; sessionId?: string };
      skip?: boolean;
      reason?: string;
    };
    for (const hook of hooks) {
      if (deps.signal.aborted) return;
      const result = await deps.runHook(hook, {
        event: "prompt:submit",
        cwd: deps.cwd,
        agentId: payload.payload.agentId ?? ctx.agentId,
        prompt: payload.payload.prompt,
        ...(payload.payload.sessionId ? { sessionId: payload.payload.sessionId } : {}),
      });
      if (result.aborted) return;
      if (deps.signal.aborted) {
        // A real failure that landed in the same tick as deactivation still gets its log row; the
        // gate must not refuse/allow anything once disabled.
        if (result.exitCode !== 2) logFailure(deps.logger, result);
        return;
      }
      if (hookInjection(hook.entry) === "context") {
        const note = formatHookNote([result]);
        if (note !== undefined) deps.context.push(note);
      }
      if (result.exitCode === 2) {
        payload.skip = true;
        payload.reason = gateReason(result);
        return;
      }
      // No `onError` branch on purpose: the schema refuses `onError: "deny"` off `tool:before`, and
      // this point has no fail-closed mode to reach. A crash here always admits the message.
      if (result.exitCode !== 0 || result.timedOut) logFailure(deps.logger, result);
    }
  });
}

/**
 * The directory hook commands run in.
 *
 * `CoreEnv.cwd()` may be async (a remote workspace answers over the wire), so it is resolved once at
 * activation instead of per hook — and it is NOT the workspace root on a host that starts the agent
 * somewhere else.
 */
async function resolveCwd(env: CoreEnv): Promise<string> {
  try {
    return (await env.cwd?.()) ?? env.rootPath;
  } catch {
    return env.rootPath;
  }
}

async function resolveHomedir(env: CoreEnv): Promise<{ homedir?: string }> {
  try {
    return { homedir: await env.homedir() };
  } catch {
    return {};
  }
}

function registerGates(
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
  registerPromptGate(ctx, config, deps);
  const gates = hooksFor(config, "tool:before");
  if (gates.length === 0) return;

  ctx.registerInterceptor("tool:before:*", async (event) => {
    const before = event as {
      payload: { toolName: string; args: unknown; sessionId?: string };
      skip?: boolean;
      reason?: string;
    };
    const { toolName, args } = before.payload;
    const sessionId = before.payload.sessionId ?? ctx.sessionId ?? undefined;
    const matchInput = { toolName, args, rootPath: deps.env.rootPath, path: deps.path };
    // All gates share ONE interceptor, so the bus measures their total against the 60 s chain budget.
    // Stop before that: an exhausted budget becomes this gate's own refusal (naming the budget)
    // instead of a bus timeout that marks `handlerError` and denies a call no hook refused.
    const startedAt = Date.now();
    for (const hook of gates) {
      if (deps.signal.aborted) return;
      if (!hookApplies(hook, matchInput)) continue;
      if (Date.now() - startedAt >= HOOK_GATE_BUDGET_MS) {
        before.skip = true;
        before.reason = `hooks: tool:before budget exhausted after ${Date.now() - startedAt}ms (${gates.length} configured)`;
        return;
      }
      const result = await deps.runHook(hook, {
        event: "tool:before",
        cwd: deps.cwd,
        agentId: ctx.agentId,
        ...(sessionId ? { sessionId } : {}),
        toolName,
        args,
      });
      // Disabling/tearing down the extension aborts the hook command. That is NOT a gate failure:
      // the user turned the hooks off while a tool was running, so the call must not be denied for it.
      if (result.aborted) return;
      if (deps.signal.aborted) {
        if (result.exitCode !== 2) logFailure(deps.logger, result);
        return;
      }
      // `inject: context` is honored on every point; only `tool:after` has a result to annotate.
      if (hookInjection(hook.entry) === "context") {
        const contextNote = formatHookNote([result]);
        if (contextNote !== undefined) deps.context.push(contextNote);
      }
      // exit 2 is the documented veto and is a DECISION, not a failure — `onError` does not reach it.
      if (result.exitCode === 2) {
        before.skip = true;
        before.reason = gateReason(result);
        return;
      }
      if (result.exitCode === 0 && !result.timedOut) continue;
      // Log every failing gate, whatever its onError policy: a broken guard must leave a trace.
      logFailure(ctx.logger, result);
      const policy = hookFailurePolicy(hook.entry);
      if (policy === "allow" || policy === "warn") continue;
      before.skip = true;
      before.reason = gateReason(result);
      return;
    }
  });
}

/** `tool:after` / `tool:error` / the lifecycle points — observe, log, and (for after) annotate. */
function registerObservers(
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
  const after = hooksFor(config, "tool:after");
  if (after.length > 0) {
    ctx.registerInterceptor("tool:after:*", async (event) => {
      const payload = (
        event as { payload: { toolName: string; args: unknown; result: unknown; modifiedResult?: unknown } }
      ).payload;
      const matchInput = {
        toolName: payload.toolName,
        args: payload.args,
        rootPath: deps.env.rootPath,
        path: deps.path,
      };
      const applicable = after.filter((hook) => hookApplies(hook, matchInput));
      if (applicable.length === 0) return;

      const results: HookRunResult[] = [];
      for (const hook of applicable) {
        if (deps.signal.aborted) return;
        const context: HookEventContext = {
          event: "tool:after",
          cwd: deps.cwd,
          agentId: ctx.agentId,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          toolName: payload.toolName,
          args: payload.args,
          result: payload.result,
        };
        if (hook.entry.async === true) {
          // Observation-only points may leave the critical path; a failure there is a log line,
          // because nobody is waiting for a verdict to deliver. An async hook can still inject
          // CONTEXT (the loader refuses `async` + `inject: "result"`), so queue it when it finishes.
          void deps
            .runHook(hook, context)
            .then((result) => {
              if (result.aborted) return;
              logFailure(deps.logger, result);
              if (deps.signal.aborted) return;
              if (hookInjection(hook.entry) !== "context") return;
              const note = formatHookNote([result]);
              if (note !== undefined) deps.context.push(note);
            })
            .catch((error: unknown) => {
              if (deps.signal.aborted) return;
              deps.logger.warn(`hooks: async hook failed (${errorMessage(error)})`);
            });
          continue;
        }
        const result = await deps.runHook(hook, context);
        if (result.aborted) return;
        logFailure(deps.logger, result);
        if (deps.signal.aborted) return;
        results.push(result);
      }

      // Split the results by channel: `result` rides the tool row, `context` waits for the next turn.
      const resultNotes = results.filter((result) => hookInjection(result.hook.entry) === "result");
      for (const result of results) {
        if (hookInjection(result.hook.entry) !== "context") continue;
        const note = formatHookNote([result]);
        if (note !== undefined) deps.context.push(note);
      }
      const note = formatHookNote(resultNotes);
      if (note === undefined) return;
      const annotated = withHookNote(payload.modifiedResult ?? payload.result, note);
      if (annotated === undefined) {
        deps.logger.debug(`hooks: ${payload.toolName} result is not an object, so its hook note was dropped`);
        return;
      }
      (event as { payload: { modifiedResult?: unknown } }).payload.modifiedResult = annotated;
    });
  }

  const errors = hooksFor(config, "tool:error");
  if (errors.length > 0) {
    ctx.registerInterceptor("tool:error:*", async (event) => {
      const payload = (event as { payload: { toolName: string; args: unknown; error: string } }).payload;
      const matchInput = {
        toolName: payload.toolName,
        args: payload.args,
        rootPath: deps.env.rootPath,
        path: deps.path,
      };
      for (const hook of errors) {
        if (deps.signal.aborted) return;
        if (!hookApplies(hook, matchInput)) continue;
        const run = () =>
          deps
            .runHook(hook, {
              event: "tool:error",
              cwd: deps.cwd,
              agentId: ctx.agentId,
              ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
              toolName: payload.toolName,
              args: payload.args,
              error: payload.error,
            })
            .then((result) => {
              if (result.aborted) return;
              logFailure(deps.logger, result);
              if (deps.signal.aborted) return;
              // `inject: context` is honored here too; `result` is rejected for non-tool:after points.
              if (hookInjection(hook.entry) === "context") {
                const note = formatHookNote([result]);
                if (note !== undefined) deps.context.push(note);
              }
            });
        if (hook.entry.async === true) {
          void run().catch((error: unknown) => {
            if (!deps.signal.aborted) deps.logger.warn(`hooks: async hook failed (${errorMessage(error)})`);
          });
          continue;
        }
        await run();
      }
    });
  }

  for (const point of EDGE_INTERCEPTOR_POINTS) {
    const hooks = hooksFor(config, point);
    if (hooks.length === 0) continue;
    ctx.registerInterceptor(point, async (event) => {
      const staticPayload = readStaticPayload((event as { payload?: unknown }).payload);
      for (const hook of hooks) {
        if (deps.signal.aborted) return;
        const context: HookEventContext = {
          event: point,
          cwd: deps.cwd,
          agentId: staticPayload.agentId ?? ctx.agentId,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          ...staticPayload,
        };
        const run = () =>
          deps.runHook(hook, context).then((result) => {
            if (result.aborted) return;
            logFailure(deps.logger, result);
            if (deps.signal.aborted) return;
            if (hookInjection(hook.entry) === "context") {
              const note = formatHookNote([result]);
              if (note !== undefined) deps.context.push(note);
            }
          });
        // `before_agent_start` is observe-only, so it may leave the path. `session:bootstrap` /
        // `session:shutdown` stay awaited (initialization and teardown must complete).
        if (hook.entry.async === true && point === "before_agent_start") {
          void run().catch((error: unknown) => {
            if (!deps.signal.aborted) deps.logger.warn(`hooks: async hook failed (${errorMessage(error)})`);
          });
          continue;
        }
        await run();
      }
    });
  }
}
