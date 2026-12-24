import { getEnv, hasCoreEnv } from "../../env";
import { mergeAbortSignals } from "../../runtime-types/abort.js";
import { errorMessage } from "../../utils/errors.js";
import { createAgentEventBus, isInterceptorTimedOut, snapshotInterceptorRewrite } from "../agent-event-bus";
import { compareDispatchRank } from "../dispatch-order.js";

import { isBuiltinExtension } from "./builtin-origin.js";
import { BusExtensionEventBus } from "./bus-extension-event-bus.js";
import { EXTENSION_CALLBACK_TIMEOUT_MS, withCallbackTimeout } from "./callback-timeout.js";
import { createExtensionContext, type ContextFactoryHost } from "./context-factory.js";
import { ExtensionLifecycleEngine, type ExtensionLifecycleHost } from "./extension-lifecycle.js";
import { ExtensionLlmError } from "./extension-llm-error.js";
import { createExtensionUiBridge } from "./extension-ui-bridge.js";
import { INTERCEPTOR_HOOK_HELP, isInterceptorHook } from "./interceptor-hooks.js";
import { MessageTransformerRegistry } from "./message-transformer-registry.js";
import { createObserverSurface } from "./observer-surface.js";
import { scopeExtensionOwnerId } from "./owner-id.js";
import { releaseExtensionRegistrations } from "./registration-ledger.js";
import { ExtensionRegistrationStacks } from "./registration-stacks.js";
import { ExtensionTurnContext } from "./turn-context.js";

