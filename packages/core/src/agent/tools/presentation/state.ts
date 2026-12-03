import { isAbortMessage, isCancelledOutputMarker, TOOL_CANCELLED_MESSAGE } from "../../../runtime-types/abort.js";
import { isExtensionDeniedOutput } from "../../../runtime-types/tool-denial.js";
import { isInterruptedToolOutput } from "../../../runtime-types/tool-truncation.js";

import type { ImagePart, ToolCallPart, ToolCallState } from "@tanstack/ai";

// Re-exported for this module's public-API consumers (`index.ts`). The definition stays in
// `agent/stream/message-parts.ts` — the shared UIMessage-predicate layer — so the two copies that
// had drifted apart (`null`-safe there, non-null-only here) are now one.
export { isToolCallPart } from "../../stream/message-parts.js";

/** UI-facing tool state labels (terminal rendering). */
export type UiToolState =
  | "input-streaming"
  | "input-available"
  | "output-available"
  | "output-error"
  | "output-denied"
  | "approval-requested"
  | "approval-responded";

export function isImagePart(part: { type?: string } | null | undefined): part is ImagePart {
  return part != null && part.type === "image";
}

/**
 * Whether this settled part represents a run the USER cut short, not a tool failure.
 *
 * Two shapes exist because two layers settle aborts:
 *
 *  - `output.cancelled === true` — a tool that caught its own abort and returned a normal
 *    result (`run_command`); deeper still, the framework fallback
 *    (`cancelInFlightToolCalls` / `cancelIncompleteToolCalls`) writes the same marker for a
 *    call that never settled at all.
 *  - `output.aborted === true` — the `task` tool, which catches its subagent's cancellation
 *    and appends a notice naming *why* it stopped (`[Task cancelled by user.]`,
 *    `[Task stopped with its parent run.]`, `[Task stopped with its parent agent.]`), so the
 *    parent model learns of the stop and its cause.
 *
 * The distinction matters to every consumer that renders a settled row: the two shapes settle
 * on opposite states (one `output-error`, one `output-available`), so a row the user cancelled
 * would otherwise wear the failure cross or the success check. This delegates to
 * {@link isCancelledOutputMarker} so the marker shapes live in one place.
 *
 * The second shape is the one a marker alone misses. On abort the eager pass writes the
 * synthetic marker, and then the tool's own `execute` may REJECT with the abort error — TanStack
 * catches that and settles the same part as `{ error: message }`, which carries no marker and
 * OVERWRITES the synthetic one. Reading only the marker then showed a red ✗ for a run the user
 * stopped. So an `output-error` body that is itself an abort also reads as cancelled: the abort
 * reach the tool as an error is exactly what `isAbortMessage` recognizes, whatever shape it took
 * (a rejected fetch, an `ExecutionError("aborted")`, an extension rethrowing the signal's
 * reason). No signal is passed — this only ever sees the error's text.
 */
export function isCancelledToolCall(part: ToolCallPart | { output?: unknown }): boolean {
  if (isCancelledOutputMarker(part?.output)) return true;
  const output = part?.output as { error?: unknown } | undefined;
  if (typeof output?.error !== "string") return false;
  // A tool that rethrows the shared cancel message has no marker and no abort-shaped name; the
  // message itself is the only trace left after the framework wrapped it as `{ error }`. Matched
  // against the WHOLE message (`isAbortMessage`), never as a bare word: an ordinary failure that
  // merely mentions a path like `abort.ts` used to be read as a cancel.
  return output.error === TOOL_CANCELLED_MESSAGE || isAbortMessage(output.error);
}

export function getUiToolState(part: ToolCallPart): UiToolState {
  if (part.approval?.needsApproval && part.approval.approved === undefined) {
    return "approval-requested";
  }
  if (part.approval?.approved === false) {
    return "output-denied";
  }
  // An extension's `tool:before:*` refusal is a DENIAL, not a failure: the call never ran, so it
  // must not read as `output-error` (which painted a red cross, counted it in the compact activity
  // summary, and made the same fact a "success" in the event log).
  if (isExtensionDeniedOutput(part.output)) {
    return "output-denied";
  }
  // A truncated call is also not a completed result, but it is not a cancellation either: the
  // shared marker carries `success: false` and no `cancelled`, so it reads as a tool error with the
  // truncation notice as its body (the summary says "interrupted").
  if (isInterruptedToolOutput(part.output)) {
    return "output-error";
  }

  // Output means the tool finished — don't keep showing the executing spinner.
  if (part.output !== undefined) {
    // A cancel is a neutral settle, not a failure: both the synthetic marker and a tool's own
    // `cancelled: true` result carry `success: false`, and an abort-shaped error body has no
    // marker at all. Hosts had to call `isCancelledToolCall` themselves after reading this state;
    // a host that trusted the state alone painted the user's Esc as a red error.
    if (isCancelledToolCall(part)) return "output-available";
    if (part.state === "error") return "output-error";
    // `ok: false` is the other success flag built-ins use (`create_plan` / `update_plan` report a
    // rejected plan that way instead of throwing, and a shadowed extension tool may use either).
    // Reading only `success` painted a failed plan with a green check.
    const failed =
      typeof part.output === "object" &&
      part.output !== null &&
      ((part.output as { success?: boolean }).success === false || (part.output as { ok?: boolean }).ok === false);
    return failed ? "output-error" : "output-available";
  }

  if (part.approval?.approved === true && part.state !== "complete" && part.state !== "error") {
    return "approval-responded";
  }

  return mapTanStackState(part.state, part.output);
}

export function isPendingToolApproval(part: ToolCallPart): boolean {
  return getUiToolState(part) === "approval-requested";
}

function mapTanStackState(state: ToolCallState, output: unknown): UiToolState {
  switch (state) {
    case "awaiting-input":
      return "input-available";
    case "input-streaming":
      return "input-streaming";
    case "input-complete":
      return output !== undefined ? "output-available" : "input-available";
    case "approval-requested":
      return "approval-requested";
    case "approval-responded":
      return "approval-responded";
    case "complete":
      return "output-available";
    case "error":
      return "output-error";
    default:
      return "input-available";
  }
}

export function isToolExecuting(part: ToolCallPart): boolean {
  const state = getUiToolState(part);
  return state === "input-available" || state === "input-streaming" || state === "approval-responded";
}
