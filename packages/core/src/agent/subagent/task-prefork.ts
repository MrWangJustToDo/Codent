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
 * The pre-fork also caps concurrency: it is the throttle that keeps N parallel
 * `task` calls from opening N provider streams at once. Scheduling is a rolling
 * FIFO window — every registered run is accepted, and runs beyond
 * {@link MAX_ACTIVE_TASK_PREFORKS} queue until a slot frees, so the 5th+ starts
 * as soon as an earlier one finishes (not serially, and not all at once).
 *
 * A queued run has not begun: it fires its `agent:tool-start` only when it
 * acquires a slot (see {@link TaskPreforkCoordinator.start}'s `onRunStart`), and
 * the extensions middleware skips its own eager `agent:tool-start` for a call the
 * coordinator already owns — otherwise the row would time while merely waiting.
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
    //
    // A `runWithSlot` result for a session switch/tool-phase abort is returned directly by the
    // `task` tool (`onCancelled: () => cancelledStubResult(signal.reason)`), so the model gets an
    // honest stop reason instead of spawning a fresh subagent after the caller is gone. An admitted
    // pre-fork that is discarded still settles through its own queued-entry path.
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

interface PreforkEntry {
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
  /**
   * Subagents this entry has spawned so far.
   *
   * Read by {@link TaskPreforkCoordinator.abortAll}'s caller so a discarded pre-fork can
   * report which children it orphaned. Normally one, but the coordinator can be *reused*
   * for the same tool call id when a duplicate `TOOL_CALL_END` arrives for an id whose
   * entry was discarded mid-run — and an abandoned child is exactly what the report
   * exists for.
   */
  spawned: string[];
  gate: Promise<void>;
  openGate: () => void;
  /**
   * Cancels the run AND releases what the seat built before it could take a slot.
   *
   * A seat discarded while still queued never runs the factory, so its parent-abort listener has to
   * be disarmed here — otherwise it lives on the signal for the rest of the run.
   */
  abortHandle: () => void;
  /** Pre-admission resources, released by the first `abortHandle` call. */
  cleanup?: () => void;
  promise: Promise<SubagentResult>;
}

export class TaskPreforkCoordinator {
  private readonly entries = new Map<string, PreforkEntry>();
  /**
   * Seats handed over to the background-work trunk (`run_in_background: true`).
   *
   * A detached seat is deliberately OUT of `entries`: every seat in `entries` may be thrown away by
   * {@link abortAll} / {@link discard}, and those are the run-lifecycle boundaries that must NOT stop
   * a background task (its parity is a background command: Esc does not kill it, a session switch
   * does). Only {@link abortDetached} — reached from `SubagentRuns.reset()` — ends one.
   *
   * The entry object itself is shared with the map it came from: `drive()` still releases its slot in
   * its `finally`, so moving a seat here changes nothing about concurrency accounting.
   */
  private readonly detached = new Map<string, PreforkEntry>();
  private readonly waiting = new Set<PreforkEntry>();
  /** Serial `task` calls waiting for the same cap (they are not registered pre-forks). */
  private readonly serialWaiters: Array<(admitted: boolean) => void> = [];
  private active = 0;
  /**
   * Bumped when a session switch discards the conversation these slots belonged to.
   *
   * `active` is zeroed at the same moment, so a slot claim from the previous generation must not
   * decrement or transfer it afterwards (see {@link PreforkEntry.generation}).
   */
  private slotGeneration = 0;

  /** Set by {@link setOnChange}: announced on every queue/occupancy mutation. */
  private onChange?: () => void;

  /**
   * @param getMaxActive Concurrency cap provider, read per admission so a value
   *   changed through `ManagedAgent.updateConfig` takes effect on the next run.
   *   Defaults to the module constant so the class is usable stand-alone.
   */
  constructor(private readonly getMaxActive: () => number = () => MAX_ACTIVE_TASK_PREFORKS) {}

  /**
   * Every seat this coordinator holds, foreground and background.
   *
   * Includes detached seats because they still occupy a concurrency slot and still belong to this
   * agent; a caller asking "is there anything here?" usually means {@link foregroundSize} instead.
   */
  get size(): number {
    return this.entries.size + this.detached.size;
  }

  /**
   * Seats that belong to the CURRENT run — the ones a run-lifecycle boundary may throw away.
   *
   * This is the count run control must use: a detached seat has no pump and no joining tool phase, so
   * treating it as "the run is active" made an idle agent look abortable and turned `/new` or
   * `/resume` into a fabricated abort + finalize (see `stopIfActive`).
   */
  get foregroundSize(): number {
    return this.entries.size;
  }

  /** Runs currently holding a concurrency slot (excludes queued runs). */
  get activeCount(): number {
    return this.active;
  }

  /**
   * Tasks waiting for a slot, in admission order (the order they will start in).
   *
   * Read from `waiting` rather than the entries' `state`: an entry is admitted by opening its
   * gate, and `state` only flips to `running` when the drive loop next runs — so `state` briefly
   * reports "queued" for a run that already holds a slot.
   */
  queuedToolCallIds(): string[] {
    const queued: string[] = [];
    // Both maps: a background task waiting for a slot is still waiting — the one case where its row
    // has to read `running` instead of "waiting to start" in the footer.
    for (const map of [this.entries, this.detached]) {
      for (const [toolCallId, entry] of map) {
        if (!entry.aborted && this.waiting.has(entry)) queued.push(toolCallId);
      }
    }
    return queued;
  }

  /**
   * Labels for the waiting calls, owned here so BOTH the live emission and the retained snapshot
   * can build the same `subagent:queue` payload. The middleware used to keep the map privately,
   * which left the retained provider (registered on the agent bus) unable to reproduce it.
   */
  private queuedDescriptions = new Map<string, string>();

  /**
   * Merge the caller's labels for waiting calls, and drop labels for ids that are no longer waiting.
   *
   * Merge, not replace: a runner rebuild (model/depth switch) constructs a NEW middleware with an
   * empty label map while the coordinator — and the calls still waiting in it — outlive that
   * instance. Replacing would erase the labels of every already-queued task.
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

  /**
   * Publish every mutation of the queue/occupancy to a host.
   *
   * A callback rather than a bus or a logger: this class stays transport-free (the middleware owns
   * the event), and the callback is the ONLY place a snapshot is taken, so a new mutation cannot
   * forget to announce itself — the failure mode would be a UI that keeps showing a task as
   * waiting after it started, or a slot count that never drops.
   */
  setOnChange(onChange: () => void): void {
    this.onChange = onChange;
  }

  private notify(): void {
    this.onChange?.();
  }

  /**
   * Whether this call still has a seat — foreground OR detached.
   *
   * Both maps: a background task that was just detached is still registered for its call (its queue
   * description, its concurrency slot), and answering `false` for it made the queue snapshot drop the
   * label of a task that is still waiting for one.
   */
  has(toolCallId: string): boolean {
    return this.entries.has(toolCallId) || this.detached.has(toolCallId);
  }

  /**
   * Record a subagent spawned by this tool call's run.
   *
   * The runner has the id and the coordinator is the only object that outlives a discarded
   * run, so the record lands here: when {@link abortAll} throws the run away, the caller can
   * say which subagents were orphaned instead of leaving that to be reconstructed from
   * timestamps (which is what an orphan used to look like from the log — a subagent with no
   * binding to the `task` call that spawned it). No-op for an unknown id (the run was never
   * registered, e.g. the serial fallback path).
   */
  recordSpawn(toolCallId: string, subagentId: string): void {
    const entry = this.entries.get(toolCallId) ?? this.detached.get(toolCallId);
    if (!entry) return;
    entry.spawned.push(subagentId);
  }

  /**
   * The most recent subagent id recorded for this call's run, if one has been recorded.
   *
   * `undefined` means the seat exists but has not been admitted yet (the child is genuinely queued),
   * which is what lets the `running` handle say "queued" instead of naming a run that does not exist.
   * The LAST id wins: `spawned` can hold an orphan from a discarded eager run before the live one.
   */
  spawnedSubagentId(toolCallId: string): string | undefined {
    return (this.detached.get(toolCallId) ?? this.entries.get(toolCallId))?.spawned.at(-1);
  }

  /**
   * Move a registered pre-fork out of the discard / join paths, so it outlives the run that started
   * it. Returns its promise (the caller attaches the completion handler), or `null` when nothing is
   * registered for that call — the serial fallback then starts one and detaches it.
   *
   * A seat that has not been admitted yet keeps its place in the queue: this only changes which map
   * owns it, so promotion still admits it and `drive` still releases the slot.
   *
   * Idempotent: detaching an already-detached call returns the SAME entry. Overwriting it would drop
   * the abort handle (nothing could end that run) and the promise the first caller is already
   * awaiting — one call would appear to have two runs.
   */
  detach(toolCallId: string): Promise<SubagentResult> | null {
    const existing = this.detached.get(toolCallId);
    if (existing) return existing.promise;
    const entry = this.entries.get(toolCallId);
    if (!entry) return null;
    this.entries.delete(toolCallId);
    this.detached.set(toolCallId, entry);
    this.notify();
    return entry.promise;
  }

  /** Whether this tool call's run was handed over to the background-work trunk. */
  isDetached(toolCallId: string | undefined): boolean {
    return toolCallId !== undefined && this.detached.has(toolCallId);
  }

  /** Drop a detached seat after its run settled (nothing is aborted). */
  forgetDetached(toolCallId: string): void {
    if (!this.detached.delete(toolCallId)) return;
    this.notify();
  }

  /**
   * End every background run and drop its seat.
   *
   * The one caller is the session-switch transaction (`SubagentRuns.reset()`) — the same boundary
   * that kills a background *command*. {@link abortAll} must never reach these seats, and this must
   * never be reached from a run boundary: otherwise Esc would kill the work it was told to leave
   * running.
   */
  abortDetached(): void {
    const entries = [...this.detached.values()];
    this.detached.clear();
    for (const entry of entries) {
      if (!entry.aborted) {
        entry.aborted = true;
        if (!entry.occupying) {
          // Never started: settle without consuming a slot.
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
    this.notify();
  }

  /**
   * Session switch: end every seat AND release the unregistered `runWithSlot` waiters.
   *
   * The one caller is the session-switch transaction (`SubagentRuns.reset()`). `abortAll` /
   * `abortDetached` only touch REGISTERED seats; a `runWithSlot` waiter is an unregistered promise
   * parked on `acquireSlot`. Left alone it survived the switch and was promoted by the next
   * session's first free slot — then ran with the ABORTED signal of a call the switch had already
   * discarded, doing its duration/cache bookkeeping after the conversation it belonged to was gone.
   */
  resetForSessionSwitch(): void {
    this.abortAll();
    this.abortDetached();
    const waiters = this.serialWaiters.splice(0);
    // Labels describe tasks of the conversation being left; the next session must not inherit a
    // queued `description` it will never run.
    this.queuedDescriptions.clear();
    // The slots those waiters were queued for belong to the conversation being left. Bump the
    // generation too: a run from that conversation is still unwinding, and its release must not
    // decrement the counter the next session is already filling.
    this.slotGeneration += 1;
    this.active = 0;
    for (const resolve of waiters) resolve(false);
    if (waiters.length > 0) this.notify();
  }

  /**
   * Throw away ONE registered run and report it.
   *
   * The per-call half of {@link abortAll}: a `task` call can be refused after its pre-fork started
   * (an extension interceptor's `event.skip`, a mode policy, a cache), and its siblings in the same
   * turn are healthy. Discarding the whole set there would kill runs that are about to be joined.
   *
   * A run that never took a slot is removed from `waiting` and its gate opened, so `drive` settles
   * it with the stale stub instead of a slot-holding run starting later — the same queue semantics
   * `abortAll` relies on.
   *
   * @returns the discard record, or `null` when nothing was registered for `toolCallId` (already
   * joined, or never pre-forked).
   */
  discard(toolCallId: string, cause: PreforkDiscardCause): PreforkDiscard | null {
    const entry = this.entries.get(toolCallId);
    if (!entry) return null;
    const discard: PreforkDiscard = { toolCallId, cause, subagentIds: [...entry.spawned] };
    this.entries.delete(toolCallId);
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
    this.notify();
    return discard;
  }

  /**
   * Cancel every registered run (queued ones settle with a stub) and reset.
   *
   * @returns one record per discarded tool call when a cause is given — the tool call id
   * and the subagents that were already spawned for it, so the caller can report the
   * orphan instead of dropping the information on the floor. The coordinator itself stays
   * silent (it has no logger and is deliberately transport-free), and an *accepted* join
   * removes the entry first, so a call that completed normally is never reported.
   */
  abortAll(cause?: PreforkDiscardCause): PreforkDiscard[] {
    const discarded: PreforkDiscard[] = [];
    for (const [toolCallId, entry] of this.entries) {
      if (cause && !entry.aborted) {
        discarded.push({ toolCallId, cause, subagentIds: [...entry.spawned] });
      }
      if (entry.aborted) continue;
      entry.aborted = true;
      if (!entry.occupying) {
        // Never started — settle immediately without consuming a slot.
        this.waiting.delete(entry);
        entry.openGate();
      }
    }
    for (const entry of this.entries.values()) {
      try {
        entry.abortHandle();
      } catch {
        // Cleanup must never mask the original failure.
      }
    }
    this.entries.clear();
    // Every registered run is gone: announce it, or a host would keep rendering the queue it saw
    // before the discard (including tasks whose attempt this just cancelled).
    this.notify();
    return discarded;
  }

  /**
   * Run one non-preforked task under the same concurrency cap.
   *
   * The serial fallback used to call `runSubagent` directly when `join()` found no registered
   * entry (parse failure, a discarded call, or a host without the pre-fork middleware). That
   * bypassed the throttle entirely: N fallback tasks all opened provider streams at once. This
   * method shares the same active-slot counter and FIFO waiters as prefork admission, so the cap
   * applies to every task path. The run is not registered in `entries`, so it cannot be joined or
   * accidentally reported as a discarded pre-fork.
   */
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
      const onAbort = (): void => {
        const index = this.serialWaiters.indexOf(waiter);
        if (index !== -1) {
          this.serialWaiters.splice(index, 1);
          this.notify();
        }
        waiter(false);
      };
      const waiter = (admitted: boolean): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve(admitted);
      };
      this.serialWaiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Release the slot one pre-fork entry occupies.
   *
   * A claim from the conversation being left was already zeroed by `resetForSessionSwitch`, so it
   * must not decrement (or promote into) the counter the next session is filling.
   */
  private releaseEntrySlot(entry: PreforkEntry): void {
    if (entry.generation !== this.slotGeneration) return;
    this.active = Math.max(0, this.active - 1);
    this.promote();
  }

  private releaseSlot(generation: number): void {
    // A slot claimed by the conversation being left was already zeroed by `resetForSessionSwitch`:
    // transferring it to a waiter (which is the branch below) would count a run that is leaving
    // against the next session's cap.
    if (generation !== this.slotGeneration) return;
    const waiter = this.serialWaiters.shift();
    if (waiter) {
      // The slot is transferred directly; active stays unchanged.
      waiter(true);
      return;
    }
    this.active = Math.max(0, this.active - 1);
    this.promote();
  }

  /**
   * Register a background run. Beyond the concurrency cap runs queue FIFO and roll forward as slots
   * free.
   *
   * @returns `false` when this call registered NOTHING because a run for `toolCallId` is already
   * registered. The caller's spawn is then a no-op, and it has to disarm whatever it built for it
   * (its parent-signal listener and controller) — this return value is the only thing that tells it
   * the run it believes it started is not the one that will be joined.
   * @param abortHandle cancels the run (controller) — safe in any state.
   * @param onRunStart fires when the run actually acquires a slot (not while queued).
   */
  start(
    toolCallId: string,
    abortHandle: () => void,
    factory: () => Promise<SubagentResult>,
    onRunStart?: () => void,
    cleanup?: () => void
  ): boolean {
    // Both maps: a call already handed to the background trunk must not register a SECOND seat for the
    // same id (a duplicate `TOOL_CALL_END`, a retried stream). The registration would shadow the
    // detached entry in `detach()` — one run would be joined, the other left unobservable.
    if (this.entries.has(toolCallId) || this.detached.has(toolCallId)) return false;

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const entry: PreforkEntry = {
      state: "queued",
      occupying: false,
      generation: this.slotGeneration,
      aborted: false,
      spawned: [],
      gate,
      openGate,
      abortHandle,
      ...(cleanup ? { cleanup } : {}),
      promise: undefined!,
    };
    // Fold the release into the abort: every discard boundary already calls `abortHandle`, including
    // the ones reached while the seat is still queued (so the factory never runs). One wrapper keeps
    // those call sites unchanged and makes the release idempotent.
    entry.abortHandle = () => {
      try {
        abortHandle();
      } catch {
        // Cleanup must never mask the caller's own failure.
      }
      this.runCleanup(entry);
    };
    entry.promise = this.drive(entry, factory, onRunStart);
    this.entries.set(toolCallId, entry);

    // The registry owns this promise for its whole life, but nothing joins it when
    // the run is aborted/queued away (`abortAll` settles the gate, not the promise)
    // — and an unobserved rejection has no global handler, so a failing pre-fork
    // would crash the host process instead of surfacing through the task tool.
    // Attach a no-op catch: `join` still observes the real rejection through
    // `entry.promise`, and this only marks the rejection as handled.
    void entry.promise.catch(() => {});

    if (this.active < this.getMaxActive()) {
      this.admit(entry);
    } else {
      this.waiting.add(entry);
    }
    // Announce from here rather than from each branch: whether this call started immediately or
    // joined the queue, its arrival changed what a host should show.
    this.notify();
    return true;
  }

  /**
   * Join a registered run and drop bookkeeping. Returns null when the call was
   * not registered (caller runs it serially).
   */
  async join(toolCallId: string): Promise<SubagentResult | null> {
    const entry = this.entries.get(toolCallId);
    if (!entry) return null;
    this.entries.delete(toolCallId);
    this.notify();
    return entry.promise;
  }

  private admit(entry: PreforkEntry): void {
    this.waiting.delete(entry);
    entry.occupying = true;
    this.active += 1;
    entry.openGate();
    // No `notify()` here: every caller announces afterwards (the registering `start`, or `drive`'s
    // finally after `promote`), and two snapshots for one transition would be pure noise.
  }

  /** Release a seat's pre-admission resources once (clearing the field makes it idempotent). */
  private runCleanup(entry: PreforkEntry): void {
    const cleanup = entry.cleanup;
    entry.cleanup = undefined;
    try {
      cleanup?.();
    } catch {
      // Cleanup must never mask the caller's own failure.
    }
  }

  private async drive(
    entry: PreforkEntry,
    factory: () => Promise<SubagentResult>,
    onRunStart?: () => void
  ): Promise<SubagentResult> {
    await entry.gate;
    if (entry.aborted) {
      if (entry.occupying) {
        entry.occupying = false;
        this.releaseEntrySlot(entry);
      }
      this.notify();
      return cancelledStubResult();
    }
    entry.state = "running";
    try {
      // Inside the try: if the callback throws (a telemetry subscriber fault), the
      // finally still releases the slot. Outside, the leak was permanent — `active`
      // never dropped, so once it reached the cap admission stalled for the
      // coordinator's whole lifetime (cached per agent).
      onRunStart?.();
      return await factory();
    } finally {
      entry.occupying = false;
      this.releaseEntrySlot(entry);
      // Also covers `onRunStart` throwing before the factory runs: the factory's own `finally` is
      // then never reached, and the seat's parent-abort listener would outlive the run.
      this.runCleanup(entry);
      // After `promote`: a freed slot usually admits someone, so this announcement carries the
      // post-promotion queue rather than a one-off intermediate state.
      this.notify();
    }
  }

  private promote(): void {
    // Admit up to the cap, re-reading the provider each time: a cap lowered mid-run
    // must not be overshot by promotion, and a cap raised while runs wait should top
    // up. One admission per completion (the common case) falls out of the loop.
    while (this.active < this.getMaxActive()) {
      let admitted = false;
      for (const candidate of this.waiting) {
        if (candidate.aborted) continue;
        this.admit(candidate);
        admitted = true;
        break;
      }
      if (!admitted) {
        const waiter = this.serialWaiters.shift();
        if (!waiter) break;
        // `promote` only runs after a slot was RELEASED, so this admission has to claim that free
        // slot. Leaving `active` unchanged (the shape of a release-time TRANSFER) under-counted every
        // serial run admitted from here, letting the cap drift upward.
        this.active += 1;
        waiter(true);
        admitted = true;
      }
      if (!admitted) break;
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
