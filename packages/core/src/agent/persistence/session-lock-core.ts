/**
 * Cross-process ownership of one persisted session log.
 *
 * The in-process claim (`SessionOwnership`) cannot see another process, so two terminals resuming
 * the same id both "claimed" it and appended to the same `<id>.session.jsonl`; `load()` folds by
 * message id, so the two conversations were merged into one transcript. The empty-session
 * reservation only ever protected "pick me a fresh session", which is why the same two terminals
 * could still collide on an explicit `--resume`.
 *
 * This is the cross-process half: a sidecar file next to the log (`<id>.session.lock`) whose
 * CONTENT names the owner and whose MTIME is the heartbeat. Two signals, deliberately:
 *
 * - **content** decides who holds it (a stale file is not "not held", it is "held by a dead
 *   process");
 * - **mtime** decides whether that holder is still alive, because a process that dies cannot clear
 *   anything. Staleness is advisory: a lock left by a crash blocks a resume for at most
 *   {@link SESSION_LOCK_TTL_MS} instead of forever, which is the same shape as the reservation TTL.
 *
 * One lock is held at a time (the session the agent is on). Acquiring a different id releases the
 * previous one, and the heartbeat only refreshes the current id — a `/resume` therefore hands the
 * departure over at the moment the target is read, which is before the switch commits. That window
 * is accepted: the departure is immediately re-acquired by the failed-load recovery, and a foreign
 * process would have to be resuming that exact id in those milliseconds.
 */

import { generateInstanceToken } from "../../utils/generate-id.js";

import { sessionLockPath } from "./types.js";

import type { ResolvedCoreEnv } from "../../env";

/** How long a lock stays valid without a heartbeat. */
export const SESSION_LOCK_TTL_MS = 120_000;
/** Heartbeat period. Must be well under the TTL so one delayed tick is not a false stale. */
const SESSION_LOCK_REFRESH_MS = 30_000;
/**
 * How long a contender waits before reading the ticket directory.
 *
 * `writeFile` has no exclusive-create flag, so an "inspect then write" claim let two processes both
 * see a free lock and both write it. Every contender publishes a unique ticket, waits this window,
 * and only the earliest fresh ticket may write the canonical file.
 */
const SESSION_LOCK_SETTLE_MS = 25;
/** Jitter so two contenders that start in the same millisecond rarely list before the other writes. */
const SESSION_LOCK_SETTLE_JITTER_MS = 25;

/** The queued-at timestamp encoded in a ticket file name (`<lock>.<timestamp36>-<seq>`). */
function parseTicketTime(name: string, prefix: string): number | null {
  const stamp = name.slice(prefix.length).split("-")[0];
  const value = Number.parseInt(stamp ?? "", 36);
  return Number.isFinite(value) ? value : null;
}

/**
 * Distinguishes two processes that call their agent the same thing.
 *
 * Generated once per process, deliberately not derived from the pid: the pid is meaningless for a
 * lock written through a remote CoreEnv (it would name the CLIENT process while the file lives on
 * the server). The field is recorded for diagnostics only and never compared across hosts.
 */
const PROCESS_INSTANCE_ID = generateInstanceToken();

/** The recorded holder. */
export interface SessionLockRecord {
  /** Which runtime holds it — `instanceId:agentId`, unique across processes. */
  owner: string;
  /**
   * The writing PROCESS (not the agent). Two agents inside one process are the same instance: the
   * in-process ownership table is what arbitrates them, and refusing here would duplicate that
   * arbitration with a worse error. The file lock's job is only the case the table cannot see.
   */
  instance?: string;
  /** Owning OS process when the host can report one (diagnostics only). */
  pid?: number;
  /** Epoch ms when the holder acquired it. */
  since: number;
  /**
   * In-process acquisition attempt token. Only our own sidecar writes carry it, and attempt-scoped
   * cleanup compares it so a superseded attempt can never delete a newer attempt's file.
   */
  attempt?: number;
}

export type SessionLockAcquisition = { ok: true } | { ok: false; held: SessionLockRecord };

/** A session log an owner refused to share. Thrown out of the restore read, so the switch's own
 * failure path (abort the claim, re-open the departure) handles it like any other failed load. */
