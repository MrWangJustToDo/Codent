/**
 * The lifecycle half of a `run_in_background` task: start, settle, repair, and the interrupted hand-off.
 *
 * The source that projects `SubagentRuns` onto the background-work trunk's port lives in
 * `task-work-source.ts` (this module only runs a task and writes its outcome back). Two rules shape
 * everything here:
 *
 * 1. **{@link startBackgroundTask}** hands a `task` call to a detached pre-fork seat and, when that run
 *    settles, writes the outcome back into the tool part and records the completion. It does NOT
 *    publish to the jobs channel, does NOT wake the agent and does NOT inject anything: `finished`
 *    from the ledger drives all three through the owning agent's single change handler.
 * 2. **The write-back is replayable** ({@link reconcileSettledTaskParts}) **and the restore path can
 *    close it out** ({@link cancelInterruptedBackgroundTasks}).
 *
 * Why the write-back exists at all: the tool returned a `running` handle immediately, so the part the
 * model/user sees would otherwise stay a spinner forever. `addToolResult` is not UI-only — the next
 * turn's wire re-projects the part's output through the tool's own `toModelOutput`
 * (`tool-compact`), so the summary also lands in its natural position. That does not remove the need
 * for the notification: a live run's next model call does not re-read the channel, and a compaction may
 * have dropped this call entirely.
 *
 * Why it has a second half: the framework writes a whole tool phase's results when the batch ends, so
 * a task that settles while a sibling tool still runs is overwritten by its own `running` handle
 * (`reconcileSettledTaskParts` replays the settled payload from the ledger at the next model call).
 */

import { isBusyStatus } from "../../runtime-types/agent-status.js";
import { errorMessage } from "../../utils/errors.js";
import { SESSION_END_CANCELLED_MESSAGE } from "../jobs/background-work.js";
import { settleToolCallsAs } from "../stream/incomplete-tool-calls.js";
import { findLastToolCallPart } from "../stream/message-parts.js";
import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";
import { getBuiltinToolPresentation } from "../tools/presentation/builtin.js";
import { computeToolDisplay } from "../tools/presentation/compute-display.js";
import {
  attachResultAtOccurrence,
  countToolCallOccurrences,
  findToolCallOccurrence,
} from "../ui/duplicate-tool-calls.js";

import { subagentRuns, peekSubagentRuns } from "./subagent-runs.js";
import {
  buildTaskOutput,
  failedTaskOutput,
  formatTaskModelText,
  interruptedTaskOutput,
  isRestoreInterruptedTaskOutput,
  isRunningTaskOutput,
} from "./task-output.js";

import type { SubagentRuns } from "./subagent-runs.js";
import type { PreforkSeatHandle } from "./task-prefork.js";
import type { SubagentResult } from "./types.js";
import type { ResolvedCoreEnv } from "../../env";
import type { ManagedAgent } from "../../runtime-types/hosts.js";
import type { RestoredTaskSettlement } from "../../runtime-types/session-host.js";
import type { BackgroundWorkTerminalStatus } from "../jobs/background-work.js";
import type { ToolDisplayPayload } from "../tools/presentation/types.js";
import type { UIMessage } from "@tanstack/ai";

// ============================================================================
// Start / settle
// ============================================================================

export interface StartBackgroundTaskInput {
  /** The parent agent that owns the run and its ledger row. */
  managed: ManagedAgent;
  coreEnv: ResolvedCoreEnv;
  toolCallId: string;
  /** Human label for the footer row and the notification (description, else the prompt's head). */
  label: string;
  /** The call's own input, so the display payload renders exactly like a blocking task's. */
  input: unknown;
  /**
   * Serial spawn, used only when no pre-fork seat is registered for this call (the middleware
   * normally spawned one at `TOOL_CALL_END`). The signal is the background run's OWN controller — not
   * the parent run's — so a parent abort cannot kill work it was told to leave running.
   *
   * The child id is supplied by the caller ({@link serialSubagentId}) rather than generated inside
   * this closure, because the `running` handle returned to the model is built synchronously, before
   * the serial spawn is ever invoked, and it must name the run it started.
   */
  spawn: (abortSignal: AbortSignal) => Promise<SubagentResult>;
  /** The id {@link spawn} will use. Only read when no pre-fork seat exists for the call. */
  serialSubagentId: string;
}

