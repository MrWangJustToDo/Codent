/**
 * Per-agent facade over the cross-process session lock.
 *
 * The lock file mechanics (ticket election, heartbeat, attempt tokens) live in
 * `session-lock-core.ts`; this module owns the controller the agent's persistence layer drives.
 * Re-exports keep the public/internal import sites on this stable module path.
 */

import {
  SESSION_LOCK_TTL_MS,
  SessionLock,
  SessionLockedError,
  throwIfLockedByAnotherProcess,
} from "./session-lock-core.js";

import type { SessionLockAcquisition, SessionLockRecord } from "./session-lock-core.js";
import type { ResolvedCoreEnv } from "../../env";

export { SESSION_LOCK_TTL_MS, SessionLock, SessionLockedError, throwIfLockedByAnotherProcess };
export type { SessionLockAcquisition, SessionLockRecord };

/**
 * The per-agent facade over {@link SessionLock}.
 *
 * Session persistence needs four operations (name the owner, take the lock a commit landed on,
 * hand it back after a failed read, release on close) and no knowledge of the election or the
 * heartbeat. Keeping that here keeps `SessionService` under its size budget and lets a duck-typed
 * host without the required fs capability degrade to the in-process claim in one place.
 */
export class SessionLockController {
  private lock: SessionLock | null = null;
  private ownerId: string | undefined;
  /** Set when a heartbeat found the lock taken over by another process. */
  private lostSessionId: string | undefined;
  private lostHandler: ((sessionId: string, reason?: unknown) => void) | undefined;

  setOwner(ownerId: string): void {
    // The previous lock's heartbeat interval would otherwise outlive every reference to it.
    this.lock?.dispose();
    this.lock = null;
    this.ownerId = ownerId;
    this.lostSessionId = undefined;
  }

  /**
   * Register the one handler that learns about a lost lock.
   *
   * A lock can be taken over after a stale window (a long event-loop block, a paused debugger), and
   * the heartbeat is the only place that can notice. Reporting it is not optional bookkeeping:
   * without it this process keeps appending to a log another process now owns, which is the exact
   * merged-transcript failure the lock exists to prevent.
   */
  setLostHandler(handler: ((sessionId: string, reason?: unknown) => void) | undefined): void {
    // Heartbeat-driven takeover and synthesized post-commit handover failures share {@link markLost}.
    this.lostHandler = handler;
  }

  /**
   * Record that this process lost the lock for `sessionId` and report it ONCE for that id.
   *
   * Used both by the heartbeat takeover path and by lifecycle steps (post-commit lock handover
   * failure, failed-read lock restoration); deduping here means a repeated failure cannot spam the
   * timeline and a synthesized loss still reaches the host's `session:save-error` row.
   */
  markLost(sessionId: string, reason?: unknown): void {
    if (this.lostSessionId === sessionId) return;
    this.lostSessionId = sessionId;
    this.lostHandler?.(sessionId, reason);
  }

  /** Whether this runtime lost the cross-process lock for `sessionId` (so writes must stop). */
  hasLost(sessionId: string | undefined): boolean {
    return sessionId !== undefined && this.lostSessionId === sessionId;
  }

  /** Take the lock, or no-op when the host cannot support one. Throws `SessionLockedError`. */
  async lockSession(sessionId: string, env: ResolvedCoreEnv | null | undefined): Promise<void> {
    await this.acquireOwned(sessionId, env, "acquire");
  }

  /**
   * Acquisition for a restore READ, returning the attempt token that owns the target when held.
   *
   * Pre-commit semantics: a refusal leaves the departure's lock untouched (the caller's recovery
   * still owns it). Only after a COMMIT should a failed handover release the old lock — see
   * {@link handoverSession}.
   */
  async lockSessionForRestore(sessionId: string, env: ResolvedCoreEnv | null | undefined): Promise<number | undefined> {
    return this.acquireOwned(sessionId, env, "restore");
  }

