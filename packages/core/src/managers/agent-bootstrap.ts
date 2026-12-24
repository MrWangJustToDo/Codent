/**
 * Root-agent bootstrap: documentation, skills, MCP/memory resources and the extension host.
 *
 * This used to be one long branch in `agent-factory` with two independent extension counters. The
 * counters disagreed with each other: some loaders incremented "active" without reading the
 * instance state, others read the state but never incremented "failed". The report below is the
 * single accounting point, so `attempted === active + disabled + failed` is an invariant rather than a hope.
 */

import { CODE_MODE_LAZY_TOOL_NAMES, CODE_MODE_TOOL_NAMES, createCodeModeExtension } from "../agent/code-mode";
import { createCommitAttributionExtension } from "../agent/commit-attribution/extension.js";
import { createComputerUseExtension } from "../agent/computer-use/extension.js";
import { ExtensionLoader, ExtensionRunner, getDefaultExtensionDirs } from "../agent/extension";
import { BUILTIN_EXTENSION_IDS } from "../agent/extension/builtin-ids.js";
import { markBuiltinExtension } from "../agent/extension/builtin-origin.js";
import { readExtensionSummary } from "../agent/extension/extension-summary.js";
import { normalizeExtensionApi } from "../agent/extension/loader.js";
import { createHooksExtension } from "../agent/hooks/extension.js";
import { createImageGenerationExtension } from "../agent/image-generation/extension.js";
import { createJobsExtension } from "../agent/jobs/extension.js";
import { createLspExtension } from "../agent/lsp";
import { createMcpExtension, mcpConfigFromServers, type McpElicitHook, type McpExtensionConfig } from "../agent/mcp";
import { McpManager } from "../agent/mcp/manager.js";
import { createMemoryExtension } from "../agent/memory/extension.js";
import { MemoryManager } from "../agent/memory/memory-manager.js";
import { loadAgentDoc } from "../agent/prompt/agent-doc-loader.js";
import { BUILTIN_SKILLS } from "../agent/skills/builtin";
import { createSkillsExtension } from "../agent/skills/extension.js";
import { SkillRegistry, type SkillDirectory } from "../agent/skills/skill-registry.js";
import { createTaskTool } from "../agent/subagent/task-tool.js";
import { BUILTIN_TOOL_NAMES } from "../agent/tools/catalog/tool-names.js";
import { imageGenerationHostReason, readSelectedImageEndpoint } from "../models/config/image-models-config.js";
import { errorMessage } from "../utils/errors.js";

import type { LspManager } from "../agent/lsp/lsp-manager.js";
import type { ResolvedCoreEnv } from "../env";
import type { AgentManager } from "./agent-manager.js";
import type { ManagedAgent, ManagedAgentConfig } from "./managed-agent.js";
import type { AgentEventPayloadMap, SessionDiagnosticArea } from "../runtime-types/agent-event-payloads.js";
import type { TelemetryEventType } from "../runtime-types/agent-events.js";
import type { AnyServerTool } from "@tanstack/ai";

/** Phases a bootstrap-time extension failure can be attributed to. */
type AgentExtensionErrorPhase = "load" | "config" | "disk";

export interface BootstrapExtensionFailure {
  /** Extension id when known, otherwise the load site label. */
  id: string;
  error: string;
}

export interface BootstrapExtensionReport {
  attempted: number;
  active: number;
  /** Loaded but deliberately disabled by configuration (`enabled: false`). Not a failure. */
  disabled: number;
  /** Which ones, and why each reported itself inactive — a bare count left the timeline unexplained. */
  disabledExtensions: Array<{ id: string; reason?: string }>;
  failed: number;
  failures: BootstrapExtensionFailure[];
}

export interface BootstrapReport {
  extensions: BootstrapExtensionReport;
  doc?: { source: string; length: number; importNotices: string[] };
  skills?: { count: number };
  memory?: { enabled: boolean };
}

export function createBootstrapReport(): BootstrapReport {
  return { extensions: { attempted: 0, active: 0, disabled: 0, disabledExtensions: [], failed: 0, failures: [] } };
}