/**
 * Hand a `task` call to the trunk and return without waiting.
 *
 * Ordering matters twice:
 *
 * - the ledger row is opened BEFORE the seat is detached, so the row exists by the time any change
 *   can be published (and the footer shows `running` from the first frame);
 * - the owning epoch is captured BEFORE the run is started, so a session switch that happens while the
 *   run is in flight is recognised at settle time and the result is dropped whole.
 *
 * Two guards, and they answer DIFFERENT questions — conflating them was a real defect:
 *
 * - **Epoch = ownership.** A switch bumps it (`SubagentRuns.reset()`); the row is already gone and the
 *   seat aborted, so there is nothing left to report into and the settle is dropped whole.
 * - **Switching in flight = transcript safety.** A write that lands mid-transaction would be persisted
 *   into whichever transcript the switch ends up on. That check gates the PART write only. It must not
 *   gate the ledger settle: a restore (even a FAILED `/resume`, which deliberately keeps background work
 *   alive) can re-hydrate the same session's channel, and dropping the completion then left a row
 *   `running` forever — no notification, no wake, and a footer counting work that had already finished.
 *
 * The settle itself is unconditional (`finally`): a footer row that never ends and an unhandled
 * rejection are the same bug seen from two sides, and `buildTaskOutput` really can throw (its disk
 * cache write goes through CoreEnv).
 *
 * Returns the id the `running` handle should name — the pre-forked child's once a concurrency slot
 * admitted it, else the id the serial spawn will use — or `undefined` while a pre-fork seat is
 * still queued (no child exists yet, so naming one would point the row at nothing).
 */
