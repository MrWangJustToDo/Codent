/**
 * Is this error the user aborting the run, rather than a failure?
 *
 * The question has to be answered in three places that cannot share a call stack: the run
 * coordinator (did the pump stop because of an abort?), and any tool that received an
 * `abortSignal` and has to decide whether to settle as "cancelled" or to throw. Leaving each
 * one its own heuristic is how the shapes drifted apart — a tool matched
 * `ExecutionError.code === "aborted"`, the coordinator matched `name === "AbortError"` plus a
 * substring, and a remote CoreEnv reconstructs the error over HTTP so the class identity is
 * gone by the time it arrives. This is the one predicate for all of them.
 *
 * `signal` is checked first and is the strongest evidence: if the run's controller is already
 * aborted, the throw is the abort, whatever the error looks like.
 *
 * The message branch is the last resort, and uses {@link isAbortMessage}'s whole-message rules
 * rather than a bare word: a real failure that merely names a path like `abort.ts` must stay a
 * failure. Names and structured codes remain the strong signals for errors whose text differs.
 */
export function isAbortError(err: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  if (err === null || typeof err !== "object") return false;
  const record = err as { name?: unknown; code?: unknown; message?: unknown };
  if (record.name === "AbortError") return true;
  // A remote CoreEnv serializes `ExecutionError` as `{ name, code, message }` and rebuilds it
  // host-side; the plain-object shape is why this reads `code` instead of relying on `instanceof`.
  if (record.code === "aborted") return true;
  return typeof record.message === "string" && isAbortMessage(record.message);
}

/**
 * The abort statements a wrapped error carries as plain TEXT (no name, no code left).
 *
 * Anchored to the WHOLE message on purpose. A substring test over every tool error turned ordinary
 * failures into cancels: `File not found: …/abort.ts` and `File already exists: abort.md` both
 * matched `\babort\b`, so a real failure rendered as a neutral "cancelled" row (no error count, a
 * non-failing ACP status). Only a message that IS the abort qualifies.
 */
