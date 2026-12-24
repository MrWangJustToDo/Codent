/**
 * Task pre-fork coordinator — starts subagents eagerly while the model is
 * still streaming, so multiple `task` calls in one turn run in parallel.
 *
 * TanStack `chat()` runs tool calls in parallel by default (every call's
 * `onBeforeToolCall` fires, then the server tools start together). A `task`
 * call's subagent must not begin before its arguments finish streaming, so the
 * pre-fork middleware spawns it at `TOOL_CALL_END`; the tool phase's `execute`
 * later joins the already-running promise via the task tool.
 *
 * Identity. A provider `toolCallId` is request-scoped and reused across turns
 * (`call_0`), so it is a LOOKUP key here, not the seat identity: every `start`
 * mints an internal seat id, and the maps are keyed by it. Callers that know the
 * invocation boundary (the prefork middleware on `TOOL_CALL_START`) also pass a
 * unique invocation token: an already-accepted token is refused even after its
 * seat was detached (duplicate `TOOL_CALL_END`), while a fresh token for a
 * reused id can coexist with an older detached seat without joining/dropping
 * it; a stale finalizer forgets only its own seat. `has`/`hasForeground` answer
 * only about the current run; `hasDetached`/`isDetachedChild` identify background
 * seats without being masked by a reused id.
 *
 * The pre-fork also caps concurrency: it is the throttle that keeps N parallel
 * `task` calls from opening N provider streams at once. Scheduling is a rolling
 * FIFO window — every registered run is accepted, and runs beyond the cap queue
 * until a slot frees, so the 5th+ starts as soon as an earlier one finishes.
 *
 * A queued run has not begun: it fires its `agent:tool-start` only when it
 * acquires a slot, and the extensions middleware skips its own eager
 * `agent:tool-start` for a call the coordinator already owns.
 */

import { resolveSubagentStopReason, subagentStopNotice, SUBAGENT_PARENT_RUN_NOTICE } from "./subagent-stop-reason.js";

import type { SubagentResult } from "./types.js";

/** Max subagent runs executing LLM loops concurrently per parent. */
export const MAX_ACTIVE_TASK_PREFORKS = 4;

export function cancelledStubResult(reason?: unknown): SubagentResult {
  const stopReason = resolveSubagentStopReason({
    aborted: true,
    ...(reason !== undefined ? { reason } : {}),
  });
  return {
    subagentId: "",
    // A cancel/discard is classified by its actual abort reason (user cancel, session end,
    // parent run moving on) instead of assuming one cause for every caller.
    output: subagentStopNotice(stopReason),
    truncated: false,
    iterations: 0,
    // No run happened, so there is no budget to report against the count.
    maxIterations: 0,
    durationMs: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, billedInputTokens: 0 },
    reachedLimit: false,
    // `incomplete` means "finished, but not cleanly" — `deriveSubagentRunStats` only ever
    // sets it on the `!aborted` path, so a cancel can never carry it.
    incomplete: false,
    aborted: true,
    stopReason,
  };
}

export type PreforkDiscardCause = "run-start" | "run-finish" | "run-abort" | "run-error" | "tool-rejected";

/** One tool call whose eagerly started run was thrown away. */
export interface PreforkDiscard {
  toolCallId: string;
  cause: PreforkDiscardCause;
  /** Subagents already spawned for the call — aborted by this discard, so orphaned. */
  subagentIds: string[];
}

/** Handle to one detached seat, so a late finalizer can release ONLY its own seat. */
export interface PreforkSeatHandle {
  readonly seatId: string;
  /** Invocation token this seat was started for (when the caller supplied one). */
  readonly invocationId?: string;
  readonly promise: Promise<SubagentResult>;
  /** Most recent child subagent id recorded for this seat, if any. */
  spawnedSubagentId(): string | undefined;
  /** Drop this exact detached seat (never another call that reuses the same toolCallId). */
  forget(): void;
}

/**
 * The seat identity handed to a run's factory at admission.
 *
 * A provider tool-call id is reused across turns, so a toolCallId alone cannot name the seat a
 * child belongs to (an older detached seat and a newer foreground seat can coexist under the same
 * id). The factory records its spawned child through THIS seat's closure instead.
 */
export interface PreforkSeatContext {
  readonly seatId: string;
  /** Invocation token this seat was started for (when the caller supplied one). */
  readonly invocationId?: string;
  /** Record a child subagent spawned by this seat's run. */
  recordSpawn(subagentId: string): void;
}

