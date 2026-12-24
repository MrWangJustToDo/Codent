import { AgentLog } from "../agent/agent-log";
import { createCompactionConfig } from "../agent/compaction/types.js";
import { SessionStore } from "../agent/persistence/session-store.js";
import { TodoManager } from "../agent/todo";
import { getEnv, type ResolvedCoreEnv } from "../env";
import { AGENT_PROFILE_IDS } from "../runtime-types/agent-profile.js";

import { AgentBootstrap, type BootstrapReport } from "./agent-bootstrap.js";
import { ManagedAgent, type ManagedAgentConfig } from "./managed-agent.js";
import { resolveTextAdapterForManaged } from "./run-agent.js";
import { buildToolset } from "./toolset-factory.js";

import type { AgentManager } from "./agent-manager.js";
import type { SessionBootstrapContext } from "./session-bootstrap-events.js";
import type { SkillDirectory } from "../agent/skills/skill-registry.js";
import type { AgentRuntime } from "../runtime/agent-runtime.js";

export interface BuildManagedAgentResult {
  managed: ManagedAgent;
  bootstrap?: SessionBootstrapContext;
}

export interface BuildManagedAgentOptions {
  config: ManagedAgentConfig;
  parentId?: string;
  manager: AgentManager;
  getDefaultSkillDirs: (env?: ResolvedCoreEnv) => Promise<SkillDirectory[]>;
  /** Runtime this agent belongs to (env + provider); undefined = ambient. */
  runtime?: AgentRuntime;
  /**
   * Id core assigned when it — not a host — chose one (a spawned `task` subagent). Absent for a root
   * agent, which gets a minted id.
   */
  id?: string;
  /** Parent task tool-call id, set on the child's log scope before the first build diagnostic. */
  taskCallId?: string;
  /** Manager teardown check: a build whose manager was disposed stops before further side effects. */
  isCancelled?: () => boolean;
}

/**
 * Construct and wire a {@link ManagedAgent} (tools, skills, MCP, memory, extensions, session).
 * Registry and parent linking remain the caller's responsibility.
 */
