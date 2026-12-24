/**
 * One owner for a parent agent's per-task run bookkeeping.
 *
 * A `task` call carries three kinds of client-side state: its **phase** (`running` → `summary` |
 * `limit`, read by the subagent rows), its **pre-fork seat** (the eagerly started run, its abort
 * handle and the subagents it already spawned), and — since `run_in_background` exists — its
 * **background ledger row** (the seat handed to the background-work trunk: label, owner session,
 * completion body, delivered flag). They are deliberately one registry, because nothing else can
 * clear "this parent's task state" in one call.
 *
 * ## Why the phase outlives the task but not the session
 *
 * A subagent agent is deliberately **not destroyed** when its task ends (`autoDestroy: false`): the
 * task panel keeps the preview, and `subagent-summaries` reads the phase for that row. Clearing the
 * phase at task end would make a lingering child read as `running` again — a wrong row, not a leak
 * fix. So the phase lives until the **session** ends; {@link SubagentRuns.reset} (called from the
 * session-switch transaction) drops the whole map and aborts any seat still registered for the
 * conversation being left.
 *
 * ## Why the ledger needs an epoch and the command registry does not
 *
 * The command side gets its "a late callback must not resurrect a destroyed registry" guarantee from
 * `AgentCommandService.closing`: the service object is thrown away and the next session builds a new
 * one. This registry is cached in a `WeakMap` keyed by the parent agent, so `reset()` runs on the
 * SAME object the next session will use — a settle that lands after the switch would find a live
 * registry, record a completion into it, and publish a row into the target conversation's channel.
 * {@link SubagentRuns.currentEpoch} is that missing `closing`: a background run captures the epoch it
 * was started in, and a settle from an older epoch is dropped whole (no row, no completion, no wake).
 */

import { isVisibleToSession } from "../jobs/background-work.js";

import { resolveMaxConcurrentTasks, TaskPreforkCoordinator } from "./task-prefork.js";
import { TaskRunState } from "./task-run-state.js";

import type { PreforkDiscard, PreforkDiscardCause } from "./task-prefork.js";
import type { TaskRunPhase, TaskRunTerminalPhase } from "./task-run-state.js";
import type { Epoch } from "../../runtime-types/epoch.js";
import type { SessionJobStatus } from "../../runtime-types/session-payloads.js";
import type { BackgroundWorkChangeSink, BackgroundWorkTerminalStatus } from "../jobs/background-work.js";
import type { ToolDisplayPayload } from "../tools/presentation/types.js";

/**
 * Settled rows kept after delivery, oldest evicted first.
 *
 * A row is the *source* of the repair pass (`reconcileSettledTaskParts`), which runs at the next
 * model call — the only window in which a settled part can have been overwritten by the framework's
 * batched tool result. The cap is therefore generous (a stale row costs nothing) while still
 * bounding a long session; it matches the command registry's finished-job retention.
 */
const MAX_SETTLED_BACKGROUND_ROWS = 50;

/**
 * One background (`run_in_background: true`) task run: the task-side row of the shared jobs ledger.
 *
 * `status` and `body` are the fields the shared snapshot and the completion notification need, in the
 * vocabulary both sources use — which is what lets the task side implement the trunk's port without
 * translating anything.
 */
export interface BackgroundTaskRun {
  toolCallId: string;
  /**
   * Identity of THIS invocation — also the background ledger map key.
   *
   * A provider tool-call id is request-scoped and reused (`call_0` across turns), so the ledger,
   * completion queue, delivery flags and dedupe all key by this unique token while keeping
   * {@link toolCallId} as the model-facing call binding.
   */
  instanceId: string;
  /** Human label (the spawn description, else the prompt's first line). */
  label: string;
  /** The session that started it — snapshotted, like a command job's owner. */
  ownerSessionId?: string;
  /** Parent run that issued the call (dedupe identity for a repeated execute of one invocation). */
  runId?: string | null;
  /** Child subagent id returned to the model in the running handle, once known. */
  subagentId?: string;
  /** The registry epoch this run belongs to (see the header). */
  epoch: number;
  startedAt: number;
  endedAt: number | null;
  status: SessionJobStatus;
  /** Rendered completion detail (task summary + status flags), once settled. */
  body?: string;
  /**
   * The exact value written into the tool part, kept so the repair pass can replay it.
   *
   * TanStack writes every `TOOL_CALL_RESULT` of a batch when the whole tool phase ends, so a task
   * that settles while a sibling tool is still running can be overwritten by its own `running`
   * handle. The ledger is then the only place the settled output still exists.
   */
  output?: unknown;
  /** Display payload that belongs with {@link output} (the part keeps the handle's otherwise). */
  display?: ToolDisplayPayload;
  /** Whether the completion has been handed to the message window. */
  delivered: boolean;
  /**
   * 0-based occurrence of this invocation's `toolCallId` among tool-call parts at start time.
   *
   * Provider ids are reused across turns, so a later invocation can share the same id; this index
   * lets the write-back and repair target the OLD invocation's part instead of the newest one.
   */
  partOccurrence?: number;
}

