/**
 * Eagerly start `task` subagents while the model streams.
 *
 * Since `@tanstack/ai` 0.64, `chat()` runs a turn's server tools in parallel. A model
 * emitting N `task` calls finishes streaming ALL of their arguments before the tool
 * phase begins. This middleware watches `TOOL_CALL_END` for `task` calls and spawns the
 * subagent right away, so the pre-fork is the concurrency throttle + eager start (not a
 * serial-execution workaround); the tool phase later joins the already-running promise
 * via the task tool (task-prefork.ts).
 *
 * Epoch hygiene. TanStack fires `RUN_STARTED` once per model **iteration**, not once per
 * run (`lifecycle-middleware` relies on the same fact for per-round timing), so a single
 * recovered run streams many `RUN_STARTED`s. A pre-fork started on iteration N is joined
 * by the tool phase that follows iteration N — the very next `RUN_STARTED` is therefore an
 * ordinary boundary, and discarding registered runs there aborted a healthy pre-fork that
 * was about to be joined, leaving it orphaned in the subagent catalog while the tool phase
 * spawned a second subagent for the same call id. Pre-forks are discarded only where the
 * attempt is actually over: the run boundaries (`onFinish` / `onAbort` / `onError`) and the
 * restart-style recovery path, where the tool phase that would have joined them can no
 * longer arrive.
 *
 * Pause hygiene — the second generation of the same mistake. A run boundary is not the end of a
 * `chat()` INVOCATION: an approval or client-tool wait ends the invocation (TanStack ends the stream
 * on that interrupt), and `AgentChatController` re-pumps once the answer arrives, so `onFinish` fires
 * while the run has only paused. Discarding there threw away pre-forks the next pump's tool phase
 * would have joined; the tool phase then found nothing registered (`join` returns null) and spawned a
 * SECOND subagent for the same call id, while the predecessor stayed in the subagent catalog — which
 * is why one `task` call showed two rows. So `onFinish` discards only when no joining tool phase is
 * still pending (`hasPendingRunContinuation`), the stream's abandonment hooks (`onAbort`/`onError`)
 * discard unconditionally, and the AGENT's abandonment seats do too — `abort()` (which a paused
 * session switch reaches through `stopIfActive`'s guard) and `reset()`. Those seats are what covers a
 * run abandoned while PAUSED, because a wait has already ended the invocation `onAbort` would need.
 */

import { hasPendingRunContinuation } from "../../agent/stream/tool-phase-utils.js";
import { runSubagent } from "../../agent/subagent/run-subagent.js";
import {
  discardRegisteredPrefork,
  getTaskPreforkCoordinator,
  peekTaskPreforkCoordinator,
} from "../../agent/subagent/subagent-runs.js";
import { buildTaskOutput } from "../../agent/subagent/task-output.js";
import { SUBAGENT_NO_TRUNCATE } from "../../agent/subagent/types.js";
import { BUILTIN_TOOL_NAMES, clientToolClassifier } from "../../agent/tools/catalog/tool-names.js";
import { countToolCallOccurrences } from "../../agent/ui/duplicate-tool-calls.js";
import { defineMiddleware } from "../../runtime-types/middleware-phase.js";
import { generateId } from "../../utils/generate-id.js";

import { createStreamRunFence } from "./stream-run-fence.js";

import type { RunToken } from "../../agent/run/run-coordinator.js";
import type { ToolRunContext } from "../../agent/runner/run-context.js";
import type {
  PreforkDiscard,
  PreforkDiscardCause,
  PreforkSeatContext,
  TaskPreforkCoordinator,
} from "../../agent/subagent/task-prefork.js";
import type { ResolvedCoreEnv } from "../../env";
import type { AgentUIChannel, ManagedAgent, AgentManager } from "../../runtime-types";
import type { EmitAgentTelemetryFn } from "../telemetry/emit-agent-telemetry.js";
import type { ChatMiddleware } from "@tanstack/ai";