  /**
   * Post-commit lock handover.
   *
   * The session switch has already committed, so this runtime has left the old session. If the
   * target cannot be locked (a peer holds it, or the sidecar write fails), the OLD lock must not
   * linger with a heartbeat — it is released without touching the target's peer lock, and the
   * target is marked lost so writes are refused until a later re-acquire succeeds.
   */
  async handoverSession(sessionId: string, env: ResolvedCoreEnv | null | undefined): Promise<void> {
    const lock = this.current(env);
    if (!lock) return;
    const releaseOld = async (): Promise<void> => {
      const held = lock.getSessionId();
      if (held === undefined || held === sessionId) return;
      await lock.releaseOwnedSession(held, lock.currentAttemptToken()).catch(() => undefined);
    };
    let acquired: { result: SessionLockAcquisition; token?: number };
    try {
      acquired = await lock.acquireAttempt(sessionId);
    } catch {
      // Advisory lock failure (read-only mount / embedded fs): degrade to the in-process claim,
      // but still hand the old session back — this runtime no longer runs it.
      await releaseOld();
      return;
    }
    if (!acquired.result.ok) {
      await releaseOld();
      const error = new SessionLockedError(sessionId, acquired.result.held);
      this.markLost(sessionId, error);
      throw error;
    }
    // `acquireAttempt` can return `ok` without holding anything when it was cancelled by a
    // concurrent release/dispose. A handover that did not actually take the target is a failure,
    // not a success that leaves the old lock released and the new session unowned.
    if (lock.getSessionId() !== sessionId) {
      await releaseOld();
      const error = new Error(`Failed to acquire the session lock for "${sessionId}"`);
      this.markLost(sessionId, error);
      throw error;
    }
    if (this.lostSessionId === sessionId) this.lostSessionId = undefined;
  }

  private async acquireOwned(
    sessionId: string,
    env: ResolvedCoreEnv | null | undefined,
    mode: "acquire" | "restore"
  ): Promise<number | undefined> {
    const lock = this.current(env);
    if (!lock) return undefined;
    let acquired: { result: SessionLockAcquisition; token?: number };
    try {
      acquired = await lock.acquireAttempt(sessionId);
    } catch {
      // The sidecar cannot be written (read-only mount, full disk, an embedded host whose fs cannot
      // persist it). The lock is advisory: degrading to the in-process claim is the same rule the
      // rest of `SessionLock` follows (missing mtime, failed ticket). Blocking session creation here
      // turned a save-time warning into "the app does not start".
      return undefined;
    }
    if (!acquired.result.ok) throw new SessionLockedError(sessionId, acquired.result.held);
    // Re-acquiring is how a lost holder legitimately recovers (the other process closed, the TTL
    // expired): stop refusing writes for that id. Only a lock that ACTUALLY holds the id qualifies —
    // a fast-path refresh that the post-`inspect` re-check short-circuited (a concurrent release)
    // returns `ok` while holding nothing, and clearing here would resume writes against a lock this
    // process does not own.
    if (this.lostSessionId === sessionId && lock.getSessionId() === sessionId) this.lostSessionId = undefined;
    if (mode !== "restore") return undefined;
    return acquired.token !== undefined && lock.getSessionId() === sessionId ? acquired.token : undefined;
  }

  /**
   * Drive one ownership check (the heartbeat's own step).
   *
   * Public for validation: the timer ticks every 30 s, so the takeover path is otherwise untestable.
   */
  async refreshOwnership(env: ResolvedCoreEnv | null | undefined): Promise<"held" | "lost"> {
    const lock = this.current(env);
    if (!lock) return "held";
    return lock.refreshOwnership();
  }

