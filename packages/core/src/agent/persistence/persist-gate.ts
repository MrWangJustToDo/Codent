/**
 * A one-way "do not write this session" latch.
 *
 * Separate from a restore's nesting pause (`SessionService.pausePersist` / `resumePersist`) on
 * purpose. That pause exists for the duration of a load and is released by the commit; this latch
 * means the session's in-memory state can no longer be trusted at all. It is cleared by the next
 * adoption (`SessionService.setSessionData`) OR an explicit recovery (`unblockPersist`), and every
 * block is reported as `session:save-error` by the caller so it is never a silent permanent
 * read-only state.
 *
 * Producers: a failed `/resume` whose recovery ALSO failed, and a failed critical post-commit step
 * (old transcript clear / transient reset). In both cases the live host pairs one session's
 * `SessionData` with another's transcript/settings, so persisting it would rewrite the record
 * silently.
 */
export class PersistGate {
  private blocked = false;

  block(): void {
    this.blocked = true;
  }

  /** Cleared by an adoption (`SessionService.setSessionData`) or explicit `unblockPersist` (never a nesting release). */
  clear(): void {
    this.blocked = false;
  }

  isBlocked(): boolean {
    return this.blocked;
  }
}
