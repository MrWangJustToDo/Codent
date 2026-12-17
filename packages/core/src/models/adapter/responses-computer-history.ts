import { isContentPartArray } from "@tanstack/ai";

import { isRecord } from "../../utils/is-record.js";
import { nativeComputerCallIds } from "../../utils/native-computer-history.js";
import { resolveContentParts } from "../../utils/stringified-content-parts.js";

import type { ModelMessage } from "@tanstack/ai";
import type { ResponseInput } from "openai/resources/responses/responses";

function hasImageSource(part: unknown): boolean {
  return (
    isRecord(part) &&
    part.type === "image" &&
    isRecord(part.source) &&
    typeof part.source.value === "string" &&
    part.source.value.length > 0
  );
}

function resultText(message: ModelMessage): string {
  const parts = resolveContentParts(message.content)?.parts;
  if (!parts) return typeof message.content === "string" ? message.content : "No text result";
  return parts
    .flatMap((part) => {
      if (!isRecord(part) || part.type !== "text") return [];
      const text = part.content ?? part.text;
      return typeof text === "string" ? [text] : [];
    })
    .join("\n");
}

/**
 * Project native results for Responses replay without changing durable history or repeating input.
 * Missing observations become text after their entire tool batch, keeping parallel results adjacent.
 * Reasoning insertions follow their original messages when the projection changes message indexes.
 */
export function repairComputerHistory(
  messages: ModelMessage[],
  insertBefore?: ReadonlyMap<number, ResponseInput>
): { messages: ModelMessage[]; insertBefore?: ReadonlyMap<number, ResponseInput> } {
  const native = nativeComputerCallIds(messages);
  const normalized = new Map<ModelMessage, ModelMessage>();
  const missing = new Set<string>();
  const calls = new Map(
    messages.flatMap((message) => (message.toolCalls ?? []).map((call) => [call.id, call] as const))
  );
  for (const message of messages) {
    if (message.role !== "tool" || !message.toolCallId || !native.has(message.toolCallId)) continue;
    const resolved = resolveContentParts(message.content);
    const parts = resolved?.parts.filter((part) => !isRecord(part) || part.type !== "image" || hasImageSource(part));
    const hasImage = parts && isContentPartArray(parts) && parts.some(hasImageSource);
    if (!hasImage || message.error !== undefined) missing.add(message.toolCallId);
    else if (resolved?.stringified || parts.length !== resolved?.parts.length)
      normalized.set(message, { ...message, content: parts });
  }
  if (missing.size === 0 && normalized.size === 0) return { messages, insertBefore };

  const projected: ModelMessage[] = [];
  const indexes = new Map<number, number>();
  const notes: string[] = [];
  const flushNotes = () => {
    if (notes.length > 0) projected.push({ role: "user", content: notes.splice(0).join("\n\n") });
  };
  for (const [index, message] of messages.entries()) {
    if (message.role !== "tool") flushNotes();
    indexes.set(index, projected.length);
    if (message.role === "tool" && message.toolCallId && missing.has(message.toolCallId)) {
      notes.push(
        `Computer call ${message.toolCallId} has no usable screenshot or returned an error. Its actions may already have executed. ` +
          `Do not repeat them automatically. Obtain a fresh screenshot before deciding what to do next. ` +
          `Recorded call: ${calls.get(message.toolCallId)?.function.arguments ?? "unavailable"}. ` +
          `Recorded result: ${resultText(message)}${message.error !== undefined ? ` Error: ${message.error}` : ""}`
      );
      continue;
    }
    if (message.toolCalls?.some((call) => missing.has(call.id))) {
      projected.push({ ...message, toolCalls: message.toolCalls.filter((call) => !missing.has(call.id)) });
    } else projected.push(normalized.get(message) ?? message);
  }
  flushNotes();
  indexes.set(messages.length, projected.length);
  const projectedInsertions = insertBefore ? new Map<number, ResponseInput>() : undefined;
  for (const [index, items] of insertBefore ?? []) {
    const target = indexes.get(index) ?? projected.length;
    projectedInsertions!.set(target, [...(projectedInsertions!.get(target) ?? []), ...items]);
  }
  return { messages: projected, insertBefore: projectedInsertions };
}
