/**
 * A provider tool-call id is request-scoped, so one transcript can hold several calls sharing it
 * (`call_0` in every turn of an OpenAI-compatible stream).
 *
 * The SDK's updater matches the FIRST part in EVERY message: answering a reused id overwrote a
 * previous turn's result and left the live call unanswered. These helpers are the one rule for
 * "settle/write the LAST call", shared by the result write, the display write and the ready-check —
 * three readers that must agree about which call is the live one.
 */

import { normalizeToolResult } from "@tanstack/ai";

import type { ToolDisplayPayload } from "../tools/presentation/types.js";

/** Structural view of a tool-call part for the display patchers (UI parts carry extra fields). */
export interface PatchableToolCallPart {
  type?: string;
  id?: string;
  name?: string;
  state?: string;
  output?: unknown;
  arguments?: unknown;
  input?: unknown;
  display?: ToolDisplayPayload;
}

export interface PatchableMessage {
  parts?: PatchableToolCallPart[];
}

export interface PatchableToolResultPart extends PatchableToolCallPart {
  toolCallId?: string;
  content?: unknown;
  error?: string;
}

/** Count every tool-call part carrying this provider id (occurrences across the transcript). */
export function countToolCallOccurrences(messages: readonly PatchableMessage[], toolCallId: string): number {
  let count = 0;
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (part?.type === "tool-call" && part.id === toolCallId) count += 1;
    }
  }
  return count;
}

/** Locate the nth (0-based) tool-call part carrying `toolCallId`, in transcript order. */
export function findToolCallOccurrence(
  messages: readonly PatchableMessage[],
  toolCallId: string,
  occurrence: number
): { messageIndex: number; partIndex: number } | undefined {
  if (!Number.isInteger(occurrence) || occurrence < 0) return undefined;
  let seen = 0;
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const parts = messages[messageIndex]?.parts ?? [];
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex];
      if (part?.type !== "tool-call" || part.id !== toolCallId) continue;
      if (seen === occurrence) return { messageIndex, partIndex };
      seen += 1;
    }
  }
  return undefined;
}

/** True when more than one part carries this tool-call id (a reused provider id). */
export function hasDuplicateToolCall(messages: readonly PatchableMessage[], toolCallId: string): boolean {
  return countToolCallOccurrences(messages, toolCallId) > 1;
}

/**
 * Pair every `tool-call` occurrence in `parts` with its own `tool-result` occurrence.
 *
 * Position alone is ambiguous for partial duplicates (a legacy wire could append the only result
 * after all calls; our own writer inserts a result immediately after its call). Three signals make
 * the mapping deterministic without adding fields to the UIMessage/provider shape:
 *
 * 1. a complete set (results >= calls) pairs by ordinal — both legacy layouts and the adjacency
 *    layout our writer maintains order results the same as calls;
 * 2. for a partial set, a settled call (`output !== undefined`) immediately followed by a result
 *    claims it, then the remaining settled calls take the remaining results in order — this
 *    distinguishes "result appended at end for c0" from "result inserted after settled c1";
 * 3. unmatched calls finally claim an immediately-following result, and any leftovers pair by
 *    order as the legacy fallback.
 *
 * Returns a map from call part index to result part index.
 */