export interface TaskPreforkMiddlewareDeps {
  getManagedAgent: () => ManagedAgent | undefined;
  manager: AgentManager;
  /** Run currency: a superseded stream must not spawn/discard pre-forks for the new run. */
  getRunToken?: () => RunToken | null;
  /** Emits `agent:tool-start` when a queued run acquires a slot. */
  emitEvent?: EmitAgentTelemetryFn;
  /** Mirrors finished pre-forked results into the UI before the executor joins them. */
  getUIChannel?: () => AgentUIChannel | null | undefined;
  /**
   * The workspace env the authoritative task projection needs (disk-cache preview + path).
   *
   * Optional: a host double without it simply skips the early mirror — the executor still writes the
   * result when the tool phase runs, and the mirror must never be able to fail a finished subagent.
   */
  getCoreEnv?: () => ResolvedCoreEnv;
}

interface PendingTaskCall {
  /** Args accumulated from TOOL_CALL_ARGS deltas. */
  argsText: string;
  /**
   * Unique identity for THIS tool-call invocation (provider ids are reused across turns).
   *
   * Minted on `TOOL_CALL_START`; the duplicate `TOOL_CALL_END` protection and a new turn reusing
   * the same id are distinguished by this token rather than by the bare toolCallId.
   */
  invocationId: string;
  /** 0-based occurrence of this call's tool part at `TOOL_CALL_END`, for the early UI mirror. */
  partOccurrence?: number;
}

