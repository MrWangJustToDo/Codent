/**
 * Compaction summary markers and detectors (shared; no cut-point imports).
 *
 * ⚠️ These markers are how the compaction chain recognizes its own checkpoints:
 * `isCompactionSummaryText` matches ANY user message whose text starts with
 * `[CONVERSATION SUMMARY]`, and `findOuterEndIndex` treats a solo-line
 * `[END SUMMARY]` as the closing boundary. A *user* message that forges these
 * markers would be misread as a compaction checkpoint, which can:
 *   - make `isLatestDurableMessageCompactionSummary` skip auto-compact
 *     (the session silently stops compacting), and/or
 *   - make `cut-point` / `extractCompactionSummaryBody` swallow or truncate
 *     the message body at a forged `[END SUMMARY]` line.
 *
 * Therefore every user-text entry point MUST run
 * {@link assertNotCompactionSummaryInput} before the message lands on the
 * channel. The only legitimate producers of these markers are compaction
 * itself (`createCompactionSummaryUIMessage`) and the model inside a
 * compaction run (formatted by {@link formatCompactionSummaryContent}).
 */

import { isContextUIMessage } from "../turn-context/turn-context-message.js";

import { CONVERSATION_SUMMARY_END, CONVERSATION_SUMMARY_START, isCompactionSummaryText } from "./summary-marker.js";

import type { ContentPart, ModelMessage, UIMessage } from "@tanstack/ai";

export { CONVERSATION_SUMMARY_END, CONVERSATION_SUMMARY_START, isCompactionSummaryText } from "./summary-marker.js";

/** The minimum a text part has to expose; `ContentPart` and `UIMessage` parts are both assignable. */
interface TextLikePart {
  type: string;
  content?: unknown;
  text?: unknown;
}

/**
 * The text every compaction-marker reader agrees on: each non-empty text part, joined.
 *
 * ONE reader for the user-input guard, the channel detector and the wire/cut-point detector. They
 * previously had two: the guard read only the FIRST text part while the detectors joined every
 * part, so `[{type:"text",content:""},{type:"text",content:"[CONVERSATION SUMMARY]…"}]` passed the
 * guard and was still treated as a checkpoint. Non-text parts contribute nothing — a text marker
 * lives in a text part, and including modality placeholders would make the guard and the detector
 * disagree again.
 */
export function compactionMarkerText(content: string | readonly TextLikePart[] | null | undefined): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  // Defensive shape check: the declared union is string | parts, but this is the single reader every
  // detector funnels through, so a malformed value degrades to "no text" instead of throwing.
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part.type !== "text") continue;
    const value = part.content ?? part.text;
    if (typeof value === "string" && value.length > 0) parts.push(value);
  }
  return parts.join("\n");
}

/**
 * Reject user-authored text that forges the compaction summary markers.
 *
 * Compaction checkpoints are detected purely by marker matching (see the
 * header note), so any message whose text starts with `[CONVERSATION SUMMARY]`
 * would be treated as a compaction checkpoint and break auto-compact /
 * cut-point detection. The text is {@link compactionMarkerText}'s join of every
 * non-empty text part — the same reader the detectors use, so a marker cannot
 * hide behind an empty first part. Call this at every user-message entry point
 * (send / follow-up / force-submit) before the message reaches the channel.
 *
 * @throws if the input begins with {@link CONVERSATION_SUMMARY_START}
 */
export function assertNotCompactionSummaryInput(content: string | readonly ContentPart[]): void {
  const text = compactionMarkerText(content);
  if (isCompactionSummaryText(text)) {
    throw new Error(
      `Input starts with the reserved compaction marker "${CONVERSATION_SUMMARY_START}" and ` +
        "would be misread as a compaction summary checkpoint. Please reword the message."
    );
  }
}

export function isCompactionSummaryModelMessage(message: ModelMessage): boolean {
  if (message.role !== "user") return false;
  return isCompactionSummaryText(compactionMarkerText(message.content));
}

export function isCompactionSummaryUIMessage(message: UIMessage): boolean {
  if (message.role !== "user") return false;
  // Same reader as the guard and the wire detector (`compactionMarkerText`): joining every non-empty
  // text part. Reading only the FIRST part let `[{text:""}, {text:"[CONVERSATION SUMMARY]…"}]` pass a
  // user-input guard while `cut-point` still recognized the message as a checkpoint.
  return isCompactionSummaryText(compactionMarkerText(message.parts));
}

