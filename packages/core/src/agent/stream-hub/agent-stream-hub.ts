/**
 * Per-agent stream hub — one state machine for command / task / compact.
 *
 * The source-specific transport projection stays distinct (`tool` for command,
 * `summary` for text), but the buffer, reset/append/end state and snapshots are
 * shared. That keeps command output from growing a second storage/remount path.
 */

import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";

import { applyAgentStreamAppend, emptyAgentStreamLineBuffer, AGENT_STREAM_SNAPSHOT_LINE_CAP } from "./line-buffer.js";
import {
  agentStreamKey,
  type AgentStreamChannel,
  type AgentStreamEvent,
  type AgentStreamSnapshot,
  type AgentStreamSource,
} from "./types.js";

import type { AgentEventBus } from "../agent-event-bus";

interface StreamEntry {
  source: AgentStreamSource;
  channel: AgentStreamChannel;
  toolCallId?: string;
  compactId?: string;
  label?: string;
  epoch?: string;
  /** Session generation that created this entry; `clearAll()` advances the hub's generation. */
  generation: number;
  seq: number;
  lines: string[];
  pendingLine: string;
  status: AgentStreamSnapshot["status"];
}

export interface AgentStreamResetInput {
  source: AgentStreamSource;
  /** Required for source=command/task. */
  toolCallId?: string;
  /** Required for source=compact. */
  compactId?: string;
  /** Required for source=command; text for task/compact. */
  channel?: AgentStreamChannel;
  /** Optional phase label shown by UI consumers (e.g. multi-pass compaction). */
  label?: string;
  /** Compaction run identity — same-epoch resets become appends upstream. */
  epoch?: string;
  /**
   * Session generation captured when the producer started. A reset from an older generation is
   * ignored after `clearAll()`; omitted (commands, legacy callers) means "current generation".
   */
  generation?: number;
}

function resolveId(input: AgentStreamResetInput): { id: string; channel: AgentStreamChannel } {
  if (input.source === "command") {
    if (!input.toolCallId) throw new Error("agent stream reset(command) requires toolCallId");
    if (input.channel !== "stdout" && input.channel !== "stderr") {
      throw new Error("agent stream reset(command) requires stdout/stderr channel");
    }
    return { id: input.toolCallId, channel: input.channel };
  }
  if (input.source === "task") {
    if (!input.toolCallId) throw new Error("agent stream reset(task) requires toolCallId");
    return { id: input.toolCallId, channel: "text" };
  }
  if (!input.compactId) throw new Error("agent stream reset(compact) requires compactId");
  return { id: input.compactId, channel: "text" };
}

/** Max completed commands retained for remount (both stdout/stderr channels count as one). */
export const MAX_COMPLETED_COMMAND_ENTRIES = 16;
/** Completed task summaries retained for `/summary-streams` after their run ends. */
export const MAX_COMPLETED_TASK_ENTRIES = 16;
/** A newline-free chunk may not grow a task/compact preview's pending line past this. */
const MAX_SUMMARY_PENDING_LENGTH = 64 * 1024;
/** Max settled command ids remembered to reject late transport chunks. */
const MAX_CLOSED_COMMAND_IDS = 1024;

/** Owns live stream state for one ManagedAgent and multicasts events to listeners. */
export class AgentStreamHub {
  private readonly streams = new Map<string, StreamEntry>();
  /**
   * Session generation. `clearAll()` advances it so a producer that started before a session
   * switch cannot recreate a task/compact stream in the new session.
   */
  private generation = 0;
  /**
   * The hub was released at teardown.
   *
   * `dispose()` clears the maps and drops the bus, but a producer can still deliver afterwards:
   * teardown disposes the hub BEFORE aborting the run, so a command pipe that is still draining
   * posts its final chunks into a hub nobody owns. `appendCommand` would recreate an ACTIVE entry
   * (sharing its generation, since command chunks carry none) that no later `end` will close.
   */
  private disposed = false;
  /**
   * Command ids that have already settled. A late chunk must not recreate a pruned stream:
   * `appendCommand` would otherwise reset it as active with no later tool-end to close it.
   * Reopened by the next `agent:tool-start` for the same reused toolCallId (a new call).
   */
  private readonly closedCommandIds = new Set<string>();
  /** Unified event bus for the owning agent (session `summary` / `tool` projection). */
  private eventBus?: AgentEventBus;
  /** Disposer for the tool-start lifecycle subscription that reopens reused command ids. */
  private toolStartUnsub?: () => void;

