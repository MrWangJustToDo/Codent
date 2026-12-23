/**
 * AgentRuntime — one isolated runtime instance.
 *
 * Holds the environment (workspace fs/shell/fetch) and the model provider for a
 * single runtime. Agents, tools, and stores of one runtime resolve their env/provider
 * from it; a process may hold many runtimes (different workspaces / keys / local vs
 * remote) that do not share state. Non-tool code reads `runtime.env` /
 * `runtime.modelProvider`; tools read the run context's `coreEnv`.
 *
 * Internal: `CodentAgent` is the public constructor; the runtime is reached in-repo
 * via `dev.ts` for tests.
 */

import { basename } from "pathe";

import { resolveCoreEnv } from "../env";

import type { CoreEnv, ResolvedCoreEnv } from "../env";
import type { ResolveModelConfigInput } from "../models/config/model-connection.js";
import type { LoadedModelEntry } from "../models/config/models-config.js";
import type { ModelStyle } from "../models/types.js";
import type { ModelProvider } from "../provider/model-provider.js";

export interface AgentRuntimeOptions {
  /** Workspace runtime (filesystem, shell, fetch, platform). */
  env: CoreEnv;
  /** LLM plane for this runtime. Omitted in remote-session (the agent loop runs server-side). */
  modelProvider?: ModelProvider;
  /** Human label; defaults to the workspace root's basename. */
  name?: string;
  /**
   * Whether this runtime owns the env lifecycle. Default `false`: the host that built the
   * env (a borrowed remote env for `--remote-env` / `--remote-session`, or a host-supplied
   * env) owns it, so `dispose` must not destroy it — a remote env's `destroy()` POSTs a
   * destructive teardown to the server.
   */
  ownsEnv?: boolean;
  /**
   * The model catalog this runtime may run: one `loadModels(...)` read, carried on the runtime so
   * managers can answer "does this runtime offer model X?" without resolving anything again.
   *
   * `CodentAgent` also exposes it (`readModels()`); agents read it here when they adopt a model
   * they did not choose themselves (a resumed session's persisted model). Absent when the runtime
   * has no model plane, which makes such a selection trusted instead of checked.
   */
  models?: { entries: readonly LoadedModelEntry[]; restoreDefault?: { entryIndex: number; model: string } };
  /** Read a host-published catalog snapshot without filesystem or network I/O. */
  readModels?: () => AgentRuntimeOptions["models"];
  /** Allow restoring both direct and proxy entries from a local workspace catalog. */
  restoreModelAcrossProviders?: boolean;
  /** Host-supplied direct-model metadata fallback (no environment access in core). */
  resolveEnvModelInfo?: (model: string, style: ModelStyle) => ResolveModelConfigInput["modelInfo"];
}

export class AgentRuntime {
  readonly env: ResolvedCoreEnv;
  /**
   * The env as the host supplied it (before `resolveCoreEnv` copied it). Identity that must be
   * stable across runtimes — the remote session-ownership table — keys on this, not on `env`,
   * which is a fresh object per runtime.
   */
  readonly sourceEnv: CoreEnv;
  readonly modelProvider?: ModelProvider;
  readonly name: string;
  readonly rootPath: string;
  /** True when `dispose` may call `env.destroy()`. See {@link AgentRuntimeOptions.ownsEnv}. */
  readonly ownsEnv: boolean;
  /** The model catalog this runtime may run, when the host read one. See {@link AgentRuntimeOptions.models}. */
  private readonly initialModels: AgentRuntimeOptions["models"];
  private readonly readHostModels?: AgentRuntimeOptions["readModels"];
  readonly restoreModelAcrossProviders: boolean;

  readonly resolveEnvModelInfo?: AgentRuntimeOptions["resolveEnvModelInfo"];

  constructor(options: AgentRuntimeOptions) {
    // Resolve defaults once so tools read a fully-formed env off the runtime.
    this.env = resolveCoreEnv(options.env);
    this.sourceEnv = options.env;
    this.modelProvider = options.modelProvider;
    // The workspace root is the env's: an option here could only rename a display value while the
    // tools kept using `env.rootPath`, which is a trap rather than a feature.
    this.rootPath = this.env.rootPath;
    this.name = options.name?.trim() || basename(this.rootPath) || "agent";
    this.ownsEnv = options.ownsEnv ?? false;
    this.initialModels = options.models;
    this.readHostModels = options.readModels;
    this.restoreModelAcrossProviders = options.restoreModelAcrossProviders ?? false;
    this.resolveEnvModelInfo = options.resolveEnvModelInfo;
  }

  readModels(): AgentRuntimeOptions["models"] {
    return this.readHostModels ? this.readHostModels() : this.initialModels;
  }
}
