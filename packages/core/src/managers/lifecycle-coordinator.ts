/**
 * Live-agent teardown: recursive child destruction, ownership release, and the async extension /
 * background-work / log-flush chain.
 *
 * `destroyAgent` must stay synchronous for its subagent/dispose callers, so the awaited teardown is
 * tracked here and exposed through `settleTeardowns()` for an ordered shutdown. The log sink stays
 * bound across the whole chain: `session:shutdown` is how an extension lands final work, so the
 * flush is the last step, never the first.
 */

import {
  EXTENSION_CALLBACK_TIMEOUT_MS,
  isCallbackTimeoutError,
  withCallbackTimeout,
} from "../agent/extension/callback-timeout.js";
import { SESSION_SWITCH_BACKSTOP_TIMEOUT_MS } from "../agent/session/session-lifecycle-service.js";
import { clearTaskRuns } from "../agent/subagent/subagent-runs.js";
import { SUBAGENT_ABORT_REASONS } from "../agent/subagent/subagent-stop-reason.js";
import { isActiveStatus } from "../runtime-types/agent-status.js";
import { errorMessage } from "../utils/errors.js";

import { forceKillChildProcesses, releaseAgentResources } from "./teardown-resources.js";

import type { AgentRegistry } from "./agent-registry.js";
import type { AgentLog } from "../agent/agent-log/agent-log.js";
import type { SessionOwnership } from "../agent/session/session-ownership.js";

/** Upper bound on one external await in the async teardown chain. */
const TEARDOWN_STEP_TIMEOUT_MS = 60_000;

export interface LifecycleCoordinatorDeps {
  registry: AgentRegistry;
  /**
   * Drop every claim held by an agent (the teardown backstop for a claim a failed release left
   * behind).
   *
   * A live delegating object, not the table itself: the owner may replace its table (a manager
   * bound to a runtime after construction), and a captured reference would release into the old
   * one — leaving a claim in the table the agents actually use.
   */
  ownership: Pick<SessionOwnership, "releaseAllFor">;
  /** Drop the per-agent event-bus scope. */
  clearAgentScope: (id: string) => void;
  /**
   * Keep this agent's log resolvable for the whole teardown. The registry entry is removed
   * synchronously (callers rely on `destroyAgent` being immediate), but teardown is async and
   * emits `agent:extension-error` / `session:save-error` producers that must still reach a sink —
   * otherwise the failures that explain a bad shutdown are the ones dropped.
   */
  retainLog?: (id: string, log: AgentLog, meta?: { runId?: string; sessionId?: string }) => void;
  /** Release a retained log once its teardown has flushed and settled. */
  releaseLog?: (id: string) => void;
}

export class LifecycleCoordinator {
  private pendingTeardowns = new Set<Promise<void>>();

  constructor(private readonly deps: LifecycleCoordinatorDeps) {}