  /** @internal Attach the agent's scoped unified event bus. */
  setEventBus(bus: AgentEventBus): void {
    this.toolStartUnsub?.();
    if (this.disposed) {
      this.eventBus = undefined;
      return;
    }
    this.eventBus = bus;
    // Child agents emit on their own scoped buses, which up-flow to the parent node's observers.
    // Only reopen command streams for THIS hub's agent: a child's reused `call_0` must not delete
    // the parent's closed tombstone or ended preview.
    const ownerId = bus.scopeId;
    this.toolStartUnsub = bus.on("agent:tool-start", (event) => {
      if (event.agentId !== ownerId) return;
      const payload = event.payload;
      if (payload?.tool_name !== BUILTIN_TOOL_NAMES.runCommand) return;
      const toolCallId = payload.tool_call_id;
      if (!toolCallId || this.disposed) return;
      this.reopenCommand(toolCallId);
    });
  }

  /**
   * A new `run_command` call begins with a reused provider tool-call id: drop the previous call's
   * tombstone and its preview entries so its stream can open fresh. Late chunks of the previous
   * call are still rejected until this point (the tombstone remains in force while nothing new
   * starts).
   *
   * Both an ended preview and a still-active leftover entry are removed (an old active entry would
   * otherwise make the new invocation append into the previous call's buffer). The app streaming
   * store keeps buckets by toolCallId and is cleared by a `tool:clear` frame, so emit one when an
   * old entry was dropped instead of silently leaving its output on screen.
   */
  private reopenCommand(toolCallId: string): void {
    this.closedCommandIds.delete(toolCallId);
    let dropped = false;
    for (const channel of ["stdout", "stderr"] as const) {
      const key = agentStreamKey("command", toolCallId, channel);
      if (!this.streams.has(key)) continue;
      this.streams.delete(key);
      dropped = true;
    }
    if (dropped) this.eventBus?.emit("tool:clear", { kind: "clear", toolCallId });
  }

  /**
   * Release the hub at teardown.
   *
   * `clearAll()` is a session switch — the next session still projects into the same bus. Teardown
   * has no next session, and a host that kept `getStreamHub()` (or an `AgentSession` over it) would
   * otherwise pin the deleted scope's bus node, the settled-command set and the retained stream
   * entries for the life of the process.
   *
   * @internal Called by `LifecycleCoordinator.destroy` while the object graph is still alive.
   */
  dispose(): void {
    this.disposed = true;
    this.toolStartUnsub?.();
    this.toolStartUnsub = undefined;
    this.generation += 1;
    this.streams.clear();
    this.closedCommandIds.clear();
    this.eventBus = undefined;
  }

  /** Current session generation. Producers capture this before a run and pass it to reset/append. */
  getGeneration(): number {
    return this.generation;
  }

  /** Whether a captured generation still belongs to the current session. */
  isCurrentGeneration(generation: number | undefined): boolean {
    return generation === undefined || generation === this.generation;
  }

  getSnapshot(key: string): AgentStreamSnapshot | null {
    const entry = this.streams.get(key);
    if (!entry) return null;
    return this.toSnapshot(key, entry);
  }

  listSnapshots(): AgentStreamSnapshot[] {
    return [...this.streams.entries()].map(([key, entry]) => this.toSnapshot(key, entry));
  }

