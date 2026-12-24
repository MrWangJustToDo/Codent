/**
 * CodentAgent — an instantiable agent runtime handle.
 *
 * Owns one {@link AgentRuntime} (env + model provider), one `AgentManager` bound to it,
 * and one `AgentSessionHost` (a local host over the manager, or a supplied remote host
 * for `--remote-session`). Create one per isolated runtime; a process may hold many that
 * do not share workspace or LLM state.
 *
 * `createSession` merges the runtime defaults into every session; `dispose` destroys the
 * runtime's sessions and releases the provider and environment.
 *
 * A session UI conventionally binds one live root session per runtime. `AgentManager` (and a
 * server catalog) can hold several roots; that one-root rule is a host/UI convention, not an
 * enforced invariant of the manager.
 */

import { flushUsageHistory } from "../agent/usage/usage-history-service.js";
import { createLocalAgentSessionHost } from "../agent-session/local-agent-session-host.js";
import { clearCoreEnv, peekCoreEnv } from "../env";
import { AgentManager } from "../managers/agent-manager.js";
import { createDirectModelProvider } from "../provider/model-provider.js";

import { AgentRuntime } from "./agent-runtime.js";

import type { AgentRuntimeOptions } from "./agent-runtime.js";
import type {
  AgentSessionCreateOptions,
  AgentSessionCreateResult,
  AgentSessionHost,
  AgentSessionListEntry,
} from "../agent-session/host-types.js";
import type { AgentSession } from "../agent-session/types.js";
import type { CoreEnv, ResolvedCoreEnv } from "../env";
import type { LoadedModelEntry } from "../models/config/models-config.js";
import type { ModelStyle } from "../models/types.js";
import type { ModelProvider } from "../provider/model-provider.js";

/**
 * What the runtime knows about models: the pipeline's entries (each with its selectable `models`, style and
 * connection). The **catalog**, not a selection — which model a session runs on belongs to that SESSION
 * (`SessionData.model`, the session snapshot), and "which entry" is per session too; the runtime only
 * supplies the list a session chooses from. `config` is deliberately dropped: hosts have no use for the
 * on-disk config, and it carries credentials.
 */
export type ModelCatalogRead = { entries: readonly LoadedModelEntry[] };

/** Workspace identity for validating an injected manager (remote envs can share a rootPath). */
function sameWorkspaceEnv(runtimeEnv: ResolvedCoreEnv, sourceEnv: CoreEnv, candidate: CoreEnv): boolean {
  const sourceRemote = sourceEnv.remote === true;
  const candidateRemote = candidate.remote === true;
  if (sourceRemote !== candidateRemote) return false;
  if (sourceRemote) {
    if (sourceEnv.remoteKey !== undefined || candidate.remoteKey !== undefined) {
      return sourceEnv.remoteKey === candidate.remoteKey;
    }
    // Without a server key, the host-supplied source env is the same identity discriminator
    // `sharedSessionOwnership` uses; the resolved runtime env is a fresh wrapper and never equal.
    return sourceEnv === candidate || runtimeEnv === candidate;
  }
  return runtimeEnv.rootPath === candidate.rootPath;
}

function describeEnv(env: CoreEnv): string {
  return env.remote === true ? `${env.rootPath} (remote${env.remoteKey ? ` ${env.remoteKey}` : ""})` : env.rootPath;
}