export async function buildManagedAgent({
  config,
  parentId,
  manager,
  getDefaultSkillDirs,
  runtime,
  id,
  taskCallId,
  isCancelled,
}: BuildManagedAgentOptions): Promise<BuildManagedAgentResult> {
  const {
    modelInfo: explicitModelInfo,
    name,
    skillDirs,
    compaction,
    mcpConfigPath,
    mcpServers,
    mcpElicit,
    initialSessionId,
    initialSessionReserved,
    initialSessionReservedAt,
    ...restConfig
  } = config;

  const resolvedModelInfo = explicitModelInfo ?? null;
  const assertNotCancelled = (): void => {
    if (isCancelled?.() === true) throw new Error("Agent build cancelled: its manager was disposed");
  };
  // The runtime's env when bound; ambient otherwise (legacy single-instance hosts).
  const coreEnv = runtime?.env ?? getEnv();
  const fsRootPath = coreEnv.rootPath;
  const profileId = config.profileId ?? (parentId ? "explore" : "root");
  if (!(AGENT_PROFILE_IDS as readonly string[]).includes(profileId)) {
    throw new Error(`Unknown agent profile: "${profileId}"`);
  }
  if (!parentId && profileId !== "root") {
    throw new Error(`Root agents require the root profile, got "${profileId}"`);
  }
  if (parentId && profileId === "root") {
    throw new Error("Child agents cannot use the root profile");
  }
  const log = new AgentLog({ scope: { profile: profileId } });
  const todoManager = parentId ? null : new TodoManager();

  const managed = new ManagedAgent(
    // `modelInfo` is destructured out above, so it must be put back explicitly: the
    // resolved metadata is not reconstruction-able from `restConfig`, and a subagent
    // inherits its parent's stored config rather than re-resolving the model. Dropping
    // it left every subagent's usage tracker without pricing (`$0` at record time).
    {
      ...restConfig,
      profileId,
      // Put back what the destructure above removed: `ManagedAgent.getEventSessionId()` uses it as
      // the pre-adoption identity (bootstrap runs before `setSessionDataPlaceholder`), and dropping
      // it made that fallback permanently undefined.
      ...(initialSessionId ? { initialSessionId } : {}),
      ...(initialSessionReserved ? { initialSessionReserved: true } : {}),
      ...(initialSessionReservedAt !== undefined ? { initialSessionReservedAt } : {}),
      ...(explicitModelInfo ? { modelInfo: explicitModelInfo } : {}),
      name,
    },
    {
      id,
      log,
      tools: {},
      todoManager,
      parentId,
      ...(runtime ? { runtime } : {}),
    }
  );

  try {
    const toolsRecord = { ...(await buildToolset({ profile: profileId, managed })) };
    // A manager disposed while tool/extension setup awaited must not continue wiring sinks/bootstrap.
    assertNotCancelled();
    managed.tools = toolsRecord;
    // Bind the registry to the record the factory just built. The service was constructed with an
    // empty placeholder, so without this every read (approval / presentation / catalog) fell back to
    // `useTools`' lazy re-seed on first use, and anything that read before that saw no tools.
    managed.toolService.useTools(managed.tools);
    managed.runtime = runtime;
    managed.resolveTextAdapter = () => resolveTextAdapterForManaged(managed);
    // Scoped unified event bus for this agent. Routes session-channel projections
    // AND telemetry `dispatchEvent` (up-flows to the root observer / Event→Log bridge).
    managed.setEventBus(manager.of(managed.id, parentId));

    managed.setLog(log);
    // The workspace timeline is shared, so every row carries the agent identity: root and child,
    // and two runtimes over one workspace, stay distinguishable even before a session id exists.
    // `taskCallId` is stamped here (before setModelInfo/bootstrap diagnostics) so a subagent's
    // earliest rows are already attributed to its parent task tool call.
    log.setScope({
      profile: profileId,
      agentId: managed.id,
      ...(taskCallId ? { taskCallId } : {}),
    });
    // The manager is needed before the construction-log snapshot (the child's event context
    // resolves its session through the parent) and before the sink bind; the registry link is
    // still assigned by `createManagedAgent` after the agent is fully built.
    managed.manager = manager;
    // Bind the log to the bus scope BEFORE anything emits. `setModelInfo` publishes a `session:diagnostic`
    // (debug) and bootstrap activates extensions / connects MCP/memory — but the agent is not in the
    // registry yet, so a registry-only resolver dropped every row emitted before this call. The
    // seam's pending buffer was the old workaround; this makes the event path the real one, and it
    // has to precede the first producer, not merely bootstrap.
    manager.bindConstructionLog(managed.id, log, managed.getEventContext());
    // Bind the workspace timeline before the first producer (bootstrap extensions / MCP / memory).
    managed.bindLogSink();

    if (resolvedModelInfo) {
      managed.setModelInfo(resolvedModelInfo);
      if (resolvedModelInfo.pricing) {
        managed.usage.setPricing(resolvedModelInfo.pricing);
      }
      managed.usage.setCapabilities(resolvedModelInfo.capabilities);
    }

    let bootstrapReport: BootstrapReport | undefined;

    if (!parentId) {
      // Roots only: subagents deliberately run without a compaction config (product decision —
      // see `compaction-middleware`).
      const compactionInput = { ...compaction };
      if (!compactionInput?.tokenThreshold && resolvedModelInfo?.contextWindow) {
        // NOTE: MAX_THRESHOLD caps the compaction trigger threshold, NOT the model's context window.
        // The model itself (e.g. DeepSeek V4 Flash) may support up to 1M tokens, but the UI
        // displays tokenLimit (== compaction tokenThreshold) — so users see e.g. "80%/400k"
        // instead of "32%/1M". The 400k cap is a deliberate middle ground: large-window
        // models (400k–1M) still compact well before deep-context attention degradation,
        // while windows <= 400k use their full size (times compactAtPercent). Increase or
        // remove this cap if you want the UI to show the real model context window.
        const MAX_THRESHOLD = 400_000;
        compactionInput.tokenThreshold = Math.min(resolvedModelInfo.contextWindow, MAX_THRESHOLD);
      }
      managed.setCompactionConfig(createCompactionConfig(compactionInput));
    }

    if (!parentId) {
      bootstrapReport = await new AgentBootstrap({
        managed,
        config,
        env: coreEnv,
        rootPath: fsRootPath,
        manager,
        getDefaultSkillDirs,
        ...(isCancelled ? { isCancelled } : {}),
        ...(mcpElicit ? { mcpElicit } : {}),
      }).bootstrapRoot();
      assertNotCancelled();
    }

    if (!parentId) {
      const sessionStore = new SessionStore(coreEnv);
      managed.setSessionStore(sessionStore, {
        modelStyle: config.modelStyle ?? resolvedModelInfo?.style ?? "openai",
        model: restConfig.model,
        modelEntryIndex: config.modelEntryIndex,
        modelEntryId: config.modelEntryId,
      });
      // Adopt a pre-resolved restore target's id AFTER bootstrap and the log-sink attach. Bootstrap
      // entries already resolve the pre-adoption identity through `initialSessionId` in the event
      // context; this placeholder is created afterwards only so later state writes before transcript
      // adoption are refused instead of landing on a stand-in. Only the id is needed here: the local
      // host loads the transcript once in `restoreSession` (loading it here too made every large
      // resume read the log twice).
      if (initialSessionId) {
        const placeholder = sessionStore.create({
          modelStyle: config.modelStyle ?? resolvedModelInfo?.style ?? "openai",
          model: restConfig.model,
        });
        placeholder.id = initialSessionId;
        // Placeholder semantics, not a plain adoption: writes are refused until the transcript is
        // adopted, so a state write that rides the restore can never land on the stand-in.
        managed.setSessionDataPlaceholder(placeholder);
      }
    }

    managed.name = name;

    let bootstrap: SessionBootstrapContext | undefined;
    if (!parentId) {
      bootstrap = { cwd: fsRootPath, report: bootstrapReport! };
    }

    return { managed, bootstrap };
  } catch (error) {
    // Bootstrap acquires MCP stdio processes, extension runners and memory/log
    // resources before the manager registers the agent. If a later step fails,
    // no registry/lifecycle owner exists to clean them up.
    await managed.disposeBuiltResources();
    // A build-time failure with a reused id still shares the LIVE agent's scope. The
    // construction/log binding belongs to THIS build — the healthy agent released its own at
    // registration — so it is released identity-checked; only the scope needs the guard. (The
    // register-time duplicate path is handled by `AgentManager.createManagedAgent`'s catch.)
    manager.releaseConstructionLog(managed.id, managed.log);
    if (!manager.rebindLiveAgent(managed.id)) manager.releaseAgentScope(managed.id);
    throw error;
  }
}