import type { DispatchRank } from "../dispatch-order.js";
import type { PendingExtensionNotice } from "./default-extension-ui.js";
import type { ExtensionUiBridge } from "./extension-ui-bridge.js";
import type {
  ExtensionInstance,
  ExtensionTeardownHooks,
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
    options?: { followIncumbent?: boolean; followName?: boolean }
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
   * Scoped unified event bus backing extension interception and telemetry. Lifecycle failures
   * (`agent:extension-error`) and `ctx.logger`/turn-context output (`extension:log`) ride it;
   * defaults to a standalone bus for hosts that build an {@link ExtensionRunner} without an agent.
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
  /** Per-name tool/command registrations, with owner and rank. */
  private readonly stacks = new ExtensionRegistrationStacks();
  /** One warning per (extension, event) for a subscription outside the observable set. */
  private readonly warnedInvalidObservable = new Set<string>();
  /** Guards `writeExtensionLog` against a log consumer that itself logs. */
  private emittingExtensionLog = false;
  /** Contexts already warned for a post-disable registration (one row per revoked incarnation). */
  private refusedRegistrationWarnings = new WeakSet<object>();
  private reportingObserverFailure = false;
  /**
   * Wrapped interceptor per (handler, extension). `ctx.events.off(handler)` must unregister the
   * wrapper that was actually registered, not the caller's original function.
   */
  private interceptorWrappers = new WeakMap<object, Map<string, EventInterceptor<InterceptableEvent>>>();
  private destroyAllPromise?: Promise<void>;
  /** Per-extension model-message transform. The registry owns the map and ordering. */
  private readonly messageTransformers: MessageTransformerRegistry;
  private readonly eventBus: BusExtensionEventBus;
  /** Raw scoped bus (interception + telemetry) behind the extension-facing facade. */
  private readonly rawBus: AgentEventBus;
  /** Per-extension view of the shared UI plus the context snapshot. */
  private readonly uiBridge: ExtensionUiBridge;
  private readonly options: ExtensionRunnerOptions;
  /** Lifecycle state machine: load / activate / toggle / destroy, one record per extension. */
  private readonly lifecycle: ExtensionLifecycleEngine;
  /** Operations the context factory builds an extension's `ctx` from (narrow interface, not `this`). */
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
      reportFailure: (extensionId, err, source) => this.reportUiFailure(extensionId, err, source),
    });

    this.messageTransformers = new MessageTransformerRegistry({
      reportTransformerFailure: (extensionId, err) => this.reportTransformerFailure(extensionId, err),
      getContext: (ownerId) => this.lifecycle.contextFor(ownerId),
      timeoutMs: () => this.callbackTimeoutMs,
    });

    this.turnContextSections = new ExtensionTurnContext({
      getSessionId: () => this.options.getRuntime?.()?.sessionId() ?? null,
      getContext: (extensionId) => this.lifecycle.contextFor(extensionId),
      emitBeforeAgentStart: async (event) => {
        // Awaited: handler warmup finishes before the first model call; rejections are contained.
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
      isLive: (context) => this.lifecycle.isContextLive(context),
      refuse: (context, operation) => this.refuseRegistration(context, operation),
      rankOf: (extensionId) => this.lifecycle.rankOf(extensionId),
      registerTool: (extensionId, ownerId, def, rank) => {
        // Captured before the replace-by-owner registration so a host refusal can restore it.
        const previous = this.stacks.ownedTool(ownerId, def.name);
        this.stacks.registerTool(ownerId, def, rank);
        try {
          // The rank travels with the registration; the host's authoritative tool stack cannot see
          // the extension's own order. `ownerId` is incarnation-scoped so an old tail's cleanup
          // cannot remove the replacement incarnation's same-named tool.
          this.options.onRegisterTool?.(def, ownerId, rank, this.isBuiltinExtensionId(extensionId));
        } catch (error) {
          // The host refused the registration. Put the previous entry back and let the failure surface.
          if (previous) this.stacks.registerTool(ownerId, previous.def, previous.rank);
          else this.stacks.removeTool(def.name, ownerId);
          throw error;
        }
        // Activation publishes one catalog after ALL tools are in; a runtime registration publishes
        // immediately.
        if (!this.lifecycle.isActivating(extensionId)) {
          this.runHostCallback(
            "onToolRegistrationComplete",
            () => this.options.onToolRegistrationComplete?.(),
            extensionId
          );
        }
      },
      registerToolOutputDecorator: (extensionId, ownerId, toolName, decorator, options) => {
        const scopedOwnerId = scopeExtensionOwnerId(this.options.agentId ?? "standalone", ownerId);
        return (
          this.options.onRegisterToolOutputDecorator?.(toolName, decorator, scopedOwnerId, options) ??
          (() => this.options.onRemoveToolOutputDecoratorOwner?.(scopedOwnerId))
        );
      },
      registerCommand: (extensionId, ownerId, cmd, rank) => {
        const displaced = this.stacks.registerCommand(ownerId, cmd, rank);
        if (displaced) {
          this.writeExtensionLog(
            "warn",
            extensionId,
            `Command "/${cmd.name}" is already registered by "${displaced}" — dispatch order decides which runs`
          );
        }
        // Notified only when this registration is the live one.
        if (this.stacks.commandOwner(cmd.name) === ownerId) this.options.onRegisterCommand?.(cmd);
      },
      registerInterceptor: (extensionId, eventType, handler, rank) => {
        if (typeof handler !== "function") {
          this.writeExtensionLog(
            "warn",
            extensionId,
            `Ignored an interceptor for "${eventType}" whose handler is not a function.`
          );
          return () => undefined;
        }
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
        if (typeof handler !== "function") {
          this.writeExtensionLog(
            "warn",
            extensionId,
            `Ignored events.off for "${eventType}" whose handler is not a function.`
          );
          return undefined;
        }
        return this.eventBus.off(
          eventType,
          this.wrapInterceptor(extensionId, eventType, handler as EventInterceptor<InterceptableEvent>)
        );
      },
      registerContextProvider: (extensionId, provider, rank) =>
        this.turnContextSections.register(extensionId, provider, rank),
      registerMessageTransformer: (extensionId, ownerId, transformer, rank) => {
        this.messageTransformers.register(ownerId, extensionId, transformer, rank);
      },
      disposeMessageTransformer: (_extensionId, ownerId, transformer) =>
        this.messageTransformers.dispose(ownerId, transformer),
      eventBus: {
        intercept: (event) => this.eventBus.intercept(event),
        hasInterceptors: (type) => this.eventBus.hasInterceptors(type),
      },
      observerSurface: (extensionId, registrations, getContext) =>
        this.createObserverSurface(extensionId, registrations, getContext),
      ui: (extensionId, registrations, getContext) => this.wrapUi(extensionId, registrations, getContext),
    };

    const host: ExtensionLifecycleHost = {
      createContext: (api, config, registrations) => this.createContext(api, config, registrations),
      emitExtensionError: (extensionId, phase, error) =>
        this.emitExtensionEvent("agent:extension-error", { extensionId, phase, error }),
      writeExtensionLog: (level, extensionId, message, category) =>
        this.writeExtensionLog(level, extensionId, message, category),
      runHostCallback: (label, run, extensionId) => this.runHostCallback(label, run, extensionId),
      onExtensionStateChanged: (extensionId) => this.options.onExtensionStateChanged?.(extensionId),
      onExtensionDisabled: (extensionId, notice) => this.options.onExtensionDisabled?.(extensionId, notice),
      onExtensionEnabled: (extensionId) => this.options.onExtensionEnabled?.(extensionId),
      onToolRegistrationBatchComplete: () => this.options.onToolRegistrationBatchComplete?.(),
      unregisterArtifacts: (_extensionId, registrations) => this.unregisterIncarnationArtifacts(registrations),
      clearUiOwner: (extensionId) => this.uiBridge.clearOwner(extensionId),
      clearNotices: (extensionId) => this.turnContextSections.clearNotices(extensionId),
      setDisabledNotice: (extensionId, notice) => this.turnContextSections.setDisabledNotice(extensionId, notice),
      setEnabledNotice: (extensionId, notice, sectionNames) =>
        this.turnContextSections.setEnabledNotice(extensionId, notice, sectionNames),
      hasDisabledNotice: (extensionId) => this.turnContextSections.hasDisabledNotice(extensionId),
      snapshotDisabledNotices: (extensionId) => this.turnContextSections.snapshotDisabledNotices(extensionId),
      captureDisabledNotices: (extensionId, snapshot) =>
        this.turnContextSections.captureDisabledNotices(extensionId, snapshot),
      applyDisabledNotices: (extensionId, genericNotice, custom, sectionNotices) =>
        this.turnContextSections.applyDisabledNotices(extensionId, genericNotice, custom, sectionNotices),
      hasContextProvider: (extensionId) => this.turnContextSections.hasProvider(extensionId),
    };
    this.lifecycle = new ExtensionLifecycleEngine(host, this.callbackTimeoutMs);
  }

  /** Emit one of this runner's own facts through the funnel when the host supplied one. */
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

  /** Run a host reporting callback without letting a host defect change extension state. */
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

  hasMessageTransformers(): boolean {
    return this.messageTransformers.has();
  }

  async applyMessageTransformers(ctx: MessageTransformContext): Promise<ModelMessage[]> {
    return this.messageTransformers.apply(ctx);
  }

  private reportTransformerFailure(extensionId: string, err: unknown): void {
    this.emitExtensionEvent("agent:extension-error", {
      extensionId,
      phase: "message-transform",
      error: errorMessage(err),
    });
  }

  getUI(): ExtensionUI {
    return this.uiBridge.ui;
  }

  getUISlots(): Readonly<Record<string, Record<string, ExtensionRenderPayload>>> {
    return this.uiBridge.getSlots();
  }

  drainUINotices(): PendingExtensionNotice[] {
    return this.uiBridge.drainNotices();
  }

  clearUISlots(): void {
    this.uiBridge.clearAll();
  }

  clearSessionNotices(): void {
    this.turnContextSections.clearAllNotices();
  }

  /**
   * Wrap the shared UI for a single extension so render slots are attributed to that extension
   * (used to clear its slots when it is disabled).
   */
  private wrapUi(
    ownerId: string,
    registrations?: ExtensionRegistrations,
    getContext?: () => ExtensionContext
  ): ExtensionUI {
    return this.uiBridge.wrap(
      ownerId,
      registrations,
      getContext ? () => this.lifecycle.isContextLive(getContext()) : undefined,
      (operation) => {
        const context = getContext?.();
        if (context) this.refuseRegistration(context, operation);
      }
    );
  }

  /** Build the observer half of one extension's event surface. */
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
        getContext: () => this.lifecycle.contextFor(ownerId),
        ...(getContext
          ? {
              isLive: () => this.lifecycle.isContextLive(getContext()),
              onRefused: (operation) => this.refuseRegistration(getContext(), operation),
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
    const message = eventType ? `${eventType}: ${errorMessage(err)}` : errorMessage(err);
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

  /** Emit `session:bootstrap` to registered interceptors (awaited, bounded, contained). */
  async emitSessionBootstrap(cwd: string, agentId: string): Promise<void> {
    const sessionId = this.options.getRuntime?.()?.sessionId() ?? null;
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
      this.writeLifecycleLog("warn", "session:bootstrap", errorMessage(error));
    });
  }

  /** Emit `session:shutdown` to registered interceptors before teardown (awaited, bounded). */
  async emitSessionShutdown(agentId: string): Promise<void> {
    const sessionId = this.options.getRuntime?.()?.sessionId() ?? null;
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

  /** The extension tools this runner still holds, one per name (highest rank wins). */
  getTools(): ExtensionToolDefinition[] {
    return this.stacks.allTools();
  }

  getCommands(): ExtensionCommand[] {
    return this.stacks.allCommands();
  }

  getTool(name: string): ExtensionToolDefinition | undefined {
    return this.stacks.tool(name);
  }

  async collectBeforeAgentStart(prompt: string, agentId: string): Promise<ExtensionPromptAppends> {
    return this.turnContextSections.collect(prompt, agentId);
  }

  async loadExtension(api: ExtensionAPI, config?: ExtensionConfig): Promise<ExtensionInstance> {
    return this.lifecycle.loadExtension(api, config);
  }

  /**
   * Tear one instance's incarnation down (flush + deactivate + release artifacts). It leaves the
   * instance loaded, keeps its rank and sends no notification.
   */
  async destroyExtension(instance: ExtensionInstance, hooks?: ExtensionTeardownHooks): Promise<void> {
    return this.lifecycle.destroyExtension(instance, hooks);
  }

  async destroyAll(): Promise<void> {
    if (this.destroyAllPromise) return this.destroyAllPromise;
    const clear = () => {
      this.stacks.clear();
      this.turnContextSections.clear();
      this.messageTransformers.clearAll();
      this.uiBridge.clearAll();
      this.warnedInvalidObservable.clear();
      this.refusedRegistrationWarnings = new WeakSet();
      this.interceptorWrappers = new WeakMap();
    };
    const attempt = Promise.resolve(this.lifecycle.destroyAll(clear)).finally(() => this.uiBridge.dispose());
    this.destroyAllPromise = attempt;
    return attempt;
  }

  /** Read-only snapshot of loaded extensions for management commands, in dispatch order. */
  getExtensionInfos(): ExtensionInfo[] {
    return this.lifecycle
      .instances()
      .slice()
      .sort((a, b) => compareDispatchRank(this.rankOf(a.api.id), this.rankOf(b.api.id)))
      .map((instance) => {
        const registrations = this.lifecycle.registrationsOf(instance.api.id);
        return {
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
          tools: registrations ? [...registrations.tools] : [],
          commands: Array.from(registrations?.commands ?? []).map((name) => {
            const own = this.stacks.ownerCommand(name, registrations?.ownerId ?? instance.api.id);
            return {
              name,
              hasOptions: Boolean(own?.getOptions),
              description: own?.description ?? "",
            };
          }),
        };
      });
  }

  private rankOf(id: string): DispatchRank {
    return this.lifecycle.rankOf(id);
  }

  /**
   * Enable or disable an extension at runtime. A disable with failed resource cleanup returns
   * `ok: false` with a diagnostic, but still revokes dispatch and releases the toggle guard.
   */
  async setEnabled(id: string, enabled: boolean): Promise<{ ok: boolean; message: string }> {
    return this.lifecycle.setEnabled(id, enabled);
  }

  /**
   * Unregister one incarnation's artifacts (tools/commands + every ledger surface) by identity, so
   * a superseded late tail cannot touch the newer owner's resources.
   */
  private unregisterIncarnationArtifacts(registrations: ExtensionRegistrations): void {
    const ownerId = registrations.ownerId;
    releaseExtensionRegistrations(registrations, {
      removeTool: (name) => {
        this.stacks.removeTool(name, ownerId);
        this.options.onUnregisterTool?.(name, ownerId);
      },
      afterTools: (hadTools) => {
        if (hadTools) this.options.onToolRegistrationBatchComplete?.();
      },
      removeCommand: (name) => {
        const { live } = this.stacks.removeCommand(name, ownerId);
        if (live === undefined) {
          this.options.onUnregisterCommand?.(name);
        } else {
          this.options.onRegisterCommand?.(live);
        }
      },
      clearMessageTransformer: (owner) => this.messageTransformers.clearOwner(owner),
    });
  }

  /** The live context of an active extension, for dispatch sites outside the runner. */
  contextFor(extensionId: string): ExtensionContext | undefined {
    return this.lifecycle.contextFor(extensionId);
  }

  /** The live context that owns a registered command (commands are dispatched by the session). */
  contextForCommand(name: string): ExtensionContext | undefined {
    const owner = this.stacks.commandOwner(name);
    return owner === undefined ? undefined : this.lifecycle.contextFor(owner);
  }

  /** Wrap an interceptor so it receives the extension's live context as its second argument. */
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
    const key = `${extensionId}\0${pattern}`;
    const existing = byExtension.get(key);
    if (existing) return existing;
    const wrapped: EventInterceptor<InterceptableEvent> = async (event) => {
      const rollback = snapshotInterceptorRewrite(event);
      try {
        return await handler(event, this.lifecycle.contextFor(extensionId));
      } catch (err) {
        // The bus already timed this handler out (rolled back, set `skip` + `handlerError`);
        // ignore the abandoned handler's late rejection so it cannot undo that verdict.
        if (isInterceptorTimedOut(event)) return undefined;
        this.reportInterceptorFailure(extensionId, pattern, event.type, err);
        rollback();
        event.handlerError = true;
        return undefined;
      }
    };
    byExtension.set(key, wrapped);
    return wrapped;
  }

  private reportInterceptorFailure(extensionId: string, pattern: string, eventType: string, err: unknown): void {
    this.emitExtensionEvent("agent:extension-error", {
      extensionId,
      phase: "interceptor",
      error: `${pattern} (${eventType}): ${errorMessage(err)}`,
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
    const incarnationSignal = this.lifecycle.leaseAbortSignal(extensionId);
    const signal = mergeAbortSignals(request.signal, incarnationSignal);
    return runtime.complete(extensionId, signal ? { ...request, signal } : request);
  }

  private createContext(
    api: ExtensionAPI,
    config?: ExtensionConfig,
    registrations?: ExtensionRegistrations
  ): ExtensionContext {
    return createExtensionContext(this.contextHost, api, config, registrations);
  }

  isBuiltinExtensionId(extensionId: string): boolean {
    const instance = this.lifecycle.instanceOf(extensionId);
    return instance ? isBuiltinExtension(instance.api) : false;
  }

  /** Refuse a post-disable registration: one warning per revoked incarnation, then silence. */
  private refuseRegistration(context: ExtensionContext, operation: string): void {
    if (this.refusedRegistrationWarnings.has(context)) return;
    this.refusedRegistrationWarnings.add(context);
    this.writeExtensionLog(
      "warn",
      context.id,
      `${operation}() after the extension was disabled — ignored (the context it holds is no longer live)`
    );
  }

  private writeExtensionLog(level: LogLevel, extensionId: string, msg: string, category?: LogCategory): void {
    this.writeLogPayload({
      extensionId,
      level,
      message: msg,
      ...(category !== undefined ? { category } : {}),
    });
  }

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
    if (!this.options.emitEvent && !this.options.eventBus) {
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
    if (this.emittingExtensionLog) return;
    this.emittingExtensionLog = true;
    try {
      this.emitExtensionEvent("extension:log", payload);
    } finally {
      this.emittingExtensionLog = false;
    }
  }

  private resolveCoreEnv(): CoreEnv {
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