export function startBackgroundTask(input: StartBackgroundTaskInput): string | undefined {
  const { managed, coreEnv, toolCallId, label } = input;
  const runs = subagentRuns(managed);
  // Capture which occurrence of this (reused) toolCallId belongs to THIS invocation before any
  // newer turn can add another part with the same provider id.
  const startMessages = managed.getUI?.()?.getMessages() ?? [];
  const partOccurrence = countToolCallOccurrences(startMessages, toolCallId) - 1;
  const runId = managed.getCurrentRunId?.() ?? null;
  // A repeated execute for the SAME invocation (same provider id, part occurrence and run) is
  // idempotent: without this it opened a second ledger row and tried to detach/start a second seat
  // for a run that already owns one. Provider-id reuse across turns has a different run id (or a
  // different part occurrence), so genuine invocations still coexist.
  const existing = runs.findBackgroundInvocation(toolCallId, partOccurrence >= 0 ? partOccurrence : undefined, runId);
  if (existing) return existing.subagentId;
  const run = runs.beginBackground({ toolCallId, label, partOccurrence, runId });
  const epoch = run.epoch;
  const instanceId = run.instanceId;
  const isCurrentRun = (): boolean =>
    runs.currentEpoch === epoch && runs.isBackgroundRunCurrent(toolCallId, instanceId, epoch);

  let started: { promise: Promise<SubagentResult>; preforked: boolean; seat: PreforkSeatHandle };
  let settled: Promise<SubagentResult>;
  try {
    started = detachOrStart(runs, input);
    settled = started.promise;
  } catch (error) {
    // Registration refused: settle the row we just opened instead of handing back a handle nobody
    // holds, then report the failure to the model through the tool call. A settle failure must never
    // replace the original registration error.
    const message = `The background task could not be started: ${errorMessage(error)}`;
    try {
      settlePart(failedTaskOutput(message), { status: "failed", body: message });
    } catch (settleError) {
      emitBackgroundDiagnostic(managed, "Background task failure could not be recorded", settleError);
    }
    throw error;
  }

  // Both arms are observed: an unobserved rejection here would crash the host process (the pre-fork
  // coordinator documents the same hazard for its own settle promise). `finalize` is itself
  // contained, and the trailing catch is the belt for anything that somehow escapes it.
  void settled
    .then(
      (result) => finalize(result),
      (error: unknown) => finalize(null, error)
    )
    .catch((failure: unknown) => {
      emitBackgroundDiagnostic(managed, "Background task finalization failed", failure);
    });

  const startedId = started.preforked ? started.seat.spawnedSubagentId() : input.serialSubagentId;
  if (startedId !== undefined) runs.setBackgroundSubagentId(instanceId, startedId);
  return startedId;

  async function finalize(result: SubagentResult | null, error?: unknown): Promise<void> {
    try {
      // Ownership guard: the conversation this row belongs to is gone, or the call id was reused by
      // a newer invocation (which replaced the ledger row).
      if (!isCurrentRun()) return;

      if (!result) {
        reportFailure(
          `The background task failed before producing a summary: ${errorMessage(error ?? "unknown error")}`
        );
        return;
      }

      const output = await buildTaskOutput(coreEnv, toolCallId, result, { runInBackground: true });
      // The cache write above is async: a switch or a newer invocation may have started while it ran.
      if (!isCurrentRun()) return;

      settlePart(output, { status: taskStatusForResult(result), body: formatTaskModelText(output) });
    } catch (failure) {
      // Whatever went wrong, the row must not stay `running`: the transcript, the footer and the
      // notification are all derived from this one settle, and a stuck row is a screen that lies.
      // The failure reporting path is itself contained so finalize can never reject.
      try {
        reportFailure(`The background task finished but its result could not be recorded: ${errorMessage(failure)}`);
      } catch (reportFailureError) {
        emitBackgroundDiagnostic(managed, "Background task failure could not be recorded", reportFailureError);
      }
    } finally {
      // Release ONLY this detached seat: a newer call reusing the same toolCallId must keep its own.
      try {
        started.seat.forget();
      } catch (forgetError) {
        emitBackgroundDiagnostic(managed, "Background task seat cleanup failed", forgetError);
      }
    }
  }

  /** Settle the part and the row as a failure (same two writes the happy path makes). */
  function reportFailure(message: string): void {
    if (!isCurrentRun()) return;
    settlePart(failedTaskOutput(message), { status: "failed", body: message });
  }

  /**
   * Write the part, then record the SAME payload in the ledger.
   *
   * The ledger copy is what makes the write-back recoverable: the framework writes every batched
   * `TOOL_CALL_RESULT` when the whole tool phase ends, so a task that settles while a sibling tool is
   * still running is overwritten by the `running` handle it just replaced. The next model call repairs
   * it from here (`reconcileSettledTaskParts`) — outside that window the two writes never disagree.
   */
  function settlePart(output: unknown, row: { status: BackgroundWorkTerminalStatus; body: string }): void {
    if (!isCurrentRun()) return;
    // The display is a pure function of the settled output, so compute it BEFORE any transcript
    // write and keep it on the ledger unconditionally. If `addToolResult` or `attachToolDisplay`
    // throws (or the part write is skipped), the ledger still holds the payload the repair pass
    // needs to replace a stale `running` display — otherwise the row stays running forever.
    const channel = managed.getUI?.();
    let display: ToolDisplayPayload;
    try {
      display = computeTaskDisplay(channel ?? {}, output, input.input);
    } catch {
      // A broken presentation resolver must not stop the settle; an empty payload still clears the
      // stale `running` display on the repair pass.
      display = {};
    }
    let writeFailed = false;
    try {
      writePart(output, display);
    } catch (writeError) {
      // A part-write failure must not strand the ledger row as `running`: the ledger settle below is
      // unconditional, and the error is reported as a diagnostic instead of replacing the result.
      writeFailed = true;
      emitBackgroundDiagnostic(managed, "Background task result could not be written to the transcript", writeError);
    }
    try {
      runs.settleBackground(instanceId, { ...row, output, display }, epoch);
    } catch (settleError) {
      emitBackgroundDiagnostic(managed, "Background task ledger settle failed", settleError);
    }
    if (writeFailed) return;
    // The settle is an ASYNC event outside the run. When the run that started this task has since
    // been aborted, `wakeForBackgroundCompletion` refuses (deliberately), so no pump and no
    // pump-complete persist follow — the channel write above would live only in memory. The next
    // restore would then see the on-disk `running` handle and mark a FINISHED task interrupted.
    // Persist here, under the same switch guard `writePart` uses. Only when no run is active: a live
    // pump owns the next `pump-complete`, and writing its mid-stream transcript here would land a
    // partial assistant message on disk. A parked interaction (waiting/awaiting_user) is an unfinished
    // turn too, and a compaction lease owns the phase even when a fault projects a terminal status —
    // `hasActiveWork` covers both (`isBusyStatus` treated them as idle).
    if (
      channel &&
      managed.isSessionSwitching?.() !== true &&
      !(managed.hasActiveWork?.() ?? isBusyStatus(managed.getStatus()))
    ) {
      managed.maybeSaveSessionUIMessages?.(channel.getMessages(), "pump-complete");
    }
  }

  /**
   * Write the result into the tool part — the surface the user and the next turn read.
   *
   * `addToolResult` settles the part for BOTH readers: the row (output) and, next turn, the model wire
   * (re-projected through `toModelOutput`). The display payload has to be replaced explicitly — the one
   * attached for the running handle would otherwise persist, since it is a function of the output.
   *
   * Skipped while a switch is in flight: that write would land in the transcript the switch is about
   * to target. The completion still settles and still notifies, and the row keeps its payload — but a
   * switch CLEARS the ledger, so the repair pass cannot reach it either; the part is instead settled as
   * interrupted when that session is next restored (`cancelInterruptedBackgroundTasks`).
   */
  function writePart(output: unknown, display: ToolDisplayPayload): void {
    const channel = managed.getUI?.();
    if (!channel) return;
    if (managed.isSessionSwitching?.()) return;
    writeTaskPart(channel, toolCallId, partOccurrence, output, input.input, display);
  }
}