type PreforkFactory = (seat: PreforkSeatContext) => Promise<SubagentResult>;

interface PreforkEntry {
  readonly seatId: string;
  readonly toolCallId: string;
  readonly invocationId?: string;
  readonly seq: number;
  /** "queued" until its gate opens, "running" once the factory may proceed. */
  state: "queued" | "running";
  /** Whether this entry currently occupies a concurrency slot. */
  occupying: boolean;
  /**
   * Slot generation this entry's claim belongs to.
   *
   * A session switch zeroes `active` for the conversation being left, while runs from it are still
   * unwinding. Without this, such a run's release decremented — or was transferred to — the NEXT
   * session's counter, so the cap could drift upward for the rest of the session.
   */
  generation: number;
  aborted: boolean;
  /** The drive promise has settled (join may still read its result). */
  settled: boolean;
  /** Subagents this entry has spawned so far. */
  spawned: string[];
  gate: Promise<void>;
  openGate: () => void;
  /**
   * Cancels the run AND releases what the seat built before it could take a slot.
   * A seat discarded while still queued never runs the factory, so its parent-abort listener has to
   * be disarmed here — otherwise it lives on the signal for the rest of the run.
   */
  abortHandle: () => void;
  /** Pre-admission resources, released by the first `abortHandle` call. */
  cleanup?: () => void;
  promise: Promise<SubagentResult>;
}

export class TaskPreforkCoordinator {
  /** Foreground seats, keyed by their own seat id (latest lookup by toolCallId is a scan). */
  private readonly entries = new Map<string, PreforkEntry>();
  /**
   * Seats handed over to the background-work trunk (`run_in_background: true`).
   * Only {@link abortDetached} — reached from `SubagentRuns.reset()` — ends one.
   */
  private readonly detached = new Map<string, PreforkEntry>();
  /**
   * Seats already removed from `entries` by `join` but whose promise may still be pending.
   * Keeping them here is what lets a session switch / abort clean up a joined queued run instead of
   * leaving it orphaned in `waiting` (where it could later acquire a slot for a dead session).
   */
  private readonly joined = new Set<PreforkEntry>();
  private readonly waiting = new Set<PreforkEntry>();
  /** Set and ordered serial `task` waiters (they are not registered pre-forks). */
  private readonly serialWaiters: Array<{ seq: number; admit: (admitted: boolean) => void }> = [];
  private active = 0;
  /**
   * Bumped when a session switch discards the conversation these slots belonged to.
   * `active` is zeroed at the same moment, so a slot claim from the previous generation must not
   * decrement or transfer it afterwards (see {@link PreforkEntry.generation}).
   */
  private slotGeneration = 0;
  private seatSeq = 0;
  /**
   * Recently accepted invocation tokens per provider tool-call id.
   *
   * A provider tool-call id is reused across turns; the middleware mints a fresh invocation token
   * on every `TOOL_CALL_START`. Remembering accepted tokens separates "the same invocation's
   * duplicate `TOOL_CALL_END`" (refused: its seat may already be detached, so re-starting would
   * create a second subagent and overwrite the ledger) from "a new turn reusing the id" (a fresh
   * token, allowed while the old detached seat keeps running). The set is bounded PER id (and the
   * number of ids is bounded too), so a non-reused id's history cannot be evicted by traffic on
   * other ids; real middleware tokens are process-unique anyway, so evicting an ancient token
   * cannot let a genuine duplicate through.
   */
  private readonly startedInvocations = new Map<string, string[]>();
  private readonly MAX_STARTED_INVOCATIONS_PER_ID = 16;
  private readonly MAX_STARTED_INVOCATION_IDS = 256;
  /** Set by {@link setOnChange}: announced on every queue/occupancy mutation. */
  private onChange?: () => void;

  constructor(private readonly getMaxActive: () => number = () => MAX_ACTIVE_TASK_PREFORKS) {}

  /** Every seat this coordinator holds, foreground (including pending joins) and background. */
  get size(): number {
    return this.entries.size + this.detached.size + this.joined.size;
  }

  /**
   * Seats that belong to the CURRENT run — the ones a run-lifecycle boundary may throw away.
   * Pending joined runs count too: cancel/discard must not skip cleanup when only a joined (or
   * queued-joined) serial run remains, and `stopIfActive` must treat it as live work.
   */
  get foregroundSize(): number {
    return this.entries.size + this.joined.size;
  }

  /** Runs currently holding a concurrency slot (excludes queued runs). */
  get activeCount(): number {
    return this.active;
  }