  /**
   * Try to take the lock back after a heartbeat found it taken over.
   *
   * Without this, "writes are paused" was permanent until the process restarted: the only other
   * acquire paths are `/new`, `/resume` and create, and a user whose session is already open has no
   * reason to run one. Called before refusing a write, so a peer that has exited heals on the next
   * message instead of losing the rest of the conversation.
   */
  async reacquireLost(env: ResolvedCoreEnv | null | undefined): Promise<boolean> {
    const sessionId = this.lostSessionId;
    if (sessionId === undefined) return true;
    const lock = this.current(env);
    if (!lock) return true;
    try {
      const acquired = await lock.acquire(sessionId);
      if (!acquired.ok) return false;
      // Same rule as `lockSession`: only a lock that actually holds the id clears the marker.
      if (lock.getSessionId() !== sessionId) return false;
      this.lostSessionId = undefined;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A restore read that throws still holds the target's lock (acquiring handed the departure over).
   * Put it back on the session the agent is actually on — the departure — or drop a target nobody
   * adopted.
   */
  async restoreAfterFailedRead(
    env: ResolvedCoreEnv | null | undefined,
    previousId: string | undefined,
    targetId: string
  ): Promise<void> {
    const lock = this.lock;
    if (!lock) return;
    // `previousId === targetId` is a same-session reload: the lock is still the active session's
    // own lock, so releasing it here would leave a live writer unguarded and let a peer append.
    if (previousId !== undefined && previousId === targetId) return;
    try {
      if (previousId === undefined) {
        await lock.releaseOwnedSession(targetId);
      } else {
        await this.lockSession(previousId, env);
        // `lockSession` degrades to a no-op when the sidecar cannot be written; that still must
        // not leave the unadopted TARGET locked under this process.
        if (lock.getSessionId() !== previousId) throw new Error(`Failed to restore session lock for ${previousId}`);
      }
      if (lock.getSessionId() === targetId) throw new Error(`Failed to release session lock for ${targetId}`);
    } catch {
      // Never strand the unadopted target lock (and its heartbeat): release it, then record that
      // this process can no longer prove it owns the departure's log. Without this the target id
      // stayed locked by this process with no owner able to release it until the TTL.
      try {
        if (lock.getSessionId() === targetId) await lock.releaseOwnedSession(targetId);
      } catch {
        // Fall through to hard-stop below.
      }
      if (lock.getSessionId() === targetId) lock.dispose();
      if (previousId !== undefined) this.markLost(previousId);
    }
  }

  /**
   * A failed read that was already superseded (timed out): the recovery may already have moved the
   * lock to another session, so it must not re-acquire the departure and must not use a public
   * `release` (which would cancel a concurrent recovery acquire). The lock removes the target
   * sidecar only when it still belongs to THIS attempt's token.
   */
  async abandonFailedReadTarget(
    previousId: string | undefined,
    targetId: string,
    attemptToken?: number
  ): Promise<void> {
    const lock = this.lock;
    if (!lock) return;
    if (previousId !== undefined && previousId === targetId) return;
    if (attemptToken === undefined) return;
    try {
      await lock.abandonAttempt(targetId, attemptToken);
    } catch {
      // Best-effort: the TTL expires it.
    }
  }

  /** Release and forget (close / teardown). Idempotent. */
  async releaseAll(): Promise<void> {
    const lock = this.lock;
    this.lock = null;
    if (!lock) return;
    try {
      await lock.releaseAll();
    } finally {
      lock.dispose();
    }
  }

  private current(env: ResolvedCoreEnv | null | undefined): SessionLock | null {
    if (!this.ownerId || !env?.path) return null;
    // The lock derives its sidecar path from the workspace path utilities. A duck-typed host double
    // may expose only `rootPath`; degrade to the in-process claim rather than throw on `basename`.
    if (!env.path.dirname || !env.path.basename || !env.path.join) return null;
    if (!env.fs?.writeFile || !env.fs.readFile || !env.fs.stat || !env.fs.remove || !env.fs.readdir) return null;
    // A disposed instance was cancelled for a prior close/dispose; never hand it back to a new
    // lockSession (the fresh lock has a new epoch and heartbeat).
    if (this.lock?.isDisposed()) this.lock = null;
    this.lock ??= new SessionLock(env, this.ownerId, (sessionId) => {
      this.markLost(sessionId);
    });
    return this.lock;
  }
}
