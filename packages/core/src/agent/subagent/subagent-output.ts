/**
 * Subagent output truncation.
 *
 * The terminal notices (stop / failure) live with the reason vocabulary in
 * `subagent-stop-reason.ts`; this module is only about the summary's length.
 */

import { sliceAtCodePoint } from "../../utils/text-truncation.js";

/** Sentinel output for a run with no assistant summary. */
export const EMPTY_SUMMARY = "(no summary)";

/**
 * Truncates summary to max length with notice.
 */
export const truncateSummary = (summary: string, maxLength: number): { summary: string; truncated: boolean } => {
  // Required at the type level; a JS/embedded caller can still omit it. Fail loudly instead of
  // returning "" with a "truncated at undefined characters" notice.
  if (typeof maxLength !== "number" || Number.isNaN(maxLength) || maxLength < 0) {
    throw new Error(`truncateSummary: maxLength must be a number >= 0 (got ${String(maxLength)})`);
  }
  if (summary.length <= maxLength) {
    return { summary, truncated: false };
  }

  const truncated = sliceAtCodePoint(summary, maxLength);
  const notice = `\n\n[Summary truncated at ${maxLength} characters]`;

  return {
    summary: truncated + notice,
    truncated: true,
  };
};