export function createTaskPreforkMiddleware(deps: TaskPreforkMiddlewareDeps): ChatMiddleware<ToolRunContext> {
  // `pendingCalls` accumulates args within ONE model iteration and is disarmed at each
  // `RUN_STARTED`; registered pre-forks outlive iterations and are discarded only at the
  // run boundaries.
  let pendingCalls = new Map<string, PendingTaskCall>();

  /**
   * Label per registered `task` call, so a waiting row can name itself in the queue snapshot.
   *
   * Pruned by `emitQueue` against the coordinator's live entries, so it cannot grow with the
   * session — a joined or discarded call drops out the next time the queue is published.
   */
  const descriptions = new Map<string, string>();
  const fence = createStreamRunFence(deps.getRunToken);

  /**
   * Publish the whole queue (see `subagent:queue`).
   *
   * A snapshot on every mutation rather than a per-task delta: the coordinator admits several
   * calls at once and a restart discards them all, so a receiver that patched its own set would
   * need to model every transition exactly. Replacing the set needs none of that.
   */
  const emitQueue = (): void => {
    const managed = deps.getManagedAgent();
    if (!managed) return;
    const coordinator = getTaskPreforkCoordinator(managed);
    for (const toolCallId of [...descriptions.keys()]) {
      if (!coordinator.has(toolCallId)) descriptions.delete(toolCallId);
    }
    coordinator.syncQueuedDescriptions(descriptions);
    deps.emitEvent?.("subagent:queue", { queued: coordinator.queueSnapshot() });
    // No manual snapshot republish: the bound telemetry fn now reaches `ManagedAgent.dispatchEvent`,
    // whose `subagent:*` hook refreshes the retained `session:subagents` row (the queue lives in
    // that snapshot, and the retained value is pull-only — an event alone would not republish it).
  };

  /**
   * The parent's coordinator with this middleware's publisher attached.
   *
   * Attached here (idempotently) rather than created by the middleware: the coordinator is shared
   * per agent (`getTaskPreforkCoordinator`), and the mutation hook is the only way to announce a
   * transition the middleware never sees — a run finishing and freeing a slot, which promotes the
   * next waiting task.
   */
  const coordinatorFor = (managed: ManagedAgent): TaskPreforkCoordinator => {
    const coordinator = getTaskPreforkCoordinator(managed);
    coordinator.setOnChange(emitQueue);
    return coordinator;
  };

  const reportDiscard = (discard: PreforkDiscard) => {
    // Report what the discard actually threw away. The record carries the subagents already
    // spawned for the call — which are the ones this turns into orphans. Dropping that list
    // is what used to make the orphan indistinguishable from an unrelated subagent in the log.
    deps.emitEvent?.("subagent:prefork-discarded", {
      toolCallId: discard.toolCallId,
      cause: discard.cause,
      subagentIds: discard.subagentIds,
    });
  };

  const discardRegistered = (managed: ManagedAgent, cause: PreforkDiscardCause) => {
    // Boundary discards reuse the same report: a run thrown away here is just as orphaned as one
    // dropped for a refused call, and the log has to name it either way.
    discardRegisteredPrefork(managed, cause, reportDiscard);
  };

  /**
   * Whether the live `task` implementation is the built-in one.
   *
   * Unknown (no managed agent, e.g. a validator harness) degrades to `false`: not pre-forking is
   * always safe (the tool phase still runs `execute`), while pre-forking the wrong implementation
   * is not.
   */
  const isLiveIncumbentTask = (): boolean => {
    const managed = deps.getManagedAgent();
    if (!managed) return false;
    // Identity, never the rendering predicate: an unknown/stubbed identity must NOT pre-fork,
    // because a pre-fork spends a provider stream on an implementation that may be a shadow.
    return managed.isIncumbentTool?.(BUILTIN_TOOL_NAMES.task) === true;
  };

  return defineMiddleware("tools", {
    name: "task-prefork",
    onStart: (ctx) => {
      fence.capture(ctx);
    },
    onChunk: (ctx, chunk) => {
      if (fence.isSuperseded(ctx)) return chunk;
      const managed = deps.getManagedAgent();
      if (!managed) return chunk;

      if (chunk.type === "RUN_STARTED") {
        // A NEW model iteration is starting: the previous iteration's unfinished args will
        // never be resumed (they belong to a stream that has ended), so drop the bookkeeping.
        //
        // Registered pre-forks are deliberately LEFT ALONE. Reaching `RUN_STARTED` again
        // inside one run means one of two things, and neither is a dead attempt:
        //
        // - the next model iteration, whose tool phase is about to `join` what is registered
        //   (discarding it here is what orphaned a healthy pre-fork — this event is
        //   per-iteration, not per-run), or
        // - a restart, whose `abortAll` the recovery path performs itself at
        //   `prepareRestartStyleRetry`, where a restart is actually known to be happening.
        //
        // The run boundaries and the restart path are the only discard points; see
        // `discardRegisteredPrefork`.
        pendingCalls = new Map();
        return chunk;
      }

      if (chunk.type === "TOOL_CALL_START") {
        // A shadowing extension may legally take the `task` name (the registry only warns). Only
        // the LIVE incumbent should start a subagent: spawning one for the replacement burns a
        // provider stream, emits subagent events, and writes its summary onto a row that never
        // asked for it. `isIncumbentTool` answers "is the seeded built-in still live", which is the
        // only identity that survives a shadow.
        if (chunk.toolCallName === BUILTIN_TOOL_NAMES.task && isLiveIncumbentTask()) {
          pendingCalls.set(chunk.toolCallId, {
            argsText: "",
            // Process-unique rather than a per-middleware counter: the middleware instance is
            // rebuilt with the runner while the coordinator (and its accepted-token set) persists.
            invocationId: generateId("task-inv"),
          });
        }
        return chunk;
      }

      if (chunk.type === "TOOL_CALL_ARGS") {
        const pending = pendingCalls.get(chunk.toolCallId);
        if (pending && typeof chunk.delta === "string") {
          pending.argsText += chunk.delta;
        }
        return chunk;
      }

      if (chunk.type === "TOOL_CALL_END") {
        const pending = pendingCalls.get(chunk.toolCallId);
        if (pending) {
          // Consume the start once: a duplicate TOOL_CALL_END for the same invocation must never
          // spawn a second subagent after the first seat was handed to the background trunk.
          pendingCalls.delete(chunk.toolCallId);
          const channel = managed.getUI?.() ?? deps.getUIChannel?.();
          const messages = channel?.getMessages() ?? managed.getChatController?.()?.getMessages() ?? [];
          const occurrence = countToolCallOccurrences(messages, chunk.toolCallId) - 1;
          if (occurrence >= 0) pending.partOccurrence = occurrence;
          trySpawn(deps, managed, chunk.toolCallId, pending, chunk.input, {
            coordinatorFor,
            remember: (toolCallId, description) => {
              if (description) descriptions.set(toolCallId, description);
            },
          });
        }
      }

      return chunk;
    },
    onFinish: async (ctx) => {
      if (fence.isSuperseded(ctx)) return;
      const managed = deps.getManagedAgent();
      pendingCalls = new Map();
      if (!managed) return;
      // `onFinish` ends this `chat()` INVOCATION, which a wait also produces — so the discard has to
      // ask whether a joining tool phase is still coming (see the header). Read the channel that
      // actually carries approval state: `ChatMiddlewareContext.messages` is the ModelMessage wire
      // and has none, and `onFinish`'s info is only finishReason/duration/content/usage. The chat
      // controller's chain is the same object as the agent's UI channel
      // (`AgentChatController` calls `setUIChannel(this.channel)`); reading the controller first is
      // the convention this repo uses for "the live chain" (see `ManagedAgent.getMessagesForLLM`).
      //
      // No channel at all is read as "not over": a stranded run can still be reached by an abort,
      // while a run discarded on a guess cannot be recovered.
      const messages =
        managed.getChatController()?.getMessages() ??
        managed.getUI()?.getMessages() ??
        deps.getUIChannel?.()?.getMessages();
      const isClientTool = clientToolClassifier(managed);
      if (!messages || hasPendingRunContinuation(messages, isClientTool)) return;
      discardRegistered(managed, "run-finish");
    },
    // A `task` call can be REFUSED after its pre-fork started: an extension's `tool:before:…`
    // interceptor (`event.skip`), a mode policy, or a tool cache settles the call without ever
    // running `execute`, so nothing joins the eager run. The boundaries above only collect it once
    // the whole attempt ends — by which point the subagent has paid for its exploration and held a
    // concurrency slot for something the caller already refused.
    //
    // The tool phase is the one place that sees every refusal without knowing which middleware made
    // it, and the test is unambiguous: a healthy call removes its own entry by joining it (`join`
    // deletes before awaiting), so an entry still registered here means `execute` did not join it.
    // `info.ok` cannot stand in for that — a skip settles through @tanstack/ai's
    // `pushResultAndRunAfterHook` with `ok: true` and `duration: 0`, i.e. indistinguishable from a
    // successful call by its result.
    onAfterToolCall: async (ctx, info) => {
      if (fence.isSuperseded(ctx)) return;
      if (info.toolName !== BUILTIN_TOOL_NAMES.task) return;
      const managed = deps.getManagedAgent();
      if (!managed) return;
      // No identity gate here: this is the cleanup for a pre-fork that was ALREADY registered.
      // The entry gate (`TOOL_CALL_START`) decides whether to start one; if the built-in was
      // shadowed mid-run after that, an entry still registered here is the orphan this pass exists
      // to collect. Re-checking identity would skip it and leave the subagent holding a slot.
      const discard = peekTaskPreforkCoordinator(managed)?.discard(info.toolCallId, "tool-rejected");
      if (discard) reportDiscard(discard);
    },
    // Abandonment boundaries discard UNCONDITIONALLY: an abort or an error means the pump that would
    // have joined these pre-forks is not coming, whatever the message state happens to say.
    onAbort: async (ctx) => {
      if (fence.isSuperseded(ctx)) return;
      const managed = deps.getManagedAgent();
      pendingCalls = new Map();
      if (managed) discardRegistered(managed, "run-abort");
    },
    // A run that ends in an error ends the same way as a clean one: the tool phase that
    // would have joined the registered pre-forks is not coming, so they would keep running
    // unobserved. Without this the error path was the one boundary that leaked.
    onError: async (ctx) => {
      if (fence.isSuperseded(ctx)) return;
      const managed = deps.getManagedAgent();
      pendingCalls = new Map();
      if (managed) discardRegistered(managed, "run-error");
    },
  });
}

