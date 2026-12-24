/**
 * Session persist / restore helpers for {@link ManagedAgent}.
 */

import { isReasoningEffort, supportedReasoningEfforts } from "../../models/types.js";
import { errorMessage } from "../../utils/errors.js";
import { normalizeSessionApprovals } from "../approval/tool-approval-table.js";
import { SESSION_END_CANCELLED_MESSAGE } from "../jobs/background-work.js";
import { persistedAutoMode } from "../mode/mode-coordinator.js";
import { isActivePlanPhase } from "../plan/plan-mode-controller.js";
import { readPlanFileAtRelativePath } from "../plan/plan-store.js";
import { settleInterruptedToolCalls, toolSchemaRequiresArguments } from "../stream/incomplete-tool-calls.js";
import { cancelInterruptedBackgroundTasks } from "../subagent/task-background.js";
import {
  cancelInterruptedBackgroundCommands,
  runningBackgroundCommandLogPaths,
} from "../tools/builtin/shell/run-command-tool.js";
import { clientToolClassifier } from "../tools/catalog/tool-names.js";

import type { ResolvedCoreEnv } from "../../env";
import type { Epoch } from "../../runtime-types/epoch.js";
import type { SessionHost, SessionPersistAllowance, SessionPersistInput } from "../../runtime-types/session-host.js";
import type { SessionSyncTracker } from "../persistence/session-sync-tracker.js";
import type { SessionData } from "../persistence/types.js";
import type { UIMessage as TanStackUIMessage } from "@tanstack/ai";

/**
 * Marks an error thrown before the restore applied anything to the HOST.
 *
 * The distinction is what makes a failed `/resume` non-destructive: if the target could not even be
 * read, the agent still holds the leaving transcript untouched, and re-reading that transcript from
 * disk would replace newer in-memory messages with a stale record (a persist that failed earlier).
 * A failure AFTER the apply phase does need the disk reload, because the target's model/mode/UI have
 * already been written onto the host.
 */
export const RESTORE_READ_FAILED = Symbol.for("@codent/core/restore-read-failed");

export function isRestoreReadFailure(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[RESTORE_READ_FAILED] === true
  );
}

/** Tag an error thrown while READING the target, so recovery knows nothing was applied. */
export function markRestoreReadFailure<T>(error: T): T {
  if (typeof error === "object" && error !== null) {
    Object.defineProperty(error, RESTORE_READ_FAILED, { value: true, configurable: true });
  }
  return error;
}

/**
 * How long `/resume` waits for the adopted model's metadata before letting the switch finish.
 *
 * A warm models.dev cache resolves in milliseconds; this only bounds the cold-fetch case so the
 * switch window does not grow to the fetch timeout. A fetch that misses the budget applies its
 * correction when it lands.
 */
const MODEL_METADATA_SWITCH_BUDGET_MS = 1_500;

/**
 * Await `promise` for at most `ms`.
 *
 * Resolves `true` when it settled in time (either outcome) and `false` on timeout; never rejects and
 * never keeps the process alive for the timer.
 */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true
      ),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Which interrupted background-command logs are gone.
 *
 * A local host exposes `existsSync`; a remote workspace only has async `exists`. A probe failure
 * means "cannot tell", which keeps the pointer (the model reading a missing file is bad, but not as
 * bad as discarding output that is actually there).
 */
async function resolveMissingCommandLogs(messages: TanStackUIMessage[], env: ResolvedCoreEnv): Promise<Set<string>> {
  const missing = new Set<string>();
  for (const path of new Set(runningBackgroundCommandLogPaths(messages))) {
    try {
      const present = env.fs.existsSync ? env.fs.existsSync(path) : await env.fs.exists(path);
      if (!present) missing.add(path);
    } catch {
      // Cannot tell — keep the pointer.
    }
  }
  return missing;
}