const ABORT_MESSAGE_PATTERNS: readonly RegExp[] = [
  /^abort(?:ed)?\.?$/i,
  /^(?:the |this )?(?:operation|request|signal) (?:was )?aborted\.?$/i,
  /^signal is aborted without reason$/i,
  /^(?:the )?user (?:cancelled|aborted)(?: (?:the|a|this) (?:run|request|operation))?\.?$/i,
  /^cancelled by user\.?$/i,
  /^(?:command|execution|tool call|run) aborted(?: by (?:the )?user)?\.?$/i,
  /^compaction(?: summarization)? aborted\.?$/i,
  /^(?:the )?extension completion was aborted\.?$/i,
  /^(?:tree walk stopped|.+ was stopped) with the run\.?$/i,
  // Known producer shapes only. A bare `.+ was cancelled` also matched ordinary failures
  // ("The payment was cancelled.", "Upload was cancelled") and rendered them as user cancels.
  // LSP requests and ACP file/terminal cancellations are the real message-only producers; ACP's
  // `ExecutionError` also carries `code: "aborted"`, which `isAbortError` checks before this list.
  /^(?:lsp )?request "[^"]*" was cancelled\.?$/i,
  /^(?:\(?["']?(?:[A-Za-z]:)?(?:[^\s"']*[\\/][^\s"']*|[^\s"']+\.[A-Za-z0-9]+)["']?\)?|"[^"]*(?:[\\/]|\.[A-Za-z0-9]+)[^"]*") was cancelled\.?$/i,
];

/** Whether a message-only error is the abort (see {@link ABORT_MESSAGE_PATTERNS}). */
export function isAbortMessage(message: string): boolean {
  const trimmed = message.trim();
  return ABORT_MESSAGE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Combine independent cancellation sources into one signal.
 *
 * A request can have more than one owner that may cancel it: the run that asked (its own
 * `AbortSignal`), a per-call deadline, and — since an extension's `ctx.llm.complete` outlives a
 * disable — the incarnation that issued it. `request.signal ?? host.getExtensionSignal()` could
 * only honour one of them, so disabling an extension left its in-flight completion billing and
 * resolving into revoked code. Native `AbortSignal.any` handles the common case; the fallback keeps
 * older hosts working without dropping the run's cancellation.
 */
export function mergeAbortSignals(...signals: Array<AbortSignal | undefined | null>): AbortSignal | undefined {
  const live = signals.filter((signal): signal is AbortSignal => signal != null);
  if (live.length === 0) return undefined;
  if (live.length === 1) return live[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(live);
  const controller = new AbortController();
  // The fallback cannot know when the consumer is done, so it detaches as soon as ANY source fires:
  // otherwise every merged call left a listener (and its closed-over controller) on the long-lived
  // run/incarnation signal until that signal aborted, tripping Node's max-listeners warning.
  //
  // Known limit: when this merge is itself used as a SOURCE of another merge, the inner merge's
  // listeners survive until one of the inner sources aborts. Releasing them when the outer signal
  // stops being needed would detach a signal other consumers still hold, so it is deliberately not
  // attempted; the native `AbortSignal.any` path (every supported Node) has no such shape.
  const listeners: Array<{ signal: AbortSignal; handler: () => void }> = [];
  const detach = (): void => {
    for (const { signal, handler } of listeners) signal.removeEventListener("abort", handler);
    listeners.length = 0;
  };
  for (const signal of live) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      detach();
      break;
    }
    const handler = (): void => {
      detach();
      controller.abort(signal.reason);
    };
    signal.addEventListener("abort", handler, { once: true });
    listeners.push({ signal, handler });
  }
  return controller.signal;
}

/**
 * The ONE way to construct an abort-shaped `Error`.
 *
 * Four modules used to build this by hand (`abort-timeout`, `compaction/abort-classification`,
 * `extension-completion`, `code-mode`), and two of them set only `name` — so `isAbortError` (which
 * matches name, code, or the word in the message) classified a tool deadline as a user cancel
 * depending on which producer threw. Keeping the constructor beside the predicate means the shape
 * that is written and the shape that is recognized cannot drift.
 *
 * `code` defaults to `"aborted"`; a caller with a stricter vocabulary (compaction's
 * `isCompactionCancel`) passes its own and keeps it.
 */
export function abortError(message: string, options: AbortErrorOptions = {}): Error {
  const error = new Error(message, options.cause === undefined ? undefined : { cause: options.cause });
  error.name = "AbortError";
  (error as Error & { code?: string }).code = options.code ?? "aborted";
  return error;
}

export interface AbortErrorOptions {
  /** Structured code for consumers that branch on it (default `"aborted"`). */
  code?: string;
  cause?: unknown;
}

/**
 * Is this error a deadline expiry rather than a user abort or a plain failure?
 *
 * The counterpart to {@link isAbortError}, kept beside it because they answer the same question
 * twice: "the run stopped" is either the user (abort) or a deadline (timeout), and neither is a
 * tool failure. Structural on `code` for the same reason — a remote CoreEnv rebuilds the error
 * from `{ name, code, message }`, so `instanceof` does not survive the wire.
 */
export function isTimeoutError(err: unknown): boolean {
  return (err as { code?: unknown } | null | undefined)?.code === "timeout";
}

/**
 * A settled-tool output carrying the user-cancel marker, for either of the two shapes the
 * codebase writes: `cancelled` (what a tool sets when it caught its own abort) and `aborted`
 * (what the `task` tool sets, because its subagent cancels instead of throwing).
 */
export function isCancelledOutputMarker(output: unknown): boolean {
  if (typeof output !== "object" || output === null) return false;
  return (output as { cancelled?: boolean }).cancelled === true || (output as { aborted?: boolean }).aborted === true;
}

/** The fields the framework's synthetic cancel payload carries — and nothing else. */
const SYNTHETIC_CANCEL_KEYS = new Set(["success", "error", "cancelled", "aborted", "reason"]);

/**
 * The framework's synthetic cancel payload specifically, as opposed to any output that carries a
 * cancel marker.
 *
 * They need distinguishing because a cancelled tool has TWO possible outputs, written by two
 * different writers at two different moments, and they deserve different rendering:
 *
 * - the framework fallback (`cancelInFlightToolCalls` / `cancelIncompleteToolCalls`) settles an
 *   interrupted tool with `{ success: false, error, cancelled: true }` — a SHARED shape that is no
 *   tool's output schema, and which carries no output at all, because the tool never returned;
 * - a tool that caught its own abort returns a FULL output with `cancelled: true` — `run_command`
 *   includes the stdout the command managed to print before the stop.
 *
 * A formatter must not read the first (there is nothing there to read — `run_command` rendered the
 * literal `Exit code: undefined`, and `todo` threw). The second is a real result and must still
 * render, minus the exit code. Telling them apart by "does it carry anything besides the marker"
 * is exactly the difference between "we have no output" and "we have partial output".
 */
export function isSyntheticCancelOutput(output: unknown): boolean {
  if (!isCancelledOutputMarker(output)) return false;
  return Object.keys(output as object).every((key) => SYNTHETIC_CANCEL_KEYS.has(key));
}

/**
 * The one user-cancel message.
 *
 * Shared by the synthetic tool-result writers, the render layer (which compares a stored
 * `output.error` against it by EQUALITY) and {@link syntheticCancelMessage}'s fallback. It used to
 * be spelled twice — a constant in `agent/stream` plus a bare literal here — so a drift in either
 * copy silently reclassified a cancel as a failure (red cross, ACP `failed`, activity-summary error).
 */
export const TOOL_CANCELLED_MESSAGE = "Cancelled by user.";

/**
 * The one constructor for the framework's synthetic cancel output.
 *
 * The marker's exclusive key set is what {@link isSyntheticCancelOutput} recognizes; creating it
 * inline at the settlement site made a missing `reason` or a typo'd field turn a cancelled call
 * back into a tool failure in the render layer. `cancelled: false` is kept as a parameter because
 * the incomplete-call pass can settle with the same shape without claiming a user cancel.
 */
export function syntheticCancelOutput(
  message: string,
  cancelled = true
): {
  success: false;
  error: string;
  cancelled: boolean;
  reason: string;
} {
  const reason = message.trim() || TOOL_CANCELLED_MESSAGE;
  return { success: false, error: reason, cancelled, reason };
}

/**
 * The text a synthetic cancel should show the UI **and** the model.
 *
 * The marker is shared by two writers with different reasons: a user abort writes
 * "Cancelled by user.", while crash recovery writes "Session restored after an interrupted run.".
 * Rendering one constant for both attributes a crash to the user (and it was the only reason ever
 * shown, because the formatters short-circuited before reading `error`).
 */
export function syntheticCancelMessage(output: unknown): string {
  const reason = (output as { reason?: unknown } | null | undefined)?.reason;
  return typeof reason === "string" && reason.trim() ? reason : TOOL_CANCELLED_MESSAGE;
}