/**
 * Take the run: an already registered pre-fork (the normal path — the middleware spawned it at
 * `TOOL_CALL_END`) or, when there is none, a seat started here and immediately detached.
 *
 * Both end up detached, which is what keeps run-lifecycle discards (`abortAll`) away from it: a
 * background task is only stopped by the session-switch path.
 */
function detachOrStart(
  runs: SubagentRuns,
  input: StartBackgroundTaskInput
): { promise: Promise<SubagentResult>; preforked: boolean; seat: PreforkSeatHandle } {
  const { toolCallId } = input;
  const detached = runs.prefork.detachSeat(toolCallId);
  if (detached) return { promise: detached.promise, preforked: true, seat: detached };

  const controller = new AbortController();
  const registered = runs.prefork.start(
    toolCallId,
    () => controller.abort("session-ended"),
    (seat) => {
      // Record the child on THIS seat before spawning so an abort cascade can tell this background
      // child apart from a foreground invocation that reuses the same provider call id.
      seat.recordSpawn(input.serialSubagentId);
      return input.spawn(controller.signal);
    }
  );
  if (!registered) {
    // A duplicate registration (a live foreground seat for this reused id, or an invocation that
    // was already accepted) registers nothing. Refuse loudly instead of detaching whatever seat
    // happens to be there or handing back a handle nobody owns.
    throw new Error(`Background task ${toolCallId} could not be registered`);
  }
  const started = runs.prefork.detachSeat(toolCallId);
  if (!started) {
    // Registration succeeded but the seat vanished before detach; refuse loudly rather than
    // reporting a running handle for a run nobody holds.
    throw new Error(`Background task ${toolCallId} could not be detached`);
  }
  return { promise: started.promise, preforked: false, seat: started };
}

/**
 * Render the task display payload for a settled output (same descriptor the blocking path uses).
 *
 * The payload is written even when it renders to NOTHING (`{}`), because "nothing" is itself an
 * answer: the row attached for the `running` handle summarizes as `running`, and leaving it in place
 * after the settle made a finished task read as in-progress forever (`display.summary` wins over the
 * host's own formatter). Clearing it lets the host fall back to the settled output.
 */
