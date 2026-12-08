/**
 * Tool-call argument parsing — one rule for the wire projection, the approval gate and the UI.
 *
 * See {@link parseToolArguments} for the four input shapes and {@link parseToolInput} for the
 * part-level helper every consumer actually calls.
 */

/** The verdict of a parse, so "valid but empty" is distinguishable from "not valid JSON". */
export type ToolArgumentsParse = { ok: true; value: unknown } | { ok: false; value: unknown };

/**
 * Parse without losing the verdict.
 *
 * A caller that needs "is this callable at all" (a resumed `input-complete` call must have parseable
 * JSON) cannot answer that from {@link parseToolArguments}' value alone: a failed parse and a parsed
 * string both come back as strings. This is the single parser; the two projections below are views
 * of it, so validity and extraction can never disagree.
 */
export function tryParseToolArguments(raw: unknown): ToolArgumentsParse {
  if (typeof raw !== "string") return { ok: true, value: raw };
  if (raw.length === 0) return { ok: false, value: undefined };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, value: raw };
  }
}

/**
 * Parse a tool call's raw argument string.
 *
 * - non-string input (an adapter that already parsed it, or a streamed fragment) is returned as-is;
 * - an empty string means "no arguments" and becomes `undefined`;
 * - valid JSON is parsed;
 * - anything else is returned verbatim, because some adapters forward partial/free-form fragments
 *   that the caller must still be able to display.
 *
 * Deliberately no `undefined` fallback for a failed parse: the raw string is the information.
 */
export function parseToolArguments(raw: unknown): unknown {
  return tryParseToolArguments(raw).value;
}

/**
 * A tool-call part's input, whatever stage of the call it is at.
 *
 * The engine exposes `input` once it has parsed the arguments; while the call is still streaming
 * only `arguments` exists. A reader that looks at one field alone therefore shows nothing for half
 * the call's life — and the approval gate saw `{}` for every non-command gated tool for exactly that
 * reason. Every consumer (approval, presentation, ACP projection) goes through this function.
 */
export function parseToolInput(part: { input?: unknown; arguments?: unknown }): unknown {
  return parseToolArguments(part.input ?? part.arguments);
}

// ============================================================================
// Field projections
// ============================================================================
//
// Two seams read a field out of the arguments and they are not both about LSP: `tool:after:*`
// interceptors read `path`, and the hooks extension matches its `paths` / `commands` filters.
// Built on the SAME parser for the reason above — a second one would let "truncated payload" and
// "no path" disagree between the two callers.

/** The arguments as a record, or `null` when they are not an object (arrays and scalars included). */
export function parseToolCallArgs(args: unknown): Record<string, unknown> | null {
  const parsed = parseToolArguments(args);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return null;
}

/** Extract a non-empty `path` field from raw tool args. */
export function extractToolPath(args: unknown): string | undefined {
  const path = parseToolCallArgs(args)?.path;
  return typeof path === "string" && path.length > 0 ? path : undefined;
}

/**
 * Extract a non-empty `command` field from raw tool args (`run_command` and friends).
 *
 * Its own function rather than a generic `extractToolString` because the field name belongs to that
 * tool's input schema — a second spelling would let a hook silently stop matching when the field is
 * renamed.
 */
export function extractToolCommand(args: unknown): string | undefined {
  const command = parseToolCallArgs(args)?.command;
  return typeof command === "string" && command.length > 0 ? command : undefined;
}
