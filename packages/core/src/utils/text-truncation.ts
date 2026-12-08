/**
 * Character-bounded truncation with an omission marker — the one definition.
 *
 * The `text.length > n ? text.slice(0, n) + "..." : text` shape had been rewritten at ~20 call
 * sites, and the marker budget was hand-computed at each: some callers reserved three characters
 * (`slice(0, 57)` for a requested width of 60) and others did not (`slice(0, 60)`), so two callers
 * asking for "the same" width disagreed by a marker's length. The budget lives here once.
 */

/** The default omission marker. */
export const OMISSION_MARKER = "...";

/**
 * The `[... N chars truncated]` notice appended when a segment was clipped.
 *
 * Three compaction paths wrote the same sentence and computed the lost count themselves; one
 * definition keeps the wording and the count in step (and the subagent prompt that names the marker
 * cannot drift from it).
 */
export function appendTruncationMarker(text: string, kept: string): string {
  return `${kept}\n[... ${text.length - kept.length} chars truncated]`;
}

/**
 * `text.slice(0, end)` that never splits a surrogate pair.
 *
 * A cut between the halves of an astral character (an emoji, a rare CJK glyph) leaves a lone
 * surrogate: valid JS, invalid UTF-8 on the wire, and some providers reject the request or replace it
 * with U+FFFD. Truncation is where that happens, so the guard lives here rather than at each call site.
 */
export function sliceAtCodePoint(text: string, end: number): string {
  if (end <= 0) return "";
  if (end >= text.length) return text;
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, end - 1) : text.slice(0, end);
}

export interface TruncateTextOptions {
  /** Marker appended when truncation occurs. Defaults to {@link OMISSION_MARKER}. */
  marker?: string;
}

/**
 * Truncate `text` to at most `maxLength` characters **including** the marker.
 *
 * The marker is reserved from the budget, so the returned string is never longer than `maxLength`
 * and two callers that pass the same width produce the same-length result.
 *
 * @example truncateText("abcdef", 5) // "ab..."
 */
export function truncateText(text: string, maxLength: number, options: TruncateTextOptions = {}): string {
  const marker = options.marker ?? OMISSION_MARKER;
  if (text.length <= maxLength) return text;
  const keep = Math.max(0, maxLength - marker.length);
  return sliceAtCodePoint(text, keep) + marker;
}