export class SessionLockedError extends Error {
  constructor(
    readonly sessionId: string,
    readonly held: SessionLockRecord
  ) {
    const since = new Date(held.since);
    const age = Math.max(0, Math.round((Date.now() - held.since) / 1000));
    super(
      `Session "${sessionId}" is open in another process (${held.owner}, held for ${age}s since ${since.toISOString()}). ` +
        `Close it there, or try again in ${Math.ceil(SESSION_LOCK_TTL_MS / 60_000)} minutes if that process is gone.`
    );
    this.name = "SessionLockedError";
  }
}

/** Parse a lock file defensively: a truncated/foreign file is treated as stale, not as a fatal. */
function parseLock(text: string): SessionLockRecord | null {
  try {
    const value = JSON.parse(text) as Partial<SessionLockRecord>;
    if (typeof value?.owner !== "string" || !value.owner) return null;
    return {
      owner: value.owner,
      ...(typeof value.instance === "string" ? { instance: value.instance } : {}),
      ...(typeof value.pid === "number" ? { pid: value.pid } : {}),
      since: typeof value.since === "number" ? value.since : 0,
      ...(typeof value.attempt === "number" ? { attempt: value.attempt } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Whether a lock record was written by this very process.
 *
 * `instance` is the direct evidence. A file without one (hand-written, or produced by an older
 * build) falls back to the pid, which is the same fact observed a weaker way.
 */
function isSameProcessRecord(held: SessionLockRecord): boolean {
  if (held.instance !== undefined) return held.instance === PROCESS_INSTANCE_ID;
  return typeof held.pid === "number" && typeof process !== "undefined" && held.pid === process.pid;
}

/**
 * Whether the recorded holder can still be running.
 *
 * A fresh mtime proves the last BEAT was recent, never that the beater still exists: a process killed
 * between ticks (SIGKILL, a container stop, a host that exits without draining) leaves both signals
 * behind and blocks the id for the whole TTL. Probing the pid turns that into "free, now".
 *
 * Only ESRCH ("no such process") proves death. EPERM means "exists, but not mine" and counts as
 * alive, so a reused pid errs toward the conservative side — the TTL still bounds that case.
 *
 * Assumes the sidecar sits on a filesystem owned by a host in THIS process's pid namespace, which is
 * what a local CoreEnv means. Two shapes stay permissive because the pid would be evidence about a
 * different process: `env.remote` (the file lives on a server, so `pid` is the CLIENT's) and an absent
 * pid (older build). A workspace bind-mounted across containers is the one shape this cannot detect;
 * there the holder's own heartbeat notices the disagreement within one period (`onLost`) and stops
 * writing, and the TTL remains the outer bound.
 */
function isHolderProcessAlive(env: ResolvedCoreEnv, record: SessionLockRecord): boolean {
  if (record.pid === undefined) return true;
  if (env.remote === true) return true;
  const proc = (globalThis as { process?: { kill?: (pid: number, signal?: number) => boolean } }).process;
  if (!proc || typeof proc.kill !== "function") return true;
  try {
    proc.kill(record.pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== "ESRCH";
  }
}

/** One reading of a lock file. The staleness rule (mtime vs TTL) lives here only. */
type FreshLock = { state: "absent" } | { state: "unreadable" } | { state: "held"; record: SessionLockRecord };

/**
 * Read a session's lock when it is FRESH.
 *
 * Shared by every reader that needs "is someone holding this?" — `SessionLock.inspect` and the
 * delete guard — so the TTL and parse rules cannot drift between them.
 *
 * `stat` is the freshness source: a host whose fs cannot report mtime cannot distinguish a live
 * owner from a dead one, so it reports "not held" and the feature degrades to the old behaviour
 * (in-process only) rather than blocking every resume.
 */
async function readFreshLock(env: ResolvedCoreEnv, sessionId: string): Promise<FreshLock> {
  const path = sessionLockPath(sessionId);
  let mtimeMs: number;
  try {
    mtimeMs = (await env.fs.stat(path)).mtime.getTime();
  } catch {
    return { state: "absent" };
  }
  if (!Number.isFinite(mtimeMs) || Date.now() - mtimeMs > SESSION_LOCK_TTL_MS) return { state: "absent" };
  let text: string;
  try {
    text = await (env.fs.readFile(path, "utf-8") as Promise<string>);
  } catch {
    // A fresh file we cannot read is not "free": the caller must decide conservatively.
    return { state: "unreadable" };
  }
  const record = parseLock(text);
  // A truncated file is a crashed writer, not a holder (same rule as `inspect`).
  if (!record) return { state: "absent" };
  // A fresh heartbeat from a process that no longer exists is exactly what a killed host leaves —
  // the shape every ACP exit produced before the host drained its sessions.
  if (!isHolderProcessAlive(env, record)) return { state: "absent" };
  return { state: "held", record };
}

/**
 * Refuse to delete a log another PROCESS is appending to.
 *
 * Removing the file does not close that session: the writer's next append finds no file, recreates
 * it from its own delta (and the `state` line), and the conversation the user just deleted comes
 * back as a truncated transcript. A stale lock (the holder died) is ignored, exactly like
 * `acquire()` — otherwise a crash would make its sessions undeletable for the full TTL.
 */
export async function throwIfLockedByAnotherProcess(env: ResolvedCoreEnv, sessionId: string): Promise<void> {
  const fresh = await readFreshLock(env, sessionId);
  if (fresh.state === "absent") return;
  if (fresh.state === "unreadable") {
    // Conservative: a lock we cannot read is still evidence that someone may be writing. Deleting
    // a log we cannot prove is unowned is worse than refusing (the TTL expires it either way).
    throw new SessionLockedError(sessionId, { owner: "unknown (unreadable lock file)", since: 0 });
  }
  if (isSameProcessRecord(fresh.record)) return;
  throw new SessionLockedError(sessionId, fresh.record);
}

export class SessionLock {
  /** The one session this runtime is on. */
  private current: string | undefined;
  /** Token of the acquisition attempt that currently holds {@link current}. */
  private currentToken: number | undefined;
  /** Makes this process's tickets unique within the process. */
  private ticketSeq = 0;
  /** Unique id for each acquisition attempt (tagged in the sidecar and used for cleanup). */
  private attemptSeq = 0;
  /** Serializes acquire / attempt cleanup so two session handovers cannot interleave. */
  private acquireQueue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Set when a refresh found the file taken by someone else: stop pretending to hold it. */
  private lost = false;
  /** Set by teardown (`releaseAll` / `dispose`): a pending acquire must not publish a lock. */
  private disposed = false;
  /**
   * Teardown epoch. Bumped by `releaseAll` / `dispose`; every multi-await `acquire` captures it and
   * re-checks before writing the sidecar / adopting `current` / starting the heartbeat.
   */
  private epoch = 0;
  /**
   * Epoch ms when THIS holder acquired the current lock.
   *
   * Kept in memory so every refresh (the heartbeat, and the idempotent re-lock `acquire` performs on
   * the session it already holds) rewrites the ORIGINAL acquisition time. Reading it back from disk
   * on each beat was the only source of truth, and the fast path skipped it entirely — so a lock held
   * for two hours reported "held for 0s", which is what `SessionLockedError` and every staleness
   * reader base their decision on.
   */
  private currentSince: number | undefined;

  constructor(
    private readonly env: ResolvedCoreEnv,
    ownerId: string,
    /** Called at most once per lost lock, so a repeated refresh does not spam the timeline. */
    private readonly onLost?: (sessionId: string) => void
  ) {
    this.owner = `${PROCESS_INSTANCE_ID}:${ownerId}`;
  }

  /** The composed owner id (`<process instance>:<agent id>`). */
  private readonly owner: string;

  /** The session this lock currently protects (undefined when it holds none). */
  getSessionId(): string | undefined {
    return this.lost || this.disposed ? undefined : this.current;
  }

  /** Whether teardown has disabled this lock instance. */
  isDisposed(): boolean {
    return this.disposed;
  }

  /** Current attempt token of a lock holding `sessionId` (used to release the exact old hold). */
  currentAttemptToken(): number | undefined {
    return this.lost || this.disposed ? undefined : this.currentToken;
  }

  /**
   * Take the lock for `sessionId`, handing over the previous one.
   *
   * Idempotent for the id already held (it refreshes instead of consulting the file, so a slow
   * heartbeat cannot make an owner reject itself).
   */
  async acquire(sessionId: string): Promise<SessionLockAcquisition> {
    return (await this.acquireAttempt(sessionId)).result;
  }

  /**
   * Acquire with the attempt token that owns the resulting lock.
   *
   * The token is what lets a restore read remember which acquisition was its own: a superseded
   * attempt may clean up only that token's sidecar, never a newer handover's lock.
   */
  async acquireAttempt(sessionId: string): Promise<{ result: SessionLockAcquisition; token?: number }> {
    return this.serializeAcquire(() => this.acquireInner(sessionId));
  }

  /**
   * Run one acquire/cleanup mutation in order.
   *
   * Acquisitions do multiple awaits (inspect → contest → write → handover) against ONE ownership
   * slot. Allowing two of them to interleave let a timed-out target acquisition finish late and
   * release the departure lock a recovery acquisition just took. Public `release` / `releaseAll` /
   * `dispose` are deliberately NOT queued: their epoch bump must be able to cancel an in-flight
   * acquire immediately (and a validator parks that acquire on a gate).
   */
  private serializeAcquire<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.acquireQueue.then(operation, operation);
    this.acquireQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async acquireInner(sessionId: string): Promise<{ result: SessionLockAcquisition; token?: number }> {
    const acquireEpoch = this.epoch;
    const cancelled = (): boolean => this.disposed || this.epoch !== acquireEpoch;
    if (cancelled()) return { result: { ok: true } };
    if (!this.lost && this.current === sessionId) {
      const token = this.currentToken ?? (this.currentToken = ++this.attemptSeq);
      // Re-verify ownership before refreshing. This path skips `contest`, so it is the only guard
      // against a peer that took over during a heartbeat stall longer than the TTL: rewriting the
      // file then stole the session back, and the later `release(previous)` deleted the peer's lock.
      // Mirror `refreshOwnership`: a read failure is not evidence of a takeover, a foreign owner is.
      let held: SessionLockRecord | null | undefined;
      try {
        const fresh = await this.inspectFresh(sessionId);
        held = fresh.state === "held" ? fresh.record : null;
      } catch {
        held = undefined;
      }
      // The read above yielded: a concurrent `release()` / `releaseAll()` / `dispose` (or a
      // heartbeat that found a peer takeover) must win. Without this re-check the write below
      // recreated the sidecar of a lock this object no longer holds — and with no heartbeat,
      // blocking the id for a full TTL. Same rule `refreshOwnership` applies after its own inspect.
      if (cancelled() || this.current !== sessionId || this.currentToken !== token || this.lost) {
        return { result: { ok: true } };
      }
      if (held && held.owner !== this.owner && !this.isSameProcess(held)) {
        this.lost = true;
        this.current = undefined;
        this.currentToken = undefined;
        this.currentSince = undefined;
        this.stopHeartbeat();
        this.onLost?.(sessionId);
        return { result: { ok: false, held } };
      }
      // Preserve the acquisition time: this is a refresh, not a new hold.
      const wrote = await this.write(
        sessionId,
        this.currentSince ?? Date.now(),
        token,
        () => !cancelled() && this.current === sessionId && this.currentToken === token && !this.lost
      );
      if (!wrote) return { result: { ok: true } };
      if (cancelled() || this.current !== sessionId || this.currentToken !== token || this.lost) {
        // A release/dispose landed while the write was in flight and the sidecar may have been
        // recreated after it was removed. Clean up only this attempt's write, without cancelling
        // any other operation.
        await this.removeOwnSidecar(sessionId, token).catch(() => undefined);
        return { result: { ok: true } };
      }
      return { result: { ok: true }, token };
    }
    const fresh = await this.inspectFresh(sessionId);
    if (cancelled()) return { result: { ok: true } };
    // A fresh lock file we cannot read is evidence someone may be writing: fail closed, exactly as
    // `throwIfLockedByAnotherProcess` does. Treating it as absent let this process overwrite a
    // peer's live lock on a transient read failure.
    if (fresh.state === "unreadable") {
      return {
        result: {
          ok: false,
          held: { owner: "unknown (unreadable lock file)", since: 0 },
        },
      };
    }
    const taken = fresh.state === "held" ? fresh.record : null;
    // A holder in THIS process is not a conflict: the in-process `SessionOwnership` already
    // arbitrates between agents (and two runtime harnesses in one process share that table or
    // deliberately do not). Only another PROCESS can corrupt the log behind our back.
    if (taken && taken.owner !== this.owner && !this.isSameProcess(taken)) {
      return { result: { ok: false, held: taken } };
    }

    // An absent/stale canonical file is not enough: `writeFile` cannot create exclusively, so two
    // processes inspecting "free" would both write and both believe they own it. Elect one
    // contender first, then let only the winner publish the canonical file.
    const contest = await this.contest(sessionId);
    if (!contest.ok) {
      return cancelled() ? { result: { ok: true } } : { result: { ok: false, held: contest.held } };
    }
    try {
      if (cancelled()) return { result: { ok: true } };
      const previous = this.current;
      const previousToken = this.currentToken;
      if (cancelled() || this.current !== previous) return { result: { ok: true } };
      // `since` is a display/diagnostic field ("held for Ns"): an old or corrupt file may carry 0 or
      // a non-finite value, and preserving it verbatim would report the lock as held since 1970 for
      // the rest of the run. A real timestamp is the only thing worth carrying over.
      const since = this.usableSince(taken?.since) ?? Date.now();
      const token = ++this.attemptSeq;
      const wrote = await this.write(sessionId, since, token, () => !cancelled() && this.current === previous);
      if (!wrote) return { result: { ok: true } };
      if (cancelled() || this.current !== previous) {
        // Teardown / another operation landed during the write: do not adopt this lock or start a
        // heartbeat. Remove the sidecar only when it is still the one this attempt wrote.
        await this.removeOwnSidecar(sessionId, token).catch(() => undefined);
        return { result: { ok: true } };
      }
      this.current = sessionId;
      this.currentSince = since;
      this.currentToken = token;
      this.lost = false;
      this.startHeartbeat();
      if (previous !== undefined && previous !== sessionId) {
        await this.clearAndRelease(previous, false, previousToken);
      }
      return { result: { ok: true }, token };
    } finally {
      // The winner's ticket stays on disk until the canonical write has happened, so a late
      // contender's settle window still sees it; then it is removed.
      await this.env.fs.remove(contest.ticket).catch(() => undefined);
    }
  }

  /**
   * Elect one contender for the canonical lock.
   *
   * Each contender writes a UNIQUE ticket (`<lock>.<timestamp36>-<seq>`), waits a short settle
   * window, and lists the directory: the earliest fresh FOREIGN ticket wins. Same-process tickets
   * are ignored (the in-process ownership table arbitrates those), and a later contender sees the
   * earlier ticket and loses. The winner keeps its ticket until the canonical write completes.
   */
  private async contest(
    sessionId: string
  ): Promise<{ ok: true; ticket: string } | { ok: false; held: SessionLockRecord }> {
    const canonical = sessionLockPath(sessionId);
    const dir = this.env.path.dirname(canonical);
    // A fresh session's directory may not exist yet; the ticket write below would fail and silently
    // skip the election. `write()` ensures this too, but the order is inspect → CONTEST → write.
    await this.ensureDir(dir);
    const prefix = `${this.env.path.basename(canonical)}.`;
    const queuedAt = Date.now();
    const ticket = `${canonical}.${queuedAt.toString(36)}-${(this.ticketSeq += 1).toString(36)}`;
    const mine = this.env.path.basename(ticket);
    try {
      await this.env.fs.writeFile(ticket, JSON.stringify(this.record(queuedAt)));
    } catch {
      // Cannot publish a ticket (read-only dir / embedded host): degrade to the direct canonical
      // claim. Blocking the session instead would be worse than the residual race.
      return { ok: true, ticket };
    }

    await new Promise((resolve) =>
      setTimeout(resolve, SESSION_LOCK_SETTLE_MS + Math.floor(Math.random() * SESSION_LOCK_SETTLE_JITTER_MS))
    );

    let entries;
    try {
      entries = await this.env.fs.readdir(dir);
    } catch {
      return { ok: true, ticket };
    }

    let winner: { name: string; at: number } = { name: mine, at: queuedAt };
    for (const entry of entries) {
      if (!entry.name.startsWith(prefix)) continue;
      const ticketPath = this.env.path.join(dir, entry.name);
      let mtime = 0;
      try {
        mtime = (await this.env.fs.stat(ticketPath)).mtime.getTime();
      } catch {
        mtime = 0;
      }
      if (!Number.isFinite(mtime) || Date.now() - mtime > SESSION_LOCK_TTL_MS) {
        if (entry.name !== mine) void this.env.fs.remove(ticketPath).catch(() => undefined);
        continue;
      }
      let record: SessionLockRecord | null = null;
      try {
        record = parseLock(await this.env.fs.readFile(ticketPath));
      } catch {
        record = null;
      }
      // A truncated ticket is a crashed writer, not a contender; a same-process ticket is handled
      // by the in-process table.
      if (!record || this.isSameProcess(record)) continue;
      const at = parseTicketTime(entry.name, prefix);
      if (at === null) continue;
      if (at < winner.at || (at === winner.at && entry.name < winner.name)) winner = { name: entry.name, at };
    }

    if (winner.name === mine) return { ok: true, ticket };
    await this.env.fs.remove(ticket).catch(() => undefined);
    const winnerPath = this.env.path.join(dir, winner.name);
    let held: SessionLockRecord | null = null;
    try {
      held = parseLock(await this.env.fs.readFile(winnerPath));
    } catch {
      held = null;
    }
    return { ok: false, held: held ?? { owner: winner.name, since: winner.at } };
  }

  /** Drop one session's lock if this runtime holds it (idempotent). */
  async release(sessionId?: string): Promise<void> {
    await this.clearAndRelease(sessionId, true);
  }

  private async clearAndRelease(
    sessionId: string | undefined,
    bumpEpoch: boolean,
    expectedAttempt?: number
  ): Promise<void> {
    const target = sessionId ?? this.current;
    // A public release always advances the epoch, cancelling any in-flight acquire (including an
    // initial acquire with no current slot yet) so its post-write re-check removes its sidecar.
    // The internal handover release of the PREVIOUS id after a new acquire completed does not bump.
    if (bumpEpoch) this.epoch += 1;
    if (target === undefined) return;
    const releaseAttempt = expectedAttempt ?? (target === this.current ? this.currentToken : undefined);
    if (target === this.current && (releaseAttempt === undefined || this.currentToken === releaseAttempt)) {
      this.current = undefined;
      this.currentToken = undefined;
      this.currentSince = undefined;
    }
    if (this.current === undefined || (target === this.current && bumpEpoch)) this.stopHeartbeat();
    // All sidecar writers (acquire + refresh) are serialized on `acquireQueue`; an older refresh
    // whose write lands after this removal cleans up its own attempt-tagged write in its post-write
    // re-check, so release never needs to wait on a queued beat (which could deadlock behind an
    // acquire). Public release still bumps the epoch so queued/in-flight work stands down.
    await this.removeOwnSidecar(target, releaseAttempt);
  }

  /**
   * Drop one session's lock only when this lock still holds that session (and, when supplied, that
   * exact acquisition attempt). Does NOT bump the epoch, so it cannot cancel a concurrent acquire
   * another operation is running.
   */
  async releaseOwnedSession(sessionId: string, expectedAttempt?: number): Promise<void> {
    await this.serializeAcquire(async () => {
      if (this.current !== sessionId) return;
      if (expectedAttempt !== undefined && this.currentToken !== expectedAttempt) return;
      this.current = undefined;
      this.currentToken = undefined;
      this.currentSince = undefined;
      this.stopHeartbeat();
      await this.removeOwnSidecar(sessionId, expectedAttempt);
    });
  }

  /**
   * Abandon the target sidecar of ONE failed restoration attempt after it was superseded.
   *
   * Serialized with acquire so a recovery acquisition that is in flight or queued completes first;
   * the attempt token check then makes this a no-op whenever ownership has moved on. It never uses
   * the public `release()`: that bumps the epoch (cancelling recovery) and clears whichever session
   * currently holds the slot.
   */
  async abandonAttempt(sessionId: string, attempt: number | undefined): Promise<void> {
    if (attempt === undefined) return;
    await this.serializeAcquire(async () => {
      if (this.current !== sessionId || this.currentToken !== attempt) return;
      this.current = undefined;
      this.currentToken = undefined;
      this.currentSince = undefined;
      this.stopHeartbeat();
      await this.removeOwnSidecar(sessionId, attempt);
    });
  }

  /**
   * Remove a lock sidecar only when it still names this owner (idempotent, best-effort).
   *
   * When `attempt` is supplied, only a sidecar carrying that attempt token is removed — so a late
   * cleanup from an older acquisition can never delete a newer attempt's lock for the same id.
   */
  private async removeOwnSidecar(target: string, attempt?: number): Promise<void> {
    try {
      // Read the three-state lock, not `inspect()`. `inspect` folds `unreadable` into `null`, and
      // treating that as "nobody holds it" let release() delete a lock another process had just taken
      // over — the exact opposite of `throwIfLockedByAnotherProcess`, which refuses on the same
      // evidence. Two writers appending one transcript is the failure this lock exists to prevent.
      const fresh = await readFreshLock(this.env, target);
      if (fresh.state === "unreadable") return;
      // Only delete our own file: a takeover (stale lock claimed by another process) must not be
      // undone by the previous owner's teardown.
      if (fresh.state === "held") {
        if (fresh.record.owner !== this.owner) return;
        if (attempt !== undefined && fresh.record.attempt !== attempt) return;
      }
      await this.env.fs.remove(sessionLockPath(target));
    } catch {
      // Best-effort: the TTL expires it.
    }
  }

  /** Release whatever is held (teardown). */
  async releaseAll(): Promise<void> {
    // Cancel any in-flight acquire FIRST: its awaits would otherwise publish the sidecar, adopt
    // `current`, and start a heartbeat after this teardown already ran.
    this.epoch += 1;
    this.disposed = true;
    this.stopHeartbeat();
    await this.release();
  }

  /** Stop the heartbeat without touching disk (the store is going away). */
  dispose(): void {
    this.epoch += 1;
    this.disposed = true;
    this.stopHeartbeat();
    this.current = undefined;
    this.currentToken = undefined;
    this.currentSince = undefined;
  }

  /**
   * Read the current holder, keeping the three-state result including `unreadable`.
   *
   * `stat` is the freshness source: a host whose fs cannot report mtime cannot distinguish a live
   * owner from a dead one, so it reports "absent" and the feature degrades to the old behaviour
   * (in-process only) rather than blocking every resume.
   */
  private async inspectFresh(sessionId: string): Promise<FreshLock> {
    return readFreshLock(this.env, sessionId);
  }

  private record(since: number, attempt?: number): SessionLockRecord {
    return {
      owner: this.owner,
      instance: PROCESS_INSTANCE_ID,
      ...(typeof process !== "undefined" && typeof process.pid === "number" ? { pid: process.pid } : {}),
      since,
      ...(attempt !== undefined ? { attempt } : {}),
    };
  }

  private async write(sessionId: string, since: number, attempt: number, guard?: () => boolean): Promise<boolean> {
    const path = sessionLockPath(sessionId);
    if (guard && !guard()) return false;
    // A FRESH session has no directory yet — the store creates it on the first save, and a create
    // now takes the lock BEFORE that write. Without this, startup failed with ENOENT on the lock.
    await this.ensureDir(this.env.path.dirname(path));
    if (guard && !guard()) return false;
    await this.env.fs.writeFile(path, JSON.stringify(this.record(since, attempt)));
    return true;
  }

  /** Best-effort `mkdir` for the lock's directory (a read-only host degrades at the write). */
  private async ensureDir(dir: string): Promise<void> {
    try {
      if (this.env.fs.mkdir) await this.env.fs.mkdir(dir);
      else this.env.fs.mkdirSync?.(dir);
    } catch {
      // Best-effort: the caller's write reports the real failure.
    }
  }

  /**
   * Whether `held` was written by this very process.
   *
   * `instance` is the direct evidence. A file without one (hand-written, or produced by an older
   * build) falls back to the pid, which is the same fact observed a weaker way.
   */
  private isSameProcess(held: SessionLockRecord): boolean {
    return isSameProcessRecord(held);
  }

  private startHeartbeat(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.beat(), SESSION_LOCK_REFRESH_MS);
    // Never keep a process alive for a heartbeat.
    (this.timer as { unref?: () => void }).unref?.();
  }

  private stopHeartbeat(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Re-verify ownership once and refresh the heartbeat.
   *
   * Public so a validation can drive the takeover path without waiting for the 30 s tick; the timer
   * calls exactly this method. Returns `"lost"` when a peer took the lock over (the heartbeat stops
   * and `onLost` fires once).
   */
  async refreshOwnership(): Promise<"held" | "lost"> {
    const sessionId = this.current;
    const token = this.currentToken;
    if (this.lost) return "lost";
    if (sessionId === undefined || this.disposed) return "held";
    const refreshEpoch = this.epoch;
    // Serialize with acquire/handover: a heartbeat write and a session handover must not interleave
    // their sidecar writes. The captured sessionId/token/epoch are re-checked once this operation
    // actually runs, so a refresh queued behind a switch stands down instead of refreshing the new
    // session under the old attempt's identity.
    return this.serializeAcquire(() => this.refreshOwnershipInner(sessionId, token, refreshEpoch));
  }

  private async refreshOwnershipInner(
    sessionId: string,
    token: number | undefined,
    refreshEpoch: number
  ): Promise<"held" | "lost"> {
    const cancelled = (): boolean => this.disposed || this.epoch !== refreshEpoch;
    try {
      // Re-verify ownership before refreshing: another process may have taken over after a stale
      // window, and rewriting the file would silently steal the session back mid-run.
      if (
        cancelled() ||
        this.lost ||
        this.current !== sessionId ||
        this.currentToken !== token ||
        token === undefined
      ) {
        return this.lost ? "lost" : "held";
      }
      const freshLock = await this.inspectFresh(sessionId);
      const held = freshLock.state === "held" ? freshLock.record : null;
      // A release/dispose (or a switch to another session) that landed while we were reading must
      // win: without this re-check the write below recreated a lock the teardown had just deleted.
      if (cancelled() || this.current !== sessionId || this.currentToken !== token || this.lost) {
        return this.lost ? "lost" : "held";
      }
      if (held && held.owner !== this.owner && !this.isSameProcess(held)) {
        this.lost = true;
        this.current = undefined;
        this.currentToken = undefined;
        this.currentSince = undefined;
        this.stopHeartbeat();
        this.onLost?.(sessionId);
        return "lost";
      }
      const since = this.usableSince(held?.since) ?? this.currentSince ?? Date.now();
      const wrote = await this.write(
        sessionId,
        since,
        token,
        () => !cancelled() && this.current === sessionId && this.currentToken === token && !this.lost
      );
      if (!wrote) return "held";
      // Same post-write re-check/cleanup as acquire's fast path: a release/dispose/takeover that
      // landed while the heartbeat write was in flight must not be resurrected by that write.
      if (cancelled() || this.current !== sessionId || this.currentToken !== token || this.lost) {
        await this.removeOwnSidecar(sessionId, token);
        return this.lost ? "lost" : "held";
      }
      this.currentSince = since;
      return "held";
    } catch {
      // A failed beat is not a lost lock: the next tick retries, and the TTL is generous.
      return "held";
    }
  }

  /** A timestamp worth carrying over (`since`): a real epoch ms. */
  private usableSince(value: number | undefined): number | undefined {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  }

  private beat(): void {
    void this.refreshOwnership().catch(() => undefined);
  }
}
