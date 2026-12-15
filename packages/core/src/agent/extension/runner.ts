/* eslint-disable max-lines -- lifecycle engine: load/activate/toggle/destroy, instance state and the host notifications that follow from them. The three self-contained surfaces are separate modules now — `context-factory.ts` (the `ctx` an extension registers through, including the registration lease), `registration-stacks.ts` (per-name tool/command ownership) and `turn-context.ts` (per-turn sections, providers and disabled notices) — so what remains here is the state machine that sequences them. */
import { getEnv, hasCoreEnv } from "../../env";
import { mergeAbortSignals } from "../../runtime-types/abort.js";
import { errorMessage, toError } from "../../utils/errors.js";
import { createAgentEventBus, snapshotInterceptorRewrite } from "../agent-event-bus";
import { compareDispatchRank, resolveExtensionOrder } from "../dispatch-order.js";

import { isBuiltinExtension } from "./builtin-origin.js";
import { BusExtensionEventBus } from "./bus-extension-event-bus.js";
import { EXTENSION_CALLBACK_TIMEOUT_MS, withCallbackTimeout } from "./callback-timeout.js";
import { createExtensionContext, type ContextFactoryHost } from "./context-factory.js";
import { isExtensionId } from "./extension-id.js";
import { ExtensionLlmError } from "./extension-llm-error.js";
import { createExtensionUiBridge } from "./extension-ui-bridge.js";
import { INTERCEPTOR_HOOK_HELP, isInterceptorHook } from "./interceptor-hooks.js";
import { MessageTransformerRegistry } from "./message-transformer-registry.js";
import { createObserverSurface } from "./observer-surface.js";
import { scopeExtensionOwnerId } from "./owner-id.js";
import { ExtensionRegistrationStacks } from "./registration-stacks.js";
import { ExtensionTurnContext } from "./turn-context.js";

import type { DispatchRank } from "../dispatch-order.js";
import type { PendingExtensionNotice } from "./default-extension-ui.js";
import type { ExtensionUiBridge } from "./extension-ui-bridge.js";
import type {
  ExtensionInstance,
  ExtensionTeardownHooks,
  ExtensionActivation,
  ExtensionRuntimeAccess,
  ExtensionLlmRequest,
  ExtensionLlmResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionConfig,
  ExtensionToolDefinition,
  ExtensionCommand,
  InterceptableEvent,
  EventInterceptor,
  ExtensionEventBus,
  ExtensionObserverSurface,
  ExtensionUI,
  ExtensionPromptAppends,
  ExtensionRegistrations,
  ExtensionInfo,
  ExtensionRenderPayload,
  ExtensionUiContext,
  MessageTransformContext,
} from "./types.js";
import type { CoreEnv } from "../../env";
import type { AgentEventBus } from "../agent-event-bus";
import type { LogCategory, LogLevel } from "../agent-log/types.js";
import type { ToModelOutputDecorator } from "../tools/runtime/contract.js";
import type { ModelMessage } from "@tanstack/ai";

// ============================================================================
// ExtensionRunner
// ============================================================================

/** Result of one activation transaction — see {@link ExtensionRunner.activateInstance}. */
type ActivationOutcome =
  | { kind: "active" }
  | { kind: "revoked" }
  /** Loaded but produced nothing — see `ExtensionActivation`. */
  | { kind: "inactive"; reason: string }
  | { kind: "failed"; error: Error };

export interface ExtensionRunnerOptions {
  /**
   * Register a tool on the host. `rank` carries the extension's resolved dispatch position so the
   * host's authoritative tool stack can pick the live entry when a name is shadowed.
   */
  onRegisterTool?: (def: ExtensionToolDefinition, ownerId: string, rank: DispatchRank, builtin: boolean) => void;
  /**
   * Drop one extension's registrations for a tool name.
   *
   * Called whether the extension still owns the name or was buried under a newer one: the
   * host removes this owner's entries and re-derives what is live, which is one operation for
   * both cases. The runner does not have to say which situation it is, because it cannot get
   * that distinction wrong if it does not exist.
   */
  onUnregisterTool?: (name: string, ownerId: string) => void;
  /**
   * Observe the command that is now **live** for its name: called on a registration that wins, and
   * again on a survivor when the extension that shadowed it is disabled. Nothing in core needs it
   * (dispatch reads `getCommands()`); it exists for a host that mirrors commands into its own menu.
   */
  onRegisterCommand?: (cmd: ExtensionCommand) => void;
  /** The last live owner of a command name was disabled, so the name is gone. */
  onUnregisterCommand?: (name: string) => void;
  /** Register an agent-scoped model-output decorator. */
  onRegisterToolOutputDecorator?: (
    toolName: string,
    decorator: ToModelOutputDecorator,
    ownerId: string,
    options?: { followIncumbent?: boolean }
  ) => (() => void) | void;
  /** Fallback cleanup for a host whose registration callback returns no disposer. */
  onRemoveToolOutputDecoratorOwner?: (ownerId: string) => void;
  /** Called once after an extension activation finishes registering its tools. */
  onToolRegistrationBatchComplete?: () => void;
  /** Called after a tool registered outside activation (runtime registration). */
  onToolRegistrationComplete?: () => void;
  /**
   * Called after an extension is disabled.
   *
   * Its turn-context sections were collected once for the current user turn and would otherwise
   * keep telling the model about tools that were just unregistered. The host drops that
   * extension's sections from the snapshot (not the whole snapshot: other extensions are live).
   */
  onExtensionDisabled?: (extensionId: string, notice: string) => void;
  /**
   * Called after a runtime enable succeeds.
   *
   * The mirror of {@link onExtensionDisabled}: a mid-turn disable put the disabled notice into the
   * turn's collected snapshot, and re-enabling must take it back out — otherwise the rest of the
   * turn keeps telling the model the extension is gone while its tools are live again. The
   * extension's own section returns on the next prepared turn (it was dropped at disable).
   */
  onExtensionEnabled?: (extensionId: string) => void;
  /**
   * The extension's lifecycle state changed (loaded, activated, disabled, re-enabled, failed).
   *
   * Separate from the two directional callbacks above because it is the general "republish the
   * list" signal: a host that only wired `extension.toggle` published `session:extensions` from the
   * DISPATCH site, so any other caller of `setEnabled` / `loadExtension` changed state silently.
   *
   * `extensionId` is `""` when the whole catalog moved at once (`destroyAll`): the publisher re-reads
   * the (now empty) list, so no single extension is being attributed.
   */
  onExtensionStateChanged?: (extensionId: string) => void;
  cwd?: string;
  agentId?: string;
  /**
   * Resolve the runtime CoreEnv to inject into {@link ExtensionContext.coreEnv}.
   * Defaults to the globally registered CoreEnv (`getEnv()`).
   */
  getCoreEnv?: () => CoreEnv;
  /**
   * Scoped unified event bus backing extension interception and telemetry.
   * Extension lifecycle failures (activate / deactivate) are emitted as
   * `agent:extension-error` on it, surfacing in AgentLog / lifecycle channels
   * via the Event→Log bridge instead of being swallowed. Defaults to a
   * standalone bus for hosts that build an {@link ExtensionRunner} without an agent.
   *
   * `ctx.logger` and turn-context failures are published on it too (`extension:log`); a runner built
   * without a bus has no consumer for that event and keeps printing to console. There is deliberately
   * no `AgentLog` handle here — a second write path is what the log convergence removed.
   */
  eventBus?: AgentEventBus;
  /**
   * Telemetry funnel for this runner's own facts (`agent:extension-error`, `extension:log`).
   *
   * Production passes the owning agent's `emitEvent`, so extension failures and logger output ride
   * the same envelope path as every other domain event. The bus remains the floor because a runner
   * can be constructed without a manager (tests, a standalone host), and dropping the diagnostics
   * there would be worse than emitting them directly.
   */
  emitEvent?: (type: "agent:extension-error" | "extension:log", payload: Record<string, unknown>) => void;
  /**
   * Host-supplied overrides for the extension UI context snapshot (model /
   * status / usage / workspace / session name / mode). Omitted fields fall back
   * to retained bus state and the runner's own `cwd`.
   */
  getUiContext?: () => Partial<ExtensionUiContext>;
  /**
   * Live access to the agent runtime backing this runner: session id, run signal, messages, context
   * fill, system prompt and one-shot model completions.
   *
   * A function (not a value) because the facts are per run and per session. Omitted by standalone
   * runners (validation scripts, hosts building a runner without an agent): the context then reports
   * idle/empty facts and `ctx.llm` rejects with a typed error.
   */
  getRuntime?: () => ExtensionRuntimeAccess | undefined;
  /**
   * Override the lifecycle-callback watchdog (see `EXTENSION_CALLBACK_TIMEOUT_MS`).
   *
   * Exists so a validation script can assert the timeout without waiting a minute; production
   * never sets it.
   */
  callbackTimeoutMs?: number;
}

export class ExtensionRunner {
  /** Per-callback bound; a validation script may lower it (production keeps the default). */
  private readonly callbackTimeoutMs: number;
  /** Final teardown: no load/toggle may revive the registry afterwards. */
  private destroyed = false;

  private extensions: ExtensionInstance[] = [];
  /**
   * Monotonic load sequence, assigned at `loadExtension`. The tie-break within an equal
   * declared `order`, and the reason an undeclared extension keeps the exact sequence it had
   * before `order` existed. Assigned once per extension and restored on re-enable, never
   * re-derived from the loader's discovery order.
   */
  private loadSequence = 0;
  /** Resolved dispatch position per extension id (declared `order` + the load sequence). */
  private readonly ranks = new Map<string, DispatchRank>();
  /**
   * Extension ids with an in-flight `setEnabled` call (a toggle is not re-entrant), keyed to the
   * CALL rather than just the id.
   *
   * The token matters for the revoke path: a hung runtime enable holds this guard, and revoking it
   * must let a re-enable proceed immediately. With a plain Set the old call's `finally` would delete
   * whatever entry was there — including a newer call's — so the token keeps the release
   * identity-checked (`get(id) === token`).
   */
  private readonly pendingToggles = new Map<string, symbol>();
  /**
   * Extension ids whose in-flight activation is being revoked.
   *
   * A revoke deliberately overrides the pending-toggle guard of the enable it is cancelling, so it
   * needs its own non-reentrancy marker: without it a second disable arriving mid-teardown would
   * flush/deactivate/unregister the same incarnation twice.
   */
  private readonly revoking = new Set<string>();
  /**
   * The completion of an in-flight revoke, keyed by id.
   *
   * The activation it fences may resolve AFTER the revoke has already run `deactivate()` (the
   * tail can acquire an LSP/MCP manager after that point). Settling that activation used to skip
   * its own teardown because `revoking` was still set, so whatever the tail acquired had no owner.
   * Waiting for this promise lets the late activation run one more (idempotent) teardown once the
   * revoke's own teardown is complete — never beside its flush.
   */
  private readonly revokeInFlight = new Map<string, Promise<void>>();
  /**
   * Per-name tool/command registrations, with owner and rank.
   *
   * Resolution is one rule: the highest dispatch rank owns the name, so disabling an owner restores
   * whatever the name meant before it (an earlier extension's entry) instead of deleting it. The
   * stacks are pure bookkeeping — this runner owns the host notifications; see
   * {@link ExtensionRegistrationStacks}.
   */
  private readonly stacks = new ExtensionRegistrationStacks();
  /** Extension ids currently inside activate(), mapped to the incarnation's context. */
  private readonly activating = new Map<string, ExtensionContext>();
  /**
   * Extensions already warned about a registration attempted after being disabled.
   *
   * One row per revoke: a leaked timer that registers on every tick would otherwise fill the log
   * with the same sentence. Cleared when the extension is activated again.
   */
  private readonly refusedRegistrations = new Set<string>();
  /**
   * Incarnations revoked by an EXTERNAL teardown (disable / destroyAll / duplicate-id replacement).
   *
   * The activation-failure catch needs this after its own teardown has run: `isContextLive` is
   * false either way (our teardown deletes the lease too), so it cannot distinguish "we cleaned up
   * a failed activation" from "the user disabled it while we were cleaning up". This marker is the
   * difference — an externally revoked incarnation must keep the disable's verdict (`inactive` +
   * the disabled notice), never be rewritten to `error`.
   */
  private readonly revokedIncarnations = new WeakSet<object>();
  /** One warning per (extension, event) for a subscription outside the observable set. */
  private readonly warnedInvalidObservable = new Set<string>();
  /** Guards `writeExtensionLog` against a log consumer that itself logs. */
  private emittingExtensionLog = false;
  /** Live context per active extension — the object handed to every handler of that extension. */
  private contexts = new Map<string, ExtensionContext>();
  /**
   * One abort source per INCARNATION, keyed by its context.
   *
   * `ctx.llm.complete` is the one registration-surface escape the lease cannot revoke: it is an
   * in-flight request, not a callback. A disable/destroy therefore aborts this controller, which
   * `completeViaRuntime` merges with the run's signal — otherwise the call kept billing and its
   * result resolved into code the panel already reported as disabled. Keyed by context, not id: a
   * replacement incarnation owns a different context and must not be cancelled by the old teardown.
   */
  private readonly incarnationAborts = new WeakMap<ExtensionContext, AbortController>();
  /**
   * Wrapped interceptor per (handler, extension). `ctx.events.off(handler)` must unregister the
   * wrapper that was actually registered, not the caller's original function.
   */
  private interceptorWrappers = new WeakMap<object, Map<string, EventInterceptor<InterceptableEvent>>>();
  /**
   * Per-extension model-message transform. The registry owns the map, the chaining order
   * and the ownership copy; the runner only wires lifecycle into it.
   */
  private readonly messageTransformers = new MessageTransformerRegistry({
    reportTransformerFailure: (extensionId, err) => this.reportTransformerFailure(extensionId, err),
    getContext: (extensionId) => this.contexts.get(extensionId),
    // Lazy: this initializer runs before the constructor body assigns `callbackTimeoutMs`.
    timeoutMs: () => this.callbackTimeoutMs,
  });
  private eventBus: BusExtensionEventBus;
  /** Raw scoped bus (interception + telemetry) behind the extension-facing facade. */
  private readonly rawBus: AgentEventBus;
  /** Per-extension view of the shared UI plus the context snapshot (see `extension-ui-bridge.ts`). */
  private readonly uiBridge: ExtensionUiBridge;
  private options: ExtensionRunnerOptions;
  /**
   * Operations the context factory builds an extension's `ctx` from.
   *
   * A narrow interface instead of passing `this`: the factory (a separate module) can then be read
   * as "the surface an extension author sees", and the runner stays the lifecycle engine. Built once
   * — every member reads live state (`rankOf`, `isLive`, the stacks), so activation-time capture
   * would be wrong.
   */
  private readonly contextHost: ContextFactoryHost;
  /** Per-turn extension context sections, their providers and the disabled notices. */
  private readonly turnContextSections: ExtensionTurnContext;

