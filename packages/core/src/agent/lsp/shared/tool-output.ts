import { isAbortError } from "../../../runtime-types/abort.js";
import { headDisplayLines } from "../../../utils/display-lines.js";
import { errorMessage } from "../../../utils/errors.js";
import { isProjectedModelContent } from "../../tools/runtime/projected-model-content.js";

import type { ModelToolContent, ToModelOutputContext } from "../../tools/runtime/contract.js";

/** Extension/LSP tools that return `{ text: string, ... }` for the model. */
export function lspTextToModelOutput(ctx: ToModelOutputContext): ModelToolContent {
  // Idempotency: a re-projected wire, a host re-deriving a received transcript, or a decorator
  // feeding a shaped result back must not be stringified a second time (`JSON.stringify` of a
  // string adds quotes and escapes every newline, which is how an LSP body reached the model
  // mangled). Checked BEFORE the object assertion below, because the input may legitimately be a
  // string or `ContentPart[]` here. `validate:model-output-idempotency` pins the guard through the
  // delegating entry.
  if (isProjectedModelContent(ctx.output)) return ctx.output;
  const output = ctx.output as { text?: string } | undefined;
  if (typeof output?.text === "string") return output.text;
  return JSON.stringify(output ?? {});
}

/** Result-body lines the transcript shows; the model still receives the whole text. */
const LSP_DISPLAY_LINES = 12;

/**
 * Result body for the transcript, for the same `{ text }` tools.
 *
 * Every `lsp_*` / tree-sitter tool returned its result in `text` and declared only a fold
 * category, so nothing rendered a body: `formatToolOutput` has no case for those names and
 * `ToolOutputView` shows a non-detailed tool's block only when it has a renderer. A
 * workspace-wide diagnostics dump is also exactly the result that should not own the transcript,
 * so the head is shown and the drop count is stated.
 */
export function lspTextToDisplay(output: unknown): string | undefined {
  const text = (output as { text?: unknown } | undefined)?.text;
  if (typeof text !== "string" || text.trim().length === 0) return undefined;
  return headDisplayLines(text, LSP_DISPLAY_LINES);
}

/**
 * Turn an LSP failure into a thrown tool error.
 *
 * These tools used to RETURN `{ ok: false, text }`. `computeToolDisplay` blanks a failure before it
 * consults the tool's own `present.text` renderer (the rule that stops a failed `write_file` from
 * summarizing as "saved"), and `formatToolOutput` has no case for `lsp_*` / tree-sitter names — so
 * the message reached the model (through `toModelOutput`) and never the transcript. Every other
 * failing built-in throws; this makes these agree with them, which puts the reason on the error row.
 *
 * A failure that is really the tool's ANSWER stays a result: "no hover information", "starting —
 * retry shortly" and "no LSP server configured" describe the workspace, not a broken call, and a red
 * error row would send the user to investigate nothing. Only request/compile/position failures throw.
 *
 * An abort is rethrown untouched: `isAbortError` must still classify a cancelled call as cancelled
 * instead of painting it as a failure.
 */
export function throwLspFailure(prefix: string, error: unknown, signal?: AbortSignal): never {
  if (isAbortError(error, signal)) throw error;
  throw new Error(`${prefix}: ${errorMessage(error)}`);
}