export interface CodentAgentOptions {
  /**
   * Workspace runtime (filesystem, shell, fetch). Required.
   *
   * TODO(core-init): this options type has no `providerMode`. The mode is a MODEL-provider concept,
   * and `CodentAgent.create` accepts `provider` only, so a host that builds the provider itself
   * (every host does) cannot declare "this provider is remote" — the mode travels back out of
   * `provider.getConnection()` and is re-read by `resolveModelConfigFromProvider`. Noted only
   * because the two names read alike: nothing here is inert, and the `mode` on the provider is the
   * single source.
   */
  env: CoreEnv;
  /** LLM plane. Omit for `--remote-session` (the agent loop runs server-side). */
  provider?: ModelProvider;
  /**
   * Convenience: build a direct provider from these fields. Ignored when `provider` is set, and
   * ignored when the injected manager carries its own runtime (that runtime already has a provider,
   * so the object built here would attach to nothing). Both cases are silent by contract.
   */
  // TODO(core-init): unused by every in-repo caller (each passes `provider`). Only
  // `validate:agent-runtime-instances` uses it. Kept as sugar.
  direct?: { model: string; style?: ModelStyle; baseURL?: string; apiKey?: string };
  /**
   * Human label for the runtime (defaults to the workspace root's basename).
   *
   * TODO(core-init): no production reader. It lands on `AgentRuntime.name`, whose only consumer is
   * `CodentAgent.getName()` — and no host calls that (only `validate:agent-runtime-instances`).
   * Kept as an embedder label for a process holding several runtimes; nothing logs it today.
   */
  name?: string;
  /** Advanced/test: inject a manager (must be bound to this runtime's env to isolate). */
  manager?: AgentManager;
  /**
   * Whether this runtime owns an **injected** manager's lifecycle (dispose destroys every root
   * agent on it). Default `false` for `options.manager` — the injector keeps ownership — and
   * `true` for the manager this runtime builds itself.
   */
  ownsManager?: boolean;
  /**
   * Whether this runtime owns the **runtime** it runs on (its env, and the provider it BUILT) for
   * dispose. Default `false` when a manager is injected (that runtime is borrowed and may be
   * shared), and `true` when this call built the runtime.
   *
   * The provider is a SEPARATE question: passing `provider` marks it as the caller's object, so a
   * borrowed provider survives `dispose` even under `ownsRuntime: true`. Use
   * {@link CodentAgentOptions.ownsProvider} to release one you built and handed in.
   */
  ownsRuntime?: boolean;
  /**
   * Whether {@link CodentAgent.dispose} may destroy the provider.
   *
   * Default: only a provider THIS call built (`direct`, with no `provider` given) and attached to
   * the runtime. A host that constructs its own provider and passes it takes ownership explicitly
   * with `ownsProvider: true` — and must NOT do that when the object is shared with another runtime
   * (ACP hands one provider to its boot runtime and every per-session runtime).
   */
  ownsProvider?: boolean;
  /** `--remote-session`: a remote AgentSessionHost; skips the local manager. */
  host?: AgentSessionHost;
  /**
   * The resolved model **catalog** — the result of ONE `loadModels(...)` call (or a synthesised single-entry
   * read for the flags/`.env` planes). The runtime carries it and never resolves it again, so two sessions
   * cannot disagree about which models exist and no read can re-fetch a provider. The active model/entry is
   * NOT here: it is the session's, and the list is what a session chooses from.
   *
   * Optional: a runtime with no model plane (tests, `--remote-session` handed no list) reports
   * `readModels()` as `undefined` rather than inventing a list.
   */
  models?: ModelCatalogRead;
  /** Optional host-owned, synchronously readable catalog (e.g. after editing models.json). */
  readModels?: () => ModelCatalogRead | undefined;
  /** Only local file catalogs can restore across provider planes. */
  restoreModelAcrossProviders?: boolean;
  resolveEnvModelInfo?: AgentRuntimeOptions["resolveEnvModelInfo"];
  /**
   * Whether this runtime owns the env lifecycle (dispose destroys it). Default `false` —
   * pass `true` only when this runtime built a local env; borrowed/remote envs must not be
   * destroyed by dispose (a remote `destroy()` tears down the server's CoreEnv).
   */
  ownsEnv?: boolean;
}