/** Account for a loader result. Fail-open activation errors count as failures. */
export function recordExtensionResult(
  report: BootstrapReport,
  label: string,
  instance: { id?: string; state: string; error?: { message?: string }; inactiveReason?: string }
): boolean {
  const extensions = report.extensions;
  extensions.attempted += 1;
  if (instance.state === "active") {
    extensions.active += 1;
    return true;
  }
  // A deliberately disabled extension (`enabled: false`) is not a failure. It is also not active,
  // so it needs its own bucket: `attempted === active + failed` is the report's stated invariant,
  // and silently dropping it made the summary read "1/2 extensions active" with no explanation
  // (the user sees an extension vanish). Counting it as `failed` put an `error: "unknown"` row in
  // a healthy workspace.
  if (instance.state === "inactive") {
    extensions.disabled += 1;
    extensions.disabledExtensions.push({
      id: instance.id ?? label,
      ...(instance.inactiveReason !== undefined ? { reason: instance.inactiveReason } : {}),
    });
    return false;
  }
  extensions.failed += 1;
  extensions.failures.push({
    id: instance.id ?? label,
    error: instance.error?.message ?? "unknown",
  });
  return false;
}

/** Account for a load that threw before producing an instance (disk/config/builtin factory). */
export function recordExtensionError(report: BootstrapReport, label: string, error: unknown): void {
  const extensions = report.extensions;
  extensions.attempted += 1;
  extensions.failed += 1;
  extensions.failures.push({ id: label, error: errorMessage(error) });
}

export interface AgentBootstrapOptions {
  managed: ManagedAgent;
  config: ManagedAgentConfig;
  env: ResolvedCoreEnv;
  rootPath: string;
  manager: AgentManager;
  getDefaultSkillDirs: (env?: ResolvedCoreEnv) => Promise<SkillDirectory[]>;
  /**
   * Answers MCP `elicitation/create` requests (from `ManagedAgentConfig.mcpElicit`). Absent ⇒ the
   * MCP client advertises no `elicitation` capability, which is the truth for a host with no UI.
   */
  mcpElicit?: McpElicitHook;
  /** Manager teardown check (a disposed manager cancels further bootstrap side effects). */
  isCancelled?: () => boolean;
}

/**
 * The object form of a `boolean | object` config knob, or `undefined` when it is a boolean/absent.
 *
 * Every built-in extension option accepts `false` to disable and an object to configure; the
 * `typeof x === "object" && x !== null` spelling was copied seven times in this file.
 */
function configObject<T>(value: T | boolean | undefined): T | undefined {
  return typeof value === "object" && value !== null ? value : undefined;
}

export class AgentBootstrap {
  constructor(private readonly deps: AgentBootstrapOptions) {}

  /**
   * Bootstrap runs before the agent is registered, so every fact it records must be an event.
   *
   * Three carriers cover all of it: a degraded-but-not-fatal step (`session:diagnostic`),
   * a failure the extension runner cannot see yet (module load / factory throw →
   * `agent:extension-error`), and the aggregated report (`session:bootstrap-summary`).
   */
  private emitEvent<T extends TelemetryEventType>(type: T, payload: AgentEventPayloadMap[T]): void {
    this.deps.managed.emitEvent(type, payload);
  }

  /**
   * A bootstrap step that degraded but did not fail.
   *
   * Level stays at the diagnostic default (`warn`): the policy owns the scale, and every caller here
   * is reporting something the user would otherwise never learn (a doc that did not load, a memory
   * store that stayed empty).
   */
  private warnBootstrap(area: SessionDiagnosticArea, message: string): void {
    this.emitEvent("session:diagnostic", { area, message, level: "warn" });
  }

  /**
   * A failure the extension runner cannot report yet (module import, factory throw, activate before
   * the instance exists).
   *
   * `extensionId` is optional on purpose: a file that failed to import has no id yet, and inventing
   * one ("disk"/"config") put a sentinel where the formatter prints an extension name. The phase
   * already says where it happened.
   */
  private extensionError(phase: AgentExtensionErrorPhase, error: string, extensionId?: string): void {
    this.emitEvent("agent:extension-error", {
      phase,
      error,
      ...(extensionId ? { extensionId } : {}),
    });
  }