  /** Tasks waiting for a slot, in admission order (the order they will start in). */
  queuedToolCallIds(): string[] {
    const queued: string[] = [];
    const seen = new Set<string>();
    for (const entry of this.waiting) {
      if (entry.aborted || entry.generation !== this.slotGeneration) continue;
      if (seen.has(entry.toolCallId)) continue;
      seen.add(entry.toolCallId);
      queued.push(entry.toolCallId);
    }
    return queued;
  }

  private queuedDescriptions = new Map<string, string>();

  /**
   * Merge the caller's labels for waiting calls, and drop labels for ids that are no longer waiting.
   */
  syncQueuedDescriptions(descriptions: ReadonlyMap<string, string>): void {
    for (const [toolCallId, description] of descriptions) {
      this.queuedDescriptions.set(toolCallId, description);
    }
    const waiting = new Set(this.queuedToolCallIds());
    for (const toolCallId of this.queuedDescriptions.keys()) {
      if (!waiting.has(toolCallId)) this.queuedDescriptions.delete(toolCallId);
    }
  }

  /** The current queue snapshot (`subagent:queue`'s payload), in admission order. */
  queueSnapshot(): Array<{ toolCallId: string; description?: string }> {
    return this.queuedToolCallIds().map((toolCallId) => {
      const description = this.queuedDescriptions.get(toolCallId);
      return description !== undefined ? { toolCallId, description } : { toolCallId };
    });
  }

  setOnChange(onChange: () => void): void {
    this.onChange = onChange;
  }

  private notify(): void {
    this.onChange?.();
  }

