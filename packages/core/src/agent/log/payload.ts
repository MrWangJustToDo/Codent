import { utf8ByteLength } from "../../utils/bytes.js";
import { sliceAtCodePoint, truncateText } from "../../utils/text-truncation.js";

import { boundForRedaction, redactSecrets } from "./redaction.js";

import type { AgentEvent } from "../agent-event-bus";

/**
 * Read a telemetry payload as a plain record.
 *
 * One definition for the three formatters that read it (event→log bridge, the rule table, the
 * specialized handlers): they describe the same event, and three copies of the cast is how one of
 * them starts reading a field the others dropped.
 */
export function readEventPayload(event: AgentEvent): Record<string, unknown> {
  // Events whose payload is entirely optional may be emitted without one. Formatters read fields
  // off this object, so `undefined` turned a valid event into a thrown formatter (the row was lost
  // and only the contained handler failure was reported).
  return (event.payload ?? {}) as Record<string, unknown>;
}

// ============================================================================
// Payload summarization — logs carry sizes + previews, never full payloads
// ============================================================================

/** Keys whose values are known-large payloads (tool inputs/outputs, prompts). */
const PAYLOAD_KEYS = new Set(["tool_input", "tool_output", "tool_result", "input", "output", "prompt", "result"]);

/** Field-name suffixes that are safe to keep as-is (scalar observability data). */
const KEEP_FIELD_RE =
  /(?:bytes|tokens|_ms|ms$|count$|ids?$|names?$|model$|style$|status$|phase$|reason$|error$|strategy$|attempt$|summary$|description$|cwd$|usage$|cost$|durationMs$|duration_ms$|finishReason$|messageCount$|stepCount$|tokenEstimate$|prompt$)/i;

const PREVIEW_MAX_CHARS = 200;
const KEEP_STRING_MAX_CHARS = 120;
/**
 * Redact, then truncate — the only order that cannot ship a secret's prefix.
 *
 * Every formatter that builds its own preview must use this instead of bare `truncateText`: cutting
 * first hands the seam a fragment too short for the token patterns (`sk-…` needs 8+ characters), so
 * a key split at the boundary is no longer recognizable and reaches disk. `summarizeEntry` below has
 * always done it in this order; the rule table's previews now share the same helper.
 *
 * The scan is BOUNDED for the same reason `summarizeEntry` bounds it: thirteen patterns over an
 * unbounded provider body (a `agent:retry` error can be the whole 4xx body text) runs on the
 * agent's synchronous path. The cut is far past the preview window, so every token whose pattern
 * does not require a closing delimiter is still seen. The one exception is URL userinfo
 * (`scheme://user:pass@host`), which needs the trailing `@`: a credential longer than the window
 * would keep its visible prefix. That is inherited from the seam's own cap, and the private-key rule
 * is the only pattern with a dedicated "unterminated" fallback.
 */
export function redactedPreview(text: string, maxChars: number): string {
  return truncateText(redactSecrets(boundForRedaction(text, maxChars * 16)), maxChars);
}
/** Upper bound for an entry's human-readable message (the `data` previews are bounded separately). */
export const MAX_LOG_MESSAGE_CHARS = 400;
/**
 * Upper bound for an `Error.stack`.
 *
 * Larger than the message because a stack is genuinely multi-line, but bounded all the same: V8
 * prefixes the stack with `${name}: ${message}`, so an unbounded stack re-published a provider body
 * the message had just been truncated to 400 chars — a single MB-scale JSONL line after a 4xx.
 */
export const MAX_LOG_STACK_CHARS = 2000;
const KEEP_STRING_HARD_MAX_CHARS = 500;

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * How much raw text is scanned for redaction before the preview cut (bounded, not O(payload)).
 *
 * Deliberately SMALLER than the seam's window (`REDACTION_SCAN_CHARS` in `redaction.ts`, 6400): a
 * preview keeps 200 characters, so 3200 is already far past the cut. Both call the same
 * `boundForRedaction` helper; only the window differs.
 */
const PREVIEW_REDACTION_SCAN_CHARS = PREVIEW_MAX_CHARS * 16;

/** Summarize any value into `<key>Bytes` + `<key>Preview` (≤200 chars). */
function summarizeEntry(out: Record<string, unknown>, key: string, value: unknown): void {
  const raw = asText(value);
  // Redact BEFORE truncating: cutting first can leave a secret's prefix too short for the pattern
  // (a key split at 200 chars was no longer recognizable) and ship it to disk. Only a bounded prefix
  // is scanned — the rest is discarded by the cut anyway.
  const text = redactSecrets(boundForRedaction(raw, PREVIEW_REDACTION_SCAN_CHARS));
  out[`${key}Bytes`] = utf8ByteLength(raw);
  // `sliceAtCodePoint`, not a bare `slice`: a cut between the halves of an astral character writes a
  // lone surrogate into the JSONL line.
  out[`${key}Preview`] = text.length > PREVIEW_MAX_CHARS ? sliceAtCodePoint(text, PREVIEW_MAX_CHARS) : text;
}

/**
 * Reduce an event payload (or a diagnostic's `details`) into log-safe `data`:
 * - drops the redundant `eventType` (already expressed by the message);
 * - known-large payload fields and unknown objects become `{field}Bytes` + `{field}Preview`;
 * - scalar observability fields (bytes/tokens/ms/ids/names/counts/…) pass through;
 * - long unmatched strings are summarized; kept strings are hard-capped.
 */
export function summarizePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "eventType") continue;

    if (PAYLOAD_KEYS.has(key)) {
      // Normalize payload field names: tool_input→input, tool_output→output.
      const name = key === "tool_input" ? "input" : key === "tool_output" || key === "tool_result" ? "output" : key;
      summarizeEntry(out, name, value);
      continue;
    }

    if (value !== null && typeof value === "object") {
      summarizeEntry(out, key, value);
      continue;
    }

    if (typeof value === "string") {
      if (value.length <= KEEP_STRING_MAX_CHARS || KEEP_FIELD_RE.test(key)) {
        // Redact before the hard cap: a credential sliced by the cap is unrecognizable to the
        // patterns, and the seam's later redaction only sees the already-cut text.
        const scan =
          value.length > KEEP_STRING_HARD_MAX_CHARS * 8 ? value.slice(0, KEEP_STRING_HARD_MAX_CHARS * 8) : value;
        out[key] = truncateText(redactSecrets(scan), KEEP_STRING_HARD_MAX_CHARS);
      } else {
        summarizeEntry(out, key, value);
      }
      continue;
    }

    out[key] = value;
  }
  return out;
}