  reset(input: AgentStreamResetInput): AgentStreamSnapshot | null {
    if (this.disposed) return null;
    const { id, channel } = resolveId(input);
    // A producer from a cleared session must not recreate its task/compact stream NOR release the
    // current session's tombstone for a reused command id: validate the generation FIRST.
    if (input.generation !== undefined && input.generation !== this.generation) return null;
    // A command reset opens a new invocation of the (request-scoped, reusable) tool-call id; it
    // must not stay sealed by the previous invocation's ended tombstone.
    if (input.source === "command") this.closedCommandIds.delete(id);
    const key = agentStreamKey(input.source, id, input.source === "command" ? channel : undefined);
    const entry: StreamEntry = {
      source: input.source,
      channel,
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      ...(input.compactId ? { compactId: input.compactId } : {}),
      ...(input.label ? { label: input.label } : {}),
      ...(input.epoch ? { epoch: input.epoch } : {}),
      generation: input.generation ?? this.generation,
      seq: 1,
      ...emptyAgentStreamLineBuffer(),
      status: "active",
    };
    this.streams.set(key, entry);
    this.emit({
      type: "reset",
      key,
      source: input.source,
      channel,
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      ...(input.compactId ? { compactId: input.compactId } : {}),
      ...(input.label ? { label: input.label } : {}),
      ...(input.epoch ? { epoch: input.epoch } : {}),
      seq: entry.seq,
    });
    return this.toSnapshot(key, entry);
  }

  append(
    key: string,
    chunk: string,
    options?: { epoch?: string; maxCompleteLines?: number; generation?: number }
  ): void {
    if (this.disposed || !chunk) return;
    const entry = this.streams.get(key);
    if (!entry) return;
    // A reset/append from a session that has already been cleared must not resurrect the stream.
    if (options?.generation !== undefined && entry.generation !== options.generation) return;
    // A compaction key is stable (`compact:<agentId>`), so an old epoch's late chunk must
    // never append to a newer compaction that is already active. This check applies to
    // active entries too; same-epoch follow-up passes still append normally.
    if (options?.epoch !== undefined && entry.epoch !== undefined && options.epoch !== entry.epoch) return;
    if (entry.status === "ended") {
      // Late chunks after end are ignored — unless the append belongs to the
      // same compaction epoch, which reopens the ended stream (follow-up pass
      // of a multi-pass summarization continues the banner instead of resetting).
      const sameEpoch = options?.epoch !== undefined && options.epoch === entry.epoch;
      if (!sameEpoch) return;
      entry.status = "active";
    }

    const next = applyAgentStreamAppend({ lines: entry.lines, pendingLine: entry.pendingLine }, chunk, {
      maxCompleteLines: options?.maxCompleteLines ?? AGENT_STREAM_SNAPSHOT_LINE_CAP,
    });
    entry.lines = next.lines;
    // The line buffer only trims COMPLETE lines; a stream that emits one huge newline-free chunk
    // (a minified JSON blob, a long stack trace) would otherwise grow `pendingLine` without bound.
    // Commands have the per-stream byte cap below; summaries had none.
    entry.pendingLine =
      entry.source === "command" || next.pendingLine.length <= MAX_SUMMARY_PENDING_LENGTH
        ? next.pendingLine
        : next.pendingLine.slice(-MAX_SUMMARY_PENDING_LENGTH);
    entry.seq += 1;
    this.emit({
      type: "append",
      key,
      source: entry.source,
      channel: entry.channel,
      ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
      chunk,
      seq: entry.seq,
    });
  }

  end(key: string, generation?: number): void {
    if (this.disposed) return;
    const entry = this.streams.get(key);
    if (!entry) return;
    if (generation !== undefined && entry.generation !== generation) return;
    if (entry.status === "ended") return;
    entry.status = "ended";
    entry.seq += 1;
    this.emit({
      type: "end",
      key,
      source: entry.source,
      channel: entry.channel,
      seq: entry.seq,
    });
    // Task streams are keyed by tool-call id, so every delegated task used to leave a dead entry
    // behind until the session switched (`clearAll`). `pruneCommandEntries` deliberately skips
    // non-command sources, so this is the only bound for them.
    if (entry.source === "task") this.pruneTaskEntries(key);
  }