export class CodentAgent {
  private readonly runtime: AgentRuntime;
  private readonly manager?: AgentManager;
  /** Whether {@link dispose} destroys {@link manager}. An injected manager stays its owner's. */
  private readonly ownsManager: boolean;
  /**
   * Whether {@link dispose} closes the cached session handles on {@link host}. Independent of
   * manager ownership: an injected manager with an internally created local host still needs its
   * runtime-created handles released, while a host supplied by the caller stays the caller's.
   */
  private readonly ownsHost: boolean;
  /** Whether {@link dispose} destroys the runtime's provider/env. A borrowed runtime's stay. */
  private readonly ownsRuntime: boolean;
  /**
   * Whether {@link dispose} may destroy the runtime's provider.
   *
   * Separate from {@link ownsRuntime} on purpose: an injected `provider` is the caller's object (a
   * shared remote provider owns connections/timers), while the runtime around it may still be ours.
   */
  private readonly ownsProvider: boolean;
  /** Agent ids this runtime created, and therefore owns for disposal. */
  private readonly ownedSessionIds = new Set<string>();
  /** Retry bookkeeping: a failed `dispose()` must not destroy an already-released provider/env again. */
  private providerReleased = false;
  private envReleased = false;
  /** Guards {@link dispose} against re-running (double session destroy / env destroy). */
  private disposePromise: Promise<void> | undefined;
  /**
   * Set when {@link dispose} starts. A disposed handle must reject new work: a session created
   * afterwards is recorded in a set no teardown will ever read again (the loop already ran), so it
   * would live until the process exits.
   */
  private disposed = false;

  /**
   * The runtime's session host.
   *
   * Sessions created through {@link createSession} are recorded as owned and destroyed by
   * {@link dispose}. A direct `host.create()` bypasses that record: on a runtime that built its own
   * manager, `dispose()` also disposes the manager (and therefore every root agent on it), while a
   * remote-session host has no local manager to tear down. Use `createSession()` unless you own the
   * manager yourself.
   */
  readonly host: AgentSessionHost;

  private constructor(
    runtime: AgentRuntime,
    host: AgentSessionHost,
    manager: AgentManager | undefined,
    ownsManager: boolean,
    ownsHost: boolean,
    ownsRuntime: boolean,
    ownsProvider: boolean
  ) {
    this.runtime = runtime;
    this.host = host;
    this.manager = manager;
    this.ownsManager = ownsManager;
    this.ownsHost = ownsHost;
    this.ownsRuntime = ownsRuntime;
    this.ownsProvider = ownsProvider;
  }

