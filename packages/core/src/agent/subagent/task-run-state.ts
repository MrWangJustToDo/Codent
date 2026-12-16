/**
 * Per-task run-phase state machine — one {@link TaskRunState} instance per
 * `task` tool call, owned by the parent agent.
 *
 * Phases are one-way and authoritative (no message inference):
 * - `running`  — the underlying subagent is exploring (its running/thinking/
 *                responding statuses fold into this single task-level phase)
 * - `summary`  — the subagent called `begin_summary` and is writing its own report
 * - `limit`    — the subagent was force-stopped by the step budget and the
 *                progress-summary fallback is generating the report for it
 * - `error`    — the subagent failed and the fallback is salvaging its progress
 *
 * `limit` is deliberately NOT folded into `summary`. Both stream a report, but
 * only one of them means the task finished on its own terms — and the parent's
 * `task` tool result (`reachedLimit` / `incomplete`) already distinguishes them,
 * so collapsing them here made the UI report a budget cutoff as a normal end.
 * The fallback can also be disabled by the spawner; the parent still gets
 * `reachedLimit` from the message-derived stats, so `limit` is absent in that
 * case rather than wrong.
 *
 * The registry that holds these instances (and the pre-fork seats for the same calls) lives in
 * `subagent-runs.ts`: one per-parent owner, so a session switch clears both halves in one call.
 */

export type TaskRunPhase = "running" | "summary" | "limit" | "error";

/** Phases after `running`; a cutoff or failure may refine a natural summary. */
export type TaskRunTerminalPhase = Exclude<TaskRunPhase, "running">;

export class TaskRunState {
  /** Current phase — one-way running → summary | limit | error. */
  phase: TaskRunPhase = "running";
  /**
   * The parent run that spawned this task.
   *
   * Settle-time rows are written after the spawning pump may have ended (a background task settles
   * on a later wake turn). Reading the parent's current run at that moment stamped the completion
   * with a run that never spawned the child, so the parent index could not be sliced by run.
   */
  spawnRunId?: string;
  /**
   * Ownership token for the invocation that opened this state (the child subagent id).
   *
   * Provider tool-call ids are request-scoped and reused across turns, so the task's tool-call id
   * is only a lookup key: an older child must not advance a newer invocation's phase.
   */
  readonly ownerId?: string;

  constructor(
    readonly toolCallId: string,
    ownerId?: string
  ) {
    if (ownerId !== undefined) this.ownerId = ownerId;
  }

  /** Enter a terminal phase; returns true when this call performed the transition. */
  enterPhase(next: TaskRunTerminalPhase): boolean {
    if (this.phase === "running") {
      this.phase = next;
      return true;
    }
    // A summary may still end in a cutoff or failure. Preserve that cause rather than
    // claiming the child completed its own report; a late summary cannot erase it.
    if (this.phase === "summary" && (next === "limit" || next === "error")) {
      this.phase = next;
      return true;
    }
    return false;
  }
}
