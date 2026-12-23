import { readExtensionSummary } from "../agent/extension/extension-summary.js";
import { peekTaskPreforkCoordinator } from "../agent/subagent/subagent-runs.js";
import { buildSubagentSummaries } from "../agent/subagent/subagent-summaries.js";
import { describeToolPresentations } from "../agent/tools/presentation/describe.js";
/**
 * Project ManagedAgent → AgentSessionSnapshot (serializable, no live handles).
 */

import type { AgentSessionSnapshot } from "./types.js";
import type { ManagedAgent } from "../managers/managed-agent.js";

interface SubagentCatalog {
  getSubagents(parentId: string): ManagedAgent[];
}
export function readLocalAgentSessionSnapshot(
  managed: ManagedAgent,
  manager: SubagentCatalog | null | undefined
): AgentSessionSnapshot {
  const chat = managed.getChatController();
  const todos = managed.getTodoManager();
  // L1 is the retained `agent:state` projection of the same facts. Spreading it here means a new
  // L1 field reaches snapshot consumers without a second hand-maintained list; only the renames
  // and the session-specific extras are mapped below (L1 uses `null` where the snapshot uses
  // absence, and `sessionId` is `activeSessionId` here).
  const l1 = managed.getL1State();
  return {
    agentId: managed.id,
    ...(managed.parentId ? { parentId: managed.parentId } : {}),
    name: l1.name,
    status: l1.status,
    state: l1.state,
    ...(l1.sessionId ? { activeSessionId: l1.sessionId } : {}),
    error: l1.error,
    pendingApprovalCount: l1.pendingApprovalCount,
    ...(l1.retry ? { retry: l1.retry } : {}),
    mode: managed.getAgentMode(),
    lastStreamDurationMs: l1.lastStreamDurationMs,
    lastFinishReason: l1.lastFinishReason,
    lastIteration: l1.lastIteration,
    ...(l1.model ? { model: l1.model } : {}),
    modelEntryId: managed.config?.modelEntryId,
    ...(managed.config?.modelEntryIndex !== undefined ? { modelEntryIndex: managed.config.modelEntryIndex } : {}),
    ...(l1.modelInfo ? { modelInfo: l1.modelInfo } : {}),
    ...(l1.reasoningEffort ? { reasoningEffort: l1.reasoningEffort } : {}),
    // A projection, not the channel's internal array: a host that pushes or splices a snapshot
    // must not edit the transcript (the remote plane gets a JSON copy for the same reason).
    // Element objects stay shared — the snapshot is read-only by contract; deep-cloning every
    // message on each snapshot would copy the whole session.
    messages: [...(chat?.getMessages() ?? managed.getUI()?.getMessages() ?? [])],
    queues: chat?.getQueuedMessages() ?? { steer: [], followUp: [] },
    usage: managed.usage.getChangeSnapshot(),
    todos: todos?.getItems() ?? [],
    todosTitle: todos?.getTitle() ?? null,
    plan: managed.getPlanModeState(),
    autoMode: managed.getModeState().snapshot().auto,
    // The same payload the retained channel and the `/mcp refresh` row publish — provenance
    // included, so a host that reads only the snapshot can still explain an empty server list.
    mcp: managed.getMcpManager()?.getStatusPayload() ?? { servers: [] },
    extensions: readExtensionSummary(managed.getExtensionRunner()),
    toolDescriptors:
      typeof managed.getToolPresentationCatalog === "function"
        ? managed.getToolPresentationCatalog()
        : describeToolPresentations(),
    interactions: managed.readInteractions(),
    iteration: managed.readIteration(),
    jobs: managed.readJobs(),
    subagents: buildSubagentSummaries(managed, manager),
    subagentQueue: peekTaskPreforkCoordinator(managed)?.queueSnapshot() ?? [],
  };
}