  /**
   * Bound completed task summaries; the active stream is never evicted.
   *
   * A task's result also lives on its tool part, so dropping an old preview only costs a `/resume`
   * snapshot line — keeping them forever cost memory in every long session and grew the payload of
   * `/summary-streams` without bound.
   */
  private pruneTaskEntries(keepKey: string): void {
    const completed: string[] = [];
    for (const [key, entry] of this.streams) {
      if (entry.source !== "task" || entry.status !== "ended" || key === keepKey) continue;
      completed.push(key);
    }
    // `>=`, not `>` like `pruneCommandEntries`: `keepKey` is EXCLUDED from `completed` above, so
    // the just-ended entry is the one this loop does not count. Leaving `MAX - 1` others plus that
    // kept key is exactly `MAX` retained task summaries. (Command entries pass a key that is not in
    // their `completed` group at all, so the two loops differ on purpose.)
    while (completed.length >= MAX_COMPLETED_TASK_ENTRIES) {
      const oldest = completed.shift();
      if (!oldest) break;
      this.streams.delete(oldest);
    }
  }

  /** Append a command chunk; opens the stdout/stderr stream on first use. */
  appendCommand(toolCallId: string, channel: "stdout" | "stderr", chunk: string): void {
    // Released hub: every writer is gone and nothing would ever close an entry this recreated.
    if (this.disposed) return;
    // A command that already settled must not be revived by a late transport chunk. Its final
    // output is owned by the tool result; recreating a preview here would leave an active entry
    // with no later tool-end to close it.
    if (this.closedCommandIds.has(toolCallId)) return;
    const key = agentStreamKey("command", toolCallId, channel);
    const existing = this.streams.get(key);
    if (!existing || existing.status === "ended") {
      this.reset({ source: "command", toolCallId, channel });
      this.pruneCommandEntries(key);
    }
    // Command previews are byte-capped below; do not apply the task/compact line-snapshot cap
    // first, or a 500-line chatty command loses its head before the 256KB byte budget matters.
    this.append(key, chunk, { maxCompleteLines: 0 });
    this.capCommandEntry(this.streams.get(key));
  }

  /** Mark both command channels as settled, so pruning may evict them. */
  endCommand(toolCallId: string): void {
    if (this.disposed) return;
    this.rememberClosedCommand(toolCallId);
    for (const channel of ["stdout", "stderr"] as const) {
      this.end(agentStreamKey("command", toolCallId, channel));
    }
    this.pruneCommandEntries("");
  }

  /** Settle every command stream after an abandoned run, retaining completed previews. */
  endAllCommands(): void {
    if (this.disposed) return;
    for (const [key, entry] of this.streams) {
      if (entry.source !== "command") continue;
      if (entry.toolCallId) this.rememberClosedCommand(entry.toolCallId);
      this.end(key);
    }
    this.pruneCommandEntries("");
  }

  /**
   * Remember a settled command id so a late transport chunk cannot revive it.
   *
   * The set is insertion-ordered and capped. A command id older than the cap may in theory be
   * revived by an extremely late chunk, but that requires more than 1024 subsequent commands and
   * is preferable to growing the tombstone set for the lifetime of a long session.
   */
  private rememberClosedCommand(toolCallId: string): void {
    if (!toolCallId) return;
    this.closedCommandIds.add(toolCallId);
    while (this.closedCommandIds.size > MAX_CLOSED_COMMAND_IDS) {
      const oldest = this.closedCommandIds.values().next().value;
      if (oldest === undefined) break;
      this.closedCommandIds.delete(oldest);
    }
  }

  /** Keep command previews at the old 256KB per-stream ceiling (not just line count). */
  private capCommandEntry(entry: StreamEntry | undefined): void {
    if (!entry || entry.source !== "command") return;
    const MAX = 256 * 1024;
    let total = entry.pendingLine.length + entry.lines.reduce((sum, line) => sum + line.length + 1, 0);
    while (total > MAX && entry.lines.length > 0) {
      const removed = entry.lines.shift()!;
      total -= removed.length + 1;
    }
    if (total > MAX && entry.pendingLine.length > MAX) {
      entry.pendingLine = entry.pendingLine.slice(-MAX);
    }
  }