  /**
   * Build a runtime from its env (+ provider) and a session host.
   *
   * Local/remote-env/remote-provider: owns a manager bound to the runtime.
   * remote-session: pass `host` and no provider (no local manager).
   */
  static async create(options: CodentAgentOptions): Promise<CodentAgent> {
    // Validate an injected manager BEFORE building a provider: the provider may be ours, and a
    // throw after construction used to leak it (never disposed, because no handle was returned).
    // `runCommand` resolves `env` internally; the runtime's resolved env is a fresh wrapper, so
    // remote-without-key identity must compare the HOST-supplied source env, not the wrapper.
    const injectedRuntime = options.manager?.runtime;
    if (injectedRuntime && !sameWorkspaceEnv(injectedRuntime.env, injectedRuntime.sourceEnv, options.env)) {
      throw new Error(
        `Injected AgentManager is bound to ${describeEnv(injectedRuntime.sourceEnv)}, not ${describeEnv(options.env)}.`
      );
    }
    const provider: ModelProvider | undefined =
      options.provider ??
      // `direct` is sugar for a provider THIS call builds. With an injected runtime the runtime
      // already carries its own provider, so building another one here would be an object nobody
      // attaches to anything (and `ownsProvider`'s identity check would then be false, leaving it
      // unowned). Skip it instead of creating it.
      (options.direct && !injectedRuntime ? createDirectModelProvider(options.direct) : undefined);
    const runtimeOptions: AgentRuntimeOptions = {
      env: options.env,
      ...(provider ? { modelProvider: provider } : {}),
      ...(options.name ? { name: options.name } : {}),
      ...(options.ownsEnv !== undefined ? { ownsEnv: options.ownsEnv } : {}),
      models: options.models,
      readModels: options.readModels,
      restoreModelAcrossProviders: options.restoreModelAcrossProviders,
      resolveEnvModelInfo: options.resolveEnvModelInfo,
    };
    // An injected manager already carries the runtime its agents actually use. Reusing it is the
    // only way `getEnv()` / the provider / the model catalog describe the same workspace as the
    // manager; constructing a second runtime here silently split those two planes.
    const runtime = injectedRuntime ?? new AgentRuntime(runtimeOptions);
    // Only a provider THIS call built (and attached to THIS runtime) may be destroyed by its
    // cleanup: `options.provider` is the caller's object (a shared remote provider owns
    // connections/timers), and `bindRuntime` can throw after it is attached. The identity check
    // matters when a manager carries its own runtime: `ownsRuntime` can still be true (this call
    // built nothing else) while `runtime.modelProvider` belongs to the injector.
    // A provider may only be destroyed by the handle that ATTACHED it to the runtime being disposed.
    // An explicit `ownsProvider: true` is therefore honoured only for that object, and ignored when
    // a manager carried its own runtime (ACP shares one provider across its boot runtime and every
    // session runtime — disposing one session must not destroy it).
    const attachedProvider = provider !== undefined && runtime.modelProvider === provider;
    const ownsProvider = attachedProvider && (options.ownsProvider ?? options.provider === undefined);
    // An injected manager built with `new AgentManager()` has no runtime and would keep using the
    // ambient env for every agent it creates. Bind it to the runtime this handle is built on, so
    // there is one workspace plane. No-op when it was already bound to this runtime; refuses a
    // second (different) binding and a manager that already created agents. Called INSIDE the try
    // below: it can throw (disposed / different runtime / already created agents), and a throw here
    // used to leave the provider and env this call built with nobody to release them.
    // A manager we build is ours to tear down if a later step here throws; an injected one belongs
    // to the injector (disposing it here would destroy every root agent another runtime is using).
    const ownsManager = options.ownsManager ?? options.manager === undefined;
    const ownsHost = options.host === undefined;
    // The RUNTIME is a different question: an injected `new AgentManager()` has no runtime, so this
    // call built one and owns its env; only an injected runtime (and its plane) is borrowed.
    // The provider is a THIRD question (`ownsProvider`) — passing one keeps it the caller's.
    const ownsRuntime = options.ownsRuntime ?? (options.manager === undefined || injectedRuntime === undefined);
    let manager: AgentManager | undefined;
    try {
      options.manager?.bindRuntime(runtime);
      manager = options.manager ?? (options.host ? undefined : new AgentManager(runtime));
      const host = options.host ?? createLocalAgentSessionHost({ manager: manager! });
      return new CodentAgent(runtime, host, manager, ownsManager, ownsHost, ownsRuntime, ownsProvider);
    } catch (error) {
      // `new AgentManager` starts the log extension and registers a PROCESS-EXIT hook; the runtime may
      // own a provider/env. A throw after either point used to leak both — the same failure the
      // provider path above already guards against.
      if (manager && ownsManager) {
        await manager.dispose().catch(() => undefined);
      }
      if (ownsProvider) {
        // Same gate as `dispose`: this call built the provider and attached it to this runtime.
        // Nested under `ownsRuntime` made an explicit `ownsProvider: true` inert on a borrowed
        // runtime.
        try {
          await runtime.modelProvider?.destroy?.();
        } catch {
          // Best-effort: the throw below is the caller's error.
        }
      }
      if (ownsRuntime && runtime.ownsEnv) {
        // Release the workspace this call created (only when the runtime owns it), with the same
        // registry clear `dispose()` performs.
        try {
          if (peekCoreEnv() === runtime.sourceEnv) clearCoreEnv();
          await runtime.env.destroy?.();
        } catch {
          // Best-effort.
        }
      }
      throw error;
    }
  }