function computeTaskDisplay(
  channel: {
    resolveToolPresentation?: (name: string) => NonNullable<ReturnType<typeof getBuiltinToolPresentation>> | undefined;
    canRenderWithBuiltin?: (name: string) => boolean;
  },
  output: unknown,
  input: unknown
): ToolDisplayPayload {
  return (
    computeToolDisplay(
      BUILTIN_TOOL_NAMES.task,
      output,
      input,
      (name) => channel.resolveToolPresentation?.(name) ?? getBuiltinToolPresentation(name),
      (name) => channel.canRenderWithBuiltin?.(name) ?? true
    ) ?? {}
  );
}

/** Locate the nth (0-based) tool-call part carrying `toolCallId`; `-1` falls back to the last. */
function findToolCallExact(
  messages: readonly UIMessage[],
  toolCallId: string,
  occurrence: number | undefined
): { messageIndex: number; partIndex: number; part: Record<string, unknown> } | undefined {
  const total = countToolCallOccurrences(messages, toolCallId);
  if (total === 0) return undefined;
  const normalized = occurrence !== undefined && occurrence >= 0 && occurrence < total ? occurrence : total - 1;
  const position = findToolCallOccurrence(messages, toolCallId, normalized);
  if (!position) return undefined;
  const part = messages[position.messageIndex]?.parts?.[position.partIndex] as unknown as Record<string, unknown>;
  return { ...position, part };
}

interface TaskPartChannel {
  getMessages(): UIMessage[];
  addToolResult(id: string, output: unknown): void;
  attachToolDisplay(id: string, display: ToolDisplayPayload): void;
  /** Copy-on-write processor patch that does NOT refresh the run-boundary snapshot. */
  patchMessages?(messages: UIMessage[]): void;
  resolveToolPresentation?: (name: string) => NonNullable<ReturnType<typeof getBuiltinToolPresentation>> | undefined;
  canRenderWithBuiltin?: (name: string) => boolean;
}

/**
 * Write a settled output to THIS invocation's tool part.
 *
 * When the provider reused the toolCallId for a newer invocation, the channel's `addToolResult`
 * targets the LAST part with that id — writing an older task's result there would clobber the newer
 * call. In that case we patch the recorded occurrence directly (and its paired tool-result) through
 * the channel's copy-on-write `patchMessages` (never `setMessages`, which refreshes the run-boundary
 * snapshot and drops streaming text); a unique id (or the newest occurrence) keeps the normal SDK
 * writer path.
 */
function writeTaskPart(
  channel: TaskPartChannel,
  toolCallId: string,
  occurrence: number | undefined,
  output: unknown,
  input: unknown,
  precomputedDisplay?: ToolDisplayPayload
): ToolDisplayPayload {
  const display = precomputedDisplay ?? computeTaskDisplay(channel, output, input);
  const messages = channel.getMessages();
  const total = countToolCallOccurrences(messages, toolCallId);
  const isOlderDuplicate = total > 1 && occurrence !== undefined && occurrence >= 0 && occurrence < total - 1;
  if (isOlderDuplicate) {
    if (channel.patchMessages) {
      const next = attachResultAtOccurrence(messages, toolCallId, occurrence, output, undefined, { display });
      if (next) channel.patchMessages(next);
    }
    return display;
  }
  channel.addToolResult(toolCallId, output);
  channel.attachToolDisplay(toolCallId, display);
  return display;
}

// ============================================================================
// Row vocabulary, part repair, and the interrupted-session hand-off
// ============================================================================

/**
 * Map a finished subagent run onto the shared status vocabulary.
 *
 * `aborted` is a stop someone asked for (`killed`), while `incomplete` covers every bad end that is
 * not a cancel — budget cutoff, output truncation, error, empty summary — so it reads as `failed`.
 * Neither is `exited`: that word means "finished the work", and a task row that says so after a
 * budget cutoff would contradict the same result's `[task status: reachedLimit=true]`.
 *
 * Lives here rather than in `agent/jobs/background-work.ts` because it is the only task-shaped rule
 * on the trunk: the shared module must not import `SubagentResult` just to describe one kind.
 */
export function taskStatusForResult(
  result: Pick<SubagentResult, "aborted" | "incomplete">
): BackgroundWorkTerminalStatus {
  if (result.aborted) return "killed";
  if (result.incomplete) return "failed";
  return "exited";
}

