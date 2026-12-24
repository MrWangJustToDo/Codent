/**
 * Extract assistant text and task-summary stream helpers from UIMessage snapshots.
 */

import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";

import { isToolPart } from "./message-parts.js";

import type { UIMessage } from "@tanstack/ai";

type MessagePart = UIMessage["parts"][number];

/**
 * Text/thinking readers in one parameterized pair.
 *
 * `raw` exists for streaming length tracking: trim drops trailing newlines mid-stream and makes
 * lengths non-monotonic, which previously cleared the parent task stdout window and flickered the
 * "… N lines hidden above" indicator. Four near-identical getters plus two joiners used to encode
 * that one distinction.
 */
function partText(part: MessagePart, raw: boolean): string {
  if (part.type !== "text") return "";
  const content = part.content ?? "";
  return raw ? content : content.trim();
}

function partThinking(part: MessagePart, raw: boolean): string {
  if (part.type !== "thinking") return "";
  const content = part.content ?? "";
  return raw ? content : content.trim();
}

function joinParts(parts: MessagePart[], pick: (part: MessagePart, raw: boolean) => string, raw: boolean): string {
  const values: string[] = [];
  for (const part of parts) {
    const value = pick(part, raw);
    if (value.length > 0) values.push(value);
  }
  return values.join("\n");
}

/** Join a segment's text, falling back to its thinking; `raw` keeps lengths monotonic. */
function joinSegment(parts: MessagePart[], options: { raw?: boolean } = {}): string {
  const raw = options.raw === true;
  const text = joinParts(parts, partText, raw);
  if (text.length > 0) return raw ? text : text.trim();

  const thinking = joinParts(parts, partThinking, raw);
  return raw ? thinking : thinking.trim();
}

function splitByToolBoundaries(parts: MessagePart[]): MessagePart[][] {
  const segments: MessagePart[][] = [];
  let current: MessagePart[] = [];

  for (const part of parts) {
    if (isToolPart(part)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      segments.push([part]);
      continue;
    }
    current.push(part);
  }

  if (current.length > 0) segments.push(current);
  return segments;
}

/** Split assistant parts into per-step segments at tool-call / tool-result boundaries. */
export function splitStepSegments(parts: MessagePart[]): MessagePart[][] {
  return splitByToolBoundaries(parts);
}

function segmentHasTool(parts: MessagePart[]): boolean {
  return parts.some((part) => isToolPart(part));
}

function getLastAssistantMessage(messages: UIMessage[]): UIMessage | undefined {
  return [...messages].reverse().find((message) => message.role === "assistant");
}

/** The provider's answer-item phase for the reply (OpenAI Responses). */
const FINAL_ANSWER_PHASE = "final_answer";
const COMMENTARY_PHASE = "commentary";

/** One provider answer item as recorded on `metadata.tanstack.responseItems`. */
interface ResponseItemPhase {
  phase?: string;
  textLength: number;
}

/**
 * The item phases / lengths the Responses adapter recorded on the message, or `undefined` when the
 * provider reported none or the shape cannot be trusted.
 */
function responseItemPhases(message: UIMessage): ResponseItemPhase[] | undefined {
  const metadata = message.metadata as { tanstack?: { responseItems?: unknown } } | undefined;
  const items = metadata?.tanstack?.responseItems;
  if (!Array.isArray(items) || items.length === 0) return undefined;

  const entries: ResponseItemPhase[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) return undefined;
    const record = item as { phase?: unknown; textLength?: unknown };
    if (typeof record.textLength !== "number" || !Number.isSafeInteger(record.textLength) || record.textLength < 0) {
      return undefined;
    }
    entries.push({
      ...(typeof record.phase === "string" ? { phase: record.phase } : {}),
      textLength: record.textLength,
    });
  }
  return entries;
}

/**
 * Drop only explicit Responses commentary inside the already-selected step. Item lengths use
 * UTF-16 offsets over all message text, so intersect them with that step's range instead of
 * letting an earlier final_answer bypass a tool boundary. Without a nonblank final answer in
 * the step, or when alignment is uncertain, retain the ordinary step text unchanged.
 */
function textWithoutCommentary(message: UIMessage, startPart: number, endPart: number): string | undefined {
  const items = responseItemPhases(message);
  if (!items?.some((item) => item.phase === COMMENTARY_PHASE && item.textLength > 0)) return undefined;

  const parts = message.parts.map((part) => partText(part, true));
  const lengthThrough = (end: number): number => parts.slice(0, end).reduce((sum, text) => sum + text.length, 0);
  const raw = parts.join("");
  const total = items.reduce((sum, item) => sum + item.textLength, 0);
  const extra = raw.length - total;
  // The adapter may leave a separate leading blank text part that the provider did not count.
  // Do not infer an offset from arbitrary extra text or whitespace inside a nonblank part.
  let cursor = 0;
  if (extra > 0) {
    for (const part of parts) {
      if (part.trim() || cursor === extra) break;
      cursor += part.length;
    }
  }
  if (cursor !== extra) return undefined;

  const start = lengthThrough(startPart);
  const end = lengthThrough(endPart);
  const spans: string[] = [];
  let hasFinalAnswer = false;
  let removedCommentary = false;
  for (const item of items) {
    const from = Math.max(start, cursor);
    cursor += item.textLength;
    const to = Math.min(end, cursor);
    if (from >= to) continue;
    if (item.phase === COMMENTARY_PHASE) {
      removedCommentary = true;
      continue;
    }
    const span = raw.slice(from, to);
    if (item.phase === FINAL_ANSWER_PHASE && span.trim()) hasFinalAnswer = true;
    spans.push(span);
  }
  return hasFinalAnswer && removedCommentary ? spans.join("").trim() : undefined;
}

/** Tracks whether {@link BUILTIN_TOOL_NAMES.beginSummary} has unlocked summary streaming. */
export interface TaskSummaryStreamState {
  summaryPhaseUnlocked: boolean;
}

/**
 * Text from the last text-only step (final summary), excluding exploration narration
 * from earlier steps that also had leading text before tool calls.
 *
 * When {@link BUILTIN_TOOL_NAMES.beginSummary} was called, only text **after** that tool is used
 * (matches the explore subagent contract). Summary callers can opt out of provider commentary;
 * ordinary consumers (e.g. plan completion markers) still receive the complete selected step.
 */
export function extractAssistantText(messages: UIMessage[], options: { omitCommentary?: boolean } = {}): string {
  const lastAssistant = getLastAssistantMessage(messages);
  if (!lastAssistant) return "";

  const beginSummaryIndex = lastAssistant.parts.findIndex(
    (part) => part.type === "tool-call" && "name" in part && part.name === BUILTIN_TOOL_NAMES.beginSummary
  );
  const scopedParts = beginSummaryIndex >= 0 ? lastAssistant.parts.slice(beginSummaryIndex + 1) : lastAssistant.parts;

  const segments = splitStepSegments(scopedParts);
  let endPart = lastAssistant.parts.length;
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i]!;
    const startPart = endPart - segment.length;
    if (!segmentHasTool(segment)) {
      const text = joinSegment(segment);
      if (text) {
        return (options.omitCommentary ? textWithoutCommentary(lastAssistant, startPart, endPart) : undefined) ?? text;
      }
    }
    endPart = startPart;
  }

  const lastText = [...scopedParts].reverse().find((part) => part.type === "text");
  if (lastText) return partText(lastText, false);

  const lastThinking = [...scopedParts].reverse().find((part) => part.type === "thinking");
  return lastThinking ? partThinking(lastThinking, false) : "";
}