  /** Destroy an agent and its subagents. Synchronous; teardown is tracked for settle. */
  destroy(id: string): void {
    const managedAgent = this.deps.registry.get(id);
    if (!managedAgent) return;

    // Every synchronous step is best-effort. A throwing teardown hook used to abort this method
    // before `registry.delete`, leaving a half-destroyed agent still registered (a retry hit the
    // same failure) AND skipping the async teardown that releases extensions, background work,
    // persistence and the log sink. Failure detail is already reported per phase on the bus.
    const attempt = (fn: () => void): void => {
      try {
        fn();
      } catch {
        // continue: one failed hook must not strand the rest of the teardown
      }
    };

    // Stop accepting switches and invalidate epoch captures (advance the transcript generation)
    // SYNCHRONOUSLY, before the UI channel is detached below: `settle()`'s synchronous prefix runs
    // while `getUI()?.advanceSessionGeneration()` still reaches the channel. The returned promise is
    // awaited later in the teardown chain before persistence closes.
    let sessionSwitchSettlement: Promise<void> | undefined;
    try {
      sessionSwitchSettlement = managedAgent.sessionLifecycle?.settle?.();
    } catch {
      // Best-effort; the teardown chain retries the settle step below.
    }
    // Deny pending approvals BEFORE dropping the scope: nothing can answer them after teardown, and
    // the refusal must be emitted while the registry / bus still resolve this agent. `markDestroyed`
    // repeats it for the bootstrap-failure path; a second deny finds nothing and emits nothing.
    attempt(() => managedAgent.denyPendingApprovalsForTeardown?.());
    attempt(() => this.deps.clearAgentScope(id));
    // Detach the UI channel AFTER `settle()`'s synchronous prefix advanced the generation;
    // `setUIChannel(undefined)` snapshots that final generation onto the agent. Branch state still
    // returns `undefined` for `getUI()` immediately after destroy; extension `session:shutdown` /
    // `deactivate` hooks read the transcript through the chat controller fallback in
    // `getMessagesForLLM`, and the bus-retained providers stay until `releaseSessionSurface` below.
    attempt(() => managedAgent.setUIChannel?.(undefined));
    // The stream hub holds a reference to the scoped bus (`clearAgentScope` just deleted it) plus
    // the retained command/task buffers. Releasing it here also advances its generation, so a
    // producer that starts late cannot recreate a buffer on a destroyed agent.
    attempt(() => managedAgent.getStreamHub().dispose());
    // The MCP children and LSP servers are killed SYNCHRONOUSLY here — a host that exits without
    // settling the async teardown must not orphan them (`validate:lifecycle-coordinator` asserts the
    // kill is already recorded when `destroy` returns). The rest of the resource list (memory index
    // debounce, todo auto-clear) is released in the async teardown, AFTER the extensions:
    // `session:shutdown` and every `deactivate` is where an extension lands final work, and disposing
    // those managers first left every hook reading a dead manager.
    attempt(() => forceKillChildProcesses(managedAgent));

    // Before the abort: the compaction `finally` and any queued pump unwind asynchronously and must
    // see "destroyed", not "stopped", or they resume a run on an agent that is being removed.
    //
    // Snapshot "was a run live?" BEFORE `markDestroyed` projects `idle`: the teardown abort below
    // can no longer read it from the status, and without the snapshot destroying a RUNNING agent
    // wrote no `agent:abort` row at all (leftover tool calls then read as "interrupted for no
    // reason").
    const previousStatus = managedAgent.getStatus?.();
    const hadLiveRun =
      (previousStatus !== undefined && isActiveStatus(previousStatus)) || managedAgent.hasActiveWork?.() === true;
    attempt(() => managedAgent.markDestroyed());
    attempt(() => managedAgent.sessionLease.beginDrain());
    // Invalidate any queued (not-yet-started) pump and drop queued input before aborting the live
    // run: without this a queued pump only checked its stale epoch and could start during teardown.
    attempt(() => managedAgent.getChatController?.()?.cancelPendingWorkOnDestroy?.());
    attempt(() => managedAgent.abort(SUBAGENT_ABORT_REASONS.agentDestroyed, { hadLiveRun }));

    // Destroy all subagents first.
    const childIds = [...managedAgent.childIds];
    for (const childId of childIds) {
      attempt(() => this.destroy(childId));
    }

    // Remove from the tree before deleting the registry entry.
    const parentId = managedAgent.parentId;
    if (parentId) {
      attempt(() => this.deps.registry.unlinkChild(parentId, id));
      // The row is gone from the parent's task list (the emit below), so its phase record has no
      // reader. Children are NOT destroyed at task end by default (`autoDestroy: false`, the preview
      // stays), which is why the phase usually lives until the session switch — but a host that does
      // destroy one must not leave the record behind.
      attempt(() => {
        if (managedAgent.parentTaskId) {
          const parent = this.deps.registry.get(parentId);
          if (parent) clearTaskRuns(parent, managedAgent.parentTaskId, id);
        }
        managedAgent.emitEvent(
          "subagent:destroyed",
          { subagentId: id, parentTaskToolCallId: managedAgent.parentTaskId },
          { parentId }
        );
      });
    }

    // Emit the interceptable session:shutdown first, then deactivate/destroy all extensions. The
    // flush is chained after teardown: landing the sink while a deactivate() flush could still be
    // pending loses the final batch. Releasing earlier also sends final extension work into a
    // retained buffer nothing can drain.
    let runner: ReturnType<typeof managedAgent.getExtensionRunner>;
    try {
      runner = managedAgent.getExtensionRunner();
    } catch {
      runner = null;
    }
    // The async half awaits external work (a switch, a pump, a remote save). None of it has a
    // timeout of its own, so one hung step made `settleTeardowns()` / `dispose()` never resolve —
    // the same "quit does not quit" failure the extension callbacks were bounded against, one layer
    // down. A timeout means "stop waiting", never "cancel": cleanup below still runs.
    const settleStep = async (
      label: string,
      step: () => Promise<unknown> | undefined,
      timeoutMs: number = TEARDOWN_STEP_TIMEOUT_MS
    ): Promise<void> => {
      try {
        const pending = step();
        if (!pending) return;
        await withCallbackTimeout(pending, label, timeoutMs);
      } catch (error) {
        // A timeout means "stop waiting" (warn); any other throw is a real teardown failure and is
        // reported as an error, so a broken step cannot hide behind the timeout wording.
        const message = errorMessage(error);
        // Typed, not regex-parsed: the classification must survive a wording change.
        const timedOut = isCallbackTimeoutError(error);
        try {
          managedAgent.emitEvent("session:diagnostic", {
            area: "session",
            message: timedOut ? `${label} did not settle; teardown continued` : `${label} failed; teardown continued`,
            level: timedOut ? "warn" : "error",
            error: message,
          });
        } catch {
          // Reporting must not break teardown either.
        }
      }
    };

    const teardown = (async () => {
      // A switch can still be between its awaits. Let it finish before closing persistence,
      // flushing the sink, and releasing the disk-session claim; otherwise it can adopt a new
      // session and re-bind writers after teardown has already run.
      const switchWaitTimeout =
        managedAgent.sessionLifecycle?.getSwitchBackstopTimeoutMs?.() ?? SESSION_SWITCH_BACKSTOP_TIMEOUT_MS;
      await settleStep(
        "session switch settlement",
        () => sessionSwitchSettlement ?? managedAgent.sessionLifecycle?.settle?.(),
        // The switch itself is bounded by its own backstop (per-IO 60s × backstop multiplier). Waiting
        // only 60s here let teardown release ownership/persistence while a slow-IO switch was still
        // between awaits and could still commit/adopt afterwards.
        switchWaitTimeout
      );

      // ORDER MATTERS: let the aborted run finish BEFORE removing what it writes through. The
      // pump's final tool results/usage land through registrations, and doing extension teardown
      // first revoked the lease under a run that was still unwinding (tail results were refused and
      // the last assistant message could be lost). Background jobs stay after the extensions on
      // purpose: their delivery goes through the extension middleware, so tearing that down first
      // stops new work from being pushed into a session that is closing.
      // Let the pump write its final tool results/usage before persistence closes. The abort above
      // should end it; a parked approval has no live pump and resolves immediately.
      await settleStep("chat pump settlement", () => managedAgent.getChatController?.()?.settleRun?.());

      try {
        if (runner) {
          // Awaited: the shutdown hook is how an extension lands final work, and the teardown
          // below unregisters its interceptor — so it must not still be running.
          //
          // TWO bounded steps, not one: the shutdown callback is itself bounded at
          // `EXTENSION_CALLBACK_TIMEOUT_MS`, equal to this wrapper's budget, so a single outer
          // `settleStep` could time out first and skip `destroyAll()` entirely — leaking every
          // extension's tools, interceptors and lease for the life of the process.
          //
          // Pair the lifecycle edge: a session whose `session:bootstrap` never ran (a create that
          // failed before its deferred bootstrap, or a structural fake without the accessor) gets no
          // shutdown edge either.
          const emitShutdown = (): Promise<void> | undefined => {
            if (typeof managedAgent.emitSessionShutdownIfBootstrapped === "function") {
              return managedAgent.emitSessionShutdownIfBootstrapped(runner);
            }
            const bootstrapEmitted =
              typeof managedAgent.hasEmittedBootstrapEvents === "function"
                ? managedAgent.hasEmittedBootstrapEvents()
                : true;
            return bootstrapEmitted ? runner.emitSessionShutdown(id) : undefined;
          };
          await settleStep("extension shutdown", emitShutdown);
          // `destroyAll` tears extensions down SEQUENTIALLY, each with TWO bounded callbacks (flush +
          // deactivate). A fixed 60s outer bound would cut off the 2nd..Nth deactivate and let the
          // resource release below run while they are still shutting down; budget two callbacks per
          // loaded extension (+1 for overhead). Structural fakes may omit the accessor.
          const extensionCount = typeof runner.getExtensionInfos === "function" ? runner.getExtensionInfos().length : 0;
          await settleStep(
            "extension teardown",
            () => runner.destroyAll(),
            Math.max(TEARDOWN_STEP_TIMEOUT_MS, (extensionCount * 2 + 1) * EXTENSION_CALLBACK_TIMEOUT_MS)
          );
        }
      } catch {
        // Teardown failures are reported per phase on the bus; continue to cleanup.
      }

      // Extensions are gone unless the bounded extension-teardown wait timed out (`settleStep`
      // stops waiting, it does not cancel). Release the bus-retained session providers now so a
      // hung extension cannot pin the agent graph for the life of the process; transcript reads
      // during shutdown/deactivate use the chat-controller fallback instead of the UI channel.
      attempt(() => managedAgent.releaseSessionSurface?.());

      // Land a debounced memory-index refresh before the manager is disposed: `dispose()` cancels
      // the timer, so without this a write made in the last 100ms before teardown never reached
      // MEMORY.md. A no-op when nothing is pending.
      await settleStep("memory index flush", () => managedAgent.getMemoryManager?.()?.flushPendingIndex?.());
      // Extensions are gone (their `session:shutdown` / `deactivate` already ran), so the debounced
      // index and the todo auto-clear can be cancelled without cutting off a hook.
      releaseAgentResources(managedAgent);

      // Kill this agent's background work so a disposed runtime does not leak child processes.
      // Bounded like every other external step: a job that ignores its kill used to make
      // `settleTeardowns()` — and therefore `dispose()` — never resolve.
      await settleStep("background work teardown", () => managedAgent.destroyBackgroundWork());

      // Close first: it waits both the serialized queue and direct pendingSaves (e.g. the async
      // title write) and refuses new writes. `awaitPersistIdle` alone only covers the queue.
      await settleStep("session close", () => managedAgent.session?.close?.());
      // The abort/finalize path may have queued a final session write. Drain it as a fallback
      // before releasing the disk-session claim: otherwise another agent can resume the id and
      // receive this agent's late `pump-complete`.
      await settleStep("session persist drain", () => managedAgent.session?.awaitPersistIdle?.());

      // The idempotent child kill runs BEFORE the sink is dropped: MCP `client.close()` and LSP
      // `connection.kill()` report through `emitDiagnostic` / `agent:extension-error`, and those rows
      // are the evidence that explains a bad shutdown. With the flush first, they were written to a
      // closed seam and lost. This is a pass BETWEEN two `await`s above (`releaseAgentResources`
      // already killed once), so it catches a child spawned by work that finished while we waited —
      // not the "first" kill. A further pass after the lease release below catches a late async
      // producer, which is why the helper being idempotent is what makes four calls one decision.
      attempt(() => forceKillChildProcesses(managedAgent));

      try {
        // Phase 1: land buffered teardown/abort entries but keep the sink open — lease release and
        // ownership release below may still emit failure diagnostics that must reach this log.
        // Bounded: on a remote CoreEnv the final batch is a real HTTP call, and an unbounded flush
        // hung `dispose()`. Structural fakes only implement `flushLogOnDestroy` (which also closes).
        await settleStep(
          "log flush",
          () => managedAgent.flushLogBeforeTeardown?.() ?? managedAgent.flushLogOnDestroy()
        );
      } finally {
        // Release ownership only after producers stopped, writes drained, and the log flushed.
        // Releasing at the top let a new resume claim the id while this teardown was still writing
        // to it. The lease is the owner (and releases the empty-session reservation it created);
        // `releaseAllFor` stays as the stale-claim backstop. Bounded like every other external
        // step: `releaseReservation` does a load+save through CoreEnv (an HTTP round trip on a
        // remote workspace), and this was the one unbounded await left in the teardown — a hung fs
        // could keep `dispose()` from ever resolving.
        await settleStep("session lease release", () => managedAgent.releaseSessionLease());
        // The tail is best-effort by construction: `trackTeardown` swallows a rejection and
        // `settleTeardowns` uses `allSettled`, and every reporting channel (log sink, bus scope,
        // registry entry) is already gone here — so a throw must not reject the teardown it can no
        // longer describe. Contain each step instead of dropping the rest of the cleanup.
        attempt(() => this.deps.ownership.releaseAllFor(id));
        // Idempotent backstop: the synchronous kill at the top of `destroy` already covered a host
        // that exits before teardowns settle; the pass above covers this teardown's own window. This
        // third call covers a child registered by a late async producer (an LSP restart timer, a
        // FileSync poll), and is a no-op when the maps are empty. Same list as the first pass — MCP
        // AND LSP.
        attempt(() => forceKillChildProcesses(managedAgent));
        // Phase 2: close the seam and detach the sink now that no later step writes diagnostics.
        await settleStep("log close", () => managedAgent.closeLogAfterTeardown?.());
        // Release the retained log only after its final detach/flush settled (persist errors from
        // the close batch still resolve through it until here).
        attempt(() => this.deps.releaseLog?.(id));
      }
    })();
    this.trackTeardown(teardown);

    // Snapshot the envelope identity while the agent still knows it: the registry entry is about to
    // be removed, and `resolveMeta` cannot answer for a retained log afterwards.
    // Optional-call: structural hosts (validators, embedded harnesses) drive this coordinator with
    // a fake that has no envelope accessor; attribution is an improvement, not a requirement.
    try {
      this.deps.retainLog?.(id, managedAgent.log, managedAgent.getEventContext?.());
    } finally {
      // The registry entry must go even if the log snapshot throws: keeping it means a retry runs
      // this same teardown against an already-destroyed agent.
      this.deps.registry.delete(id);
    }
  }