  private assertNotCancelled(): void {
    if (this.deps.isCancelled?.() === true) throw new Error("Agent build cancelled: its manager was disposed");
  }

  async bootstrapRoot(): Promise<BootstrapReport> {
    const report = createBootstrapReport();
    this.assertNotCancelled();
    await this.loadDocumentation(report);
    this.assertNotCancelled();
    // Base tools exist independently of any resource or extension: `task` was seeded by the skills
    // loader, which made a core delegation tool look like it depended on `config.skills`.
    this.seedBaseTools();
    // Resources are constructed by the loader that consumes them (inside `loadExtensions`), so the
    // `config.skills` / `config.memory` / `config.mcp` gate exists once — beside the extension it
    // enables — instead of once here and again there.
    await this.loadExtensions(report);
    this.logSummary(report);
    return report;
  }

  /** Seed the built-in tools that belong to the base toolset rather than to a feature. */
  private seedBaseTools(): void {
    const { managed } = this.deps;
    // Through the service, not a direct record write: `task` must exist in the registry's stacks
    // from the same moment the record has it (approval, presentation and the catalog all read the
    // registry, and waiting for a later `useTools` left them disagreeing).
    managed.toolService.seedTool(
      BUILTIN_TOOL_NAMES.task,
      createTaskTool({ parentAgentId: managed.id, manager: this.deps.manager })
    );
  }

  private async loadDocumentation(report: BootstrapReport): Promise<void> {
    const { managed, config, env, rootPath } = this.deps;
    const docResult = await loadAgentDoc({
      rootPath,
      filenames: config.agentDocFilenames,
      loadOverride: config.agentDocLoadOverride !== false,
      env,
    });

    let length = 0;
    if (docResult.content) {
      const instructions = docResult.overrideContent
        ? `${docResult.content}\n\n## Local Override\n\n${docResult.overrideContent}`
        : docResult.content;
      length = instructions.length;
      managed.setAgentDocContent(instructions, docResult.source);
    } else if (docResult.readErrors?.length) {
      // The file exists but could not be read — a refusing client, a sandbox, a broken mount. Say it
      // out loud: without this the session simply has no project instructions and nothing explains
      // why, which is indistinguishable from "the project has no AGENTS.md".
      for (const { path: failedPath, error } of docResult.readErrors) {
        this.warnBootstrap("doc", `Instruction file could not be read: ${failedPath} (${errorMessage(error)})`);
      }
    }

    // One-time gate for the session-retrieval section (root agents only, like the agent doc).
    await managed.primeSessionHistoryGate();
    // A broken `@` reference would otherwise be invisible: the file loads fine, just without the
    // imported content. Surface it.
    for (const notice of docResult.importNotices) {
      this.warnBootstrap("doc", `Instruction import: ${notice}`);
    }
    report.doc = {
      source: docResult.source ?? "",
      length,
      importNotices: [...docResult.importNotices],
    };
  }

  /**
   * Build the skill index from the configured directories and the bundled defaults.
   *
   * Called from the built-in skills extension's load site: the registry is what that extension
   * (and the post-bootstrap `session:skill` snapshot) reads, so `config.skills` is gated once.
   */
  private async createSkillRegistry(report: BootstrapReport): Promise<SkillRegistry> {
    const { managed, config, env, rootPath } = this.deps;
    const skillsConfig = configObject(config.skills);

    const skillRegistry = new SkillRegistry({
      rootPath,
      env,
      logger: { warn: (message) => this.warnBootstrap("skill", message) },
    });
    managed.setSkillRegistry(skillRegistry);

    const dirsToLoad: SkillDirectory[] = config.skillDirs
      ? config.skillDirs.map((path) => ({ path, source: "project" as const }))
      : await this.deps.getDefaultSkillDirs(env);
    await skillRegistry.loadFromDirectories(dirsToLoad);

    // Built-ins are registered LAST so every directory skill keeps priority — the bundled defaults
    // must never shadow a skill the user wrote. (Opposite of extension discovery, where later dirs win.)
    if (skillsConfig?.builtinsDisabled !== true) {
      skillRegistry.registerAll(BUILTIN_SKILLS);
    }

    report.skills = { count: skillRegistry.size };
    return skillRegistry;
  }