function pairedResultMap(parts: readonly PatchableToolCallPart[], toolCallId: string): Map<number, number> {
  const calls: number[] = [];
  const results: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part?.type === "tool-call" && part.id === toolCallId) calls.push(i);
    else if (part?.type === "tool-result" && (part as PatchableToolResultPart).toolCallId === toolCallId) {
      results.push(i);
    }
  }
  const mapping = new Map<number, number>();
  if (calls.length === 0 || results.length === 0) return mapping;

  if (results.length >= calls.length) {
    for (let j = 0; j < calls.length; j += 1) mapping.set(calls[j]!, results[j]!);
    return mapping;
  }

  const claimedResults = new Set<number>();
  const claim = (callIndex: number, resultIndex: number): void => {
    if (mapping.has(callIndex) || claimedResults.has(resultIndex)) return;
    mapping.set(callIndex, resultIndex);
    claimedResults.add(resultIndex);
  };
  const resultFollowsCall = (callIndex: number): number | undefined => {
    const next = parts[callIndex + 1] as PatchableToolResultPart | undefined;
    return next?.type === "tool-result" && next.toolCallId === toolCallId ? callIndex + 1 : undefined;
  };

  // 1. A SETTLED call (it carries its own output) with its result placed directly after it.
  for (const callIndex of calls) {
    if (parts[callIndex]?.output === undefined) continue;
    const after = resultFollowsCall(callIndex);
    if (after !== undefined) claim(callIndex, after);
  }
  // 2. Remaining settled calls claim the remaining results in order (legacy appended layout).
  for (const callIndex of calls) {
    if (mapping.has(callIndex) || parts[callIndex]?.output === undefined) continue;
    const remaining = results.filter((resultIndex) => !claimedResults.has(resultIndex));
    if (remaining.length === 0) break;
    claim(callIndex, remaining[0]!);
  }
  // 3. Calls without an output signal (e.g. cancellation before the call part was written).
  for (const callIndex of calls) {
    if (mapping.has(callIndex)) continue;
    const after = resultFollowsCall(callIndex);
    if (after !== undefined) claim(callIndex, after);
  }
  // 4. Legacy fallback: pair whatever remains in order.
  const unclaimedCalls = calls.filter((callIndex) => !mapping.has(callIndex));
  const unclaimedResults = results.filter((resultIndex) => !claimedResults.has(resultIndex));
  for (let j = 0; j < Math.min(unclaimedCalls.length, unclaimedResults.length); j += 1) {
    claim(unclaimedCalls[j]!, unclaimedResults[j]!);
  }
  return mapping;
}

/**
 * The tool-result paired with a tool call, scoped to the SAME message and occurrence.
 *
 * A message may carry several calls sharing one provider id; each has its own paired result. Taking
 * the first result with the id (`findIndex`) updated the wrong pair whenever the same id repeated,
 * and assuming result order equals call order lost a result when occurrences settled out of order.
 */
export function pairedResultIndex(
  parts: readonly PatchableToolCallPart[],
  toolCallId: string,
  callPartIndex: number
): number {
  return pairedResultMap(parts, toolCallId).get(callPartIndex) ?? -1;
}

/**
 * Update the paired result for one call occurrence, or insert it directly after that call part.
 *
 * Shared by every writer (UI result attach, restore/cancel settlement) so missing-result insertion
 * and existing-result lookup always follow the same occurrence pairing. Inserts immediately after
 * the call so the result order stays aligned with call order regardless of settlement order.
 * Returns the result's index in `parts` after the write.
 */
export function upsertPairedResult(
  parts: PatchableToolCallPart[],
  toolCallId: string,
  callPartIndex: number,
  build: (existing: PatchableToolResultPart | undefined) => PatchableToolCallPart
): number {
  const mapping = pairedResultMap(parts, toolCallId);
  const existingIndex = mapping.get(callPartIndex) ?? -1;
  const existing = existingIndex >= 0 ? (parts[existingIndex] as PatchableToolResultPart | undefined) : undefined;
  const resultPart = build(existing);
  if (existingIndex >= 0) {
    parts[existingIndex] = resultPart;
    return existingIndex;
  }
  // Preserve result order aligned with call order: stay after any earlier call's result and before
  // any later call's result, while preferring the slot directly after this call part.
  let insertAt = callPartIndex + 1;
  for (const [mappedCallIndex, mappedResultIndex] of mapping) {
    if (mappedCallIndex < callPartIndex) insertAt = Math.max(insertAt, mappedResultIndex + 1);
  }
  for (const [mappedCallIndex, mappedResultIndex] of mapping) {
    if (mappedCallIndex > callPartIndex) insertAt = Math.min(insertAt, mappedResultIndex);
  }
  if (insertAt < callPartIndex + 1) insertAt = callPartIndex + 1;
  parts.splice(insertAt, 0, resultPart);
  return insertAt;
}

/** Patch the LAST part carrying `toolCallId` (the live call when provider ids are reused). */
export function patchLastToolCall<M extends PatchableMessage>(
  messages: M[],
  toolCallId: string,
  patch: Record<string, unknown>
): M[] | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const parts = messages[i]?.parts;
    if (!parts?.length) continue;
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j];
      if (part?.type !== "tool-call" || part.id !== toolCallId) continue;
      const nextParts = [...parts];
      nextParts[j] = { ...part, ...patch } as PatchableToolCallPart;
      const next = [...messages];
      next[i] = { ...messages[i], parts: nextParts } as M;
      return next;
    }
  }
  return null;
}