export function getSessionPersistInput(
  host: SessionHost,
  uiMessages?: TanStackUIMessage[],
  epochOverride?: Epoch | null,
  /**
   * `undefined` keeps the late `getCurrentRunId()` read; `null` pins "no run" (suppresses the
   * telemetry fallback for an async operation started while idle).
   */
  runIdOverride?: string | null
): SessionPersistInput {
  const mode = host.getModeState().snapshot();
  const runId = runIdOverride === undefined ? (host.getCurrentRunId?.() ?? undefined) : runIdOverride;
  const scope = (sessionId: string | undefined) =>
    sessionId !== undefined || runId !== undefined
      ? { ...(sessionId !== undefined ? { sessionId } : {}), ...(runId !== undefined ? { runId } : {}) }
      : undefined;
  return {
    usage: host.usage,
    todoManager: host.getTodoManager(),
    planMode: mode.plan,
    // Mutual exclusivity: never persist auto while plan is active.
    autoMode: persistedAutoMode(mode),
    reasoningEffort: host.getReasoningEffort(),
    // `null` means the caller captured the identity at dispatch and the host has no epoch (do not
    // capture a late one here); `undefined` keeps the direct helper's own-time capture.
    epoch: epochOverride === null ? undefined : (epochOverride ?? host.captureEpoch?.()),
    ...(runId !== undefined ? { runId } : {}),
    resolveTextAdapter: host.resolveTextAdapter,
    emitEvent: (type, ...args) => host.emitEvent(type, ...args),
    emitSessionTitle: (payload, sessionId) => host.emitEvent("session:title", payload, scope(sessionId)),
    // The auto-title path writes `SessionData.name`; mirror it onto the agent so
    // live UI / snapshots pick it up (previously only manual rename broadcast).
    onTitleResolved: (name) => host.setDisplayName?.(name),
    uiMessages,
  };
}

export async function saveSessionUIMessages(
  host: SessionHost,
  uiMessages: TanStackUIMessage[],
  tracker: SessionSyncTracker,
  options: {
    sessionId?: string;
    epoch?: Epoch;
    /** Run identity captured at dispatch (`null` = no run, pinned so a later run cannot claim it). */
    runId?: string | null;
    allowDuringSwitch?: SessionPersistAllowance;
  } = {}
): Promise<boolean> {
  if (uiMessages.length === 0) return false;
  // Identity is captured at DISPATCH, not inside the thunk: a queued write that runs after a switch
  // would otherwise resolve the NEW session's epoch and id, and a same-id `/resume` could let the
  // old transcript overwrite the newly adopted SessionData. The ambient state is still resolved
  // lazily inside the thunk so the newest mode/usage rides the last write.
  const sessionId = options.sessionId ?? host.session.getSessionData()?.id;
  const epoch = options.epoch ?? host.captureEpoch?.();
  // Only the caller that owns the leaving flush passes `allowDuringSwitch` (see SessionPersistence
  // `maybeSave`, where reason `session-switch` is the explicit whitelist). Every other transcript
  // write is refused while a switch is unstable.
  const persisted = await host.session.persistSession(
    () => ({
      ...getSessionPersistInput(host, uiMessages, epoch ?? null, options.runId),
      ...(sessionId ? { sessionId } : {}),
    }),
    {
      coalesceUiMessages: true,
      ...(sessionId ? { sessionId } : {}),
      ...(epoch ? { epoch } : {}),
      ...(options.allowDuringSwitch ? { allowDuringSwitch: options.allowDuringSwitch } : {}),
    }
  );
  if (persisted) tracker.markPersisted(uiMessages);
  return persisted;
}