  /**
   * Construct (but do not connect) the MCP client registry.
   *
   * Connection + tool registration belong to the built-in MCP extension, so this is only the
   * service the extension (and the `mcp` snapshot / `/mcp` / the synchronous teardown `forceKill`)
   * reads. Called from that extension's load site, so `config.mcp` is gated in exactly one place.
   */
  private createMcpManager(): McpManager {
    const mcpManager = new McpManager(this.deps.env, this.deps.mcpElicit ? { elicit: this.deps.mcpElicit } : {});
    this.deps.managed.setMcpManager(mcpManager);
    return mcpManager;
  }

  /**
   * Construct and initialize the memory store, or report why it is unavailable.
   *
   * Called from the built-in memory extension's load site: the store is what that extension exposes,
   * so the `config.memory` gate lives there with it. A failure degrades (a read-only mount or a
   * restricted remote fs is a legitimate workspace) rather than turning the extension into an
   * `error`, which is the contract `activate` would impose.
   */
  private async createMemoryManager(report: BootstrapReport): Promise<MemoryManager | null> {
    const { managed, env, rootPath } = this.deps;
    const memoryManager = new MemoryManager({ rootPath, env });
    try {
      await memoryManager.initialize();
    } catch (error) {
      // `.agents/memory` is not guaranteed writable (read-only mount, restricted remote fs).
      // Every other bootstrap resource degrades; memory used to abort the whole agent, which
      // made an unwritable cache directory fatal to a conversation that never needed it.
      this.warnBootstrap("memory", `Memory initialization failed; continuing without memory: ${errorMessage(error)}`);
      report.memory = { enabled: false };
      return null;
    }
    managed.setMemoryManager(memoryManager);
    report.memory = { enabled: true };
    return memoryManager;
  }