function attachResultAtPosition<M extends PatchableMessage>(
  messages: M[],
  messageIndex: number,
  partIndex: number,
  toolCallId: string,
  output: unknown,
  error?: string,
  display?: PatchableToolCallPart["display"]
): M[] {
  const message = messages[messageIndex]!;
  const parts = [...(message.parts ?? [])];
  const call = parts[partIndex]!;
  const content = normalizeToolResult(output);
  // Pair the existing result BEFORE marking the call settled: call-part `output` is one of the
  // occurrence signals, and writing it first would erase which call the result belongs to.
  // Mirror the SDK's `updateToolResultPart`: an EXISTING result keeps the fields this function does
  // not own (`name`, `id`, `metadata`) and the new state replaces the rest — including clearing a
  // stale `error` when the call now succeeds.
  upsertPairedResult(parts, toolCallId, partIndex, (existing) => {
    const resultPart = {
      ...(existing ?? {}),
      type: "tool-result",
      toolCallId,
      content,
      state: error ? "error" : "complete",
    } as unknown as Record<string, unknown>;
    if (error) resultPart.error = error;
    else delete resultPart.error;
    // A CONTROL outcome left on metadata outlives the result it described. The SDK strips it whenever
    // the result completes without a new outcome (`withoutStaleToolResultOutcome`), because the wire
    // reader treats `metadata.tanstack.toolResultOutcome` as the verdict — a kept `"denied"` would make
    // a now-complete result project as an error. Same rule, same place.
    if (!error) {
      const metadata = (resultPart as { metadata?: Record<string, unknown> }).metadata;
      const tanstack = metadata?.tanstack as Record<string, unknown> | undefined;
      if (metadata && tanstack && "toolResultOutcome" in tanstack) {
        const { toolResultOutcome: _staleOutcome, ...restTanstack } = tanstack;
        const nextMetadata = { ...metadata };
        if (Object.keys(restTanstack).length > 0) nextMetadata.tanstack = restTanstack;
        else delete nextMetadata.tanstack;
        if (Object.keys(nextMetadata).length > 0) resultPart.metadata = nextMetadata;
        else delete resultPart.metadata;
      }
    }
    return resultPart as unknown as PatchableToolCallPart;
  });
  // The helper only inserts after this call part (never before), so `partIndex` still addresses it.
  parts[partIndex] = {
    ...call,
    output: error ? { error } : output,
    state: error ? "error" : "complete",
    ...(display !== undefined ? { display } : {}),
  };

  const next = [...messages];
  next[messageIndex] = { ...message, parts } as M;
  return next;
}

/**
 * Settle the LAST call carrying `toolCallId`, in the message that owns it.
 *
 * Mirrors both halves of the SDK's `addToolResult`: the call's `state`/`output` and a `tool-result`
 * part in the SAME message (the model wire reads `tool-result`; a call-only patch would settle the
 * UI and leave the model without an answer).
 */
export function attachResultToLastCall<M extends PatchableMessage>(
  messages: M[],
  toolCallId: string,
  output: unknown,
  error?: string
): M[] | null {
  let messageIndex = -1;
  let partIndex = -1;
  for (let i = messages.length - 1; i >= 0 && messageIndex < 0; i--) {
    const parts = messages[i]?.parts;
    if (!parts?.length) continue;
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j];
      if (part?.type === "tool-call" && part.id === toolCallId) {
        messageIndex = i;
        partIndex = j;
        break;
      }
    }
  }
  if (messageIndex < 0) return null;
  return attachResultAtPosition(messages, messageIndex, partIndex, toolCallId, output, error);
}

/**
 * Settle a SPECIFIC occurrence of a reused provider tool-call id (0-based, in transcript order).
 *
 * `attachResultToLastCall` is the live-call rule; an asynchronous background settlement may belong
 * to an OLDER invocation while a newer part with the same id already exists, so it must target its
 * own occurrence instead of the newest part.
 */
export function attachResultAtOccurrence<M extends PatchableMessage>(
  messages: M[],
  toolCallId: string,
  occurrence: number,
  output: unknown,
  error?: string,
  options?: { display?: PatchableToolCallPart["display"] }
): M[] | null {
  const position = findToolCallOccurrence(messages, toolCallId, occurrence);
  if (!position) return null;
  return attachResultAtPosition(
    messages,
    position.messageIndex,
    position.partIndex,
    toolCallId,
    output,
    error,
    options?.display
  );
}