/** What a settle records: the shared row fields plus the part payload it wrote. */
export interface BackgroundTaskSettlement {
  status: BackgroundWorkTerminalStatus;
  body: string;
  /**
   * The value handed to `addToolResult` — replayed by the repair pass.
   *
   * Optional only so a caller that owns no part (a test, or a future non-part surface) can settle
   * without inventing one; such a row simply cannot be repaired, which is why the real writer always
   * passes it.
   */
  output?: unknown;
  display?: ToolDisplayPayload;
}

/** What a phase transition may assert to prove it still owns the current task. */
export interface TaskPhaseOwnership {
  /** The exact state returned by {@link SubagentRuns.begin} for this child. */
  state?: TaskRunState;
  /** The child subagent id that opened the task. */
  ownerId?: string;
  /** Captured session epoch; a stale epoch may not advance any task. */
  epoch?: Epoch;
}

export class SubagentRuns {
  /** The per-parent seat scheduler (concurrency window + eager runs). */
  readonly prefork: TaskPreforkCoordinator;
  private readonly phases = new Map<string, TaskRunState>();
  /**
   * Background rows, keyed by their unique invocation/run id ({@link BackgroundTaskRun.instanceId}).
   *
   * Provider tool-call ids are request-scoped and reused (`call_0` across turns), so keying this
   * map by toolCallId overwrote a still-running background invocation when a new call reused the
   * id — dropping its settle, notification and part write-back. Several historical rows for one
   * toolCallId therefore coexist here; every lookup by toolCallId is only a convenience over the
   * unique instance id.
   */
  private readonly background = new Map<string, BackgroundTaskRun>();
  private backgroundSeq = 0;
  /** Bumped by {@link reset}: a settle from an older epoch is ignored. */
  private epoch = 0;
  private changeSink: BackgroundWorkChangeSink | null = null;

  constructor(
    getMaxActive: () => number,
    private readonly getOwnerSessionId: () => string | undefined = () => undefined
  ) {
    this.prefork = new TaskPreforkCoordinator(getMaxActive);
  }

  /** Number of task phase records (test/observability). */
  get size(): number {
    return this.phases.size;
  }

  /** Current registry epoch — captured by a background run so a late settle can be recognised. */
  get currentEpoch(): number {
    return this.epoch;
  }

  /**
   * Register (or fetch) the state machine for a task call in the `running` phase.
   *
   * A terminal state belongs to the previous invocation of a reused tool-call id; opening a new
   * task replaces it (with a fresh state, so an old child cannot advance the new one). A live state
   * for the same owner is idempotent (retries / wake re-entry); a different owner replaces it.
   */
  begin(toolCallId: string, ownerId?: string): TaskRunState {
    const existing = this.phases.get(toolCallId);
    if (existing) {
      const terminal = existing.phase !== "running";
      const ownerChanged = ownerId !== undefined && existing.ownerId !== ownerId;
      if (!terminal && !ownerChanged) return existing;
    }
    const state = new TaskRunState(toolCallId, ownerId);
    this.phases.set(toolCallId, state);
    return state;
  }

  state(toolCallId: string): TaskRunState | undefined {
    return this.phases.get(toolCallId);
  }

  /**
   * Move a task to a terminal phase; true only when THIS call performed the transition.
   *
   * Ownership: when a state / owner / epoch is supplied the transition is refused for a stale child
   * (a replaced state after tool-call-id reuse, or a state from a previous session epoch).
   */
  enter(toolCallId: string, phase: TaskRunTerminalPhase, ownership?: TaskPhaseOwnership): boolean {
    if (!toolCallId) return false;
    if (ownership?.epoch && !ownership.epoch.isCurrent()) return false;
    const existing = this.phases.get(toolCallId);
    if (ownership?.state) {
      if (existing !== ownership.state) return false;
      if (ownership.ownerId !== undefined && existing.ownerId !== ownership.ownerId) return false;
      return existing.enterPhase(phase);
    }
    if (ownership?.ownerId !== undefined && existing?.ownerId !== undefined && existing.ownerId !== ownership.ownerId) {
      return false;
    }
    if (existing) return existing.enterPhase(phase);
    const state = new TaskRunState(toolCallId, ownership?.ownerId);
    this.phases.set(toolCallId, state);
    return state.enterPhase(phase);
  }