  /** The runtime's workspace env (fs/shell/fetch), with defaults resolved. */
  getEnv(): ResolvedCoreEnv {
    return this.runtime.env;
  }

  /** The runtime's display name. */
  getName(): string {
    return this.runtime.name;
  }

  /** The runtime's workspace root. */
  getRootPath(): string {
    return this.runtime.rootPath;
  }

  /** The runtime's model provider (undefined for remote-session runtimes). */
  getModelProvider(): ModelProvider | undefined {
    return this.runtime.modelProvider;
  }

  /**
   * The runtime's current catalog; the selected entry/model is read from the session.
   */
  readModels(): ModelCatalogRead | undefined {
    return this.runtime.readModels();
  }

  /**
   * Create a root session through this runtime's host.
   *
   * The options are forwarded as given (the host owns builtins/alias mapping). Unlike a direct
   * {@link host.create}, the returned session is recorded as owned by this runtime and will be
   * destroyed by {@link dispose}.
   */
  async createSession(options: AgentSessionCreateOptions): Promise<AgentSessionCreateResult> {
    this.assertLive("createSession");
    const result = await this.host.create(options);
    // `dispose()` snapshots `ownedSessionIds` and starts tearing down. A create that was already
    // awaiting must not land in that snapshot's blind spot: when the manager is INJECTED
    // (`ownsManager === false`) nothing else will ever destroy it, so the session would outlive the
    // handle that created it (log sink, extensions, tool registry).
    if (this.disposed) {
      await this.host.destroy(result.session.id).catch(() => undefined);
      throw new Error("CodentAgent was disposed while a session was being created");
    }
    this.ownedSessionIds.add(result.session.id);
    return result;
  }

  /** Bind to a live agent id (root or subagent) of this runtime. */
  getSession(agentId: string): AgentSession | undefined {
    if (this.disposed) return undefined;
    return this.host.connect(agentId) ?? undefined;
  }

  /**
   * List live agents visible through this runtime's host. Local runtimes return their own
   * agents; a remote-session host returns the SERVER's catalog. Ownership for teardown is
   * tracked separately by {@link ownedSessionIds} (see {@link dispose}).
   */
  async listSessions(): Promise<AgentSessionListEntry[]> {
    if (this.disposed) return [];
    return await this.host.list();
  }

  /** Destroy one live agent (cascades to children). Inert after {@link dispose}. */
  async destroySession(agentId: string): Promise<void> {
    // Do not forget ownership before a successful destroy: a failed in-flight `dispose()` keeps the
    // id for retry, and dropping it here let the session escape every later cleanup.
    if (this.disposed) return;
    await this.host.destroy(agentId);
    this.ownedSessionIds.delete(agentId);
  }

  /** Reject work offered to a handle whose teardown already started. */
  private assertLive(operation: string): void {
    if (this.disposed) throw new Error(`CodentAgent has been disposed; cannot ${operation}`);
  }