export async function restoreManagedSession(
  host: SessionHost,
  sessionId: string,
  options: {
    repairRuntime?: boolean;
    silent?: boolean;
    /** Same-session reload: keep background work that is still live in the running agent. */
    preserveLiveBackground?: boolean;
    isStale?: () => boolean;
    /** Fired synchronously right after the target is adopted (the switch commit point). */
    onAdopted?: () => void;
  } = {}
): Promise<SessionData> {
  // The caller's session lifecycle stops a live pump before this helper is entered; the
  // production switch owns that ordering in exactly one place.
  host.getToolCompactCache().clear();
  // Read-side dual of `session:save-error`: media files referenced by the
  // transcript can be gone (cache cleared / media dir removed). Hydration
  // degrades to the stored form; count the misses so they surface instead of
  // silently losing attachments.
  let mediaMissing = 0;
  // READ. Nothing is adopted here: a failure below must leave the agent on the session it is
  // actually running (the caller's unload half already stopped that session's producers).
  //
  // The read's cross-process lock attempt is tracked by SessionService until adoption. If anything
  // below fails or times out before adoption, the finally block gives that target lock back
  // (attempt-scoped: a recovery that already moved to another session is a no-op). Otherwise a failed
  // switch could leave the target sidecar held with a heartbeat — unreachable by its owner.
  let restored: { session: SessionData; uiMessages: TanStackUIMessage[] } | undefined;
  let adopted = false;
  try {
    restored = await host.session.readSessionForRestore(sessionId, {
      onMissingMedia: () => {
        mediaMissing += 1;
      },
      ...(options.isStale ? { isStale: options.isStale } : {}),
    });
    const { session } = restored;
    // A bounded switch can time out while this restore is still awaiting filesystem/media IO. The
    // underlying promise is not cancellable, so both awaited boundaries below check the caller's
    // staleness signal: a late restore must not repair/write or mutate/adopt the host after the
    // switch failure recovery already re-opened the departure.
    const assertNotStale = (): void => {
      if (options.isStale?.() === true) {
        throw new Error("Session restore was superseded before it could be adopted");
      }
    };
    assertNotStale();

    // A process crash can leave a valid `input-complete` tool part on disk with no output
    // (or a truncated arg stream). No run exists to settle it, so the UI would render an
    // executing spinner forever and `isToolInFlight` would keep resurfacing it. Settle both
    // in-flight and incomplete calls before the channel and approvals are restored.
    //
    // A background `task` is the one part that carries an output and still cannot be running: it wrote
    // its `running` handle at start, and a session end drops the ledger that would ever settle it. That
    // pass runs FIRST — the generic one skips any part with an output, so it would leave the handle.
    // A graceful teardown DELETES a running job's log with its record. Decide readability here, where
    // we can await: a REMOTE workspace only implements the async `exists`, and the repair below is a
    // synchronous copy-on-write pass. A path we cannot probe keeps its pointer (do not claim it is gone).
    // A duck-typed host double may not expose the env at all — then there is nothing to probe.
    const restoreEnv = host.getCoreEnv?.();
    const missingCommandLogs = restoreEnv
      ? await resolveMissingCommandLogs(restored.uiMessages, restoreEnv)
      : new Set<string>();
    // The remote exists/read above may have outlived the switch timeout; do not touch the live
    // background ledger (getRunning.../getSettled... may mutate ownership) after that point.
    assertNotStale();
    // A same-session reload keeps its background registries alive: parts belonging to a still
    // RUNNING job/task must not be rewritten to "session ended" while the ledger can still settle
    // them (the disk record and the jobs channel would contradict each other).
    const liveBackground =
      options.repairRuntime !== false && options.preserveLiveBackground
        ? host.getRunningBackgroundWork?.(session.id)
        : undefined;
    const settledCommands =
      options.repairRuntime === false ? undefined : host.getSettledBackgroundCommands?.(session.id);
    const restoredMessages =
      options.repairRuntime === false
        ? restored.uiMessages
        : cancelInterruptedBackgroundCommands(
            restored.uiMessages,
            SESSION_END_CANCELLED_MESSAGE,
            (path) => !missingCommandLogs.has(path),
            liveBackground?.commandJobIds,
            settledCommands
          );
    // A `run_in_background` task that already SETTLED keeps its real result: the ledger still holds it
    // on a same-session resume, and writing the "session ended" marker there was permanent (the repair
    // pass only recognised a running handle, so nothing could ever correct it). Scoped to THIS session
    // by the host accessor — at this point a cross-session switch still has the leaving session's rows.
    const settledTasks = options.repairRuntime === false ? undefined : host.getSettledBackgroundTasks?.(session.id);
    const taskMessages =
      options.repairRuntime === false
        ? restoredMessages
        : cancelInterruptedBackgroundTasks(
            restoredMessages,
            SESSION_END_CANCELLED_MESSAGE,
            settledTasks,
            liveBackground?.taskToolCalls
          );
    // The same classification the live boundary uses, so an `{}` call for a required-args tool reads
    // as "arguments never arrived" after a resume too — not as a user cancellation.
    //
    // Call through `host`, not a detached reference: `getToolInputSchema` is a prototype method that
    // reads `this.toolService`, so `const getSchema = host.getToolInputSchema` lost `this` and threw
    // on the very shape this lookup exists for (`{}` with no output).
    const requiresArguments = host.getToolInputSchema
      ? (toolName: string) => toolSchemaRequiresArguments(host.getToolInputSchema?.(toolName))
      : undefined;
    // `clientToolClassifier` calls through `host` (a prototype method reads `this.toolFacet`) and falls
    // back to the static table when an older host exposes none.
    const isClientTool = clientToolClassifier(host);
    const uiMessages =
      options.repairRuntime === false
        ? taskMessages
        : settleInterruptedToolCalls(taskMessages, undefined, requiresArguments, isClientTool);
    // The repairs happen after `readSessionForRestore` wrote the canonical form, and `tracker.reset`
    // below is given the REPAIRED array — so without this write the settled transcript would only
    // ever exist in memory (the tracker would consider it persisted and every later save a no-op),
    // while the file kept a `running` handle that `session_read` and other processes still report.
    // The helpers are copy-on-write, so reference equality means "nothing to repair".
    //
    // If the repair write does NOT land, the tracker baseline stays on the ORIGINAL restored array
    // so the next real save still sees the difference and retries the repair.
    let repairedPersisted = true;
    if (uiMessages !== restored.uiMessages) {
      repairedPersisted = false;
      assertNotStale();
      // Bound, not passed bare: `host.emitEvent` is a prototype method, so a detached reference is
      // called with `this === undefined` and throws. That throw would land in `saveToStore`'s failure
      // path and turn "the repair write failed" into a failed `/resume` — the opposite of this block's
      // contract.
      const emit: typeof host.emitEvent = (type, ...args) => host.emitEvent(type, ...args);
      const outcome = await host.session.saveRestoredMessages(session, uiMessages, emit, {
        ...(options.isStale ? { isStale: options.isStale } : {}),
        // A restore has no turn/run; pin the envelope so a same-session save error cannot be
        // stamped with a run that starts before dispatch.
        runId: null,
      });
      if (outcome === "stale") {
        // The switch timed out/superseded while the repair write was in flight. Nothing may be
        // reported against a session this attempt no longer owns; the caller's timeout path already
        // recovered the departure.
        throw new Error("Session restore was superseded before it could be adopted");
      }
      if (outcome === "written") repairedPersisted = true;
      if (outcome !== "written") {
        // A late stale transition must not emit a save-error against a recovered target either.
        assertNotStale();
        // The restore itself is valid, so this does not fail it — but the FILE still describes an
        // unfinished tool call while the agent has adopted the settled one. Only a REFUSAL or a
        // failed canonicalize is reported here: a failed write (`outcome === "failed"`) already
        // emitted its own `session:save-error` inside `saveToStore`, and reporting it twice would
        // make one failure look like two.
        if (outcome === "refused" || outcome === "canonicalize-failed") {
          host.emitEvent(
            "session:save-error",
            {
              target: "session",
              error:
                (outcome === "refused"
                  ? "The repaired transcript from this restore was not written (the write gate refused it)"
                  : "The repaired transcript from this restore could not be dehydrated") +
                "; the file may still describe an unfinished tool call until the next save.",
            },
            // Target session, not the departure, and pin "no run" for the async restore write.
            { sessionId: session.id, runId: null }
          );
        }
      }
    }
    assertNotStale();

    // `SessionStore.load` validates only the envelope version, so `planMode` is whatever the file held.
    // Normalize every field here — the controller normalizes the phase again, but this block reads the
    // snapshot BEFORE that (file lookup, the `host.mode`-less fallback), and a non-string markdown used
    // to throw `.trim()` and fail the whole resume.
    const planSnapshot = session.planMode
      ? {
          ...session.planMode,
          phase: isActivePlanPhase(session.planMode.phase) ? session.planMode.phase : "off",
          steps: Array.isArray(session.planMode.steps) ? [...session.planMode.steps] : [],
          planMarkdown: typeof session.planMode.planMarkdown === "string" ? session.planMode.planMarkdown : null,
          planFilePath: typeof session.planMode.planFilePath === "string" ? session.planMode.planFilePath : null,
        }
      : null;
    if (
      planSnapshot &&
      isActivePlanPhase(planSnapshot.phase) &&
      !planSnapshot.planMarkdown?.trim() &&
      planSnapshot.planFilePath
    ) {
      const markdown = await readPlanFileAtRelativePath(planSnapshot.planFilePath, host.getCoreEnv());
      if (markdown?.trim()) {
        planSnapshot.planMarkdown = markdown;
      }
    }
    // Every awaited read above has settled; a stale restore must not apply the target's model/effort
    // onto the host (the caller has already recovered the departure).
    assertNotStale();
    // Approvals are not stored separately: derive them from the restored message
    // log (the tool-call parts carry pending/approved/denied + reason), keeping the
    // decision timestamps recorded in the log.
    const approvals = normalizeSessionApprovals({ uiMessages, approvalTimes: session.approvalTimes });
    // Mutual exclusivity: plan phase wins over auto on restore.
    const wantAuto = Boolean(session.autoMode ?? session.autoApprove);

    // Adopt the model this session was saved with: the agent is created from the
    // ambient config (env / CLI flags), which may differ from what the session ran
    // on (e.g. after `/models`). Without this a resumed session silently reverts to
    // the default model.
    //
    // This is the last step that can fail (its `setModel` runs the config schema), so it runs
    // BEFORE mode/approvals/channel are pointed at the target. `applyPersistedModel` preflights that
    // schema and keeps the current model on a rejection; without the preflight, a session written by
    // another build left the leaving session carrying the target's plan phase (and therefore its
    // auto-approve flag) and its approval table, while `getSessionData()` still named the leaving one.
    //
    // Nothing here is rolled back locally. A failure before the commit means the target was never
    // adopted, so the agent is still on the session it was on — and the caller recovers it by running
    // THIS SAME load against that session (`SessionLifecycleService.recoverLeavingSession`). Its disk
    // record is authoritative because `unload` already stopped the run and drained every queued write.
    // A hand-maintained snapshot of model/effort/mode/approvals/transcript would be a second copy of
    // the same state, and the copy that can drift.
    const requestedModel = session.model;
    const appliedModel = host.applyPersistedModel?.({
      model: session.model,
      ...(session.modelStyle ? { modelStyle: session.modelStyle } : {}),
      modelEntryIndex: session.modelEntryIndex,
      modelEntryId: session.modelEntryId,
    });
    const modelChanged = appliedModel?.changed ?? false;
    // The persisted id was not adopted (the catalog did not offer it). Recorded on `session:restore`
    // because the restore suppresses `model:change` (emitting it here would write a target fact with
    // a departure envelope) — without this the substitution had no durable record at all.
    const modelFallback = appliedModel !== undefined && appliedModel.model !== requestedModel;
    // The effective model, not necessarily the requested one: an unavailable persisted id falls
    // back to the session's creation model. Adopting the raw record afterwards overwrote that
    // fallback, so the live state and the disk disagreed and every later resume repeated it.
    //
    // This is `record differs`, not `runtime changed`: when the fallback IS the model the runtime
    // was created with, `setModel` is a no-op (`changed: false`) while the restored record still
    // names the retired id.
    const modelRecordCorrected =
      appliedModel !== undefined &&
      appliedModel.preservePersistedRecord !== true &&
      (session.model !== appliedModel.model ||
        session.modelEntryIndex !== appliedModel.modelEntryIndex ||
        session.modelEntryId !== appliedModel.modelEntryId ||
        (appliedModel.modelStyle !== undefined && session.modelStyle !== appliedModel.modelStyle));
    if (modelRecordCorrected && appliedModel) {
      session.model = appliedModel.model;
      session.modelEntryIndex = appliedModel.modelEntryIndex;
      session.modelEntryId = appliedModel.modelEntryId;
      if (appliedModel.modelStyle) session.modelStyle = appliedModel.modelStyle;
    }

    // Restore the persisted reasoning-effort level so resumed sessions keep their
    // configured thinking depth. `setReasoningEffort` also invalidates the runner.
    // A level written by a build that knew one more value must not abort the restore.
    if (session.reasoningEffort === undefined || isReasoningEffort(session.reasoningEffort)) {
      host.setReasoningEffort?.(session.reasoningEffort);
    } else {
      // A level this build does not know (written by another version) must not fall through to the
      // LEAVING session's config: `getSessionPersistInput` always writes the live effort, so keeping
      // it copies one session's depth into the target on the next save. Clear it explicitly.
      host.setReasoningEffort?.(undefined);
    }

    // ---------------------------------------------------------------------------
    // ADOPTION — synchronous from here to the commit below.
    //
    // The session data is adopted LAST, after the channel, tracker, mode and approvals all point at
    // the target; the previous order adopted inside the read, so a later failure left one session's
    // data with the other's transcript — and the next save rewrote the target's log with the stale
    // transcript.
    // ---------------------------------------------------------------------------
    assertNotStale();
    // Mutual exclusivity: plan phase wins over auto on restore.
    if (host.mode) {
      host.mode.restore(planSnapshot, wantAuto);
    } else {
      host.planMode.restoreState(planSnapshot);
      host.setAutoModeEnabled(isActivePlanPhase(planSnapshot?.phase) ? false : wantAuto);
    }
    host.getApprovals().restore(approvals);

    // Hydrate UI channel when present; hosts also apply uiMessages via resume APIs.
    // The old run is fenced by the unload half (its token is invalidated) AND by the lease's
    // generation bump at commit/adopt — NOT by a bump here: `advanceSessionGeneration` belongs to
    // the lease (`onCommit` / `onAdopt`), and a second bump at this point would split the boundary
    // that "one commit = one advance" is built on.
    if (host.getUI) {
      const ui = host.getUI();
      // A restore/adopt is a new transcript boundary: an armed wake-turn mark from the old run must
      // not stamp the first assistant message of the replaced transcript.
      ui?.clearPendingTurnStart?.();
      ui?.setMessages(uiMessages);
    }
    applyRestoredSessionChatState(host, uiMessages);

    // COMMIT — the one adoption. A throw here propagates untouched: unlike the block above there is
    // no coherent state to roll back to, and the caller reports the load as failed.
    host.session.adoptRestoredSession(restored, {
      usage: host.usage,
      todoManager: host.getTodoManager(),
    });
    adopted = true;
    // Signal adoption synchronously BEFORE post-commit work: the switch timeout may now stop
    // applying (the target is committed) while the caller still needs to commit the lease and run
    // its post-commit steps.
    try {
      options.onAdopted?.();
    } catch {
      // A bookkeeping callback must not turn a committed adoption into a failed load.
    }
    // ---------------------------------------------------------------------------
    // POST-COMMIT — best effort. The switch has happened: a metadata refresh or a listener throwing
    // must not report the load as failed (the caller's rollback would release a session it is using).
    // ---------------------------------------------------------------------------
    try {
      // The baseline belongs to the transcript that was actually adopted; the lease owns that moment
      // (bootstrap already committed the claim, so it must not depend on a second generation bump).
      // Inside the post-commit block: a throwing sink/baseline must not prevent `lease.commit()` in
      // the caller after the data was already swapped.
      host.onSessionAdopted?.(repairedPersisted ? uiMessages : restored.uiMessages);
      // `mode.restore` ran before the adoption (the commit must be last), so `restoreTodos` overwrote
      // the plan-bound repair with the persisted value. Re-assert it now that the target's list is in
      // place; otherwise an `executing` session with `todoPlanBound: false` can never reach `retro`
      // and `complete_plan`'s verification gate is unreachable.
      host.planMode.reapplyTodoBinding?.();
      // The persisted model is not the bootstrap one, so its metadata was never resolved: capabilities
      // would be "unknown" (permissive → media sent to a text-only endpoint) and the context window
      // unset (compaction trigger loses its clamp).
      //
      // A models.dev resolve is a NETWORK read on a cold cache. Awaiting it here kept the switch in
      // "switching" — where every send / approval / `/mode` is dropped — for up to the fetch timeout.
      // Wait only a short budget (a warm cache resolves immediately) and let a cold fetch finish in the
      // background; the depth correction is then applied by the guarded callback.
      // Metadata refresh can outlive the switch and `lease.commit()` advances the session generation
      // again (adopt G→G+1, commit G+1→G+2). A generation captured here would be stale by the time the
      // callback lands, so the guard is the ADOPTED session object itself: a later `/resume`/`/new`
      // replaces `SessionData` (same id from disk included), a destroyed writer closes the service.
      // During the post-commit tail the adopted object is still live, so the correction still runs.
      const adoptedSession = session;
      const restoreHost = host as SessionHost & {
        isSessionSwitching?: () => boolean;
        isSessionRestoreTailActive?: (session: SessionData) => boolean;
      };
      const stillOnRestoredSession = () => {
        if (host.session.isClosed?.() === true) return false;
        if (host.session.getSessionData?.() !== adoptedSession) return false;
        // During a switch's unload window the departing SessionData is still the active object.
        // Only THIS restore transaction's tail may act on it; a later `/resume`/`/new` transaction
        // clears the tail token at its start, so its unload window is excluded too.
        if (
          restoreHost.isSessionSwitching?.() === true &&
          restoreHost.isSessionRestoreTailActive?.(adoptedSession) === false
        ) {
          return false;
        }
        return true;
      };
      const correctPersistedEffort = () => {
        // A persisted effort belongs to the model it was chosen for. `setModel` drops an unsupported
        // level on an explicit switch, but the restore writes the persisted value AFTER the model, so
        // an unavailable model that fell back to another one kept a depth its replacement does not
        // offer. Only POSITIVE evidence may clear: `supportedReasoningEfforts` falls back to the known
        // set when metadata is silent, whereas the menu predicate (`offerable…`) returns `[]` for
        // "unknown" and would delete a user's explicit depth on every resume. `silent` is a failed
        // resume's recovery: it must not write corrections to the session that never left.
        //
        // The callback can land after another `/resume`/`/new`: `setReasoningEffort` persists and emits
        // `mode:change`, so without the identity check it would clear the NEW session's depth.
        try {
          if (options.silent || !stillOnRestoredSession()) return;
          const info = host.getModelInfo?.() ?? null;
          const effort = host.getReasoningEffort();
          if (info && effort !== undefined && !supportedReasoningEfforts(info).includes(effort)) {
            host.setReasoningEffort?.(undefined);
            // The setter's own state persist is refused while the switch transaction is still
            // settling (unstable epoch with no automatic allowance). This correction IS the restore's
            // post-commit write, so pass the allowance explicitly — bound to the still-adopted session
            // checked above, never a global "last restore" flag. When the transaction has already
            // settled, the setter's persist landed normally and no second write is needed.
            const epoch = host.captureEpoch?.();
            if (!epoch || !epoch.isStable()) {
              host.persistSession?.({ allowDuringSwitch: "session-restore", runId: null });
            }
          }
        } catch {
          // A best-effort correction must not escape as an unhandled rejection (the process guard
          // treats one as fatal).
        }
      };
      let effortCorrectionPending = false;
      if ((modelChanged || appliedModel?.modelEntryIndex !== undefined) && host.refreshModelMetadata) {
        const refresh = host.refreshModelMetadata();
        const settled = await settlesWithin(refresh, MODEL_METADATA_SWITCH_BUDGET_MS);
        if (settled) {
          correctPersistedEffort();
        } else {
          effortCorrectionPending = true;
          void refresh.then(correctPersistedEffort, () => undefined);
        }
      } else {
        correctPersistedEffort();
      }
      // Make the fallback converge on disk once: the corrected `SessionData` was adopted above, but
      // without a write the next resume reads the old id again. The switch transaction is still
      // settling, so this named write is explicitly whitelisted as `session-restore`.
      if (modelChanged || modelRecordCorrected) {
        host.persistSession?.({ allowDuringSwitch: "session-restore", runId: null });
      }
      // Resumed sessions may carry a different display name than the previously viewed one — mirror it
      // (and broadcast) so the header/snapshot stay in sync.
      if (session.name) {
        host.setDisplayName?.(session.name);
      }
      const mode = host.getModeState().snapshot();
      // `silent` is the failed-/resume recovery: it re-opens the session that never left, and a
      // `session:restore` row there read as "the switch succeeded" in the timeline while the command
      // had returned an error. The failure itself is already reported by the caller.
      if (!options.silent) {
        // Report the EFFECTIVE depth: a level the model no longer offers was cleared above. When the
        // metadata fetch missed the switch budget the correction has not run yet, so omit the field
        // rather than report a value that is about to change (the later `mode:change` carries it).
        const effectiveEffort = effortCorrectionPending ? undefined : host.getReasoningEffort();
        host.emitEvent(
          "session:restore",
          {
            sessionId,
            messageCount: uiMessages.length,
            tokenEstimate: session.contextTokens ?? host.usage.getContextFillTokens() ?? 0,
            planPhase: mode.planPhase,
            autoMode: mode.auto,
            model: session.model,
            ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
            ...(modelFallback ? { modelFallback: true } : {}),
            ...(mediaMissing > 0 ? { mediaMissing } : {}),
          },
          // A parked leaving run can still carry its old run id; restore is a session operation.
          { sessionId: session.id, runId: null }
        );
      }
      // A miss is not only a diagnostic: the transcript still holds a `media://` ref no provider can
      // fetch, so the wire seam must substitute a placeholder from the next run on. `0` clears it.
      host.setMediaHydrationMisses?.(mediaMissing);
      // The on-disk session (and thus `AgentL1State.sessionId`) just changed while the agent kept its
      // identity — re-emit state so live subscribers see the switch.
      host.refreshState?.();
    } catch (error) {
      host.emitEvent(
        "session:diagnostic",
        {
          area: "session",
          level: "warn",
          message: "post-restore step failed",
          details: { sessionId },
          error: errorMessage(error),
        },
        { sessionId, runId: null }
      );
    }

    return { ...session, uiMessages };
  } finally {
    if (!adopted && restored) {
      try {
        // Best-effort attempt-scoped release of the target lock acquired by the read. A recovery
        // that already re-acquired another session is a token mismatch (no-op).
        await host.session.abandonUnadoptedRestoreTarget?.(restored.session.id);
      } catch {
        // Never mask the restore failure; the lock TTL bounds a residue.
      }
    }
  }
}

/**
 * Align mid-session restore with Host.create: drop leftover queues and
 * reconcile approval / client-tool waiting from the restored transcript.
 */
export function applyRestoredSessionChatState(
  host: Pick<SessionHost, "clearQueuedMessages" | "syncInteractionStateFromUIMessages">,
  uiMessages: TanStackUIMessage[]
): void {
  host.clearQueuedMessages();
  host.syncInteractionStateFromUIMessages(uiMessages);
}