  /** Latest foreground seat for a tool-call id (background seats are on {@link detached}). */
  private foregroundEntry(toolCallId: string): PreforkEntry | undefined {
    let found: PreforkEntry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.toolCallId !== toolCallId) continue;
      if (!found || entry.seq > found.seq) found = entry;
    }
    return found;
  }

  /** Latest detached seat for a tool-call id. */
  private detachedEntry(toolCallId: string): PreforkEntry | undefined {
    let found: PreforkEntry | undefined;
    for (const entry of this.detached.values()) {
      if (entry.toolCallId !== toolCallId) continue;
      if (!found || entry.seq > found.seq) found = entry;
    }
    return found;
  }

  private handleFor(entry: PreforkEntry): PreforkSeatHandle {
    return {
      seatId: entry.seatId,
      ...(entry.invocationId ? { invocationId: entry.invocationId } : {}),
      promise: entry.promise,
      spawnedSubagentId: () => entry.spawned.at(-1),
      forget: () => this.forgetDetached(entry.toolCallId, entry.seatId),
    };
  }

  /**
   * Whether this call has a FOREGROUND seat for the current run.
   *
   * Deliberately excludes detached background seats: a reused tool-call id from a new turn must
   * not have its eager `agent:tool-start` deferred just because an older background invocation is
   * still streaming under the same provider id.
   */
  has(toolCallId: string): boolean {
    return this.hasForeground(toolCallId);
  }

  /** Whether the current run has a foreground seat (including a settled seat awaiting join). */
  hasForeground(toolCallId: string): boolean {
    return this.foregroundEntry(toolCallId) !== undefined;
  }

  /** Whether a background-seat invocation exists for this tool-call id. */
  hasDetached(toolCallId: string): boolean {
    return this.detachedEntry(toolCallId) !== undefined;
  }

  /** Record a child against the exact seat that spawned it (never by reused toolCallId). */
  private recordEntrySpawn(entry: PreforkEntry, subagentId: string): void {
    if (!subagentId) return;
    entry.spawned.push(subagentId);
  }

  /**
   * Move the foreground seat for a call out to the background map and return its handle.
   *
   * Foreground-only on purpose: a reused toolCallId must never return an older detached seat
   * (the serial fallback then starts/detaches a fresh one instead of joining the old run).
   */
  detachSeat(toolCallId: string): PreforkSeatHandle | null {
    const entry = this.foregroundEntry(toolCallId);
    if (!entry) return null;
    this.entries.delete(entry.seatId);
    this.detached.set(entry.seatId, entry);
    this.notify();
    return this.handleFor(entry);
  }

  /** Move a registered pre-fork out of the discard / join paths. Returns its promise, or null. */
  detach(toolCallId: string): Promise<SubagentResult> | null {
    return this.detachSeat(toolCallId)?.promise ?? null;
  }

  /**
   * Whether any invocation for this tool-call id was handed to the background-work trunk.
   *
   * A foreground seat reusing the same id does NOT hide the detached one: both can coexist after
   * a provider id is reused, and an abort cascade must never misclassify the background child.
   * Callers that have a child agent should prefer {@link isDetachedChild}, which is exact per
   * child rather than per reused id.
   */
  isDetached(toolCallId: string | undefined): boolean {
    if (toolCallId === undefined) return false;
    return this.detachedEntry(toolCallId) !== undefined;
  }

  /** Whether this specific child belongs to a detached background seat. */
  isDetachedChild(subagentId: string | undefined): boolean {
    if (!subagentId) return false;
    for (const entry of this.detached.values()) {
      if (entry.spawned.includes(subagentId)) return true;
    }
    return false;
  }

  /**
   * Drop a detached seat after its run settled (nothing is aborted).
   * When `seatId` is given, only that exact seat is dropped — a late finalizer for an old call can
   * never remove the new session's seat that reuses the same toolCallId.
   */
  forgetDetached(toolCallId: string, seatId?: string): void {
    let target: PreforkEntry | undefined;
    if (seatId !== undefined) {
      const candidate = this.detached.get(seatId);
      if (candidate && candidate.toolCallId === toolCallId) target = candidate;
    } else {
      target = this.detachedEntry(toolCallId);
    }
    if (!target) return;
    this.detached.delete(target.seatId);
    this.notify();
  }

  /**
   * End every background run and drop its seat.
   * The one caller is the session-switch transaction (`SubagentRuns.reset()`).
   */
  abortDetached(): void {
    const entries = [...this.detached.values()];
    this.detached.clear();
    for (const entry of entries) this.abortEntry(entry);
    this.notify();
  }

  /**
   * Session switch: end every seat AND release the unregistered `runWithSlot` waiters.
   */
  resetForSessionSwitch(): void {
    this.abortAll();
    this.abortDetached();
    // Any waiting entry not reached through the maps (e.g. a joined queued run already dropped
    // from `entries`) must be cancelled through the SAME abort path so its abort handle and
    // pre-admission cleanup run; opening the gate alone left the parent-signal listener and
    // controller alive for the rest of the run.
    for (const entry of [...this.waiting]) {
      this.waiting.delete(entry);
      this.abortEntry(entry);
    }
    this.joined.clear();
    const waiters = this.serialWaiters.splice(0);
    this.queuedDescriptions.clear();
    // Bump the generation before old continuations run: a run from the left conversation must not
    // decrement or promote into the next session's counter.
    this.slotGeneration += 1;
    this.active = 0;
    for (const waiter of waiters) waiter.admit(false);
    if (waiters.length > 0) this.notify();
  }

  /** Throw away ONE registered run and report it. */
  discard(toolCallId: string, cause: PreforkDiscardCause): PreforkDiscard | null {
    const entry = this.foregroundEntry(toolCallId);
    if (!entry) return null;
    const discard: PreforkDiscard = { toolCallId, cause, subagentIds: [...entry.spawned] };
    this.entries.delete(entry.seatId);
    this.abortEntry(entry);
    this.notify();
    return discard;
  }

  /** Cancel every registered (foreground) run and reset. */
  abortAll(cause?: PreforkDiscardCause): PreforkDiscard[] {
    const discarded: PreforkDiscard[] = [];
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      if (cause && !entry.aborted) {
        discarded.push({ toolCallId: entry.toolCallId, cause, subagentIds: [...entry.spawned] });
      }
      this.abortEntry(entry);
    }
    // A joined run has no registry entry, but a run boundary must still cancel its in-flight /
    // queued work (never reporting it as a discarded pre-fork: the tool caller owns the promise).
    for (const entry of [...this.joined]) {
      if (!entry.aborted) {
        entry.aborted = true;
        if (!entry.occupying) {
          this.waiting.delete(entry);
          entry.openGate();
        }
      }
      try {
        entry.abortHandle();
      } catch {
        // Cleanup must never mask the original failure.
      }
    }
    this.notify();
    return discarded;
  }

  private abortEntry(entry: PreforkEntry): void {
    if (!entry.aborted) {
      entry.aborted = true;
      if (!entry.occupying) {
        this.waiting.delete(entry);
        entry.openGate();
      }
    }
    try {
      entry.abortHandle();
    } catch {
      // Cleanup must never mask the caller's own failure.
    }
  }

  /** Run one non-preforked task under the same concurrency cap. */
  async runWithSlot<T>(factory: () => Promise<T>, onCancelled?: () => T, signal?: AbortSignal): Promise<T> {
    const generation = this.slotGeneration;
    const admitted = await this.acquireSlot(generation, signal);
    if (!admitted || generation !== this.slotGeneration || signal?.aborted) {
      if (admitted) {
        this.releaseSlot(generation);
        this.notify();
      }
      if (onCancelled) return onCancelled();
      throw new Error(SUBAGENT_PARENT_RUN_NOTICE);
    }
    try {
      return await factory();
    } finally {
      this.releaseSlot(generation);
      this.notify();
    }
  }

  private acquireSlot(generation: number, signal?: AbortSignal): Promise<boolean> {
    if (generation !== this.slotGeneration || signal?.aborted) return Promise.resolve(false);
    if (this.active < this.getMaxActive()) {
      this.active += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const seq = ++this.seatSeq;
      const serialWaiters = this.serialWaiters;
      const notify = (): void => this.notify();
      const entry = { seq, admit: (admitted: boolean): void => waiter(admitted) };
      function onAbort(): void {
        const index = serialWaiters.indexOf(entry);
        if (index !== -1) {
          serialWaiters.splice(index, 1);
          notify();
        }
        waiter(false);
      }
      function waiter(admitted: boolean): void {
        signal?.removeEventListener("abort", onAbort);
        resolve(admitted);
      }
      serialWaiters.push(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Release the slot one pre-fork entry occupies.
   * A claim from the conversation being left was already zeroed by `resetForSessionSwitch`.
   */
  private releaseEntrySlot(entry: PreforkEntry): void {
    if (entry.generation !== this.slotGeneration) return;
    this.active = Math.max(0, this.active - 1);
    this.promote();
  }

  private releaseSlot(generation: number): void {
    if (generation !== this.slotGeneration) return;
    this.active = Math.max(0, this.active - 1);
    this.promote();
  }

  /**
   * Register a foreground run.
   * @returns `false` when this call registered NOTHING because a live foreground run for
   * `toolCallId` is already registered (duplicate TOOL_CALL_END) or because this invocation token
   * was already accepted (a duplicate event after the seat was detached). A detached seat with a
   * different invocation token does not block: tool-call ids are reused across turns.
   */
  start(
    toolCallId: string,
    abortHandle: () => void,
    factory: PreforkFactory,
    onRunStart?: () => void,
    cleanup?: () => void,
    invocationId?: string
  ): boolean {
    if (invocationId !== undefined) {
      if (this.hasStartedInvocation(toolCallId, invocationId)) return false;
      this.rememberStartedInvocation(toolCallId, invocationId);
    }
    const existing = this.foregroundEntry(toolCallId);
    if (existing && !existing.aborted && !existing.settled) return false;
    if (existing) this.entries.delete(existing.seatId);

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const seq = ++this.seatSeq;
    const entry: PreforkEntry = {
      seatId: `seat-${seq}`,
      toolCallId,
      ...(invocationId !== undefined ? { invocationId } : {}),
      seq,
      state: "queued",
      occupying: false,
      generation: this.slotGeneration,
      aborted: false,
      settled: false,
      spawned: [],
      gate,
      openGate,
      abortHandle,
      ...(cleanup ? { cleanup } : {}),
      promise: undefined!,
    };
    entry.abortHandle = () => {
      try {
        abortHandle();
      } catch {
        // Cleanup must never mask the caller's own failure.
      }
      this.runCleanup(entry);
    };
    this.entries.set(entry.seatId, entry);
    entry.promise = this.drive(entry, factory, onRunStart);
    void entry.promise.catch(() => {});

    if (this.active < this.getMaxActive()) {
      this.admit(entry);
    } else {
      this.waiting.add(entry);
    }
    this.notify();
    return true;
  }

  /**
   * Join a registered run and drop bookkeeping. Returns null when the call was not registered.
   * A still-pending entry stays reachable through {@link joined} until it settles.
   */
  async join(toolCallId: string): Promise<SubagentResult | null> {
    const entry = this.foregroundEntry(toolCallId);
    if (!entry) return null;
    this.entries.delete(entry.seatId);
    if (!entry.settled) this.joined.add(entry);
    this.notify();
    return entry.promise;
  }

  private admit(entry: PreforkEntry): boolean {
    if (entry.aborted || entry.generation !== this.slotGeneration) {
      entry.aborted = true;
      this.waiting.delete(entry);
      entry.openGate();
      return false;
    }
    this.waiting.delete(entry);
    entry.occupying = true;
    this.active += 1;
    entry.openGate();
    return true;
  }

  private hasStartedInvocation(toolCallId: string, invocationId: string): boolean {
    return this.startedInvocations.get(toolCallId)?.includes(invocationId) === true;
  }

  private rememberStartedInvocation(toolCallId: string, invocationId: string): void {
    let tokens = this.startedInvocations.get(toolCallId);
    if (!tokens) {
      tokens = [];
      this.startedInvocations.set(toolCallId, tokens);
    }
    tokens.push(invocationId);
    while (tokens.length > this.MAX_STARTED_INVOCATIONS_PER_ID) tokens.shift();
    while (this.startedInvocations.size > this.MAX_STARTED_INVOCATION_IDS) {
      const oldestId = this.startedInvocations.keys().next().value;
      if (oldestId === undefined) break;
      this.startedInvocations.delete(oldestId);
    }
  }

  /** Remove a seat from every registration map without touching its abort handle. */
  private dropEntry(entry: PreforkEntry): void {
    if (this.entries.get(entry.seatId) === entry) this.entries.delete(entry.seatId);
    if (this.detached.get(entry.seatId) === entry) this.detached.delete(entry.seatId);
    this.joined.delete(entry);
    this.waiting.delete(entry);
  }

  private runCleanup(entry: PreforkEntry): void {
    const cleanup = entry.cleanup;
    entry.cleanup = undefined;
    try {
      cleanup?.();
    } catch {
      // Cleanup must never mask the caller's own failure.
    }
  }

  private async drive(entry: PreforkEntry, factory: PreforkFactory, onRunStart?: () => void): Promise<SubagentResult> {
    await entry.gate;
    if (entry.aborted || entry.generation !== this.slotGeneration) {
      if (entry.occupying) {
        entry.occupying = false;
        this.releaseEntrySlot(entry);
      }
      entry.settled = true;
      this.joined.delete(entry);
      this.notify();
      return cancelledStubResult();
    }
    entry.state = "running";
    let enteredFactory = false;
    try {
      onRunStart?.();
      if (entry.aborted || entry.generation !== this.slotGeneration) return cancelledStubResult();
      enteredFactory = true;
      const seat: PreforkSeatContext = {
        seatId: entry.seatId,
        ...(entry.invocationId !== undefined ? { invocationId: entry.invocationId } : {}),
        recordSpawn: (subagentId) => this.recordEntrySpawn(entry, subagentId),
      };
      return await factory(seat);
    } catch (error) {
      // A throwing onRunStart means the run never began: drop the seat from the registration maps
      // so size/has do not report it as live forever. A factory failure after it began stays
      // joinable (the tool phase owns the promise/rejection).
      if (!enteredFactory) this.dropEntry(entry);
      throw error;
    } finally {
      entry.occupying = false;
      this.releaseEntrySlot(entry);
      this.runCleanup(entry);
      entry.settled = true;
      this.joined.delete(entry);
      this.notify();
    }
  }

  private promote(): void {
    while (this.active < this.getMaxActive()) {
      // One admission order across both kinds: pre-fork entries and serial fallback waiters carry
      // a shared monotonic seq, so a serial waiter cannot jump ahead of an already-queued pre-fork
      // (or starve it) — the queue snapshot and the real admission order agree.
      let candidate: PreforkEntry | undefined;
      for (const entry of [...this.waiting]) {
        if (entry.aborted || entry.generation !== this.slotGeneration) {
          this.waiting.delete(entry);
          entry.aborted = true;
          entry.openGate();
          continue;
        }
        candidate = entry;
        break;
      }
      const waiter = this.serialWaiters[0];
      if (candidate && (!waiter || candidate.seq < waiter.seq)) {
        if (!this.admit(candidate)) continue;
        continue;
      }
      if (waiter) {
        this.serialWaiters.shift();
        this.active += 1;
        waiter.admit(true);
        continue;
      }
      break;
    }
  }
}

/**
 * Resolve a parent's concurrent-task cap: a finite integer `>= 1`, else the default.
 * A missing/0/negative/fractional/NaN value must not stall admission.
 */
export function resolveMaxConcurrentTasks(parentManaged: { config?: { maxConcurrentTasks?: number } }): number {
  const configured = parentManaged.config?.maxConcurrentTasks;
  if (typeof configured !== "number" || !Number.isFinite(configured)) return MAX_ACTIVE_TASK_PREFORKS;
  return Math.max(1, Math.floor(configured));
}
