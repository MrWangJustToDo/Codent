/**
 * Host-initiated exit: the one bit that says "the renderer is being torn down".
 *
 * The exit path releases the renderer around the React unmount — the CLI host awaits
 * `adapter.destroy()` (which ends the render worker started by `renderProcess: true`) and only then
 * unmounts the tree. A cleanup that asks the renderer to switch buffers therefore writes to a pipe
 * that is already closed: `write EPIPE` out of `TerminalBuffer.sendToWorker`, reported as
 * "Render worker error" after the session had already exited, which is noise on the way out and not
 * a failure the user can act on.
 *
 * Nothing needs that write during an exit. The alternate screen the workspace panel owns is left by
 * the HOST, which reads `isAlternateScreenActive()` before it unmounts and writes the leave sequence
 * itself (`packages/cli/src/host.tsx`), so the panel's cleanup has nothing left to restore.
 *
 * Set once, never cleared: an exit is not a state the app comes back from (the handoff, which does
 * unmount and resume, has its own bit in `runtime-suspend.ts`).
 */
let exiting = false;

/**
 * Announce that the host is leaving: from here on, an unmount cleanup must not write to the renderer.
 *
 * Called by `exitWithSummary` (the one place a host leaves) and by a host whose own `exit()` can be
 * reached another way — both are idempotent, so there is no owner to pick.
 */
export function beginExitSequence(): void {
  exiting = true;
}

/** Whether the app is on its exit path (see {@link beginExitSequence}). */
export function isExitSequence(): boolean {
  return exiting;
}