/**
 * What a pre-fork registration needs from the middleware that owns the queue publication.
 *
 * Injected rather than reached through module scope: the description map and the publisher belong
 * to one middleware instance (one agent), and this function is module-level so the task tool can
 * also be driven from the serial path.
 */
interface QueuePublisher {
  coordinatorFor: (managed: ManagedAgent) => TaskPreforkCoordinator;
  remember: (toolCallId: string, description: string | undefined) => void;
}

function trySpawn(
  deps: TaskPreforkMiddlewareDeps,
  managed: ManagedAgent,
  toolCallId: string,
  pending: PendingTaskCall,
  endInput: unknown,
  queue: QueuePublisher
): void {
  let prompt: string | undefined;
  let description: string | undefined;
  let runInBackground = false;

  type TaskArgs = { prompt?: unknown; description?: unknown; run_in_background?: unknown };
  const direct = endInput as TaskArgs | undefined;
  if (direct && typeof direct === "object" && typeof direct.prompt === "string") {
    prompt = direct.prompt;
    if (typeof direct.description === "string") description = direct.description;
    runInBackground = direct.run_in_background === true;
  } else {
    try {
      const parsed = JSON.parse(pending.argsText) as TaskArgs;
      if (typeof parsed.prompt === "string") prompt = parsed.prompt;
      if (typeof parsed.description === "string") description = parsed.description;
      runInBackground = parsed.run_in_background === true;
    } catch {
      return;
    }
  }
  if (!prompt?.trim()) return;

  const coordinator = queue.coordinatorFor(managed);
  // Recorded BEFORE `start`: registration announces the queue synchronously, so a label written
  // afterwards would miss the first snapshot and a waiting row would show as unnamed until the
  // next transition.
  queue.remember(toolCallId, description);
  // Tie the subagent to the parent's current run so a parent abort cascades.
  const controller = new AbortController();
  // A background task is NOT tied to the parent run: its parity is a background command, where Esc
  // leaves the work running and only a session switch ends it. Tying it here (and registering it on
  // the parent's pending-abort surface below) is exactly what would let one Esc kill it.
  const parentSignal = runInBackground
    ? undefined
    : deps.manager.getAgent(managed.id)?.run.currentAbortController?.signal;
  // Forward the parent's abort *reason*, not just the abort: the subagent reads
  // `signal.reason` to say why it stopped (a user cancel vs the parent run moving on vs the
  // parent agent stopping). `() => controller.abort()` dropped it, so every cascaded stop
  // reached the subagent reasonless and was reported as a user cancellation.
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  /** Disarm the listener above; idempotent, so the seat and the run may both call it. */
  const removeParentAbort = () => parentSignal?.removeEventListener("abort", onParentAbort);

  const started = coordinator.start(
    toolCallId,
    // The only caller that reaches a DETACHED seat's abort handle is the session-switch reset, so a
    // background task names its reason there: without it the subagent reads an empty `signal.reason`
    // and files the stop as a user cancel — the exact misattribution the forwarding above fixes for
    // cascaded stops. A foreground pre-fork keeps the bare abort: its callers are run-lifecycle
    // discards, which are not a user cancel either, but that is the pre-existing shape and not this
    // change's to reclassify.
    runInBackground ? () => controller.abort("session-ended") : () => controller.abort(),
    (seat) =>
      runPreForked(
        deps,
        managed.id,
        toolCallId,
        {
          prompt: prompt as string,
          description,
          background: runInBackground,
          ...(pending.partOccurrence !== undefined ? { partOccurrence: pending.partOccurrence } : {}),
        },
        controller,
        removeParentAbort,
        seat
      ),
    // Fires when the queued run actually acquires a concurrency slot.
    () => {
      deps.emitEvent?.("agent:tool-start", {
        tool_name: BUILTIN_TOOL_NAMES.task,
        tool_call_id: toolCallId,
        tool_input: { prompt, description },
        // Tells the eager start apart from the tool-phase start of the same call id —
        // the second line used to be byte-identical, which is why a discarded-then-
        // respawned pair read as one doubled log line instead of a respawn.
        source: "prefork",
      });
    },
    // Pre-admission cleanup. A seat discarded while still queued never runs the factory, so the
    // listener registered above would otherwise live on the parent's signal for the rest of the run
    // (and trip `MaxListenersExceededWarning` once a turn queues more than ten discarded tasks).
    removeParentAbort,
    pending.invocationId
  );
  if (!started) {
    // A duplicate id — the pre-fork for this call is already registered, so this spawn is a
    // no-op and its own parent-signal listener would leak. Disarm it. (The tool phase joins
    // the registered entry by call id, so nothing else is needed here.)
    removeParentAbort();
  }
}