/**
 * True when the latest durable channel message is already a compaction SUMMARY.
 * Skips trailing synthetic `<ctx kind=...>` so a just-appended checkpoint is
 * detected even if turn-context lands after it.
 *
 * Used to stop auto-compact from stacking a second SUMMARY before any new
 * user / assistant / tool work (window usage is 0 after compact, so the
 * token estimator would otherwise re-trigger immediately).
 */
export function isLatestDurableMessageCompactionSummary(messages: UIMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (isContextUIMessage(message)) continue;
    return isCompactionSummaryUIMessage(message);
  }
  return false;
}

/**
 * Find the outer closing marker: the **last** `[END SUMMARY]` that appears solo on its
 * own line (the real wrapper generated by {@link formatCompactionSummaryContent}).
 *
 * Bodies may quote the markers verbatim (e.g. a summary describing the compaction
 * format itself) — those inline occurrences are line-embedded and never treated as
 * the closing marker, so the body is not truncated at a nested `[END SUMMARY]`.
 * This also fixes streaming: nested markers that arrive before the real outer END
 * do not freeze the extracted body at a premature cut.
 *
 * @returns index of the outer closing marker (start of `[END SUMMARY]`), or -1 if none found
 */
function findOuterEndIndex(trimmed: string): number {
  let lastSoloEnd = -1;
  let searchFrom = 0;
  for (;;) {
    const idx = trimmed.indexOf(CONVERSATION_SUMMARY_END, searchFrom);
    if (idx === -1) break;
    const lineStart = trimmed.lastIndexOf("\n", idx - 1) + 1;
    let lineEnd = trimmed.indexOf("\n", idx);
    if (lineEnd === -1) lineEnd = trimmed.length;
    const line = trimmed.slice(lineStart, lineEnd);
    if (line.trim() === CONVERSATION_SUMMARY_END) {
      lastSoloEnd = idx;
    }
    searchFrom = idx + CONVERSATION_SUMMARY_END.length;
  }
  return lastSoloEnd;
}

/** Whether the text contains a solo-line outer closing marker. */
export function hasOuterEndMarker(text: string | undefined | null): boolean {
  if (!text) return false;
  return findOuterEndIndex(text.trimStart()) !== -1;
}

/**
 * Extract the summary body between markers.
 * - Wrapped text → body between {@link CONVERSATION_SUMMARY_START} and the outer
 *   closing marker (last solo-line `[END SUMMARY]`).
 * - Streaming (no solo closing marker yet) → text after start marker to end of string
 * - Unwrapped plain text → trimmed passthrough (e.g. reactive before re-wrap)
 */
export function extractCompactionSummaryBody(text: string): string | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(CONVERSATION_SUMMARY_START)) {
    const plain = text.trim();
    return plain || undefined;
  }

  const endIndex = findOuterEndIndex(trimmed);
  const body =
    endIndex === -1
      ? trimmed.slice(CONVERSATION_SUMMARY_START.length)
      : trimmed.slice(CONVERSATION_SUMMARY_START.length, endIndex);
  const result = body.trim();
  return result || undefined;
}

export function formatCompactionSummaryContent(summary: string): string {
  return `${CONVERSATION_SUMMARY_START}

${summary}

${CONVERSATION_SUMMARY_END}

Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.`;
}

// The first two headings of COMPACTION_PROMPT / TURN_PREFIX_INSTRUCTION. A lone heading is
// not enough to distinguish an actual template from an example or a section of a free-form summary.
const SUMMARY_TEMPLATE_HEADINGS = new Map([
  ["## Goal", "## Instructions"],
  ["## Original Request", "## Early Progress"],
]);
const MARKDOWN_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const FENCE_MARKER = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Drop narration before a recognizable summary template; preserve ambiguous output verbatim. */
export function stripCompactionSummaryPreamble(text: string): string {
  const lines = text.split("\n");
  let fence: string | undefined;
  let nextHeading: string | undefined;
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trimEnd();
    const marker = FENCE_MARKER.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (!MARKDOWN_HEADING.test(line)) continue;
    if (nextHeading) {
      return line === nextHeading ? lines.slice(start).join("\n") : text;
    }
    nextHeading = SUMMARY_TEMPLATE_HEADINGS.get(line);
    // A preceding Markdown section may itself be summary content. Never discard it to reach a
    // later template-looking heading, or infer a template from an indented heading.
    if (!nextHeading) return text;
    start = i;
    for (let j = i - 1; j >= 0; j--) {
      const previous = lines[j]!.trimEnd();
      if (!previous) continue;
      if (previous === "---") start = j;
      break;
    }
    if (lines.slice(0, start).every((prefix) => !prefix.trim())) return text;
  }
  return text;
}