/**
 * Re-apply a settled result whose tool part was overwritten by the framework's batched write.
 *
 * TanStack writes a whole tool phase's `TOOL_CALL_RESULT` chunks only when EVERY tool of that batch
 * has finished. A background task returns its `running` handle inside that phase, so the batched write
 * lands later — and a subagent that settles in between is overwritten by the handle it just replaced.
 * Nothing else would ever rewrite the part: the row reads `running`, the wire keeps telling the model
 * "do not poll, a completion will arrive", and the completion has already been delivered.
 *
 * Called at every model-call boundary (the pump, before it reads the channel), which is always after
 * the previous phase's batched write and always before the next wire projection. Cheap when nothing is
 * wrong: one ledger scan plus one part lookup per settled row.
 */
export interface TaskBackgroundHost {
  getUI?():
    | {
        getMessages(): UIMessage[];
        addToolResult(id: string, output: unknown): void;
        attachToolDisplay(id: string, display: ToolDisplayPayload): void;
        patchMessages?(messages: UIMessage[]): void;
      }
    | undefined;
  isSessionSwitching?(): boolean;
}

export function reconcileSettledTaskParts(managed: TaskBackgroundHost): void {
  const runs = peekSubagentRuns(managed);
  if (!runs) return;
  const channel = managed.getUI?.();
  if (!channel) return;
  if (managed.isSessionSwitching?.()) return;
  for (const run of runs.settledBackground()) {
    const messages = channel.getMessages();
    const total = countToolCallOccurrences(messages, run.toolCallId);
    const exact = findToolCallExact(messages, run.toolCallId, run.partOccurrence);
    const part =
      exact !== undefined
        ? { ...exact.part, output: exact.part.output }
        : findLastToolCallPart(messages, run.toolCallId);
    if (!part) continue;
    // Two output shapes are ours to replace: the running handle, and the cancel marker a RESTORE
    // wrote for a session that ended. Widening to the marker is what makes a same-session resume
    // repairable — the marker is `completed`, so the old guard (`isRunningTaskOutput`) could never
    // match it again and a finished task stayed "cancelled because the session ended" for the rest
    // of the session.
    const outputNeedsRepair = isRunningTaskOutput(part.output) || isRestoreInterruptedTaskOutput(part.output);
    const desiredDisplay = run.display ?? {};
    // A settle can also fail HALFWAY: the output write landed but the display update threw (or the
    // part write threw after computing the display). Then the output is settled while the old
    // `running` payload still wins over the host formatter. Repair the display whenever it differs
    // from the settled payload, even if the output itself no longer needs rewriting.
    const displayNeedsRepair = !displayPayloadEqual((part as { display?: ToolDisplayPayload }).display, desiredDisplay);
    if (!outputNeedsRepair && !displayNeedsRepair) continue;
    const isOlderDuplicate =
      total > 1 &&
      run.partOccurrence !== undefined &&
      run.partOccurrence >= 0 &&
      run.partOccurrence < total - 1 &&
      exact !== undefined;
    if (isOlderDuplicate) {
      if (!channel.patchMessages || !exact) continue;
      const next = attachResultAtOccurrence(
        messages,
        run.toolCallId,
        run.partOccurrence!,
        run.output,
        undefined,
        // Replace/clear the running display even when the ledger row predates a stored display.
        { display: desiredDisplay }
      );
      if (next) channel.patchMessages(next);
      continue;
    }
    channel.addToolResult(run.toolCallId, run.output);
    // Unconditional: an old `running` display payload wins over the host formatter, so a settled
    // part must always get the settled payload (or an explicit empty payload that clears it).
    channel.attachToolDisplay(run.toolCallId, desiredDisplay);
  }
}

function displayPayloadEqual(a: ToolDisplayPayload | undefined, b: ToolDisplayPayload): boolean {
  if (a === undefined) return false;
  return (
    (a.text ?? "") === (b.text ?? "") && (a.summary ?? "") === (b.summary ?? "") && (a.label ?? "") === (b.label ?? "")
  );
}