async function runPreForked(
  deps: TaskPreforkMiddlewareDeps,
  parentAgentId: string,
  toolCallId: string,
  args: { prompt: string; description?: string; background?: boolean; partOccurrence?: number },
  controller: AbortController,
  cleanup: () => void,
  seat: PreforkSeatContext
): ReturnType<typeof runSubagent> {
  // The parent's own `ManagedAgent` — also the handle on the run's abort surface below.
  const managed = deps.getManagedAgent?.();
  const spawnEpoch = managed?.captureEpoch?.();
  try {
    // Pre-allocate the id so the coordinator can record it before the run starts: a spawn
    // that is discarded while queued never reaches `runSubagent`, and one discarded right
    // after starting must still be reportable as an orphan. Recorded on THIS seat (never by
    // reused toolCallId): an older detached seat and a newer foreground seat can share an id.
    const subagentId = generateId("subagent", { exists: (id) => deps.manager.getAgent(id) != null });
    seat.recordSpawn(subagentId);

    // Register with the RUN's abort surface, not only with the signal captured at spawn time.
    //
    // A pre-fork that outlives the invocation it was born in is no longer covered by its
    // `parentSignal` listener: each pump installs a fresh `RunCoordinator.currentAbortController`
    // (`setupAbortController`) and merely DETACHES the previous one's listeners, so that signal
    // never fires. `addPendingAbortController` is the surface that does survive a pump boundary —
    // `RunCoordinator.abort()` and the host-supplied `abortSignal` both drain it.
    //
    // Belt and braces with `ManagedAgent.cascadeAbortToChildren`, which reaches an active child by
    // lookup even through a stale signal (which is why a user stop already worked); what this adds
    // is the run-level abort that does not cascade to children at all.
    //
    // Registered here, at ADMISSION, rather than at spawn: a pre-fork discarded while still queued
    // never reaches this function, and would otherwise register a controller nothing ever
    // deregisters.
    //
    // Skipped for a background task: this surface is drained by `RunCoordinator.abort()` (Esc), and a
    // background task must outlive the run that started it — `SubagentRuns.reset()` ends it at the
    // session boundary instead.
    const cascadeAbort = args.background !== true;
    if (cascadeAbort) managed?.addPendingAbortController(controller);

    const result = await runSubagent(
      {
        subagentId,
        prompt: args.prompt,
        description: args.description,
        parentAgentId,
        parentTaskToolCallId: toolCallId,
        autoDestroy: false,
        maxOutputLength: SUBAGENT_NO_TRUNCATE,
        abortSignal: controller.signal,
      },
      { manager: deps.manager }
    );
    // Mirror the finished result into the UI immediately — TanStack batches
    // authoritative TOOL_CALL_END chunks until ALL tools finish, so a task
    // completing before its siblings would otherwise stay a spinner.
    //
    // A background run writes its own result (`task-background.ts`), with the disk-cache preview and
    // the final display payload; mirroring here as well would publish a second, poorer shape first.
    // A session switch replaces the live channel, so a pre-fork that resolves afterwards must not
    // patch the target transcript.
    if (!result.aborted && cascadeAbort && spawnEpoch?.isCurrent() !== false && !managed?.isDestroyed?.()) {
      const channel = deps.getUIChannel?.();
      const env = deps.getCoreEnv?.();
      if (channel && env) {
        // The SAME projection the executor writes (`buildTaskOutput`), not a hand-built subset: the
        // mirror used to omit `status` and `cachedOutputPath`, so a task that finished before its
        // siblings showed a different row until the authoritative result replaced it.
        //
        // Contained: this is a UI head start, and the executor writes the authoritative result when
        // the tool phase runs. A spill/addToolResult failure here must not turn a SUCCESSFUL
        // subagent into a bare tool error (the same rule `task-background` applies at settle).
        try {
          const output = await buildTaskOutput(env, toolCallId, result);
          // Target THIS invocation's part (reused ids can coexist); the older occurrence patch is
          // copy-on-write and never refreshes the run-boundary text-suppression snapshot.
          if (typeof channel.addToolResultAtOccurrence === "function") {
            channel.addToolResultAtOccurrence(toolCallId, args.partOccurrence, output);
          } else {
            channel.addToolResult(toolCallId, output);
          }
        } catch {
          // The authoritative result still lands; only the early row is skipped.
        }
      }
    }
    return result;
  } finally {
    // A no-op for a controller that was never registered (a throw before the registration).
    managed?.removePendingAbortController(controller);
    cleanup();
  }
}