  /** Destroy all root agents (and therefore their subagents). */
  reset(): void {
    for (const agent of this.deps.registry.roots()) {
      // One root's failure must not prevent the remaining roots from being destroyed; `destroy`
      // already contains its own steps, but `roots()` itself can hand back a half-removed tree.
      try {
        this.destroy(agent.id);
      } catch {
        // continue with the next root
      }
    }
  }

  /** Wait for every in-flight teardown; cascades can enqueue more while these settle. */
  async settleTeardowns(): Promise<void> {
    while (this.pendingTeardowns.size > 0) {
      await Promise.allSettled([...this.pendingTeardowns]);
    }
  }

  /** Track a teardown promise so {@link settleTeardowns} can await it. @internal */
  trackTeardown(promise: Promise<void>): void {
    this.pendingTeardowns.add(promise);
    // `.then` on both arms, not `.finally`: `finally` re-throws into a derived promise nobody
    // observes, so any future unguarded await inside a teardown would surface as an
    // `unhandledRejection` — and a host running `installAgentLogProcessGuards()` exits the process
    // on one. `settleTeardowns` still sees the rejection through `allSettled`.
    void promise.then(
      () => this.pendingTeardowns.delete(promise),
      () => this.pendingTeardowns.delete(promise)
    );
  }
}