/** Contained diagnostic for background-task internals (never masks the caller's outcome). */
function emitBackgroundDiagnostic(managed: ManagedAgent, message: string, error: unknown): void {
  try {
    managed.emitDiagnostic?.("jobs", message, { level: "warn", error: errorMessage(error) });
  } catch {
    // A diagnostic sink must never turn a contained failure back into an exception.
  }
}

/**
 * Settle background start handles that cannot still be running: the session they belonged to ended.
 *
 * A `run_in_background` call writes its `running` handle into the part immediately, and the settle
 * write-back is dropped (by design) when a switch is in flight. The part is then persisted as
 * `running` while the ledger that would repair it is gone — so a restored transcript would show a
 * spinner that never ends and tell the model to wait for a completion that can never arrive.
 *
 * The generic settle pass skips any part that already carries an output (`isInFlightToolCall`), which
 * is exactly this shape. This is the task-specific half, called from the restore path BEFORE that
 * pass; it writes a task-shaped result (not the shared cancel marker, which the task's own
 * `toModelOutput` cannot render) carrying {@link SESSION_END_CANCELLED_MESSAGE}.
 */
export function cancelInterruptedBackgroundTasks(
  messages: UIMessage[],
  reason: string = SESSION_END_CANCELLED_MESSAGE,
  settled: ReadonlyMap<string, readonly RestoredTaskSettlement[]> = new Map(),
  /**
   * Live background tasks still running in this agent (same-session reload). Each carries its
   * `(toolCallId, partOccurrence)` so a reused provider id only protects the invocation that is
   * actually live — an older running part with the same id is still settled.
   */
  liveTasks?: ReadonlyArray<{ toolCallId: string; partOccurrence?: number }>
): UIMessage[] {
  // Occurrence of each tool-call part (same counting rule the live settle used), so two invocations
  // reusing one provider id match their OWN settlement instead of whichever was latest.
  const occurrenceByPart = new WeakMap<object, number>();
  const totals = new Map<string, number>();
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      const candidate = part as unknown as { type?: string; id?: string };
      if (candidate?.type !== "tool-call" || !candidate.id) continue;
      const occurrence = totals.get(candidate.id) ?? 0;
      totals.set(candidate.id, occurrence + 1);
      occurrenceByPart.set(part as object, occurrence);
    }
  }
  const settlementFor = (part: { id: string }): RestoredTaskSettlement | undefined => {
    const entries = settled.get(part.id);
    if (!entries || entries.length === 0) return undefined;
    const occurrence = occurrenceByPart.get(part as object);
    if (occurrence !== undefined) {
      const exact = entries.find((entry) => entry.partOccurrence === occurrence);
      if (exact) return exact;
    }
    // A host map without occurrence metadata is only safe when the transcript has one occurrence of
    // this id; with two parts applying the single result to both would rewrite the wrong invocation.
    const total = totals.get(part.id) ?? 0;
    if (total === 1 && entries.length === 1 && entries[0]!.partOccurrence === undefined) return entries[0];
    return undefined;
  };
  const isLiveTaskPart = (part: { id: string }): boolean => {
    if (!liveTasks || liveTasks.length === 0) return false;
    const occurrence = occurrenceByPart.get(part as object);
    const total = totals.get(part.id) ?? 0;
    return liveTasks.some(
      (live) =>
        live.toolCallId === part.id &&
        (live.partOccurrence !== undefined ? live.partOccurrence === occurrence : total === 1)
    );
  };
  return settleToolCallsAs(
    messages,
    (part) => part.name === BUILTIN_TOOL_NAMES.task && isRunningTaskOutput(part.output) && !isLiveTaskPart(part),
    reason,
    // A row that already settled WINS over the marker: the task finished, we just never got its
    // result onto the part (a sibling batch's write-back can overwrite it). Only a genuinely
    // unfinished task gets the "session ended" text.
    (part, message) => settlementFor(part)?.output ?? interruptedTaskOutput(message),
    // The display must be the SETTLED output's payload, not the one attached for the running handle
    // (`display.summary` wins over the host's formatter, so the row would keep saying "running").
    // Passed as a replacement rather than written in `onSettled`: that callback runs BEFORE the new
    // part object is built, so a write there was copied away by the `display: undefined` spread.
    { displayFor: (part) => settlementFor(part)?.display }
  );
}