  /**
   * Destroy every session this runtime created and release what it OWNS: the manager (only when
   * this runtime built it, not when one was injected), the provider and the environment. The env is
   * gated by {@link CodentAgentOptions.ownsRuntime} (default "no manager was injected" — an injected
   * runtime belongs to its injector) and `ownsEnv` further gates it; the provider is gated by
   * {@link CodentAgentOptions.ownsProvider} (default "built here from `direct` and attached to this
   * runtime"), so an injected provider survives even under `ownsRuntime: true`. Idempotent.
   *
   * When this runtime built the manager, disposing it also tears down any session that was created
   * by calling `host.create()` directly — that host is the runtime's own, and its log sink / extension
   * runner cannot outlive it. Use an injected manager when the host owns those sessions.
   *
   * Deliberately never calls `host.list()`: a remote host's catalog is the SERVER's live agents,
   * not this client's ownership. Enumerating and destroying it would delete other clients'
   * sessions (and the server's own agents) when a remote CLI exits or rebuilds its adapter.
   */
  async dispose(): Promise<void> {
    // From here on the handle accepts no new session: the teardown loop below enumerates a snapshot,
    // so a session created during (or after) it would never be destroyed.
    this.disposed = true;
    // Cache the in-flight teardown: a second caller must await the same completion, not observe
    // a half-finished shutdown because `disposed` was set before the first await. A FAILED teardown
    // drops the cache so a retry can finish the sessions that are still owned — keeping it meant a
    // transient failure made every later `dispose()` (and every owned agent) permanently stuck.
    if (!this.disposePromise) {
      const attempt = this.disposeInner();
      this.disposePromise = attempt;
      void attempt.catch(() => {
        if (this.disposePromise === attempt) this.disposePromise = undefined;
      });
    }
    return this.disposePromise;
  }

  private async disposeInner(): Promise<void> {
    const owned = [...this.ownedSessionIds];
    let firstError: unknown;
    for (const agentId of owned) {
      try {
        await this.host.destroy(agentId);
        // Only an actually-destroyed session stops being ours. Clearing up front made a failed
        // destroy look owned=false, so no retry could ever reach it again.
        this.ownedSessionIds.delete(agentId);
      } catch (error) {
        firstError ??= error;
      }
    }

    if (this.ownsHost) {
      try {
        // Release cached session handles before the agents/manager they observe are disposed.
        await this.host.closeAll?.();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (this.ownsManager) {
      try {
        // A local runtime owns the manager it built (sessions, log extension and its sinks).
        // Remote-session runtimes have no manager; an INJECTED manager belongs to the injector
        // (`ownsManager`), because disposing it destroys every root agent on it.
        await this.manager?.dispose();
      } catch (error) {
        firstError ??= error;
      }
    }

    // The provider and the env are separate questions: `ownsProvider` is the caller's object
    // defaulting to "this call built it and attached it to this runtime", while `ownsRuntime`/
    // `ownsEnv` govern the workspace. Nested release here made `ownsProvider: true` inert whenever
    // the runtime was borrowed.
    if (this.ownsProvider && !this.providerReleased) {
      try {
        await this.runtime.modelProvider?.destroy?.();
        this.providerReleased = true;
      } catch (error) {
        firstError ??= error;
      }
    }

    // Usage appends are fire-and-forget — a lost telemetry line must never break a run — so a clean
    // shutdown could return before the last records reached disk. Wait here, BEFORE the env (and its
    // fs) is released; a failed append was already swallowed by `record`.
    try {
      await Promise.race([
        flushUsageHistory(),
        // A remote `appendFile` that never settles must not hold `dispose()` open after every other
        // teardown stage has finished. Bounded and unref'd, so it cannot keep the process alive.
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
    } catch {
      // Best-effort: never turn a telemetry flush into a teardown failure.
    }

    if (this.ownsRuntime && this.runtime.ownsEnv && !this.envReleased) {
      try {
        // A host that followed the bootstrap sequence also called `registerCoreEnv(env)`.
        // Destroying the env without clearing the registry left `getEnv()` handing out a
        // torn-down workspace, and skipped the teardown hooks `clearCoreEnv` owns (background-job
        // reaping). Compare the SOURCE env: `runtime.env` is the resolved wrapper, a different
        // object, so an identity check against it never matched (dead code).
        if (peekCoreEnv() === this.runtime.sourceEnv) clearCoreEnv();
        await this.runtime.env.destroy?.();
        this.envReleased = true;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  /** @internal The owning manager (local runtimes only). */
  getManager(): AgentManager | undefined {
    return this.manager;
  }
}