  constructor(options: ExtensionRunnerOptions) {
    this.options = options;
    this.callbackTimeoutMs = options.callbackTimeoutMs ?? EXTENSION_CALLBACK_TIMEOUT_MS;
    const bus = options.eventBus ?? createAgentEventBus();
    this.rawBus = bus;
    this.eventBus = new BusExtensionEventBus(bus);
    this.uiBridge = createExtensionUiBridge({
      bus,
      ...(options.getUiContext ? { getUiContext: options.getUiContext } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      getSessionName: () => options.getRuntime?.()?.sessionName() ?? null,
      // UI render/subscribe failures are NOT event-observer failures: a dedicated reporter keeps
      // the phase honest and carries the source (surface/key) into the row.
      reportFailure: (extensionId, err, source) => this.reportUiFailure(extensionId, err, source),
    });

    this.turnContextSections = new ExtensionTurnContext({
      getSessionId: () => this.options.getRuntime?.()?.sessionId() ?? null,
      getContext: (extensionId) => this.contexts.get(extensionId),
      emitBeforeAgentStart: async (event) => {
        // Awaited, not fired-and-forgotten: a handler that warms an index or reads the transcript
        // must finish before the first model call. Rejections are contained by the bus.
        await this.eventBus.intercept(event);
      },
      reportFailure: (extensionId, phase, error) =>
        this.emitExtensionEvent("agent:extension-error", { extensionId, phase, error }),
      log: (level, extensionId, message) => this.writeExtensionLog(level, extensionId, message),
      logLifecycle: (level, hook, message) => this.writeLifecycleLog(level, hook, message),
      callbackTimeoutMs: this.callbackTimeoutMs,
    });

    this.contextHost = {
      agentId: options.agentId ?? "standalone",
      cwd: options.cwd ?? "",
      getRuntime: () => this.options.getRuntime?.(),
      getCoreEnv: () => this.resolveCoreEnv(),
      extensionEnv: (config) => this.extensionEnv(config),
      completeLlm: (extensionId, request) => this.completeViaRuntime(extensionId, request),
      log: (level, extensionId, message, category) => this.writeExtensionLog(level, extensionId, message, category),

      isLive: (context) => this.isContextLive(context),
      refuse: (extensionId, operation) => this.refuseRegistration(extensionId, operation),

      rankOf: (extensionId) => this.rankOf(extensionId),
      registerTool: (extensionId, def, rank) => {
        // Captured before the replace-by-owner registration so a host refusal can restore it.
        const previous = this.stacks.ownedTool(extensionId, def.name);
        this.stacks.registerTool(extensionId, def, rank);
        // The rank travels with the registration: the authoritative tool stack (which entry is
        // live) lives in the host's registry, which cannot see the extension's own order.
        try {
          this.options.onRegisterTool?.(def, extensionId, rank, this.isBuiltinExtensionId(extensionId));
        } catch (error) {
          // The host refused the registration (schema validation, catalog serialization, a
          // conflicting tool record). The stack claim was taken FIRST so the failure is visible with
          // its name, but leaving it behind makes this mirror advertise a tool the agent cannot
          // execute. Put the previous entry back (a re-registration that failed must not also drop
          // the definition that WAS live) and let the failure surface. The per-instance ledger still
          // names the tool: teardown removes by name, which is idempotent for a host that never took
          // it.
          // The RANK is the CURRENT attempt's: a duplicate-id replacement may already have updated
          // `this.ranks` (the new module's order/origin), and restoring the previous rank would leave
          // the mirror ordering by a value dispatch no longer uses. The DEF is the last one the host
          // actually accepted.
          if (previous) this.stacks.registerTool(extensionId, previous.def, rank);
          else this.stacks.removeTool(def.name, extensionId);
          // MIRROR-ONLY rollback: the host's record is untouched (its throw happens before
          // `registry.register`), so the two agree today. A host that started throwing *after* its own
          // registration would diverge from this runner's mirror until the next unregister — and this
          // mirror has no production reader, only the validators, so that divergence would be
          // invisible in a session.
          throw error;
        }
        // Activation publishes one catalog after ALL tools are in. A runtime registration has no
        // such batch boundary, so publish immediately after it lands.
        if (!this.activating.has(extensionId)) {
          this.runHostCallback(
            "onToolRegistrationComplete",
            () => this.options.onToolRegistrationComplete?.(),
            extensionId
          );
        }
      },
      registerToolOutputDecorator: (extensionId, toolName, decorator, options) => {
        const ownerId = scopeExtensionOwnerId(this.options.agentId ?? "standalone", extensionId);
        return (
          this.options.onRegisterToolOutputDecorator?.(toolName, decorator, ownerId, options) ??
          (() => this.options.onRemoveToolOutputDecoratorOwner?.(ownerId))
        );
      },
      registerCommand: (extensionId, cmd, rank) => {
        const displaced = this.stacks.registerCommand(extensionId, cmd, rank);
        if (displaced) {
          this.writeExtensionLog(
            "warn",
            extensionId,
            `Command "/${cmd.name}" is already registered by "${displaced}" — dispatch order decides which runs`
          );
        }
        // Notified only when this registration is the live one: a host observer maintaining a map
        // of commands must end up with what dispatch would run, not with every claim ever made.
        if (this.stacks.commandOwner(cmd.name) === extensionId) this.options.onRegisterCommand?.(cmd);
      },
      registerInterceptor: (extensionId, eventType, handler, rank) => {
        // The observer side is exhaustive at compile time; this side is not (the hook is built from
        // a tool name at runtime). Refuse an unknown hook instead of registering a handler that can
        // never fire: for a `tool:before:*` guard that failure mode is a silent FAIL-OPEN, and a
        // JavaScript extension gets no type check at all.
        if (!isInterceptorHook(eventType)) {
          this.writeExtensionLog(
            "warn",
            extensionId,
            `Ignored an interceptor for unknown hook "${eventType}". Known hooks: ${INTERCEPTOR_HOOK_HELP}. ` +
              `A typo here would register a handler that never runs.`
          );
          return () => undefined;
        }
        return this.eventBus.on(
          eventType,
          this.wrapInterceptor(extensionId, eventType, handler as EventInterceptor<InterceptableEvent>),
          rank
        );
      },
      offInterceptor: (extensionId, eventType, handler) => {
        this.eventBus.off(
          eventType,
          this.wrapInterceptor(extensionId, eventType, handler as EventInterceptor<InterceptableEvent>)
        );
      },
      registerContextProvider: (extensionId, provider, rank) =>
        this.turnContextSections.register(extensionId, provider, rank),
      registerMessageTransformer: (extensionId, transformer, rank) => {
        this.messageTransformers.register(extensionId, transformer, rank);
      },
      disposeMessageTransformer: (extensionId, transformer) =>
        this.messageTransformers.dispose(extensionId, transformer),
      eventBus: {
        intercept: (event) => this.eventBus.intercept(event),
        hasInterceptors: (type) => this.eventBus.hasInterceptors(type),
      },
      observerSurface: (extensionId, registrations, getContext) =>
        this.createObserverSurface(extensionId, registrations, getContext),
      ui: (extensionId, registrations, getContext) => this.wrapUi(extensionId, registrations, getContext),
    };
  }

  /**
   * Emit one of this runner's own facts through the funnel when the host supplied one.
   *
   * The fallback is the only direct emit the guard allows outside a projection (see
   * `validate-event-emit-paths`): a runner built without a manager still has an agent-scoped bus,
   * and `buildEventAt` stamps the same envelope fields either way.
   */
  private emitExtensionEvent(type: "agent:extension-error" | "extension:log", payload: Record<string, unknown>): void {
    if (this.options.emitEvent) {
      this.options.emitEvent(type, payload);
      return;
    }
    this.rawBus.emit(type as never, payload as never);
  }

  getEventBus(): ExtensionEventBus {
    return this.eventBus;
  }

  /**
   * Run a HOST reporting callback without letting a host defect change extension state.
   *
   * These callbacks (`onToolRegistrationComplete`, `onExtensionEnabled`, …) publish what the
   * runner already decided. A throw from one is a host wiring bug, not an extension failure, and
   * it must not be allowed to (a) fail an activation that succeeded (the activation `try` used to
   * catch it and roll a healthy extension back to `error`), or (b) abort `setEnabled` before the
   * host publishes the new state, which left the management panel showing the old one.
   */
  private runHostCallback(label: string, run: () => void, extensionId?: string): void {
    try {
      run();
    } catch (error) {
      this.emitExtensionEvent("agent:extension-error", {
        ...(extensionId ? { extensionId } : {}),
        phase: "host-callback",
        error: `${label}: ${errorMessage(error)}`,
      });
    }
  }

  /** Tell the host this extension's state moved (the mechanisms, not the call sites, decide). */
  private notifyStateChanged(extensionId: string): void {
    this.runHostCallback(
      "onExtensionStateChanged",
      () => this.options.onExtensionStateChanged?.(extensionId),
      extensionId
    );
  }

  /**
   * Whether any extension currently holds a message transformer.
   *
   * Fast-path guard for the wire seam: when this is false the caller must take the
   * unchanged (cached) path so an extension-free workspace pays nothing.
   */
  hasMessageTransformers(): boolean {
    return this.messageTransformers.has();
  }

  /**
   * Apply every registered message transformer in extension load order, chaining each
   * result into the next. Returns the messages to send for this call.
   *
   * Failure isolation: a transformer that throws, or returns something that is not a
   * message array, only costs its own contribution — the last valid message set is
   * kept and the remaining transformers still run. A broken extension must never abort
   * a run, so this method does not throw.
   */
  async applyMessageTransformers(ctx: MessageTransformContext): Promise<ModelMessage[]> {
    return this.messageTransformers.apply(ctx);
  }

  private reportTransformerFailure(extensionId: string, err: unknown): void {
    const message = errorMessage(err);
    // The event's log rule writes the row; a direct `writeExtensionLog` here made every failure two
    // rows with the same text.
    this.emitExtensionEvent("agent:extension-error", {
      extensionId,
      phase: "message-transform",
      error: message,
    });
  }

  getUI(): ExtensionUI {
    return this.uiBridge.ui;
  }

  /**
   * Retained extension render slots (surface → key → payload). Lets a session
   * replay slots that were rendered before a host subscribed.
   */
  getUISlots(): Readonly<Record<string, Record<string, ExtensionRenderPayload>>> {
    return this.uiBridge.getSlots();
  }

  /**
   * Notices published before a host subscribed, handed to the first subscriber that attaches.
   *
   * `notify` retains nothing, so without this a server that reports while the session is still being
   * created (extension activation runs inside `createSession`) is invisible forever. Consumed once —
   * see {@link PendingExtensionNotice}.
   */
  drainUINotices(): PendingExtensionNotice[] {
    return this.uiBridge.drainNotices();
  }

  /**
   * Drop every retained render slot.
   *
   * Slots are conversation-scoped content (a plan board, a file tree, a task list) that extensions
   * publish for the CURRENT transcript. A session switch replaces that transcript, so keeping the
   * slots alive showed the previous conversation's panel in the new one and replayed it to every
   * host that subscribed afterwards. Called by the session lifecycle on `/new` and `/resume`;
   * extension disable/destroy still clears its own owner's slots.
   */
  clearUISlots(): void {
    this.uiBridge.clearAll();
  }

  /**
   * Drop per-extension lifecycle notices (disabled / enabled-again).
   *
   * Render slots describe the CURRENT transcript; notices describe a transition that happened in
   * the conversation being left. After a switch, injecting "Extension X is disabled" into a
   * transcript that never had its tools is pure per-turn prompt cost. Providers are NOT cleared:
   * they are registered only at activation, so dropping them here silenced the skills index, memory
   * and MCP sections for the rest of the process.
   *
   * `disabledSections` is deliberately kept: a resumed session's stored wire can still contain that
   * extension's per-section "disabled" blocks, and the list is what the next enable retracts.
   */
  clearSessionNotices(): void {
    this.turnContextSections.clearAllNotices();
  }

  /**
   * Wrap the shared UI for a single extension so render slots are attributed to
   * that extension (used to clear its slots when it is disabled). Every other
   * member (notify / subscribe / getContext) is shared.
   */
  private wrapUi(
    ownerId: string,
    registrations?: ExtensionRegistrations,
    getContext?: () => ExtensionContext
  ): ExtensionUI {
    return this.uiBridge.wrap(
      ownerId,
      registrations,
      getContext ? () => this.isContextLive(getContext()) : undefined,
      (operation) => this.refuseRegistration(ownerId, operation)
    );
  }

  /**
   * Build the observer half of one extension's event surface (`observe` /
   * `observeAny` / `retained`). See {@link createObserverSurface} for what it adds on top of
   * the bus's observer dispatch mode.
   *
   * `getContext` is a thunk because the context object is still being constructed when this is
   * called (the surface is a field of that same literal).
   */
  private createObserverSurface(
    ownerId: string,
    registrations?: ExtensionRegistrations,
    getContext?: () => ExtensionContext
  ): ExtensionObserverSurface {
    return createObserverSurface(
      {
        bus: this.rawBus,
        reportFailure: (err, eventType) => this.reportObserverFailure(ownerId, err, eventType),
        onInvalidType: (type) => this.refuseObservableType(ownerId, type),
        // Looked up per dispatch: the context is registered right after construction and reads live.
        getContext: () => this.contexts.get(ownerId),
        // Same lease as every other registration: a disabled extension's observer must not keep
        // receiving events for the rest of the session.
        ...(getContext
          ? {
              isLive: () => this.isContextLive(getContext()),
              onRefused: () => this.refuseRegistration(ownerId, "events.observe"),
            }
          : {}),
      },
      registrations
    );
  }

  /** Warn once per (extension, event) when `observe` names something outside the observable set. */
  private refuseObservableType(ownerId: string, type: string): void {
    const key = `${ownerId}\0${type}`;
    if (this.warnedInvalidObservable.has(key)) return;
    this.warnedInvalidObservable.add(key);
    this.writeExtensionLog(
      "warn",
      ownerId,
      `events.observe("${type}") is not an observable extension event; the subscription was ignored.`
    );
  }

  private reportingObserverFailure = false;

  /**
   * Report a UI render/subscription failure against the extension that produced it.
   *
   * Contained: `render` catches the normalization error and calls this from inside its own catch, so
   * a reporter defect must not escape either.
   */
  private reportUiFailure(extensionId: string, err: unknown, source: string): void {
    try {
      this.emitExtensionEvent("agent:extension-error", {
        extensionId,
        phase: "extension-ui",
        error: `${source}: ${errorMessage(err)}`,
      });
    } catch {
      // A broken reporter must not break the render path.
    }
  }

  private reportObserverFailure(extensionId: string, err: unknown, eventType?: string): void {
    const message = errorMessage(err);
    // Reporting by emitting the event the failing handler observes is a recursion: an `observeAny`
    // handler that always throws turned one failure into ~1.2k `agent:extension-error` emissions
    // (verified), evicting every other buffered log entry and replacing the real error with a
    // swallowed stack overflow. In that case the direct row is the only record.
    if (eventType === "agent:extension-error" || this.reportingObserverFailure) {
      this.writeExtensionLog("warn", extensionId, `event observer failed: ${message}`);
      return;
    }
    this.reportingObserverFailure = true;
    try {
      this.emitExtensionEvent("agent:extension-error", {
        extensionId,
        phase: "event-observer",
        error: message,
      });
    } finally {
      this.reportingObserverFailure = false;
    }
  }

  /**
   * Emit `session:bootstrap` to registered interceptors (per-agent ExtensionEventBus).
   * Distinct from the telemetry `session:start` emitted via the unified bus —
   * this one is interceptable by extensions.
   */
  async emitSessionBootstrap(cwd: string, agentId: string): Promise<void> {
    // Awaited, like `session:shutdown`: an async handler that warms an index or reads the transcript
    // was still in flight when the first model call started. Errors stay contained (bootstrap must
    // not fail because a hook threw) but the handler itself is awaited — bounded, so a handler that
    // never settles cannot hang agent creation.
    const sessionId = this.options.getRuntime?.()?.sessionId() ?? null;
    // Named `session:bootstrap`, not `session:start`: the observable telemetry event of that name
    // is a different fact (fire-and-forget, `{ cwd }`), and one name cannot be two events with two
    // dispatch modes. This is the awaited, interceptable initialization hook.
    await withCallbackTimeout(
      this.eventBus
        .intercept({
          type: "session:bootstrap",
          payload: { cwd, agentId, ...(sessionId ? { sessionId } : {}) },
          defaultReturn: undefined,
        })
        .catch(() => {}),
      "session:bootstrap",
      this.callbackTimeoutMs
    ).catch((error) => {
      // A handler that throws is reported by the bus; one that never settles only produces this
      // timeout rejection. Swallowing it made a hung initialization hook look like "startup was
      // slow" with nothing in the timeline.
      this.writeLifecycleLog("warn", "session:bootstrap", errorMessage(error));
    });
  }

  /**
   * Emit `session:shutdown` to registered interceptors before teardown.
   *
   * Awaited by the caller (the teardown sequence) because the hook exists so an extension
   * can release resources — kill an LSP daemon, disconnect a client, land buffered writes.
   * Dropping the promise meant `destroyAll()` could unregister the interceptor while its
   * async handler was still running. Rejections are swallowed here: a failing interceptor
   * must not break teardown.
   */
  async emitSessionShutdown(agentId: string): Promise<void> {
    const sessionId = this.options.getRuntime?.()?.sessionId() ?? null;
    // Bounded like every other extension callback. A shutdown handler that never settles used to
    // hold the whole teardown (`LifecycleCoordinator` awaits this, and `AgentManager.dispose()`
    // awaits that), turning "quit the app" into a hang with no timeout anywhere in the chain.
    await withCallbackTimeout(
      this.eventBus
        .intercept({
          type: "session:shutdown",
          payload: { agentId, ...(sessionId ? { sessionId } : {}) },
          defaultReturn: undefined,
        })
        .catch(() => {}),
      "session:shutdown",
      this.callbackTimeoutMs
    ).catch((error) => {
      this.writeLifecycleLog("warn", "session:shutdown", errorMessage(error));
    });
  }

  /** The extension tools this runner still holds, one per name — a mirror of what the host holds,
   * re-derived from each stack's highest rank (the resolution reading of dispatch order). */
  getTools(): ExtensionToolDefinition[] {
    return this.stacks.allTools();
  }

  getCommands(): ExtensionCommand[] {
    return this.stacks.allCommands();
  }

  getTool(name: string): ExtensionToolDefinition | undefined {
    return this.stacks.tool(name);
  }

  /** Collect this turn's extension sections — see {@link ExtensionTurnContext.collect}. */
  async collectBeforeAgentStart(prompt: string, agentId: string): Promise<ExtensionPromptAppends> {
    return this.turnContextSections.collect(prompt, agentId);
  }

  async loadExtension(api: ExtensionAPI, config?: ExtensionConfig): Promise<ExtensionInstance> {
    if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
    // The loader dedupes discovered FILES by basename, but a module declares the id. Two files
    // can therefore yield the same id; without this replacement the second instance is active but
    // `setEnabled(id, false)` always targets the first one, leaving a permanently "on" copy.
    const duplicate = this.extensions.find((entry) => entry.api.id === api.id);
    if (duplicate) {
      // Two files can declare the same id (the loader dedupes by basename, the module owns the
      // id). Replacing is the defined behaviour, but it must not be silent: the earlier instance
      // is torn down, and anyone looking at the panel otherwise sees one extension where two
      // files were loaded.
      this.writeExtensionLog(
        "warn",
        api.id,
        `duplicate extension id — replacing the earlier instance (${duplicate.api.name ?? "unnamed"})`
      );
      // Teardown reaches host callbacks and the extension's own `deactivate()`. A throw there is
      // reported, NOT propagated: letting it escape aborted this whole load before the
      // filter/rank/notice cleanup below, leaving the old instance in the list AND no new one —
      // exactly the two-instances-one-id state this block exists to prevent.
      try {
        await this.destroyExtension(duplicate);
      } catch (error) {
        this.emitExtensionEvent("agent:extension-error", {
          extensionId: api.id,
          phase: "teardown",
          error: `replacing duplicate instance: ${errorMessage(error)}`,
        });
      }
      // A concurrent `setEnabled(id, true)` can land in the teardown window above: it re-activates
      // the instance we are about to drop, so its new incarnation owns a live lease and fresh
      // registrations that nothing would ever release (the instance leaves `extensions` just below,
      // and only `destroyAll` iterates that list). Tear the current incarnation down again — the
      // second call resolves `instance.context` at call time, so it targets whatever is live now.
      if (this.contexts.has(api.id)) {
        try {
          await this.destroyExtension(duplicate);
        } catch (error) {
          this.emitExtensionEvent("agent:extension-error", {
            extensionId: api.id,
            phase: "teardown",
            error: `replacing duplicate instance: ${errorMessage(error)}`,
          });
        }
      }
      this.extensions = this.extensions.filter((entry) => entry !== duplicate);
      // Replace IN PLACE. `seq` is the stable tie-break WITHIN one `order` value, and deleting the
      // rank made the replacement take a fresh (larger) `seq` — it moved behind every same-order
      // sibling, silently changing interceptor chains, transformer order and same-name tool
      // precedence. `order` AND `builtin` are re-derived, because both come from the NEW module (its
      // declaration and its marker): keeping a stale `builtin` left the replacement ranked as a USER
      // extension, so its later `seq` made it WIN the equal-order tie-break it must lose. Spread first
      // so a future optional `DispatchRank` field is not silently dropped by the rebuild.
      const previousRank = this.ranks.get(api.id);
      if (previousRank) {
        const nextRank: DispatchRank = { ...previousRank, order: resolveExtensionOrder(api.order) };
        if (isBuiltinExtension(api)) nextRank.builtin = true;
        else delete nextRank.builtin;
        this.ranks.set(api.id, nextRank);
      }
      this.turnContextSections.clearNotices(api.id);
      // The old instance's `<ctx kind="ext:ID">` section may already be in THIS turn's collected
      // snapshot; `clearNotices` only affects future collections. Retract the section the same way
      // a disable does, but with no notice: the replacement is about to activate and must not be
      // described to the model as gone.
      this.runHostCallback("onExtensionDisabled", () => this.options.onExtensionDisabled?.(api.id, ""), api.id);
    }

    // `destroyExtension` is the one suspension point in this method; a `destroyAll()` that ran
    // while we awaited it must not be followed by pushing a fresh instance into a dead runner
    // (nothing would ever tear it down again).
    if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");

    const registrations: ExtensionRegistrations = {
      tools: [],
      commands: [],
      unsubInterceptors: [],
      unsubObservers: [],
      unsubTurnContext: [],
      toolOutputDecoratorDisposers: [],
      messageTransformers: [],
      flush: null,
      exitFlush: null,
      exitFlushRef: null,
    };
    // Assign the load sequence once, at load; re-enable reuses the stored rank so an extension
    // returns to its position instead of moving to the end (see `ranks`).
    if (!this.ranks.has(api.id)) {
      this.ranks.set(api.id, {
        order: resolveExtensionOrder(api.order),
        seq: this.loadSequence++,
        // Origin travels with the rank so an equal `order` cannot let a built-in outrank the user
        // extension that declared the same value (see `compareDispatchRank`).
        ...(isBuiltinExtension(api) ? { builtin: true } : {}),
      });
    }
    const ctx = this.createContext(api, config, registrations);

    // The id is the extension's identity everywhere: the `<ctx kind="ext:<id>">` tag, the owner id
    // used for tool/presentation scoping, and the disable/enable key. A non-slug id would corrupt
    // the turn-context envelope, so it is refused — registered as an errored instance (so the
    // catalog and the bootstrap report say why) but never activated and never given a context.
    if (!isExtensionId(api.id)) {
      const error = new Error(
        `Invalid extension id "${api.id}": ids must match [A-Za-z][A-Za-z0-9._/-]* (it becomes a <ctx kind> tag).`
      );
      this.writeExtensionLog("error", api.id || "unknown", error.message);
      // Also on the lifecycle channel: this is one of the most common configuration mistakes, and
      // `extension:log` alone left it out of the error timeline the panel/report read.
      this.emitExtensionEvent("agent:extension-error", {
        extensionId: api.id || "unknown",
        phase: "config",
        error: error.message,
      });
      const invalid: ExtensionInstance = { api, context: ctx, state: "error", error, registrations };
      this.extensions.push(invalid);
      this.notifyStateChanged(api.id);
      return invalid;
    }

    // The lease is published by `activateInstance`, together with `activating` — a context that is
    // registered while the instance is not yet marked activating (or the reverse) is the window a
    // concurrent toggle could see.
    const instance: ExtensionInstance = {
      api,
      context: ctx,
      state: "inactive",
      registrations,
      ...(config ? { config } : {}),
    };

    this.extensions.push(instance);

    // A load can declare the extension disabled. The instance still exists — the management panel
    // and `setEnabled(id, true)` must see it — but nothing is activated, so it registers no tool,
    // command, interceptor or section. This used to be ignored entirely (`enabled` was part of the
    // public config type and read nowhere), so `{ id, enabled: false }` activated the extension
    // anyway. No live context either: the lease is what every registration is gated on, and a
    // disabled instance owns none until `applyEnabled` builds a fresh one.
    if (config?.enabled === false) {
      // No disabled notice: the notice exists so the model learns its tools VANISHED mid-session
      // (a runtime disable), and one injected at load time describes an extension this session
      // never had — it is pure per-turn prompt cost. A later enable writes the section normally.
      this.notifyStateChanged(api.id);
      return instance;
    }
    const outcome = await this.activateInstance(instance, ctx);
    // A revoke ALREADY announced its transition (the disable path owns it). Announcing again here
    // emitted two `session:extensions` frames for one state change.
    if (outcome.kind !== "revoked") this.notifyStateChanged(api.id);
    return instance;
  }

  /**
   * One activation transaction: publish this incarnation's lease, run `activate`, and settle the
   * instance to `active`, `inactive` (revoked mid-flight) or `error`.
   *
   * `loadExtension` and a runtime enable differ in what they do BEFORE (rank assignment, duplicate
   * replacement) and AFTER (return shape), not in this part. The two copies had already drifted:
   * a failed RE-enable emitted no `agent:extension-error` and a failed INITIAL load wrote no
   * disabled notice, so the same activation failure looked different depending on which door it
   * came through.
   */
  private async activateInstance(
    instance: ExtensionInstance,
    context: ExtensionContext,
    options: {
      /**
       * Whether a failure may write a model-facing "disabled" notice.
       *
       * Only a RUNTIME enable does: the extension was live in THIS session, so the model has to
       * learn its tools vanished. A load that fails describes an extension this session never had,
       * and the notice is then pure per-turn prompt cost — the same rule `enabled: false` at load
       * already follows (see `loadExtension`).
       */
      announceDisabled?: boolean;
    } = {}
  ): Promise<ActivationOutcome> {
    const announceOnFailure = options.announceDisabled === true;
    // All synchronous up to the first await: publish the context and mark the activation together,
    // so a toggle cannot observe "context exists, activating false" (or the reverse).
    instance.context = context;
    this.contexts.set(instance.api.id, context);
    this.incarnationAborts.set(context, new AbortController());
    this.activating.set(instance.api.id, context);
    this.refusedRegistrations.delete(instance.api.id);
    // A notice describes the PREVIOUS incarnation. Clear it when activation STARTS: a turn
    // collected while `activate` is still awaiting would otherwise carry the provider's section
    // and the stale "disabled" notice under the same `<ctx kind="ext:<id>">`.
    this.turnContextSections.clearNotices(instance.api.id);

    try {
      instance.everActivated = true;
      const activation = await withCallbackTimeout(
        Promise.resolve(instance.api.activate(context)),
        `extension "${instance.api.id}" activate`,
        this.callbackTimeoutMs
      );
      // A teardown during activation (disable / destroyAll) revokes the lease; the activation must
      // not resurrect the instance afterwards.
      //
      // `isContextLive` alone is NOT enough: the disable path flushes BEFORE it revokes the lease
      // (flush is documented to receive a usable context) and records the revoke markers before that
      // await. An activation resolving inside that window would otherwise mark the instance active
      // and publish "enabled again" for a disable already in progress.
      const revokedElsewhere = this.revokedIncarnations.has(context);
      if (!this.isContextLive(context) || revokedElsewhere) {
        // Only while this context still owns the instance: a newer incarnation may already own it,
        // and rolling that one back would leave an instance that reports `active` with no tools.
        // `destroyExtension` / the revoke branch ran `deactivate` BEFORE this promise resolved, so
        // anything the tail of `activate` acquired after the revoke has no other owner: release it
        // here (teardown is idempotent by contract) and drop artifacts that landed on the race.
        //
        // A revoke IN PROGRESS owns the teardown (it is between its flush and its
        // `contexts.delete`), so teardown must not run beside that flush. Wait for it to finish,
        // then run the second teardown — the tail's resources were acquired after the revoke's
        // `deactivate()` returned. Skipping this was the leak: the tail kept an LSP/MCP manager
        // alive with no owner, and the instance could be re-enabled in between.
        await this.waitForExternalTeardown(instance, context);
        if (instance.context === context) {
          // This late pass owns resources the activation tail acquired AFTER the revoke, so a
          // second deactivate is intentional here (activate/deactivate pairing contract).
          await this.teardownIncarnation(instance, context, undefined, { deactivateAgain: true });
        }
        return { kind: "revoked" };
      }
      const activationResult = activation as ExtensionActivation | undefined | null;
      if (typeof activationResult?.inactive === "string" && activationResult.inactive.trim()) {
        // The extension is LOADED and the user has it enabled, but this host cannot give it any
        // capability. Roll back anything it registered before reporting that (a third-party
        // extension may register, then decide it cannot proceed): leaving the tools/commands live
        // while the catalog says `enabled: false` is a split state.
        //
        // Teardown also revokes the lease and calls `deactivate`, which is the same shape a failed
        // activation already uses; a retry builds a fresh context.
        try {
          await this.teardownIncarnation(instance);
        } catch (teardownError) {
          this.emitExtensionEvent("agent:extension-error", {
            extensionId: instance.api.id,
            phase: "activate-teardown",
            error: toError(teardownError).message,
          });
        }
        if (instance.context === context) {
          instance.state = "inactive";
          instance.error = undefined;
          instance.inactiveReason = activationResult.inactive;
        }
        return { kind: "inactive", reason: activationResult.inactive };
      }
      instance.state = "active";
      instance.error = undefined;
      instance.inactiveReason = undefined;
      // Outside the activation `try`: publishing the catalog is a HOST step, and a throwing
      // callback used to roll a healthy extension back to `error` (see `runHostCallback`).
      this.runHostCallback(
        "onToolRegistrationBatchComplete",
        () => this.options.onToolRegistrationBatchComplete?.(),
        instance.api.id
      );
      return { kind: "active" };
    } catch (err) {
      const error = toError(err);
      // Ownership is the CONTEXT, not the lease: a disable / destroyAll during `activate` revokes
      // the lease and already ran one teardown — but that teardown happened BEFORE `activate`
      // returned, so anything its tail acquired after the revoke (an LSP server registered in
      // `onManager`, an MCP client) has no other owner. `isContextLive` is false for that external
      // revoke, so gating teardown on it leaked those resources with nothing left to release them.
      // Teardown is idempotent by contract (the success path above relies on the same property), so
      // running it again is the safe side of that choice.
      if (instance.context === context) {
        // An external revoke already ran (or is running) its OWN flush → teardown → deactivate
        // sequence. Flushing again here would run the extension's flush CONCURRENTLY with that one:
        // the teardown join only covers the teardown pass, not the flush before it, and a flush is
        // not contractually re-entrant. `revokedIncarnations` is keyed by the CONTEXT, recorded
        // before the external path's `flushExtension` await, so this guard covers that flush window
        // and cannot be confused by a newer incarnation.
        const revokedElsewhere = this.revokedIncarnations.has(context);
        // Release anything acquired before the throw (MCP clients, LSP servers) and roll back the
        // artifacts, so a retry starts clean instead of stacking a second copy. Contained: a
        // teardown failure (it reaches host callbacks and the extension's own `deactivate`) must
        // not skip the state/error record below — that left the panel on "not enabled" with the
        // real failure recorded nowhere, and the `finally` would still clear the activation marker.
        try {
          // Flush before teardown, like every other exit path: an extension that registered a
          // flush and then threw during activate otherwise loses its buffered data forever.
          if (!revokedElsewhere) await this.flushExtension(instance, context);
          // Wait for any external revoke's flush/teardown before this tail pass, so the extension's
          // flush and deactivate never overlap with it.
          await this.waitForExternalTeardown(instance, context);
          // Pin the incarnation: `instance.context` may be replaced by a re-enable that lands in the
          // `flushExtension` window above (a revoke clears `activating`/`pendingToggles`, so the
          // toggle is free immediately). Reading it again here tore down the NEW incarnation.
          await this.teardownIncarnation(instance, context, undefined, { deactivateAgain: true });
        } catch (teardownError) {
          this.emitExtensionEvent("agent:extension-error", {
            extensionId: instance.api.id,
            phase: "activate-teardown",
            error: toError(teardownError).message,
          });
        }
        // Re-check AFTER the awaits. An EXTERNAL revoke already published "disabled" and its verdict
        // must stand: the marker — not the lease — decides whether this failure may still be
        // reported as the instance's state. `instance.context` still guards against a newer
        // incarnation owning the instance.
        if (instance.context === context && !this.revokedIncarnations.has(context)) {
          instance.state = "error";
          instance.error = error;
          instance.inactiveReason = undefined;
          // There is no section on a failed activation either, so without this the model sees the
          // tools simply vanish — the same reason the runtime-disable path writes one. Gated on the
          // door: an initial load that never produced tools has nothing to explain away.
          if (announceOnFailure) {
            this.turnContextSections.setDisabledNotice(
              instance.api.id,
              `Extension "${instance.api.id}" failed to activate (${error.message}); its tools and commands are unavailable.`
            );
          }
        }
      }
      // Emitting is the record (and bootstrap reports it too); the direct logger row duplicated it.
      this.emitExtensionEvent("agent:extension-error", {
        extensionId: instance.api.id,
        phase: "activate",
        error: error.message,
      });
      return { kind: "failed", error };
    } finally {
      // Ownership is the CONTEXT registered for this id, not this instance object: a duplicate
      // load replaces the instance while the old activation is in flight, and `instance.context`
      // alone let the old one clear the marker the new incarnation owns.
      if (this.activating.get(instance.api.id) === context) {
        this.activating.delete(instance.api.id);
      }
    }
  }

  /**
   * Tear one instance's incarnation down (flush + deactivate + release artifacts).
   *
   * **Not an "unload".** It leaves the instance in `this.extensions`, keeps its rank and sends no
   * notification — callers that mean "load's inverse" must do those themselves (see
   * `loadExtension`'s duplicate path and `setEnabled(false)`). `@internal`: it is not the public
   * unload, and a host that wants one must also drop the instance, its rank and its notification.
   */
  async destroyExtension(instance: ExtensionInstance, hooks?: ExtensionTeardownHooks): Promise<void> {
    // Pin the incarnation BEFORE any await: a concurrent re-enable / duplicate load can replace
    // `instance.context` while `flushExtension` is awaiting, and teardown must target the incarnation
    // this call actually revoked, not the newer one.
    const incarnation = instance.context;
    // External teardown: record it before the awaits so a failed activation's catch does not
    // overwrite the verdict this path publishes (see `revokedIncarnations`).
    this.revokedIncarnations.add(incarnation);
    // Flush phase first: land anything the extension buffered (behind a timer or debounce) while
    // the resources it writes through are still held. Not folded into `deactivate()` — deactivate
    // *releases* the extension, and a fire-and-forget teardown would drop the last batch. A
    // failing flush is reported and the sequence continues (the extension still gets deactivated).
    await this.flushExtension(instance, incarnation);
    await this.teardownIncarnation(instance, incarnation, hooks);
  }

  /**
   * Publish a disable transition: flip the state, write the notice, clear the previous fault, and
   * tell the host + panel.
   *
   * The ONE implementation, shared by the normal disable (through `onRevoked`) and the
   * hung-activation revoke branch. That is the point: publishing is what withdraws this turn's
   * section snapshot, so it must happen after the lease is revoked and every dispatch surface is
   * gone, but BEFORE the extension's own `deactivate()` is awaited (a slow `shutdownAll()` left the
   * model reading a section that still advertised unregistered tools). Keeping two copies is how
   * the revoke branch drifted to publishing after the teardown.
   *
   * Identity-guarded: a re-enable that completed while the old teardown was still finishing owns
   * the instance now, and must not be flipped to `inactive` by an older pass.
   */
  private announceDisabled(
    instance: ExtensionInstance,
    incarnation: ExtensionContext | undefined,
    notice: string,
    disabledSectionNames?: readonly string[]
  ): void {
    // During a normal teardown `contexts` is deleted, so `undefined` is allowed while `contexts`
    // still holds this same incarnation. A different live context means a newer incarnation owns
    // the id (duplicate replacement during an await) and must not be announced as disabled.
    const currentContext = this.contexts.get(instance.api.id);
    if (currentContext !== undefined && currentContext !== incarnation) return;
    if (instance.context !== incarnation) return;
    // Flip the state BEFORE the notification: `notifyStateChanged` reads `instance.state`, so a
    // panel refresh emitted while it still said `active` would report the extension as enabled —
    // the same stale row the callback exists to withdraw.
    instance.state = "inactive";
    instance.inactiveReason = undefined;
    // Drop any previous status/retraction rows first: an enabled-again notice from an earlier cycle
    // must not sit beside this disable's notice under a different named section.
    this.turnContextSections.clearNotices(instance.api.id);
    this.turnContextSections.setDisabledNotice(instance.api.id, notice);
    // Only replace the list when this disable actually captured sections. A second disable whose
    // provider is already gone (an `error` instance, or a residual artifact) would otherwise reset
    // it to `[]`, and the next enable could no longer retract the per-section notices already
    // written into the model's history. `normalizeSections` already ran, so this does not depend on
    // the producer.
    if (disabledSectionNames) instance.disabledSections = [...disabledSectionNames];
    // A disabled instance is not a broken one: keeping the previous activation's error made the
    // management panel read "inactive + failed to activate (…)" forever, as if the state were
    // current. A teardown failure is reported through the returned message and the bus event.
    // Cleared BEFORE the notification: a subscriber that reads `instance.error` on the disable frame
    // would otherwise see the previous activation's fault and keep it until the next change.
    instance.error = undefined;
    this.runHostCallback(
      "onExtensionDisabled",
      () => this.options.onExtensionDisabled?.(instance.api.id, notice),
      instance.api.id
    );
    this.notifyStateChanged(instance.api.id);
  }

  /**
   * Release one incarnation's resources and artifacts — the shared half of every teardown.
   *
   * Deliberately does NOT flush: `destroyExtension` (and the revoke branch, which flushes before it
   * revokes the lease) owns that step, because flush must run while the context is still live.
   *
   * Ordering: revoke the lease → remove every dispatch surface → await `deactivate()`. All three
   * steps have to happen before the await; the old order (deactivate first) left the extension
   * fully callable for the duration of a slow shutdown (the LSP extension awaits `shutdownAll()`),
   * and `wrapInterceptor` would have handed those still-registered handlers an `undefined` context
   * once the lease was gone. `deactivate()` receives no context, and the arrays this step clears
   * are the runner's bookkeeping, not the extension's — logging/coreEnv still work after a revoke.
   */
  private async teardownIncarnation(
    instance: ExtensionInstance,
    incarnation = instance.context,
    hooks?: ExtensionTeardownHooks,
    options: { deactivateAgain?: boolean } = {}
  ): Promise<void> {
    // Cancel what the incarnation has in flight before waiting on it: a `ctx.llm.complete` is not a
    // callback the lease can revoke, and a slow `deactivate()` must not keep its request alive.
    this.incarnationAborts.get(incarnation)?.abort();
    // Serialize per incarnation: a revoke that lands while the first teardown is still awaiting
    // `deactivate()` must join it, not start a second concurrent pass.
    const inFlight = instance.teardownInFlight;
    if (inFlight && inFlight.incarnation === incarnation) {
      // The running pass revokes the lease synchronously and removes dispatch surfaces once the
      // in-flight flush settles; a joiner can publish its transition NOW — waiting for the slow
      // `deactivate()` is the window this hook exists to close. A superseded incarnation's joiner
      // must not announce its old disable over the new owner.
      const currentContext = this.contexts.get(instance.api.id);
      const superseded = currentContext !== undefined && currentContext !== incarnation;
      if (!superseded) {
        this.invokeRevokedHook(instance, incarnation, hooks);
      }
      const settled = await inFlight.promise;
      if (options.deactivateAgain === true && !superseded) {
        const progress = this.teardownProgressFor(instance, incarnation);
        progress.deactivated = false;
        await this.teardownIncarnation(instance, incarnation, hooks, options);
      }
      return settled;
    }
    const promise = this.runTeardownIncarnation(instance, incarnation, hooks, options);
    const entry = { incarnation, promise };
    instance.teardownInFlight = entry;
    // Both arms clear the marker (a rejecting teardown still ends); `.then` rather than `.finally`
    // so the derived promise is not an unobserved rejection.
    const clear = (): void => {
      if (instance.teardownInFlight === entry) instance.teardownInFlight = undefined;
    };
    void promise.then(clear, clear);
    return promise;
  }

  /** The body of {@link teardownIncarnation}, run once per incarnation. */
  private async runTeardownIncarnation(
    instance: ExtensionInstance,
    incarnation: ExtensionContext,
    hooks?: ExtensionTeardownHooks,
    options: { deactivateAgain?: boolean } = {}
  ): Promise<void> {
    // Identity-checked so an older teardown cannot revoke a newer incarnation's lease. There are
    // THREE states: this incarnation is still current (ownsCurrent), no context is live (a retry
    // after a partial teardown that already deleted the lease), or a newer incarnation owns the id
    // (`superseded`). Only `superseded` skips cleanup — otherwise a retried teardown left residual
    // tools/interceptors behind forever. A superseded pass must also never call the shared
    // extension `deactivate()` (LSP/MCP closure state belongs to the new incarnation now).
    const currentContext = this.contexts.get(instance.api.id);
    const ownsCurrent = currentContext === incarnation;
    const superseded = currentContext !== undefined && currentContext !== incarnation;
    if (ownsCurrent) {
      this.contexts.delete(instance.api.id);
    }
    // If an external revoke's flush is still running for this incarnation, wait for it before
    // teardown/deactivate (flush must complete while resources are live and never run beside teardown).
    if (!superseded) {
      const pendingFlush = instance.flushInFlight;
      if (pendingFlush && pendingFlush.incarnation === incarnation) {
        await pendingFlush.promise.catch(() => undefined);
      }
    }
    const progress = superseded ? undefined : this.teardownProgressFor(instance, incarnation);
    try {
      try {
        // Idempotent, identity-checked delete of the (already revoked) lease included.
        if (!superseded) this.unregisterInstanceArtifacts(instance, incarnation);
      } finally {
        // Clear any surface slots this extension rendered so they do not linger after the extension
        // is disabled (e.g. a status line it published into the footer surface). In a `finally` so
        // a throwing host callback cannot leave the slot rendering for a disabled extension.
        if (!superseded) this.uiBridge.clearOwner(instance.api.id);
      }
    } finally {
      // The extension is no longer callable, but its own resources may still be shutting down.
      // Publish the disable here — before `deactivate()` — so this turn's section snapshot stops
      // advertising tools that are already unregistered. Awaiting the shutdown first (LSP's
      // `shutdownAll()`) left the model reading a section for up to the full callback budget.
      // Contained: a throwing host callback must not skip the extension's own cleanup — but not
      // silently. This hook publishes the disable transition, so "it threw" is the difference between
      // the panel saying disabled and nothing happening at all; the join branch above reports the same
      // failure the same way.
      if (!superseded) this.invokeRevokedHook(instance, incarnation, hooks);
      // Slow resource release last; everything it could still observe as "registered" is already
      // gone from the dispatch surfaces and the lease is revoked. `finally` because a throwing host
      // callback during unregistration must not also skip the extension's own cleanup (LSP
      // servers, timers) — the failure still propagates afterwards.
      try {
        if (!superseded && progress && (!progress.deactivated || options.deactivateAgain === true)) {
          if (options.deactivateAgain === true) progress.deactivated = false;
          const ok = await this.deactivateExtension(instance);
          if (ok) progress.deactivated = true;
        }
      } finally {
        // The write-back is AFTER an await, so it must be identity-checked too: a re-enable that
        // completed while `deactivate()` was still running owns the instance now, and rolling it
        // back to `inactive` left "lease live + tools registered + panel says disabled" (the next
        // enable then stacked a third copy of every hook). Set it even when deactivate throws: the
        // agent is released either way, and leaving `active` blocked the retry path.
        if (!superseded && instance.context === incarnation) {
          const liveContext = this.contexts.get(instance.api.id);
          if (liveContext === undefined || liveContext === incarnation) {
            instance.state = "inactive";
            // A disabled/rolled-back extension has no live reason to report; an `inactive` activation
            // sets this again AFTER the rollback teardown (see `activateInstance`). Same identity guard
            // as the state write: a newer incarnation's reason must not be erased by this teardown.
            instance.inactiveReason = undefined;
          }
        }
      }
    }
  }

  private invokeRevokedHook(
    instance: ExtensionInstance,
    incarnation: ExtensionContext,
    hooks?: ExtensionTeardownHooks
  ): void {
    const hook = hooks?.onRevoked;
    if (!hook) return;
    const progress = this.teardownProgressFor(instance, incarnation);
    if (progress.revokedPublished) return;
    try {
      hook();
      progress.revokedPublished = true;
    } catch (error) {
      this.emitExtensionEvent("agent:extension-error", {
        extensionId: instance.api.id,
        phase: "teardown",
        error: errorMessage(error),
      });
    }
  }

  /** Wait for a concurrent external revoke's flush/teardown so a late activation-tail pass can run. */
  private async waitForExternalTeardown(instance: ExtensionInstance, context: ExtensionContext): Promise<void> {
    const pendingRevoke = this.revokeInFlight.get(instance.api.id);
    if (pendingRevoke) await pendingRevoke.catch(() => undefined);
    const pendingFlush = instance.flushInFlight;
    if (pendingFlush && pendingFlush.incarnation === context) {
      await pendingFlush.promise.catch(() => undefined);
    }
    const pendingTeardown = instance.teardownInFlight;
    if (pendingTeardown && pendingTeardown.incarnation === context) {
      await pendingTeardown.promise.catch(() => undefined);
    }
  }

  private teardownProgressFor(instance: ExtensionInstance, incarnation: ExtensionContext) {
    if (instance.teardownProgress?.incarnation !== incarnation) {
      instance.teardownProgress = {
        incarnation,
        flushed: false,
        revokedPublished: false,
        deactivated: false,
      };
    }
    return instance.teardownProgress;
  }

  /**
   * Run an extension's registered flush phase, reporting a failure as `agent:extension-error`
   * with phase `flush` rather than letting it skip the remaining teardown phases.
   */
  private async flushExtension(
    instance: ExtensionInstance,
    context = this.contexts.get(instance.api.id)
  ): Promise<boolean> {
    const progress = context ? this.teardownProgressFor(instance, context) : undefined;
    if (progress?.flushed) return true;
    const inFlight = instance.flushInFlight;
    if (inFlight && inFlight.incarnation === context) {
      const ok = await inFlight.promise;
      if (progress && ok) progress.flushed = true;
      return ok;
    }
    const promise = this.runFlushExtension(instance, context);
    const entry = { incarnation: context, promise };
    instance.flushInFlight = entry;
    const clear = (): void => {
      if (instance.flushInFlight === entry) instance.flushInFlight = undefined;
    };
    void promise.then(clear, clear);
    const ok = await promise;
    if (progress && ok) progress.flushed = true;
    return ok;
  }

  private async runFlushExtension(
    instance: ExtensionInstance,
    context: ExtensionContext | undefined
  ): Promise<boolean> {
    const flush = instance.registrations.flush;
    if (!flush) return true;
    try {
      await withCallbackTimeout(
        Promise.resolve(flush(context)),
        `extension "${instance.api.id}" flush`,
        this.callbackTimeoutMs
      );
      return true;
    } catch (err) {
      const error = toError(err);
      this.emitExtensionEvent("agent:extension-error", {
        extensionId: instance.api.id,
        phase: "flush",
        error: error.message,
      });
      return false;
    }
  }

  /**
   * Release an extension's resources. Runs AFTER artifact unregistration and lease revocation (see
   * `teardownIncarnation`), and is safe after a failed `activate()`. It may run twice for one
   * incarnation (revoke during activation); the extension contract requires teardown to be
   * idempotent. `deactivate()` receives no context, so it is not expected to register anything.
   */
  private async deactivateExtension(instance: ExtensionInstance): Promise<boolean> {
    if (!instance.api.deactivate) return true;
    // `activate` was never called (load-declared-disabled / invalid id). A teardown must mirror
    // the lifecycle it is paired with, not invoke `deactivate` on an uninitialized extension.
    if (!instance.everActivated) return true;
    try {
      await withCallbackTimeout(
        Promise.resolve(instance.api.deactivate()),
        `extension "${instance.api.id}" deactivate`,
        this.callbackTimeoutMs
      );
      return true;
    } catch (err) {
      // Do not swallow: surface deactivation failures for observability.
      const error = toError(err);
      this.emitExtensionEvent("agent:extension-error", {
        extensionId: instance.api.id,
        phase: "deactivate",
        error: error.message,
      });
      return false;
    }
  }

  async destroyAll(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    // Per-instance isolation: `destroyExtension` catches its own phases, but unregistering the
    // artifacts calls HOST callbacks (`onUnregisterTool` / `onUnregisterCommand` / UI bridge), and
    // one throwing there used to abort the loop — leaving every later extension's LSP process,
    // timer and listeners alive, and skipping the bookkeeping cleanup below.
    for (const instance of this.extensions) {
      try {
        await this.destroyExtension(instance);
      } catch (err) {
        const error = toError(err);
        this.emitExtensionEvent("agent:extension-error", {
          extensionId: instance.api.id,
          phase: "destroy",
          error: error.message,
        });
      }
    }
    try {
      this.extensions = [];
      this.stacks.clear();
      this.turnContextSections.clear();
      this.messageTransformers.clearAll();
      this.uiBridge.clearAll();
      // Bookkeeping that looks alive after destroy. Functionally inert (`destroyed` refuses every
      // entry point), but clearing it makes "no residue after destroy" an assertable property and
      // drops retained closures (a `contexts` entry holds the whole extension context).
      this.ranks.clear();
      this.activating.clear();
      this.pendingToggles.clear();
      this.revoking.clear();
      this.refusedRegistrations.clear();
      this.warnedInvalidObservable.clear();
      // WeakMap has no `clear()`; a fresh one drops every retained wrapper.
      this.interceptorWrappers = new WeakMap();
      this.contexts.clear();
      // A destroyed runner owns no extensions. Publish that instead of leaving the last pre-destroy
      // catalog on a push subscriber (the panel, a remote client): `destroyAll` was the only state
      // transition that moved the catalog without telling anyone. The id is unused by the
      // published summary — it re-reads the (now empty) list — so the empty id names the runner.
      this.runHostCallback("onExtensionStateChanged", () => this.options.onExtensionStateChanged?.(""), "destroyAll");
    } finally {
      this.uiBridge.dispose();
    }
  }

  /** Read-only snapshot of loaded extensions for management commands, in **dispatch order**. */
  getExtensionInfos(): ExtensionInfo[] {
    return this.extensions
      .slice()
      .sort((a, b) => compareDispatchRank(this.rankOf(a.api.id), this.rankOf(b.api.id)))
      .map((instance) => ({
        id: instance.api.id,
        name: instance.api.name,
        version: instance.api.version,
        description: instance.api.description,
        enabled: instance.state === "active",
        state: instance.state,
        error: instance.error?.message,
        ...(instance.inactiveReason !== undefined ? { inactiveReason: instance.inactiveReason } : {}),
        order: this.rankOf(instance.api.id).order,
        declaredOrder:
          typeof instance.api.order === "number" && Number.isFinite(instance.api.order)
            ? instance.api.order
            : undefined,
        tools: [...instance.registrations.tools],
        // Expose whether each command has a secondary menu (getOptions) so the app
        // can treat pure-display commands (e.g. /mcp) without an options menu.
        // This extension's OWN definition (not the live one): the panel describes what each
        // extension registers, and a shadowed command is still this extension's command.
        commands: instance.registrations.commands.map((name) => {
          const own = this.stacks.ownerCommand(name, instance.api.id);
          return {
            name,
            hasOptions: Boolean(own?.getOptions),
            description: own?.description ?? "",
          };
        }),
      }));
  }

  /** The resolved dispatch position for an extension id, defaulting for an unloaded id. */
  private rankOf(id: string): DispatchRank {
    return this.ranks.get(id) ?? { order: resolveExtensionOrder(undefined), seq: Number.MAX_SAFE_INTEGER };
  }

  /**
   * Enable or disable an extension at runtime. Disabling deactivates it and unregisters
   * its tools/commands/interceptors/turn-context providers; enabling re-activates it.
   * Returns a result describing what happened.
   */
  async setEnabled(id: string, enabled: boolean): Promise<{ ok: boolean; message: string }> {
    if (this.destroyed) return { ok: false, message: "ExtensionRunner has been destroyed" };
    // A revoke is a teardown of an in-flight activation; another toggle must not race it.
    if (this.revoking.has(id)) {
      return { ok: false, message: `Extension "${id}" is already being toggled` };
    }
    // Refuse while an activation is in flight instead of answering from a state that is about to
    // change: the old check read `state === "inactive"` (the state an activation starts from) and
    // returned a success "already disabled" for an extension that went on to become active.
    //
    // Disabling is the exception: a hung activation must not make the extension impossible to turn
    // off (the one remedy a broken extension needs). Revoke the lease first — everything the
    // activation tries from here on is refused — drop what it already registered, and let the
    // revoke branch release its resources if/when it resolves.
    //
    // This check comes BEFORE `pendingToggles`: a runtime enable holds BOTH sets (the toggle guard
    // is added around `applyEnabled`, and `activating` is added inside it), so checking the toggle
    // guard first answered "already being toggled" and left the hung activation unkillable — the
    // exact case the revoke branch exists for.
    if (this.activating.has(id)) {
      if (!enabled) {
        const instance = this.extensions.find((e) => e.api.id === id);
        if (instance) {
          this.revoking.add(id);
          // Resolved in the `finally` below. Registered before the first await so an activation
          // that settles during the flush can find it and wait rather than skip its teardown.
          let releaseRevoke!: () => void;
          const revokeGate = new Promise<void>((resolve) => {
            releaseRevoke = resolve;
          });
          this.revokeInFlight.set(id, revokeGate);
          try {
            // Capture the incarnation before any await: every write below is identity-checked
            // against it, and the flush / notice producer need the context of the activation being
            // revoked.
            const incarnation = instance.context;
            // Fence the in-flight activation BEFORE anything awaits. It consults both markers when
            // it resolves, so it cannot mark the instance active and publish "enabled again" while
            // this disable is still flushing — and its catch must not relabel this disable as an
            // activation failure.
            this.revokedIncarnations.add(incarnation);
            // Flush while the lease is STILL LIVE: `flush(ctx)` is documented to receive a usable
            // context. Revoking first made this path's flush semantically different from the normal
            // disable's, and the activation it unblocks could start `deactivate()` beside it.
            // Best-effort — a hung activation may still hold whatever it has not handed over.
            await this.flushExtension(instance, incarnation);
            // The lease stays published until `teardownIncarnation` removes it synchronously below:
            // `revokedIncarnations` already fences the activation result, and pre-deleting made the
            // teardown lose track of whether this incarnation still owned the id (a duplicate load
            // could have installed a new context during the flush above).
            const revokedNotice = `Extension "${instance.api.name ?? id}" is disabled — its tools and commands are unavailable.`;
            try {
              // Publish the disable through the SAME seam as the normal path, so it happens after
              // the dispatch surfaces are gone but BEFORE `deactivate()` is awaited. The two copies
              // this replaces only agreed by accident, and the revoke copy published last.
              await this.teardownIncarnation(instance, incarnation, {
                onRevoked: () => this.announceDisabled(instance, incarnation, revokedNotice),
              });
            } catch (error) {
              // The lease is already revoked and the extension inert; a failing host callback must
              // not strand the `activating` marker (which would make every later enable answer
              // "still activating", the one path that can repair a hung activation).
              this.emitExtensionEvent("agent:extension-error", {
                extensionId: instance.api.id,
                phase: "teardown",
                error: errorMessage(error),
              });
            }
            // The marker is cleared too: it exists to stop a SECOND activation from registering a
            // duplicate, and the revoke above already refused this one's lease. Keeping it forever
            // (for an activation that may never settle) left the extension impossible to re-enable
            // for the life of the process. The activation that is still running is fenced instead:
            // it checks `instance.context === context` before it touches any shared state, so if a
            // new activation owns the instance by the time it resolves, it stands down.
            if (this.activating.get(instance.api.id) === incarnation) {
              this.activating.delete(instance.api.id);
            }
            // The hung enable still holds the toggle guard in its `applyEnabled` frame; its
            // `finally` is identity-checked, so dropping the entry here lets a re-enable start now
            // without the old call later deleting the new call's token.
            this.pendingToggles.delete(id);
            return { ok: true, message: `Extension "${id}" disabled; its activation was revoked` };
          } finally {
            this.revoking.delete(id);
            // Identity-checked by the promise itself: a later revoke for the same id must not have
            // its gate released (and removed) by this one's unwind.
            if (this.revokeInFlight.get(id) === revokeGate) {
              this.revokeInFlight.delete(id);
              releaseRevoke();
            }
          }
        }
      }
      return { ok: false, message: `Extension "${id}" is still activating — try again when it finishes` };
    }
    // A toggle is not re-entrant. Two overlapping calls used to both observe the pre-toggle state
    // and both run `activate()`, registering two copies of every tool, observer and interceptor.
    if (this.pendingToggles.has(id)) {
      return { ok: false, message: `Extension "${id}" is already being toggled` };
    }
    const toggleToken = Symbol(id);
    this.pendingToggles.set(id, toggleToken);
    try {
      return await this.applyEnabled(id, enabled);
    } finally {
      // Identity-checked: a revoke may have cleared this entry and a new toggle may own the id.
      if (this.pendingToggles.get(id) === toggleToken) this.pendingToggles.delete(id);
    }
  }

  private async applyEnabled(id: string, enabled: boolean): Promise<{ ok: boolean; message: string }> {
    const instance = this.extensions.find((e) => e.api.id === id);
    if (!instance) return { ok: false, message: `Extension "${id}" not loaded` };

    const already = instance.state === "active";
    if (enabled && already) return { ok: true, message: `Extension "${id}" already enabled` };
    // "Already disabled" must also mean "nothing of it is still registered". A late registration
    // used to land while the state said inactive, and this short-circuit then refused the only
    // cleanup path — the tool stayed live for the rest of the session.
    if (!enabled && instance.state === "inactive" && !this.hasLiveArtifacts(instance)) {
      return { ok: true, message: `Extension "${id}" already disabled` };
    }

    if (enabled && !isExtensionId(instance.api.id)) {
      return { ok: false, message: `Extension "${id}" has an invalid id and cannot be enabled` };
    }

    // A failed/partial teardown can leave registrations behind while the state no longer says
    // `active` (the disable fast path above already treats that as "not disabled"). Enabling on top
    // of it stacked a second copy of every hook, so release what is left before creating the new
    // incarnation. Contained: the extension may already be broken, and a cleanup failure must not
    // make the remedy unreachable.
    if (enabled && instance.state !== "active" && this.hasLiveArtifacts(instance)) {
      try {
        await this.teardownIncarnation(instance);
      } catch (error) {
        this.emitExtensionEvent("agent:extension-error", {
          extensionId: id,
          phase: "teardown",
          error: errorMessage(error),
        });
      }
      // `teardownIncarnation` awaits the extension's own `deactivate`, so `destroyAll` can have run
      // to completion in the meantime. Proceeding would install a fresh context into a runner that
      // is already destroyed: `destroyAll` iterated its instances once, so nothing would ever
      // teardown this incarnation and `contexts.set` would look live to every lease check.
      if (this.destroyed) return { ok: false, message: "ExtensionRunner has been destroyed" };
    }

    if (enabled) {
      if (this.destroyed) return { ok: false, message: "ExtensionRunner has been destroyed" };
      // A fresh context per activation: the context IS the registration lease (see
      // `isContextLive`), so a callback retained from the previous incarnation cannot land its
      // tool/transformer in this one. The registrations object is shared on purpose — it is this
      // instance's bookkeeping, not the incarnation's.
      const context = this.createContext(instance.api, instance.config, instance.registrations);
      // A runtime enable: the extension WAS in this session, so a failure must announce itself.
      const outcome = await this.activateInstance(instance, context, { announceDisabled: true });
      if (outcome.kind === "active") {
        // Retract the disabled notice under the SAME kind. The provider may not produce a base
        // section (memory / jobs), and a named section may stay unchanged, so without this the
        // model kept reading "this extension is disabled" after it was enabled again.
        this.turnContextSections.setEnabledNotice(
          instance.api.id,
          `Extension "${instance.api.name ?? id}" is enabled again — its tools and commands are available.`,
          instance.disabledSections ?? []
        );
        instance.disabledSections = undefined;
        // Runtime enable only: the initial load has no prepared turn whose snapshot could hold a
        // stale notice, so bootstrap does not need this call.
        this.runHostCallback(
          "onExtensionEnabled",
          () => this.options.onExtensionEnabled?.(instance.api.id),
          instance.api.id
        );
        this.notifyStateChanged(instance.api.id);
        return { ok: true, message: `Extension "${id}" enabled` };
      }
      if (outcome.kind === "revoked") {
        return { ok: false, message: `Extension "${id}" was disabled while activating` };
      }
      if (outcome.kind === "inactive") {
        // Enabled, ran `activate`, and reported that it produced nothing. `ok: false` is honest: the
        // toggle did not make a feature available, and the message is the extension's own reason.
        //
        // The rollback unregistered the provider and `activateInstance` cleared the previous notices
        // when activation STARTED, so "leave the disabled notice in place" described a notice that
        // no longer existed. Tell the model why the tools are still gone: a silent absence is what
        // `disabledContent` exists to prevent. Runtime enable only — a load-time `inactive` is
        // handled by `loadExtension`, which deliberately writes no notice for a session that never
        // had the extension.
        this.turnContextSections.setDisabledNotice(
          instance.api.id,
          `Extension "${instance.api.name ?? id}" is loaded but inactive: ${outcome.reason} — its tools and commands are unavailable.`
        );
        this.notifyStateChanged(instance.api.id);
        return { ok: false, message: `Extension "${id}" is loaded but inactive: ${outcome.reason}` };
      }
      // A failed enable is a state change too (the panel must show the error rather than the old
      // state), so it publishes as well.
      this.notifyStateChanged(instance.api.id);
      return { ok: false, message: `Failed to enable "${id}": ${outcome.error.message}` };
    }

    // Snapshot the provider + its `disabledContent` ACCESSORS before destroy (destroy unsubscribes
    // the provider). Only the reads happen here — the producers run AFTER teardown (see below), so
    // an extension that hangs in its own notice can no longer delay its own disable.
    // Undefined/absent falls back to a generic notice so non-customizing extensions stay
    // informative; an empty string explicitly opts out.
    const provider = this.turnContextSections.providerOf(instance.api.id);
    const ctxForDisable = this.contexts.get(instance.api.id);
    // A broken extension is the one that most needs disabling, so its own notice producer must
    // not be able to block the disable: a throw used to reject `setEnabled`, leaving the
    // extension active with no rollback — the remedy unreachable through the path that needs it.
    // The PROPERTY READS are inside the guard too: `disabledContent` / `timeoutMs` are runtime data
    // from arbitrary JS, and a throwing getter evaluated before `captureDisabledNotice` escaped it.
    let customProducer: (() => string | undefined | Promise<string | undefined>) | undefined;
    let providerTimeoutMs: number | undefined;
    try {
      const produce = provider?.disabledContent;
      if (produce) customProducer = () => produce(ctxForDisable);
      providerTimeoutMs = provider?.timeoutMs;
    } catch (error) {
      this.emitExtensionEvent("agent:extension-error", {
        extensionId: instance.api.id,
        phase: "disable-notice",
        error: `context provider: ${errorMessage(error)}`,
      });
    }
    // The producers are only COLLECTED here. Awaiting them before teardown is what made a stuck
    // extension block its own remedy: the disable path is `await`ed by the dispatcher and the lease
    // was still live, so a 60s notice producer held `/extensions` (and every later toggle) for a
    // minute per section with the extension still running. Nothing here needs the registrations —
    // `ctxForDisable` is captured, and `produce(ctx)` reads data.
    const pendingSectionNotices: Array<{
      name: string;
      label: string;
      produce: (() => string | undefined | Promise<string | undefined>) | undefined;
      timeoutMs: number | undefined;
    }> = [];
    // `sections` is runtime data from arbitrary JS. A malformed entry (or a throwing getter) used
    // to reject `setEnabled` BEFORE teardown, leaving a broken extension active with no rollback —
    // the remedy unreachable through the path that needs it. Same containment as `collect`.
    let disabledSections: ReturnType<typeof this.turnContextSections.normalizeSections> | undefined;
    try {
      disabledSections = provider ? this.turnContextSections.normalizeSections(provider, instance.api.id) : undefined;
    } catch (error) {
      this.emitExtensionEvent("agent:extension-error", {
        extensionId: instance.api.id,
        phase: "turn-context",
        error: `sections: ${errorMessage(error)}`,
      });
    }
    for (const section of disabledSections?.values() ?? []) {
      let producer: (() => string | undefined | Promise<string | undefined>) | undefined;
      let timeoutMs: number | undefined;
      try {
        const produce = section.disabledContent;
        if (produce) producer = () => produce(ctxForDisable);
        timeoutMs = section.timeoutMs ?? providerTimeoutMs;
      } catch (error) {
        this.emitExtensionEvent("agent:extension-error", {
          extensionId: instance.api.id,
          phase: "disable-notice",
          error: `section "${section.name}": ${errorMessage(error)}`,
        });
        continue;
      }
      pendingSectionNotices.push({
        name: section.name,
        label: `section "${section.name}"`,
        produce: producer,
        timeoutMs,
      });
    }

    // Teardown revokes the lease before unregistering, so even a throwing host callback leaves the
    // extension inert — but it used to skip the notice/notification entirely (and the state flip),
    // leaving the panel and the model looking at a still-active extension. Record the transition
    // either way and report the failure in the returned message.
    //
    // The transition is published from `onRevoked`, i.e. after the lease is revoked and every
    // dispatch surface is gone but BEFORE the extension's own `deactivate()` is awaited.
    //
    // `onExtensionDisabled` is the seam that withdraws this turn's section snapshot (and the
    // management row) the moment the tools disappear. Publishing after the full teardown let a slow
    // shutdown (LSP's `shutdownAll()`) leave the model reading a section that still advertised tools
    // already unregistered, and the panel still showing the extension as enabled. The generic
    // wording is what THIS turn sees; the producer's specific text replaces the runner-side notice
    // below, so the next prepared turn carries it (one supersede notice, not a second live section).
    const genericNotice = `Extension "${instance.api.name ?? id}" is disabled — its tools and commands are unavailable.`;
    // Captured before the await: `teardownIncarnation` resolves the incarnation at call time, and
    // every write-back happens after it. A re-enable that completed in between owns the instance now.
    const incarnation = instance.context;
    // Whether this disable has announced its transition. Tracked explicitly rather than inferred from
    // `instance.state`: the catch below (and a teardown that JOINED one already in flight without
    // hooks) flips the state to `inactive` without ever publishing, so `state === "active"` was false
    // in exactly the cases the fallback exists for — the branch was unreachable.
    let published = false;
    const publishDisabledTransition = (): void => {
      this.announceDisabled(
        instance,
        incarnation,
        genericNotice,
        disabledSections ? [...disabledSections.keys()] : undefined
      );
      published = true;
    };
    let teardownError: unknown;
    try {
      await this.destroyExtension(instance, { onRevoked: publishDisabledTransition });
    } catch (error) {
      teardownError = error;
      // Same identity rule as the teardown write-back inside `destroyExtension`: a newer incarnation
      // must not be flipped to `inactive` by an older teardown's failure.
      if (instance.context === incarnation) instance.state = "inactive";
      this.emitExtensionEvent("agent:extension-error", {
        extensionId: instance.api.id,
        phase: "teardown",
        error: errorMessage(error),
      });
    }
    // The fallback covers the ways the hook can be missed: a teardown that threw before it got there
    // (a throwing flush, an unreadable host, a throwing `onRevoked`) and a hook that threw itself.
    // `published` is set once `announceDisabled` returns — INCLUDING the identity-guard early return,
    // which is deliberate: a newer incarnation owns the instance, so publishing again here would
    // describe the wrong one. A JOINT teardown is NOT a miss — the join branch runs the joiner's own
    // hooks. Publishing twice is harmless (identity guard + idempotent notice/notification); the flag
    // makes this a fallback, not a second announcement.
    if (!published) {
      try {
        publishDisabledTransition();
      } catch (error) {
        this.emitExtensionEvent("agent:extension-error", {
          extensionId: instance.api.id,
          phase: "teardown",
          error: errorMessage(error),
        });
      }
    }

    // Now that the lease is revoked and the registrations are gone, harvest the notices. A producer
    // that hangs costs this extension's OWN notice (bounded), never the ability to disable it.
    //
    // The base notice and the named sections are harvested CONCURRENTLY. Running the base first and
    // the sections after it made the worst case `2 × timeout` — 120 s at the default ceiling — even
    // though each producer is individually bounded, and `pendingToggles` is held for that whole
    // window, so the user's next toggle answers `already being toggled`. A `disabledContent`
    // producer therefore runs concurrently with its siblings and must not share mutable state.
    const [custom, harvested] = await Promise.all([
      this.turnContextSections.captureDisabledNotice(
        instance.api.id,
        "context provider",
        customProducer,
        providerTimeoutMs
      ),
      Promise.all(
        pendingSectionNotices.map(async (pending) => {
          const body = await this.turnContextSections.captureDisabledNotice(
            instance.api.id,
            pending.label,
            pending.produce,
            pending.timeoutMs
          );
          // A named section only announces a disabled notice when it declares `disabledContent` (an
          // empty string opts out). The base provider has a generic fallback; named sections do not,
          // by contract — but every registered name is still recorded below so the ENABLE retraction
          // can cover a section that produced content earlier.
          return body?.trim() ? ([pending.name, body.trim()] as [string, string]) : undefined;
        })
      ),
    ]);
    const sectionNotices: Array<[string, string]> = [];
    for (const entry of harvested) if (entry) sectionNotices.push(entry);
    // `destroyAll()` can land inside the await above (it clears the notice maps and the instance
    // list). Writing a notice onto a destroyed runner would outlive the destroy's own invariant
    // that nothing survives it; the extension is already gone, so report success and stop.
    //
    // A newer incarnation is the other way this write-back goes stale: a duplicate `loadExtension`
    // of the same id does not wait for `pendingToggles`, so it can activate while this disable is
    // still harvesting. It replaces the INSTANCE object, so `instance.context` is unchanged on the
    // old one — the registry identity is what catches it. Writing then advertised an ACTIVE
    // extension as disabled, and the notice became that kind's current block when its provider
    // produced nothing.
    if (this.destroyed || instance.context !== incarnation || !this.extensions.includes(instance)) {
      return { ok: true, message: `Extension "${id}" disabled` };
    }
    const notice = custom === undefined ? genericNotice : custom.trim();
    if (notice !== genericNotice) {
      this.turnContextSections.setDisabledNotice(instance.api.id, notice);
    }
    for (const [name, body] of sectionNotices) {
      this.turnContextSections.setSectionNotice(instance.api.id, name, body);
    }
    return teardownError === undefined
      ? { ok: true, message: `Extension "${id}" disabled` }
      : { ok: false, message: `Extension "${id}" disabled with errors: ${errorMessage(teardownError)}` };
  }

  /**
   * Whether anything this extension registered is still live.
   *
   * The "already disabled" fast path used to key on `state` alone; a late registration could land
   * while the state said inactive, and that fast path then refused the only cleanup path.
   */
  private hasLiveArtifacts(instance: ExtensionInstance): boolean {
    return (
      this.contexts.has(instance.api.id) ||
      this.turnContextSections.hasProvider(instance.api.id) ||
      instance.registrations.tools.length > 0 ||
      instance.registrations.commands.length > 0 ||
      instance.registrations.unsubInterceptors.length > 0 ||
      instance.registrations.unsubObservers.length > 0 ||
      instance.registrations.unsubTurnContext.length > 0 ||
      instance.registrations.messageTransformers.length > 0 ||
      instance.registrations.toolOutputDecoratorDisposers.length > 0 ||
      // Process-level hooks count too: a failed release leaves them installed with no array entry,
      // and without this the "already disabled" fast path would never retry the cleanup.
      instance.registrations.flush !== null ||
      instance.registrations.exitFlushRef !== null
    );
  }

  /**
   * Unregister all artifacts an extension registered during activate().
   * Tools/commands are removed from the registry and the host; interceptors and
   * turn-context providers are unsubscribed.
   */
  private unregisterInstanceArtifacts(instance: ExtensionInstance, incarnation = instance.context): void {
    // Per-ITEM best-effort. The host callbacks (`onUnregisterTool` / `onUnregisterCommand`) are
    // outside code, so one throw must not stop the remaining surfaces. An item that FAILED stays in
    // its bookkeeping array: clearing it would leave the tool/hook live with no record of it, which
    // made the "already disabled" fast path (and the leftover-artifact cleanup) refuse the only
    // retry. The first failure is rethrown after every surface has been attempted.
    let firstError: unknown;
    const release = <T>(items: T[], fn: (item: T) => void): T[] => {
      const remaining: T[] = [];
      // Snapshot: a disposer may remove itself from `items` (the tool-output decorator handle
      // splices its own ledger entry), and iterating the live array then skips the next item —
      // the last decorator was never disposed and the ledger was cleared anyway.
      for (const item of [...items]) {
        try {
          fn(item);
        } catch (error) {
          firstError ??= error;
          remaining.push(item);
        }
      }
      return remaining;
    };
    // Clear in place (`.length = 0` + push) rather than reassigning: the `createContext` closures
    // reference `registrations` and may capture these arrays at call time.
    const replace = <T>(target: T[], remaining: T[]): void => {
      target.length = 0;
      target.push(...remaining);
    };

    // No ownership test: a per-runner map cannot tell whose tool was the one taken (two agents
    // loading the same extension share an id), and it does not need to — the host's per-name stack
    // answers "is this still mine?" itself, the same way whether this owner was on top or buried.
    // The mirror goes first because the callback may read `getTools()`. Capture the count BEFORE
    // `replace`: after it the array holds only the failed removals, so checking it published the
    // catalog only when an unregister FAILED (normal disable never refreshed subscribers).
    const hadTools = instance.registrations.tools.length > 0;
    replace(
      instance.registrations.tools,
      release(instance.registrations.tools, (name) => {
        this.stacks.removeTool(name, instance.api.id);
        this.options.onUnregisterTool?.(name, instance.api.id);
      })
    );
    try {
      // One catalog publish for the whole removal batch: the per-name path is told not to publish,
      // and disabling an extension with N tools used to re-serialize every descriptor N times.
      if (hadTools) this.options.onToolRegistrationBatchComplete?.();
    } catch (error) {
      firstError ??= error;
    }
    replace(
      instance.registrations.commands,
      release(instance.registrations.commands, (name) => {
        const { live } = this.stacks.removeCommand(name, instance.api.id);
        // Even when the stack is already gone (a retried release after the host callback threw the
        // first time), the caller still must re-announce the removal or the host menu keeps a ghost
        // command. `live === undefined` means the name is gone either way.
        if (live === undefined) {
          this.options.onUnregisterCommand?.(name);
        } else {
          // A survivor becomes live: tell the observer the same way a fresh registration would, so
          // "the command is now X" has one shape whether it came from load or from a disable.
          this.options.onRegisterCommand?.(live);
        }
      })
    );
    replace(
      instance.registrations.unsubInterceptors,
      release(instance.registrations.unsubInterceptors, (unsub) => unsub())
    );
    replace(
      instance.registrations.unsubObservers,
      release(instance.registrations.unsubObservers, (unsub) => unsub())
    );
    replace(
      instance.registrations.unsubTurnContext,
      release(instance.registrations.unsubTurnContext, (unsub) => unsub())
    );
    // The transformer slot is keyed by OWNER id with at most one entry per extension, so clearing
    // by id releases exactly this extension's slot (there is no per-incarnation identity to check,
    // and a re-registration under the same id is this extension's own newest claim).
    replace(
      instance.registrations.messageTransformers,
      release(instance.registrations.messageTransformers, (id) => this.messageTransformers.clearExtension(id))
    );
    replace(
      instance.registrations.toolOutputDecoratorDisposers,
      release(instance.registrations.toolOutputDecoratorDisposers, (dispose) => dispose())
    );
    // One flush per extension, and the sync one is registered process-wide too — so releasing it
    // here is what stops a destroyed extension from running on `process.on("exit")`. Kept as one
    // unit: the hook and its ref are released together, and a throw leaves both for the retry.
    try {
      instance.registrations.flush = null;
      instance.registrations.exitFlushRef?.();
      instance.registrations.exitFlushRef = null;
    } catch (error) {
      firstError ??= error;
    }
    // Identity-checked against the INCARNATION being released, not `instance.context`: a re-enable
    // may already have replaced the latter, and deleting by it would revoke the live lease.
    try {
      if (this.contexts.get(instance.api.id) === incarnation) this.contexts.delete(instance.api.id);
    } catch (error) {
      firstError ??= error;
    }
    instance.registrations.exitFlush = null;

    if (firstError !== undefined) throw toError(firstError);
  }

  /** The live context of an active extension, for dispatch sites outside the runner. */
  contextFor(extensionId: string): ExtensionContext | undefined {
    return this.contexts.get(extensionId);
  }

  /** The live context that owns a registered command (commands are dispatched by the session). */
  contextForCommand(name: string): ExtensionContext | undefined {
    const owner = this.stacks.commandOwner(name);
    return owner === undefined ? undefined : this.contexts.get(owner);
  }

  /**
   * Wrap an interceptor so it receives the extension's live context as its second argument.
   * Memoized per handler+extension: `events.on` / `events.off` must agree on the identity.
   */
  private wrapInterceptor(
    extensionId: string,
    pattern: string,
    handler: EventInterceptor<InterceptableEvent>
  ): EventInterceptor<InterceptableEvent> {
    let byExtension = this.interceptorWrappers.get(handler);
    if (!byExtension) {
      byExtension = new Map();
      this.interceptorWrappers.set(handler, byExtension);
    }
    // Keyed by (extension, pattern), not extension alone: one handler registered for two patterns
    // used to share a wrapper that closed over the FIRST pattern, so a failure on the second was
    // reported against the wrong hook — and the memo made that the normal case.
    const key = `${extensionId}\0${pattern}`;
    const existing = byExtension.get(key);
    if (existing) return existing;
    const wrapped: EventInterceptor<InterceptableEvent> = async (event) => {
      // Snapshot the rewrite fields so a throw rolls back only THIS handler's writes.
      //
      // Clearing instead would also discard a rewrite a PREVIOUS interceptor already produced — on
      // `tool:after` that rewrite is legitimate and the middleware applies it, so one broken
      // third-party handler would silently revert another extension's result shaping. The bus uses
      // the same helper on its own failure branches, so both layers agree.
      const rollback = snapshotInterceptorRewrite(event);
      try {
        return await handler(event, this.contexts.get(extensionId));
      } catch (err) {
        // Contained here rather than only at the bus: the bus isolates the throw but cannot say
        // *which* extension owns the handler, so the log row would name a pattern instead of the
        // extension a user can disable.
        //
        // Returning `undefined` keeps the chain going, but it is NOT an approval: the handler's
        // verdict is unknown, so the event carries `handlerError` and a fail-closed gate (the
        // `tool:before:*` tool gate) reads it as a deny. Without the flag a throwing gate silently
        // allowed every tool it matched.
        this.reportInterceptorFailure(extensionId, pattern, event.type, err);
        // Roll back THIS handler's partial writes; leave earlier interceptors' rewrites intact.
        rollback();
        event.handlerError = true;
        return undefined;
      }
    };
    byExtension.set(key, wrapped);
    return wrapped;
  }

  /** Report a throwing interceptor against the extension that registered it. */
  private reportInterceptorFailure(extensionId: string, pattern: string, eventType: string, err: unknown): void {
    const message = errorMessage(err);
    // Emitting is the record (the bridge writes one `agent:extension-error` row). The direct
    // `writeExtensionLog` here made every failure two rows with the same text — the exact duplicate
    // the observer and message-transform paths already removed.
    this.emitExtensionEvent("agent:extension-error", {
      extensionId,
      phase: "interceptor",
      error: `${pattern} (${eventType}): ${message}`,
    });
  }

  private async completeViaRuntime(extensionId: string, request: ExtensionLlmRequest): Promise<ExtensionLlmResult> {
    const runtime = this.options.getRuntime?.();
    if (!runtime) {
      throw new ExtensionLlmError(
        "no-adapter",
        `Extension "${extensionId}" cannot call a model: this extension host has no agent runtime attached.`
      );
    }
    // The RUN's signal (inside `runtime.complete`) and this incarnation's are independent owners of
    // the same request: passing ours in `request.signal` lets the host merge them instead of
    // choosing one (`request.signal ?? run signal`).
    const context = this.contexts.get(extensionId);
    const incarnation = context ? this.incarnationAborts.get(context)?.signal : undefined;
    const signal = mergeAbortSignals(request.signal, incarnation);
    return runtime.complete(extensionId, signal ? { ...request, signal } : request);
  }

  /** Build one activation's context — see {@link createExtensionContext}. */
  private createContext(
    api: ExtensionAPI,
    config?: ExtensionConfig,
    registrations?: ExtensionRegistrations
  ): ExtensionContext {
    return createExtensionContext(this.contextHost, api, config, registrations);
  }

  /**
   * Whether a registration may still land.
   *
   * The context IS the lease. Exactly one context per instance incarnation is registered on the
   * runner (`contexts`), disabling/destroying deletes it, and re-enabling hands the extension a NEW
   * context. A callback retained from a previous incarnation (a timer, a promise continuation, a
   * cached `ctx`) therefore holds a context that is no longer registered, and is refused — before
   * this, such a call re-created the tool/transformer after the panel said "disabled", with no path
   * to clean it up: `unregisterInstanceArtifacts` had already cleared the registrations list, so a
   * later disable could not even find it.
   *
   * Scope, precisely: the lease covers the **registration** surface and the **model** surface
   * (`register*`, `ctx.llm.complete`, `ctx.events.*`, `ctx.ui.*`, flush hooks). It cannot revoke a
   * capability the context handed out by value — `ctx.coreEnv`, `ctx.logger`, and the read-only
   * facts (`getMessages`, `getSystemPrompt`, `mode`, `signal`) stay callable, because they are the
   * environment and the agent, not this extension's registrations. A retained timer must not be the
   * only thing holding those, which is what the `isLive` checks above are for.
   */
  private isContextLive(context: ExtensionContext): boolean {
    return this.contexts.get(context.id) === context;
  }

  /**
   * Whether this extension id belongs to a core-shipped extension.
   *
   * Read from the API object (`builtin-origin.ts`), never from `order`: `BUILTIN_EXTENSION_ORDER` is
   * a value any extension may declare — the shipped `write-extension` skill recommends it — so it
   * cannot decide ownership. This is what lets a tool registration mark itself as "core's own" for
   * the rendering contract (built-in presentation table, compact folding) without letting a
   * third-party extension opt in and borrow a descriptor for a name it shadows.
   */
  private isBuiltinExtensionId(extensionId: string): boolean {
    const instance = this.extensions.find((entry) => entry.api.id === extensionId);
    return instance ? isBuiltinExtension(instance.api) : false;
  }

  /** Refuse a post-disable registration: one warning per revoke, then silence. */
  private refuseRegistration(extensionId: string, operation: string): void {
    if (this.refusedRegistrations.has(extensionId)) return;
    this.refusedRegistrations.add(extensionId);
    this.writeExtensionLog(
      "warn",
      extensionId,
      `${operation}() after the extension was disabled — ignored (the context it holds is no longer live)`
    );
  }

  /**
   * Publish extension logging as an `extension:log` event.
   *
   * `ctx.logger` is the extension author's surface, not a write path of its own: the row must be
   * produced by the same policy table as every other entry, so which categories are recorded stays
   * one decision. Falls back to console for a standalone runner (no bus, no log) — the case a
   * validation script builds.
   */
  private writeExtensionLog(level: LogLevel, extensionId: string, msg: string, category?: LogCategory): void {
    this.writeLogPayload({
      extensionId,
      level,
      message: msg,
      ...(category !== undefined ? { category } : {}),
    });
  }

  /**
   * A lifecycle-hook failure (`session:bootstrap` / `session:shutdown`).
   *
   * No extension owns it, so putting the hook name in `extensionId` produced
   * `[extension:session:bootstrap]` — a row that named an extension which does not exist and broke
   * any per-extension aggregation. `source: "lifecycle"` keeps the attribution truthful.
   */
  private writeLifecycleLog(level: LogLevel, hook: string, msg: string): void {
    this.writeLogPayload({ source: "lifecycle", hook, level, message: msg, category: "hooks" });
  }

  private writeLogPayload(payload: {
    extensionId?: string;
    source?: "lifecycle";
    hook?: string;
    level: LogLevel;
    message: string;
    category?: LogCategory;
  }): void {
    if (!this.options.eventBus) {
      // No agent wired (standalone runner): keep the pre-existing console behaviour, which prints
      // debug/info through `log` and never emits to stderr for a non-warning.
      const label =
        payload.source === "lifecycle"
          ? `lifecycle:${payload.hook ?? "hook"}`
          : `extension:${payload.extensionId ?? "unknown"}`;
      const message = `[${label}] ${payload.message}`;
      if (payload.level === "error") console.error(message);
      else if (payload.level === "warn") console.warn(message);
      else console.log(message);
      return;
    }
    // Reentrancy: the log sink runs on the same thread as this emit, so an extension that logs from
    // inside a log consumer would recurse. One nested frame is dropped, which is the same bound the
    // bus applies to observer failures.
    if (this.emittingExtensionLog) return;
    this.emittingExtensionLog = true;
    try {
      this.emitExtensionEvent("extension:log", payload);
    } finally {
      this.emittingExtensionLog = false;
    }
  }

  private resolveCoreEnv(): CoreEnv {
    // Prefer the explicitly injected provider; else the globally registered CoreEnv if present;
    // else a minimal non-throwing stub so extension construction never fails in hosts that
    // build an ExtensionRunner standalone (e.g. validation scripts).
    if (this.options.getCoreEnv) return this.options.getCoreEnv();
    if (hasCoreEnv()) return getEnv();
    return {
      rootPath: this.options.cwd ?? "",
      getPlatform: async () => "unknown",
      getArch: async () => "unknown",
      getEnv: async () => ({}),
      homedir: async () => "",
      fs: {
        readFile: async () => {
          throw new Error("CoreEnv not registered");
        },
        stat: async () => {
          throw new Error("CoreEnv not registered");
        },
        readdir: async () => {
          throw new Error("CoreEnv not registered");
        },
        writeFile: async () => {
          throw new Error("CoreEnv not registered");
        },
        mkdir: async () => {
          throw new Error("CoreEnv not registered");
        },
        exists: async () => {
          throw new Error("CoreEnv not registered");
        },
        remove: async () => {
          throw new Error("CoreEnv not registered");
        },
      },
      runCommand: async () => {
        throw new Error("CoreEnv not registered");
      },
      exec: async () => {
        throw new Error("CoreEnv not registered");
      },
      fetch: async () => {
        throw new Error("CoreEnv not registered");
      },
    };
  }

  /**
   * The extension-scoped configuration map exposed as `ctx.env`: string values from its
   * `ExtensionConfig.config` (non-strings are dropped, since the field is a string map).
   *
   * Deliberately NOT a process-environment snapshot: extensions that need the workspace environment
   * read `ctx.coreEnv.getEnv()` (async, runtime-agnostic), and handing every extension the host's
   * whole environment would be a capability no extension declared.
   */
  private extensionEnv(extConfig?: Record<string, unknown>): Record<string, string> {
    const env: Record<string, string> = {};
    if (extConfig) {
      for (const [key, value] of Object.entries(extConfig)) {
        if (typeof value === "string") env[key] = value;
      }
    }
    return env;
  }
}