  /** Current phase (default `running` for an unknown task). */
  read(toolCallId: string | undefined): TaskRunPhase {
    if (!toolCallId) return "running";
    return this.phases.get(toolCallId)?.phase ?? "running";
  }

  /**
   * Drop one task's phase (its child was destroyed, so no row reads it any more).
   *
   * When `ownerId` is supplied (the destroying child's id), only THAT invocation's state is
   * deleted: a newer task reusing the same provider toolCallId keeps its phase.
   */
  forget(toolCallId: string, ownerId?: string): void {
    if (ownerId !== undefined && this.phases.get(toolCallId)?.ownerId !== ownerId) return;
    this.phases.delete(toolCallId);
  }

  // ==========================================================================
  // Background ledger (the task source of the background-work trunk)
  // ==========================================================================

  /** Register the trunk's change sink (one per facade; replaced after a session switch). */
  setChangeSink(sink: BackgroundWorkChangeSink | null): void {
    this.changeSink = sink;
  }

  /**
   * Open a background row for a `task` call being handed to the trunk.
   *
   * A reused tool-call id starts a NEW invocation alongside any older row still held (running or
   * historical): nothing is deleted or overwritten, so an older invocation's late settle still
   * writes its own row, part and notification. Both carry distinct {@link instanceId} tokens.
   */
  beginBackground(input: {
    toolCallId: string;
    label: string;
    partOccurrence?: number;
    runId?: string | null;
  }): BackgroundTaskRun {
    this.claimUnownedBackgroundRows();
    const ownerSessionId = this.getOwnerSessionId();
    const instanceId = `${input.toolCallId}#${++this.backgroundSeq}`;
    const run: BackgroundTaskRun = {
      toolCallId: input.toolCallId,
      instanceId,
      label: input.label,
      ...(ownerSessionId ? { ownerSessionId } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      epoch: this.epoch,
      startedAt: Date.now(),
      endedAt: null,
      status: "running",
      delivered: false,
      ...(input.partOccurrence !== undefined && input.partOccurrence >= 0
        ? { partOccurrence: input.partOccurrence }
        : {}),
    };
    this.background.set(instanceId, run);
    this.notify([]);
    return run;
  }

  /**
   * Find an existing invocation row for a repeated execute of the SAME background call.
   *
   * Identity is (toolCallId, partOccurrence, runId) within the current epoch; a new turn reusing a
   * provider id has a different run id (or a later part occurrence), so real invocations coexist.
   */
  findBackgroundInvocation(
    toolCallId: string,
    partOccurrence: number | undefined,
    runId: string | null
  ): BackgroundTaskRun | undefined {
    this.claimUnownedBackgroundRows();
    const currentOwner = this.getOwnerSessionId();
    for (const run of this.background.values()) {
      if (run.epoch !== this.epoch) continue;
      if (!isVisibleToSession(run.ownerSessionId, currentOwner)) continue;
      if (run.toolCallId !== toolCallId) continue;
      if ((run.partOccurrence === undefined ? undefined : run.partOccurrence) !== partOccurrence) continue;
      if ((run.runId ?? null) !== runId) continue;
      return run;
    }
    return undefined;
  }

  /** Record the child id named by the running handle (so a duplicate execute returns the same id). */
  setBackgroundSubagentId(instanceId: string, subagentId: string): void {
    const run = this.background.get(instanceId);
    if (!run) return;
    run.subagentId = subagentId;
  }

  /** One background row by its unique invocation token. */
  backgroundRun(instanceId: string): BackgroundTaskRun | undefined {
    return this.background.get(instanceId);
  }

  /** The latest invocation token for a background call (undefined when no row exists). */
  backgroundInstanceId(toolCallId: string): string | undefined {
    let latest: BackgroundTaskRun | undefined;
    for (const run of this.background.values()) {
      if (run.toolCallId === toolCallId) latest = run;
    }
    return latest?.instanceId;
  }

  /** Whether `instanceId` is still the live (running) row for `toolCallId` in the captured epoch. */
  isBackgroundRunCurrent(toolCallId: string, instanceId: string, epoch: number): boolean {
    const run = this.background.get(instanceId);
    return run !== undefined && run.toolCallId === toolCallId && run.epoch === epoch && run.status === "running";
  }

  /**
   * Record the terminal transition; `true` only when THIS call performed it.
   *
   * Idempotent for the same reason the command registry's `finish()` is: a second settle must not
   * re-fire `finished` and wake an idle agent for a result it already received. A run from an older
   * epoch is no longer in the map (see the header), so it cannot resurrect a row either — the
   * optional `epoch` makes that a check of the row itself rather than of the caller's memory.
   */
  settleBackground(instanceId: string, settlement: BackgroundTaskSettlement, epoch?: number): boolean {
    const run = this.background.get(instanceId);
    if (!run || run.status !== "running") return false;
    if (epoch !== undefined && run.epoch !== epoch) return false;
    run.status = settlement.status;
    run.endedAt = Date.now();
    run.body = settlement.body;
    run.output = settlement.output;
    if (settlement.display) run.display = settlement.display;
    this.evictDeliveredBackground();
    this.notify([instanceId]);
    return true;
  }

  /**
   * Attach rows created before a session id existed to the first known owner.
   *
   * A background task can open its row during bootstrap before `SessionData.id` exists; leaving
   * `ownerSessionId` undefined made `isVisibleToSession(undefined, id)` permanently false once the
   * id appeared. Rows are claimed ONCE (strict owner isolation afterwards): a row owned by session A
   * is never exposed to session B.
   */
  private claimUnownedBackgroundRows(): void {
    const current = this.getOwnerSessionId();
    if (!current) return;
    for (const run of this.background.values()) {
      if (run.ownerSessionId === undefined) run.ownerSessionId = current;
    }
  }

  /** Rows for the shared jobs snapshot, owner-scoped. */
  backgroundRows(): BackgroundTaskRun[] {
    this.claimUnownedBackgroundRows();
    const current = this.getOwnerSessionId();
    return [...this.background.values()].filter((run) => isVisibleToSession(run.ownerSessionId, current));
  }

  /** Settled, not-yet-delivered rows — the peek half of the delivery contract. */
  pendingBackground(): BackgroundTaskRun[] {
    return this.backgroundRows().filter((run) => run.status !== "running" && !run.delivered);
  }

  /**
   * Settled rows whose part payload the repair pass may need to replay.
   *
   * Delivered rows stay in this list on purpose: delivery marks the *notification*, not the part
   * write, and the two land at different moments. Only the retention cap removes them.
   */
  settledBackground(): BackgroundTaskRun[] {
    return this.backgroundRows().filter((run) => run.status !== "running" && run.output !== undefined);
  }

  /** Drop the oldest delivered rows once retention is exceeded (insertion order = start order). */
  private evictDeliveredBackground(): void {
    if (this.background.size <= MAX_SETTLED_BACKGROUND_ROWS) return;
    for (const [instanceId, run] of this.background) {
      if (this.background.size <= MAX_SETTLED_BACKGROUND_ROWS) break;
      if (run.status !== "running" && run.delivered) this.background.delete(instanceId);
    }
  }

  /** Mark rows delivered by invocation token (the trunk marks only after the notification was persisted). */
  markBackgroundDelivered(instanceIds: readonly string[]): void {
    if (instanceIds.length === 0) return;
    let changed = false;
    for (const instanceId of instanceIds) {
      const run = this.background.get(instanceId);
      if (!run || run.delivered) continue;
      run.delivered = true;
      changed = true;
    }
    // Membership-only: nothing ended here, only a result was handed over. The footer's `pending`
    // count is derived from this flag, so this notification is what clears it.
    if (changed) this.notify([]);
  }

  /**
   * End of a conversation: drop every phase, end every seat, forget every background row.
   *
   * The task-side equivalent of a command-registry teardown — epoch bump (a late settle is dropped),
   * seats aborted, pending queue cleared.
   *
   * It deliberately does NOT publish. Publication belongs to the facade, which must clear the channel
   * FIRST and only then reset its sources; a source that published here would emit a frame while the
   * facade is still open — i.e. the leaving session's rows, resurrected mid-switch — and a second empty
   * frame right after. Reached without a facade (an agent that never had background work) there is
   * nothing subscribed to update, so there is nothing to publish either.
   */
  reset(): void {
    this.epoch += 1;
    this.phases.clear();
    this.background.clear();
    // Drop the facade binding with the rows it describes. A source that keeps the old sink can
    // still publish into a facade the switch has already closed; the epoch would contain the
    // effect, but reset should mean "no link", not "a link the guard ignores".
    this.changeSink = null;
    // Discard the eager seats of the run being left, then end the background ones. Idempotent: the
    // switch transaction already aborts the run (which discards seats). The serial waiters are
    // included because they are NOT registered seats: they would otherwise outlive the switch.
    this.prefork.resetForSessionSwitch();
  }

  private notify(finished: readonly string[]): void {
    this.changeSink?.(finished);
  }
}

/** Minimal identity the registry needs; any object can own a run set. */
export interface SubagentRegistryHost {
  config?: { maxConcurrentTasks?: number };
  getCurrentRunId?(): string | null;
  getEventSessionId?(): string | undefined;
  getSessionData?(): { id?: string } | null;
}

const registries = new WeakMap<object, SubagentRuns>();

/** Get (or lazily create) the run registry for a parent agent. */
export function subagentRuns(parentManaged: SubagentRegistryHost): SubagentRuns {
  let runs = registries.get(parentManaged);
  if (!runs) {
    // Read the cap through the parent so an `updateConfig` after creation is honored; the owner id is
    // read the same way, since a session id only exists after `ensureSessionData()`.
    runs = new SubagentRuns(
      () => resolveMaxConcurrentTasks(parentManaged),
      () => parentManaged.getSessionData?.()?.id
    );
    registries.set(parentManaged, runs);
  }
  return runs;
}

/** The run registry for a parent, when one already exists (non-creating). */
export function peekSubagentRuns(parentManaged: object): SubagentRuns | undefined {
  return registries.get(parentManaged);
}

// ============================================================================
// Phase accessors (thin, so call sites read as before)
// ============================================================================

export function getTaskRunState(parentManaged: SubagentRegistryHost, toolCallId: string): TaskRunState | undefined {
  return subagentRuns(parentManaged).state(toolCallId);
}

export function beginTaskRun(parentManaged: SubagentRegistryHost, toolCallId: string, ownerId?: string): TaskRunState {
  const state = subagentRuns(parentManaged).begin(toolCallId, ownerId);
  // Assigned once: a re-entry (tool phase retry, background wake) must not move the attribution.
  // Optional: validators and hosts may drive the registry with a structural fake that has no run
  // identity. The row is still useful without attribution; do not fail the call for it.
  // One-shot attribution of the parent run. The session id had no reader at all — both settle
  // emits (`task-result.ts`) resolve their session from the live emitter — so a captured copy was
  // bookkeeping that could only drift.
  state.spawnRunId ??= parentManaged.getCurrentRunId?.() ?? undefined;
  return state;
}

/** The parent run that spawned a task, for settle-time rows (undefined for an unknown task). */
export function readTaskRunSpawnId(
  parentManaged: SubagentRegistryHost,
  toolCallId: string | undefined
): string | undefined {
  if (!toolCallId) return undefined;
  return subagentRuns(parentManaged).state(toolCallId)?.spawnRunId;
}

export function enterTaskPhase(
  parentManaged: SubagentRegistryHost,
  toolCallId: string,
  phase: TaskRunTerminalPhase,
  ownership?: TaskPhaseOwnership
): boolean {
  return subagentRuns(parentManaged).enter(toolCallId, phase, ownership);
}

/** Move a task to the `summary` phase (the subagent is writing its own report). */
export function enterTaskSummaryPhase(
  parentManaged: SubagentRegistryHost,
  toolCallId: string,
  ownership?: TaskPhaseOwnership
): boolean {
  return enterTaskPhase(parentManaged, toolCallId, "summary", ownership);
}

/** Move a task to the `limit` phase (budget cutoff; report comes from the fallback). */
export function enterTaskLimitPhase(
  parentManaged: SubagentRegistryHost,
  toolCallId: string,
  ownership?: TaskPhaseOwnership
): boolean {
  return enterTaskPhase(parentManaged, toolCallId, "limit", ownership);
}

export function readTaskRunPhase(
  parentManaged: SubagentRegistryHost,
  toolCallId: string | undefined,
  ownerId?: string
): TaskRunPhase {
  const state = toolCallId ? subagentRuns(parentManaged).state(toolCallId) : undefined;
  if (!state) return "running";
  // A reused provider toolCallId can have been replaced by a newer task's state; an older child
  // must not inherit the new invocation's phase.
  if (ownerId !== undefined && state.ownerId !== undefined && state.ownerId !== ownerId) return "running";
  return state.phase;
}

/**
 * Drop task bookkeeping: one task's phase, or — with no id — the whole conversation.
 *
 * The one entry point for both, because "clear this task" and "clear this session's tasks" are the
 * same registry operation at two scopes; two exported names for it invited a caller to clear twice
 * per switch. Non-creating: an agent that never ran a task must not gain a registry just to clear it.
 */
export function clearTaskRuns(parentManaged: SubagentRegistryHost, toolCallId?: string, ownerId?: string): void {
  const runs = peekSubagentRuns(parentManaged);
  if (!runs) return;
  if (toolCallId) runs.forget(toolCallId, ownerId);
  else runs.reset();
}

/** Test/observability seam: how many task phase records this parent still holds. */
export function countSubagentRuns(parentManaged: SubagentRegistryHost): number {
  return peekSubagentRuns(parentManaged)?.size ?? 0;
}

// ============================================================================
// Pre-fork accessors (same registry, so one clear drops both halves)
// ============================================================================

/** Get (or lazily create) the pre-fork coordinator for a parent agent. */
export function getTaskPreforkCoordinator(parentManaged: SubagentRegistryHost): TaskPreforkCoordinator {
  return subagentRuns(parentManaged).prefork;
}

/**
 * The pre-fork coordinator for a parent, or `undefined` when none exists yet.
 *
 * Non-creating, unlike {@link getTaskPreforkCoordinator}: a reader that only wants to know whether a
 * call is already pre-forked (the extensions middleware deferring its eager `agent:tool-start`) must
 * not bring a coordinator into existence for an agent that never pre-forked anything.
 */
export function peekTaskPreforkCoordinator(parentManaged: SubagentRegistryHost): TaskPreforkCoordinator | undefined {
  return peekSubagentRuns(parentManaged)?.prefork;
}

/**
 * Discard every registered pre-fork, and report each one to the log bridge.
 *
 * The one place registered runs may be thrown away, so every producer of a discard goes through it.
 * The seats are listed here as one inventory because they do not share a call path:
 *
 * - the stream boundaries `onFinish` (only when nothing is pending) / `onAbort` / `onError`;
 * - `ManagedAgent.abort()` — every run abort funnels through it (Esc, force-submit, a host stop,
 *   destroy), and a session switch reaches it too while PAUSED, via `stopIfActive`'s guard;
 * - `ManagedAgent.discardPreforkRuns("run-finish")` — the pump finalizing a turn whose only pending
 *   call could not run, i.e. the case `onFinish` deferred to a join that never came;
 * - `ManagedAgent.reset()` — a session switch or `/new` rewinds the run state without an agent abort;
 * - the restart-style recovery path (which ends the attempt that spawned them — see
 *   `prepareRestartStyleRetry`).
 *
 * The agent-level seats exist because PAUSED is the state a stream hook cannot describe: a wait ends
 * the `chat()` invocation, so `onAbort` never fires for a run abandoned in that window.
 *
 * Two ways this has been called too eagerly. Both orphan a HEALTHY run — the aborted subagent stays
 * in the catalog while the tool phase, finding nothing registered, spawns a second one for the same
 * call id:
 *
 * - on `RUN_STARTED`, which fires once per model **iteration**: iteration N+1's boundary aborted a
 *   pre-fork that iteration N's tool phase was about to join;
 * - on an `onFinish` that merely ends a PAUSING invocation. An approval or client-tool wait ends the
 *   `chat()` invocation and the controller re-pumps after it, so the joining tool phase is still
 *   coming. The caller must therefore ask `hasPendingRunContinuation` first and reach this function
 *   only when nothing is pending. The abandonment boundaries (`onAbort`/`onError`) need no such
 *   check: there the pump is genuinely not coming.
 *
 * This deliberately does NOT reach the detached seats ({@link TaskPreforkCoordinator.abortDetached}):
 * a background task survives its run ending — only a session switch ends it, which is why it is not
 * in `entries`.
 */
export function discardRegisteredPrefork(
  managed: SubagentRegistryHost,
  cause: PreforkDiscardCause,
  emit: (discard: PreforkDiscard) => void = () => {}
): void {
  for (const discard of getTaskPreforkCoordinator(managed).abortAll(cause)) {
    emit(discard);
  }
}
