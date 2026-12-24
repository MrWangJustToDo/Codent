/**
 * The single entry point for persisted-session catalog / lifecycle operations.
 *
 * Session logs are addressed by the workspace's `SessionStore`: listing, reservation (empty-session
 * reuse), deletion tombstones and cross-process lock retention all used to be spelled out at each
 * caller (the local host, lifecycle commands, session dispatch, the lifecycle service and
 * `SessionService`). Keeping them together here makes the ordering rules structural:
 *
 * - a live delete tombstones BEFORE teardown releases ownership, keeps the cross-process lock held
 *   across `close()`, and releases it only after the file is gone (or deletion failed);
 * - `SessionStore.delete` owns tombstone rollback for lock refusal/removal failure, and the live
 *   wrapper lifts the pre-mark when a teardown hook/destroy throws before `delete` runs;
 * - bootstrap reuse selects through the same reservation path a concurrent process observes.
 *
 * The class is a thin policy wrapper over one store instance; `fromEnv` constructs the workspace
 * store for callers that do not already own one (host/command layer), while `fromStore` wraps the
 * agent's bound store so a session switch and the host delete path share the same rules.
 */

import { SessionStore } from "../persistence/session-store.js";

import type { ResolvedCoreEnv } from "../../env";
import type { SessionData, SessionMeta } from "../persistence/types.js";

/** Result of selecting the disk session to reuse at bootstrap. */
export interface BootstrapSessionTarget {
  id: string;
  /** Whether THIS catalog call wrote the empty-session reservation. */
  reserved: boolean;
  /** Stamp of the reservation this call wrote (token for owner-safe release). */
  reservedAt?: number;
}

/** Live-agent hooks for a delete that tears the owning agent down before removing the log. */
export interface LiveSessionDeleteHooks {
  /** Called after the tombstone is written and before teardown starts (log `session:deleted`). */
  onBeforeDestroy?: () => void;
  /** Keep the cross-process lock held across the agent's `close()` (released in `finally`). */
  holdLock?: () => void;
  /** Ordered agent teardown (`destroy` → extension/log flush/drain). */
  destroy: () => Promise<void>;
  /** Release the retained cross-process lock after removal (or after a failure). */
  releaseLock?: () => Promise<void>;
}

export interface SessionCatalogBranchOptions {
  upToIndex?: number;
  name?: string;
  messages?: SessionData["uiMessages"];
}

export class SessionCatalog {
  constructor(private readonly store: SessionStore) {}

  /** Wrap the workspace store resolved from a runtime/ambient env. */
  static fromEnv(env: ResolvedCoreEnv): SessionCatalog {
    return new SessionCatalog(new SessionStore(env));
  }

  /** Wrap an already-bound store (the agent's store or a test double). */
  static fromStore(store: SessionStore): SessionCatalog {
    return new SessionCatalog(store);
  }

  getEnv(): ResolvedCoreEnv {
    return this.store.getEnv();
  }

  /** The full store interface is required; missing methods fail loudly instead of degrading silently. */
  async list(): Promise<SessionMeta[]> {
    return this.store.list();
  }

  async getLatest(): Promise<SessionData | null> {
    return this.store.getLatest();
  }

  async getLatestEmpty(): Promise<SessionData | null> {
    return this.store.getLatestEmpty();
  }

  async reserveSession(id: string): Promise<number | undefined> {
    return await this.store.reserveSession(id);
  }

  async releaseReservation(id: string, expectedReservedAt?: number): Promise<void> {
    await this.store.releaseReservation(id, expectedReservedAt);
  }

  /**
   * Resolve the bootstrap reuse target (`--continue` → latest, default → latest empty) and reserve
   * an empty session for THIS process. The caller supplies the live-ownership filter so a session
   * another live root is running is never picked for reuse.
   */
  async findBootstrapTarget(options: {
    continueSession?: boolean;
    isTaken?: (sessionId: string) => boolean;
  }): Promise<BootstrapSessionTarget | undefined> {
    const isTaken = options.isTaken ?? (() => false);
    if (options.continueSession) {
      const latest = await this.getLatest();
      if (!latest || isTaken(latest.id)) return undefined;
      return { id: latest.id, reserved: false };
    }
    const empty = await this.getLatestEmpty();
    if (!empty || isTaken(empty.id)) return undefined;
    const reservedAt = await this.reserveSession(empty.id);
    // A concurrent process/message may have claimed the empty session between selection and
    // reservation; `reserveSession` returns undefined without writing. Reporting it as reserved
    // here would adopt a session this call never owned.
    if (reservedAt === undefined) return undefined;
    return { id: empty.id, reserved: true, reservedAt };
  }

  create(options: {
    modelStyle: string;
    model: string;
    name?: string;
    modelEntryIndex?: number;
    modelEntryId?: string;
  }): SessionData {
    return this.store.create(options);
  }

  async load(id: string): Promise<SessionData | null> {
    return this.store.load(id);
  }

  async save(session: SessionData): Promise<void> {
    await this.store.save(session);
  }

  async exists(id: string): Promise<boolean> {
    return this.store.exists(id);
  }

  isDeleted(id: string): boolean {
    return this.store.isDeleted(id);
  }

  /** Preflight cross-process lock probe. */
  async assertUnlocked(id: string): Promise<void> {
    await this.store.assertUnlocked(id);
  }

  async delete(id: string): Promise<boolean> {
    return this.store.delete(id);
  }

  markDeleting(id: string): void {
    this.store.markDeleting(id);
  }

  unmarkDeleting(id: string): void {
    this.store.unmarkDeleting(id);
  }

  clearCache(id: string): void {
    this.store.clearCache(id);
  }

  branchFrom(source: SessionData, options: SessionCatalogBranchOptions = {}): SessionData {
    return this.store.branchFrom(source, options);
  }

  /** Mint a branch from `source` and persist it in one call. */
  async createBranch(source: SessionData, options: SessionCatalogBranchOptions = {}): Promise<SessionData> {
    const branch = this.branchFrom(source, options);
    await this.save(branch);
    return branch;
  }

  /**
   * Delete a persisted session, optionally tearing down its live owner first.
   *
   * Live-delete ordering is the contract: tombstone BEFORE teardown releases ownership (another
   * live agent cannot adopt an id whose every later save is refused), keep the cross-process lock
   * held across `destroy` (a peer cannot acquire the id while teardown closes the writer), and
   * release it after `delete` settles. `SessionStore.delete` owns the tombstone rollback for a lock
   * refusal or removal failure; this wrapper additionally lifts the tombstone when a live hook
   * (`onBeforeDestroy` / `holdLock` / `destroy`) throws BEFORE `delete` runs, because otherwise a
   * surviving session would stay permanently unreadable AND unwritable for the process.
   *
   * A live session reports success even when it had no file yet (the caller's delete is about the
   * session it is holding); a non-live delete reports the store's removed/absent verdict.
   */
  async deleteSession(sessionId: string, live?: LiveSessionDeleteHooks): Promise<boolean> {
    if (!live) return this.delete(sessionId);
    this.markDeleting(sessionId);
    let deleted = false;
    let lockRetained = false;
    try {
      live.onBeforeDestroy?.();
      live.holdLock?.();
      lockRetained = true;
      await live.destroy();
      await this.delete(sessionId);
      deleted = true;
    } finally {
      if (lockRetained) {
        try {
          await live.releaseLock?.();
        } catch {
          // Best-effort: the lock TTL expires a residual sidecar.
        }
      }
      if (!deleted) this.unmarkDeleting(sessionId);
    }
    return true;
  }
}