  /**
   * Bound completed commands; active streams are never evicted.
   *
   * A command owns two keys (stdout/stderr). Evicting by key could leave half a stream in
   * `/tool-buffers`, so group by toolCallId and drop both channels together.
   */
  private pruneCommandEntries(keepKey: string): void {
    const groups = new Map<string, { keys: string[]; completed: boolean }>();
    for (const [key, entry] of this.streams) {
      if (entry.source !== "command" || !entry.toolCallId) continue;
      const group = groups.get(entry.toolCallId) ?? { keys: [], completed: true };
      group.keys.push(key);
      group.completed &&= entry.status === "ended";
      groups.set(entry.toolCallId, group);
    }

    const completed = [...groups.values()].filter((group) => group.completed && !group.keys.includes(keepKey));
    while (completed.length > MAX_COMPLETED_COMMAND_ENTRIES) {
      const oldest = completed.shift();
      if (!oldest) break;
      for (const key of oldest.keys) this.streams.delete(key);
    }
  }

  /**
   * Clear both command channels for a tool call.
   *
   * Retry semantics: removing the tombstone too lets a re-executed call with the same
   * `toolCallId` stream again. A caller that only wants to hide a settled preview should not use
   * this method; `endCommand` / `clearAll` keep the tombstone so a late chunk stays discarded.
   */
  clearCommand(toolCallId: string, options: { emit?: boolean } = {}): void {
    if (this.disposed) return;
    this.closedCommandIds.delete(toolCallId);
    for (const channel of ["stdout", "stderr"] as const) {
      const key = agentStreamKey("command", toolCallId, channel);
      this.streams.delete(key);
    }
    if (options.emit !== false) {
      this.eventBus?.emit("tool:clear", { kind: "clear", toolCallId });
    }
  }

  /**
   * Drop every live stream (command / task / compact) on reset or session restore.
   *
   * Command ids are marked settled first so a transport chunk still in flight cannot recreate a
   * preview in the new session. Existing and previously-pruned command buffers are cleared for
   * subscribers before the local map is dropped; task/compact streams are ended. A client that
   * missed a frame still gets the new snapshot from `/summary-streams` / `/tool-buffers` on resync.
   */
  clearAll(): void {
    if (this.disposed) return;
    this.generation += 1;
    const commandIds = new Set(this.closedCommandIds);
    for (const [key, entry] of this.streams) {
      if (entry.source === "command") {
        if (entry.toolCallId) {
          commandIds.add(entry.toolCallId);
          this.rememberClosedCommand(entry.toolCallId);
        }
        continue;
      }
      this.end(key);
    }
    for (const toolCallId of commandIds) {
      this.eventBus?.emit("tool:clear", { kind: "clear", toolCallId });
    }
    this.streams.clear();
  }

  private toSnapshot(key: string, entry: StreamEntry): AgentStreamSnapshot {
    return {
      key,
      source: entry.source,
      channel: entry.channel,
      ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
      ...(entry.compactId ? { compactId: entry.compactId } : {}),
      ...(entry.label ? { label: entry.label } : {}),
      ...(entry.epoch ? { epoch: entry.epoch } : {}),
      seq: entry.seq,
      lines: entry.lines.slice(),
      pendingLine: entry.pendingLine,
      status: entry.status,
    };
  }

  private emit(event: AgentStreamEvent): void {
    if (event.source === "command") {
      if (event.type === "append" && event.toolCallId) {
        this.eventBus?.emit("tool:chunk", {
          kind: "chunk",
          chunk: {
            toolCallId: event.toolCallId,
            type: event.channel === "stderr" ? "stderr" : "stdout",
            chunk: event.chunk,
          },
        });
      }
      return;
    }
    // Session `summary` projection — the bus is the single change mechanism.
    this.eventBus?.emit("session:summary", event);
  }
}
