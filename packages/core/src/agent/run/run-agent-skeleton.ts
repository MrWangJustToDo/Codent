/**
 * Shared single-run skeleton for InteractiveChat phases and Worker/subagent runs.
 *
 * Profiles own outer loops (chat pump vs one-shot worker). This module owns
 * UI attach and stream consume. Terminal outcomes belong to the profile's outer loop.
 *
 * Every LLM run requires an {@link AgentUIChannel} (durable message SoT).
 * Parent-panel streaming is selected by the presence of a task id on the run.
 *
 * Lives under `agent/run/` so Worker code can import it without crossing the
 * agent→managers boundary. Managers may import this module.
 */

import { AgentUIChannel } from "../ui/ui-channel.js";

import type { AgentManager, ManagedAgent } from "../../runtime-types/hosts.js";
import type { AgentStreamHub } from "../stream-hub";
import type { ModelMessage, StreamChunk, UIMessage } from "@tanstack/ai";

export interface EnsureUIChannelOptions {
  /** Used only when creating a new channel (no existing `managed.getUI()`). */
  initialMessages?: UIMessage[];
}

/**
 * Attach or reuse {@link AgentUIChannel} on a managed agent.
 * Sole UI attach helper for skeleton / UI runs.
 */
export function ensureUIChannel(managed: ManagedAgent, options?: EnsureUIChannelOptions): AgentUIChannel {
  const existing = managed.getUI();
  if (existing) return existing;
  const channel = new AgentUIChannel({ initialMessages: options?.initialMessages });
  managed.setUIChannel(channel);
  return channel;
}

export interface ConsumeAgentStreamOptions {
  stream: AsyncIterable<StreamChunk>;
  channel: AgentUIChannel;
  parentTaskToolCallId?: string;
  summaryHub?: AgentStreamHub;
  compactId?: string;
  compactLabel?: string;
  compactEpoch?: string;
  summaryGeneration?: number;
  onUpdate?: (messages: UIMessage[]) => void;
  /** Run-ownership check forwarded to the channel (see `ConsumeRunOptions.isStale`). */
  isStale?: () => boolean;
}

/**
 * Consume one agent stream into UIMessage snapshots via the UI channel.
 */
export async function consumeAgentStream(options: ConsumeAgentStreamOptions): Promise<UIMessage[]> {
  const {
    stream,
    channel,
    parentTaskToolCallId,
    summaryHub,
    compactId,
    compactLabel,
    compactEpoch,
    summaryGeneration,
    onUpdate,
    isStale,
  } = options;

  if (!channel) {
    throw new Error("AgentUIChannel is required to consume an agent stream");
  }

  return (await channel.consumeRun({
    stream,
    parentTaskToolCallId,
    summaryHub,
    compactId,
    compactLabel,
    compactEpoch,
    summaryGeneration,
    onUpdate,
    isStale,
  })) as UIMessage[];
}

export interface RunAgentOnceOptions {
  manager: AgentManager;
  agentId: string;
  messages?: Array<UIMessage | ModelMessage>;
  abortSignal?: AbortSignal;
  threadId?: string;
  runId?: string;
  /** Pre-attached channel; otherwise {@link ensureUIChannel} is used. */
  channel?: AgentUIChannel;
  uiAttach?: EnsureUIChannelOptions;
  parentTaskToolCallId?: string;
  summaryHub?: AgentStreamHub;
  compactId?: string;
  compactLabel?: string;
  compactEpoch?: string;
  summaryGeneration?: number;
  onUpdate?: (messages: UIMessage[]) => void;
  /**
   * "Is the run that produced this stream still the current one?" Checked per chunk, so an aborted
   * run whose stream resolves late cannot keep writing into the transcript.
   */
  isStale?: () => boolean;
  /** Optional wrapper (e.g. finish-reason capture). Applied before consume. */
  transformStream?: (stream: AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>;
}

export interface RunAgentOnceResult {
  messages: UIMessage[];
  channel: AgentUIChannel;
}

/**
 * One LLM/tool stream: start → consume.
 * Does not own chat queues, approvals, or session persistence.
 */
export async function runAgentOnce(options: RunAgentOnceOptions): Promise<RunAgentOnceResult> {
  const {
    manager,
    agentId,
    messages: inputMessages,
    abortSignal,
    threadId,
    runId,
    uiAttach,
    parentTaskToolCallId,
    summaryHub,
    compactId,
    compactLabel,
    compactEpoch,
    summaryGeneration,
    onUpdate,
    isStale,
    transformStream,
  } = options;

  const managed = manager.getAgent(agentId);
  if (!managed) {
    throw new Error(`Agent not found: ${agentId}`);
  }

  const channel = options.channel ?? ensureUIChannel(managed, uiAttach);

  let stream: AsyncIterable<StreamChunk> = manager.runAgentStream(agentId, {
    messages: inputMessages,
    abortSignal,
    threadId,
    runId,
  });
  if (transformStream) {
    stream = transformStream(stream);
  }

  const messages = await consumeAgentStream({
    stream,
    channel,
    parentTaskToolCallId,
    summaryHub,
    compactId,
    compactLabel,
    compactEpoch,
    summaryGeneration,
    onUpdate,
    isStale,
  });

  return { messages, channel };
}