  private async loadExtensions(report: BootstrapReport): Promise<void> {
    const { managed, config, env, rootPath, manager } = this.deps;
    this.assertNotCancelled();
    /**
     * True only while this startup load is running.
     *
     * The `agent:extension-state` row is suppressed for startup (it duplicates
     * `session:bootstrap-summary`). Deriving that from "the agent is not registered yet" was a
     * proxy that also matched TEARDOWN — `destroy()` removes the registry entry synchronously
     * while deactivation still emits — so the one row that explains "why an extension disappeared
     * at shutdown" was dropped. A phase flag cannot drift like that.
     */
    let startupLoading = true;
    const publishTools = (): void => {
      managed.publishToolPresentationCatalog();
    };
    const extensionRunner = new ExtensionRunner({
      onRegisterTool: (def, ownerId, rank, builtin) =>
        managed.registerTool(def, ownerId, rank, { publishCatalog: false, builtin }),
      // The batch callback below publishes the catalog once, so per-name removal must not.
      onUnregisterTool: (name, ownerId) => managed.unregisterExtensionTool(name, ownerId, { publishCatalog: false }),
      // Live run/session facts and one-shot model access for extensions (`ctx.signal`,
      // `ctx.getMessages()`, `ctx.llm`). A function because every fact is per run.
      getRuntime: () => managed.getExtensionRuntime(),
      onRegisterToolOutputDecorator: (name, decorator, ownerId, options) =>
        managed.registerToolOutputDecorator(name, decorator, ownerId, options),
      onRemoveToolOutputDecoratorOwner: (ownerId) => managed.removeToolOutputDecoratorOwner(ownerId),
      onToolRegistrationBatchComplete: publishTools,
      onToolRegistrationComplete: publishTools,
      // The turn's extension sections were snapshotted before the model call; a mid-turn disable
      // must remove that extension's section or the model keeps calling tools that just vanished.
      onExtensionDisabled: (extensionId, notice) => managed.clearExtensionTurnContext(extensionId, notice),
      // …and a mid-turn re-enable must remove the disabled notice, or the rest of the turn keeps
      // telling the model the extension is gone while its tools are live again. The content itself
      // returns with the next prepared turn.
      onExtensionEnabled: (extensionId) => managed.clearExtensionTurnContext(extensionId),
      // State changes notify from the MECHANISM (runner), not from the one dispatch command that
      // used to emit: any other caller of `setEnabled` changed state without telling anyone.
      // Both projections move together: disabling the MCP extension closes its clients, and the
      // `mcp` channel would otherwise keep advertising the servers it just shut down.
      onExtensionStateChanged: (extensionId) => {
        managed.publishExtensionState();
        managed.publishMcpState();
        // Append-only row: the two snapshots above say "what exists now" and are suppressed in the
        // timeline, so a user could not otherwise explain when/why an extension disappeared.
        if (!extensionId) return;
        const info = readExtensionSummary(managed.extensions.getExtensionRunner()).extensions.find(
          (entry) => entry.id === extensionId
        );
        if (!info) return;
        managed.emitEvent("agent:extension-state", {
          extensionId,
          enabled: info.enabled,
          state: info.state,
          ...(info.inactiveReason ? { reason: info.inactiveReason } : {}),
          ...(info.error ? { error: info.error } : {}),
          // Startup load is already in `session:bootstrap-summary`; the policy drops these rows and
          // keeps the timeline row for runtime transitions. The flag (not "registered yet") is what
          // keeps a teardown-time transition from being misclassified as startup.
          ...(startupLoading ? { bootstrap: true } : {}),
        });
      },
      cwd: rootPath,
      agentId: managed.id,
      getCoreEnv: () => env,
      // Defensive: `bootstrapRoot` only runs for roots today, so this equals the literal
      // `undefined` it replaced. Passing the real parent keeps the scope contract ("create with its
      // parent on the first call") true if bootstrap is ever extended to children — the child scope
      // is otherwise created earlier by `agent-factory.setEventBus`.
      eventBus: manager.of(managed.id, managed.parentId),
      // Extension failures/logs ride the agent's telemetry funnel (same envelope as every other
      // domain event); the bus above stays as the runner's standalone fallback.
      emitEvent: (type, payload) => managed.emitEvent(type, payload as never),
    });
    managed.extensions.setExtensionRunner(extensionRunner);

    const extensionLoader = new ExtensionLoader(env);
    managed.extensions.setExtensionLoader(extensionLoader);

    // Snapshot the built-in bindings before user extensions load. Code Mode's external_* bindings
    // are static for the lifetime of an isolate; a later extension that shadows a bound tool (e.g.
    // `read_file`) must not silently become the implementation used inside the sandbox (and must
    // not resurrect a previously-disabled override).
    const codeModeTools = CODE_MODE_TOOL_NAMES.map((name) => managed.tools[name]).filter(
      (tool): tool is AnyServerTool => Boolean(tool && "execute" in tool)
    );
    const codeModeLazyNames = [...CODE_MODE_LAZY_TOOL_NAMES];

    // Disk extensions are process-local code (`import()` in THIS process) discovered through this
    // env's fs (paths on the WORKSPACE machine). With a remote workspace those are two different
    // machines, so every discovered file is ENOENT — or, if the client happens to have the same
    // path, an unrelated local file runs while the workspace is elsewhere. Skip discovery rather
    // than report a pile of phantom load failures. In-process extensions still load below.
    if (env.remote === true) {
      this.warnBootstrap(
        "extension",
        "Skipping disk extension discovery: a remote workspace's extension files cannot be imported in the " +
          "client process. Load extensions in-process (config.extensions) instead."
      );
    } else {
      let extensionDirs: string[] | undefined;
      try {
        extensionDirs = await getDefaultExtensionDirs(config.extensionDirs, env);
      } catch (err) {
        // Directory discovery is optional: a failing homedir/env read (remote CoreEnv) must not
        // abort bootstrap and prevent every in-process + built-in extension from loading.
        this.warnBootstrap(
          "extension",
          `Extension directory discovery failed; continuing with in-process extensions only: ${errorMessage(err)}`
        );
      }
      if (extensionDirs) {
        // "Why is my extension not loaded" needs the list we actually searched. It used to be a
        // direct debug log and was dropped by the convergence; `details.dirs` keeps it greppable.
        this.emitEvent("session:diagnostic", {
          area: "extension",
          level: "debug",
          message: "Extension search directories",
          details: { dirs: extensionDirs.join(", ") },
        });

        const fromDisk = await extensionLoader.loadFromDirectories(extensionDirs);
        this.assertNotCancelled();
        for (const err of fromDisk.errors) {
          recordExtensionError(report, "disk", err);
          // No instance exists for a module that failed to import, so the runner cannot report it.
          this.extensionError("disk", err.message);
        }
        for (const api of fromDisk.loaded) {
          this.assertNotCancelled();
          // The runner emits `agent:extension-error` when `activate` throws; bootstrap only accounts.
          // The event is visible now because the log is bound before bootstrap (bindConstructionLog).
          //
          // Guarded like the `config.extensions` and built-in loops below: `loadExtension` contains an
          // `activate` failure, but it builds the context BEFORE that try, so one malformed disk
          // extension could otherwise escape this loop and skip every remaining extension AND all
          // built-ins — one bad file would silently disable the feature set.
          try {
            recordExtensionResult(report, api.id, await extensionRunner.loadExtension(api));
          } catch (err) {
            recordExtensionError(report, api.id, err);
            this.extensionError("disk", errorMessage(err), api.id);
          }
        }
      }
    }

    if (config.extensions && config.extensions.length > 0) {
      for (const factory of config.extensions) {
        this.assertNotCancelled();
        try {
          const created = await factory.create();
          this.assertNotCancelled();
          const api = normalizeExtensionApi(created, created?.id ?? "");
          // `ExtensionFactory.env` is the extension's own config map, and `ExtensionConfig` exposes
          // it as `config` (`ctx.env`). Writing `{ env }` here was silently dropped by the
          // structural type (the object literal is spread-built, so excess-property checking never
          // ran) and every factory-provided setting vanished.
          const extensionConfig =
            factory.enabled === false || factory.env
              ? {
                  id: api.id,
                  ...(factory.enabled === false ? { enabled: false } : {}),
                  ...(factory.env ? { config: { ...factory.env } } : {}),
                }
              : undefined;
          recordExtensionResult(report, api.id, await extensionRunner.loadExtension(api, extensionConfig));
        } catch (err) {
          recordExtensionError(report, "config", err);
          this.extensionError("config", errorMessage(err));
        }
      }
    }

    // Built-in LSP extension (enabled unless explicitly disabled).
    if (config.lsp !== false) {
      this.assertNotCancelled();
      try {
        // The manager is also handed to the agent: teardown kills language servers synchronously
        // (a host that exits without settling the async teardown must not orphan them), and only the
        // extension used to hold the handle. Chain a caller-supplied hook instead of overwriting it.
        const configured = configObject(config.lsp);
        const lspOptions = {
          ...(configured ?? {}),
          onManager: (manager: LspManager) => {
            managed.setLspManager(manager);
            configured?.onManager?.(manager);
          },
        };
        recordExtensionResult(
          report,
          BUILTIN_EXTENSION_IDS.lsp,
          await extensionRunner.loadExtension(markBuiltinExtension(createLspExtension(lspOptions)))
        );
      } catch (err) {
        recordExtensionError(report, BUILTIN_EXTENSION_IDS.lsp, err);
        this.extensionError("config", errorMessage(err), BUILTIN_EXTENSION_IDS.lsp);
      }
    }

    // Built-in Skills extension (enabled unless explicitly disabled). The index is built here, so
    // a host that turns skills off never scans the directories at all (and then reports none).
    if (config.skills !== false) {
      try {
        const skillsConfig = configObject(config.skills);
        recordExtensionResult(
          report,
          BUILTIN_EXTENSION_IDS.skills,
          await extensionRunner.loadExtension(
            markBuiltinExtension(
              createSkillsExtension({ skillRegistry: await this.createSkillRegistry(report), config: skillsConfig })
            )
          )
        );
      } catch (err) {
        recordExtensionError(report, BUILTIN_EXTENSION_IDS.skills, err);
        this.extensionError("config", errorMessage(err), BUILTIN_EXTENSION_IDS.skills);
      }
    }

    // Built-in Memory extension (enabled unless explicitly disabled). The store is constructed
    // HERE, beside the extension that exposes it: this is the only `config.memory` gate, and the
    // extension therefore cannot be loaded without the store it reads.
    if (config.memory !== false) {
      const memoryManager = await this.createMemoryManager(report);
      if (memoryManager) {
        try {
          const memoryConfig = configObject(config.memory);
          recordExtensionResult(
            report,
            BUILTIN_EXTENSION_IDS.memory,
            await extensionRunner.loadExtension(
              markBuiltinExtension(
                createMemoryExtension({
                  memoryManager,
                  // The owning agent's service: it owns the per-turn query, surfaced set and pending
                  // commit, so a session switch resets them through the normal lifecycle hook.
                  selection: managed.memory,
                  ...(memoryConfig ? { config: memoryConfig } : {}),
                })
              )
            )
          );
        } catch (err) {
          recordExtensionError(report, BUILTIN_EXTENSION_IDS.memory, err);
          this.extensionError("config", errorMessage(err), BUILTIN_EXTENSION_IDS.memory);
        }
      }
    } else {
      // Disabled by the host: the report still says so (it is a degraded resource, not a failure).
      report.memory = { enabled: false };
    }

    // Built-in Jobs extension. Pure presentation (no tools, no turn-context text), but it still
    // declares `BUILTIN_EXTENSION_ORDER` and must be marked: the marker is also the equal-order
    // tie-break (see `dispatch-order.ts`), and because built-ins load LAST an unmarked built-in wins
    // an equal `order` outright — burying a user extension that declares the same value.
    try {
      recordExtensionResult(
        report,
        BUILTIN_EXTENSION_IDS.jobs,
        await extensionRunner.loadExtension(markBuiltinExtension(createJobsExtension()))
      );
    } catch (err) {
      recordExtensionError(report, BUILTIN_EXTENSION_IDS.jobs, err);
      this.extensionError("config", errorMessage(err), BUILTIN_EXTENSION_IDS.jobs);
    }

    // Built-in MCP extension (enabled unless explicitly disabled). The client registry is
    // constructed here for the same reason as memory: one gate, beside its consumer.
    if (config.mcp !== false) {
      try {
        const mcpManager = this.createMcpManager();
        const mcpConfig: McpExtensionConfig | undefined = configObject(config.mcp);
        recordExtensionResult(
          report,
          BUILTIN_EXTENSION_IDS.mcp,
          await extensionRunner.loadExtension(
            markBuiltinExtension(
              createMcpExtension({
                mcpManager,
                configPath: mcpConfig?.configPath ?? config.mcpConfigPath,
                // Session-supplied servers win over the file (see `mcpConfigFromServers`).
                servers: mcpConfigFromServers(config.mcpServers),
              })
            )
          )
        );
      } catch (err) {
        recordExtensionError(report, BUILTIN_EXTENSION_IDS.mcp, err);
        this.extensionError("config", errorMessage(err), BUILTIN_EXTENSION_IDS.mcp);
      }
    }

    // Built-in Code Mode extension (enabled unless explicitly disabled).
    if (config.codeMode !== false) {
      this.assertNotCancelled();
      try {
        const codeModeConfig = configObject(config.codeMode);
        recordExtensionResult(
          report,
          BUILTIN_EXTENSION_IDS.codeMode,
          await extensionRunner.loadExtension(
            markBuiltinExtension(
              createCodeModeExtension({
                tools: codeModeTools,
                lazyToolNames: codeModeLazyNames,
                timeout: codeModeConfig?.timeout,
                memoryLimit: codeModeConfig?.memoryLimit,
                lazyToolsConfig: codeModeConfig?.lazyToolsConfig,
                // `disabled` is a real opt-out (a host that wants the sandbox gone without turning
                // the whole extension off). Picking fields by hand dropped it, so `{ disabled: true }`
                // silently ENABLED the sandbox — the opposite of what the config says.
                disabled: codeModeConfig?.disabled,
              })
            )
          )
        );
      } catch (err) {
        recordExtensionError(report, BUILTIN_EXTENSION_IDS.codeMode, err);
        this.extensionError("config", errorMessage(err), BUILTIN_EXTENSION_IDS.codeMode);
      }
    }

    // Built-in computer-use extension. Loaded only when the HOST reports the capability — the
    // addon loaded, a display server answered, the OS granted access — because a screen the model
    // cannot actually see or drive is worse than no screen tools at all. `computerUse: false`
    // refuses it even on a capable host.
    if (config.computerUse !== false && env.computer) {
      this.assertNotCancelled();
      try {
        const computerUseConfig = configObject(config.computerUse);
        recordExtensionResult(
          report,
          BUILTIN_EXTENSION_IDS.computerUse,
          await extensionRunner.loadExtension(
            markBuiltinExtension(createComputerUseExtension(env.computer, computerUseConfig))
          )
        );
      } catch (err) {
        recordExtensionError(report, BUILTIN_EXTENSION_IDS.computerUse, err);
        this.extensionError("config", errorMessage(err), BUILTIN_EXTENSION_IDS.computerUse);
      }
    }
    try {
      recordExtensionResult(
        report,
        BUILTIN_EXTENSION_IDS.imageGeneration,
        await extensionRunner.loadExtension(
          markBuiltinExtension(
            createImageGenerationExtension({
              blocked: (env) =>
                imageGenerationHostReason(env, { remoteProvider: managed.config.providerMode === "remote" }),
              readEndpoint: readSelectedImageEndpoint,
            })
          )
        )
      );
    } catch (err) {
      recordExtensionError(report, BUILTIN_EXTENSION_IDS.imageGeneration, err);
      this.extensionError("config", errorMessage(err), BUILTIN_EXTENSION_IDS.imageGeneration);
    }

    // Built-in hooks extension (enabled unless explicitly disabled). The config is read inside
    // `activate` through the workspace's own `CoreEnv`, so a remote workspace loads the file that
    // lives beside the files it will format — not the one on the client.
    if (config.hooks !== false) {
      try {
        const hooksOptions = configObject(config.hooks);
        recordExtensionResult(
          report,
          BUILTIN_EXTENSION_IDS.hooks,
          await extensionRunner.loadExtension(
            markBuiltinExtension(createHooksExtension(hooksOptions ? { ...hooksOptions } : {}))
          )
        );
      } catch (err) {
        recordExtensionError(report, BUILTIN_EXTENSION_IDS.hooks, err);
        this.extensionError("config", errorMessage(err), BUILTIN_EXTENSION_IDS.hooks);
      }
    }

    // Built-in commit-attribution extension (enabled unless explicitly disabled). Pure turn-context
    // policy: no tools, no commands, no resources of its own, so it also cannot fail at activation.
    if (config.commitAttribution !== false) {
      try {
        recordExtensionResult(
          report,
          BUILTIN_EXTENSION_IDS.commitAttribution,
          await extensionRunner.loadExtension(markBuiltinExtension(createCommitAttributionExtension()))
        );
      } catch (err) {
        recordExtensionError(report, BUILTIN_EXTENSION_IDS.commitAttribution, err);
        this.extensionError("config", errorMessage(err), BUILTIN_EXTENSION_IDS.commitAttribution);
      }
    }

    // Startup is over: every later state change is a runtime transition and must reach the timeline.
    startupLoading = false;
  }

  /** The one aggregated bootstrap row: how many extensions were attempted, live and failed. */
  private logSummary(report: BootstrapReport): void {
    const { attempted, active, disabled, failed, disabledExtensions } = report.extensions;
    this.emitEvent("session:bootstrap-summary", {
      attempted,
      active,
      disabled,
      failed,
      ...(disabledExtensions.length > 0 ? { disabledExtensions } : {}),
    });
  }
}
