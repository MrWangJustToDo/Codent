import { isSyntheticCancelOutput, syntheticCancelMessage } from "../../../runtime-types/abort.js";
import { formatExtensionDeniedOutput, isExtensionDeniedOutput } from "../../../runtime-types/tool-denial.js";
import { isBareToolErrorResult, isPendingToolExecutionResult } from "../../../runtime-types/tool-error.js";
import { interruptedToolMessage, isInterruptedToolOutput } from "../../../runtime-types/tool-truncation.js";
import { pairToolResults } from "../tool-call-pairing.js";

import { formatToolErrorForModel, normalizeModelToolContent, parseToolMessageOutput } from "./parse-tool-message.js";
import { toolCompactCacheKey, type ToolCompactCache, type ToolCompactCacheEntry } from "./tool-compact-cache.js";

import type { ToModelOutputRegistry } from "./types.js";
import type { CompactionConfig } from "../types.js";
import type { ContentPart, ModelMessage } from "@tanstack/ai";

// ============================================================================
// Types
// ============================================================================

export interface ApplyToolCompactOptions {
  /** Reserved for future tool-compact options; currently unused. */
  config?: Partial<CompactionConfig>;
  registry: Pick<ToModelOutputRegistry, "get">;
  cache: ToolCompactCache;
  /**
   * Report a tool whose `toModelOutput` (or a `registerToolOutputDecorator` chained onto it) threw.
   *
   * A formatter is arbitrary host code; without this the throw escaped `onConfig` and failed every
   * model call of the session. The raw result is used instead and cached, so the wire stays stable.
   */
  onProjectionError?: (toolName: string, error: unknown) => void;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * A denied approval placeholder (`{ approved: false }`) is not a tool output. Kept as a predicate
 * rather than an `@ts-ignore` on `rawOutput.approved` — the payload is `unknown`, and this branch is
 * load-bearing (compacting the placeholder away makes TanStack skip the approval gate).
 */
function isDeniedToolResult(output: unknown): output is { approved: false } {
  return typeof output === "object" && output !== null && (output as Record<string, unknown>).approved === false;
}

/**
 * Provenance marker for a tool message whose string content is already the projection's output.
 *
 * `isProjectedModelContent` cannot tell a projected string from a raw payload string on its own:
 * every string is treated as "already projected" by the formatter guard, while `applyToolCompact`
 * normally parses a raw string content as JSON before calling the formatter. If the formatter's
 * output is itself valid JSON (an LSP hover body, a JSON-returning formatter, or a quoted text),
 * feeding that projected message back through `applyToolCompact` on a cache miss would parse and
 * re-project it as though it were raw output — changing whitespace, losing quoting, or reading
 * fields off a primitive.
 *
 * The marker lives under the TanStack metadata namespace (`metadata.tanstack.codentToolCompact`)
 * with a content fingerprint. It is wire-only (never written to the channel), survives
 * structuredClone/received transcripts, and is valid only while the message's current string
 * content still matches the fingerprint — replacing the content (e.g. a message transformer or a
 * restored wire) invalidates the marker and forces a fresh projection. A cold cache still
 * recognizes a valid marker because it carries the fingerprint itself.
 */
const TOOL_COMPACT_PROVENANCE_KEY = "codentToolCompact";
const TOOL_COMPACT_PROVENANCE_VERSION = 1;

interface ToolCompactProvenance {
  version: number;
  contentFingerprint: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Full-string fingerprint (two independent FNV-style 32-bit mixes + length). */
function contentFingerprint(content: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  return `${content.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

function hasProjectedProvenanceEntry(message: ModelMessage): boolean {
  const metadata = (message as { metadata?: unknown }).metadata;
  if (!isPlainRecord(metadata)) return false;
  const tanstack = metadata.tanstack;
  if (!isPlainRecord(tanstack)) return false;
  return Object.prototype.hasOwnProperty.call(tanstack, TOOL_COMPACT_PROVENANCE_KEY);
}

function readProjectedProvenance(message: ModelMessage): ToolCompactProvenance | undefined {
  const metadata = (message as { metadata?: unknown }).metadata;
  if (!isPlainRecord(metadata)) return undefined;
  const tanstack = metadata.tanstack;
  if (!isPlainRecord(tanstack)) return undefined;
  const value = tanstack[TOOL_COMPACT_PROVENANCE_KEY];
  if (!isPlainRecord(value)) return undefined;
  if (value.version !== TOOL_COMPACT_PROVENANCE_VERSION || typeof value.contentFingerprint !== "string") {
    return undefined;
  }
  return { version: value.version, contentFingerprint: value.contentFingerprint };
}

/** Whether this message's string content is the projection described by a CURRENT marker. */
function isMarkedProjectedToolMessage(message: ModelMessage): boolean {
  if (typeof message.content !== "string") return false;
  const provenance = readProjectedProvenance(message);
  return provenance !== undefined && provenance.contentFingerprint === contentFingerprint(message.content);
}

/** Mark a projected string-content message without mutating the input message or its metadata. */
function markProjectedToolMessage(message: ModelMessage, content: string): ModelMessage {
  const messageMetadata = (message as { metadata?: unknown }).metadata;
  const metadata: Record<string, unknown> = isPlainRecord(messageMetadata) ? messageMetadata : {};
  const tanstack: Record<string, unknown> = isPlainRecord(metadata.tanstack)
    ? (metadata.tanstack as Record<string, unknown>)
    : {};
  return {
    ...message,
    metadata: {
      ...metadata,
      tanstack: {
        ...tanstack,
        [TOOL_COMPACT_PROVENANCE_KEY]: {
          version: TOOL_COMPACT_PROVENANCE_VERSION,
          contentFingerprint: contentFingerprint(content),
        },
      },
    },
  } as ModelMessage;
}

/** Drop a stale/invalid marker without touching any other metadata. */
function stripProjectedProvenance(message: ModelMessage): ModelMessage {
  const metadata = (message as { metadata?: unknown }).metadata;
  if (!isPlainRecord(metadata)) return message;
  const tanstack = metadata.tanstack;
  if (!isPlainRecord(tanstack)) return message;
  if (!(TOOL_COMPACT_PROVENANCE_KEY in tanstack)) return message;
  const { [TOOL_COMPACT_PROVENANCE_KEY]: _dropped, ...restTanstack } = tanstack;
  const nextMetadata: Record<string, unknown> = { ...metadata };
  if (Object.keys(restTanstack).length > 0) nextMetadata.tanstack = restTanstack;
  else delete nextMetadata.tanstack;
  if (Object.keys(nextMetadata).length === 0) {
    const { metadata: _droppedMetadata, ...rest } = message as unknown as Record<string, unknown>;
    return rest as unknown as ModelMessage;
  }
  return { ...message, metadata: nextMetadata } as ModelMessage;
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Transform tool results for the LLM path.
 *
 * Only {@link toModelOutput} formatting runs (cached per `toolCallId` + position + content
 * fingerprint — see `toolCompactCacheKey`).
 *
 * **Returns a new array / new message objects and never edits its input.**
 * The array handed in may be the one `WireProjectionCache` retains and hands back by
 * reference across calls, so writing into it would corrupt every later call of the run.
 * Messages whose content did not change are shared (`applyToolCompact` is a no-op for
 * them), so the copy is proportional to the number of results actually transformed.
 *
 * The cache is consulted **before** parsing: parsing a tool payload is the expensive
 * part (`JSON.parse` of up to ~100KB per result), it runs on every model call, and its
 * result is discarded whenever the cache hits. Reordering also keeps the hit path free
 * of the `pendingExecution` / error probes, which is sound because only a non-pending
 * result ever reaches {@link ToolCompactCache.set}.
 */
export async function applyToolCompact(
  messages: ModelMessage[],
  options: ApplyToolCompactOptions
): Promise<ModelMessage[]> {
  const cache = options.cache;
  const toolResults = [...pairToolResults(messages).values()];

  if (toolResults.length === 0) {
    return messages;
  }
  /** Replacements keyed by index; only touched results are copied. */
  const replaced = new Map<number, ModelMessage>();

  const setContent = (index: number, content: string | ContentPart[]): void => {
    const base = replaced.get(index) ?? messages[index]!;
    const next = { ...base, content } as ModelMessage;
    // Only string projections need the provenance marker: ContentPart[] is already recognized by
    // `isProjectedModelContent` (the parser returns it untouched), while a string can also be a
    // serialized raw payload. Array results keep their existing wire shape with no extra metadata —
    // and a marker left from an earlier string form MUST be stripped (a ContentPart[] carrying a
    // string fingerprint is a false provenance claim).
    replaced.set(
      index,
      typeof content === "string" ? markProjectedToolMessage(next, content) : stripProjectedProvenance(next)
    );
  };

  /**
   * Store a projection under a tool-name-qualified key. The qualified key is what prevents two
   * different tools reusing the same provider id/index/payload from sharing a projection.
   */
  const cacheProjection = (
    toolCallId: string,
    toolName: string,
    messageIndex: number,
    content: unknown,
    projected: ToolCompactCacheEntry["projected"]
  ): void => {
    const key = toolCompactCacheKey(toolCallId, messageIndex, content, toolName);
    cache.set(key, { source: content, projected });
  };

  for (const target of toolResults) {
    const message = messages[target.messageIndex];
    if (!message || message.role !== "tool") continue;
    // A message this stage already projected carries its own provenance: skip parsing entirely so
    // a JSON-shaped string projection cannot be re-parsed as a raw payload on a cold cache. The
    // marker carries a content fingerprint, so replacing the content invalidates it.
    if (isMarkedProjectedToolMessage(message)) continue;
    const hasMarker = hasProjectedProvenanceEntry(message);
    // A valid-shaped marker whose fingerprint no longer matches is refreshed (a stale projection);
    // a malformed/wrong-version marker is stripped everywhere it is not overwritten.
    const validShapeMarker = readProjectedProvenance(message) !== undefined;
    const clearMarker = (): void => {
      if (hasMarker) replaced.set(target.messageIndex, stripProjectedProvenance(message));
    };
    const refreshOrClearMarker = (): void => {
      if (!hasMarker) return;
      if (typeof message.content === "string" && validShapeMarker) {
        replaced.set(target.messageIndex, markProjectedToolMessage(message, message.content));
      } else {
        replaced.set(target.messageIndex, stripProjectedProvenance(message));
      }
    };

    // Cache first: a hit is the steady state after the first turn, and parsing here
    // would redo work whose only consumer is the probes below. The key is not the bare
    // `toolCallId`: provider ids are scoped to a request and get reused, so keying by id
    // alone served a later call the earlier call's projection (see `toolCompactCacheKey`).
    // The key is only a candidate filter — `source` is compared exactly, so a near-miss
    // re-projects instead of answering with stale content.
    // An anomalous provider response can carry an empty tool name. `pairToolResults` already falls
    // back to "tool", but normalize at the key boundary too so a blank name can never make
    // `toolCompactCacheKey` throw inside `onConfig` and fail every later model call. The key helper
    // itself keeps rejecting an EXPLICIT empty string — this caller never passes one.
    const toolName = target.toolName || "tool";
    const cacheKey = toolCompactCacheKey(target.toolCallId, target.messageIndex, message.content, toolName);
    const cached = cache.get(cacheKey);
    if (cached && cached.source === message.content) {
      // Only rewrite when the projection actually differs. A projection that returns its
      // input (or the same string) must leave the message shared, so the caller's array
      // identity survives and `replaced.size` stays zero. A stale marker is refreshed here so
      // the next call can use the fast provenance path.
      if (cached.projected !== message.content) setContent(target.messageIndex, cached.projected);
      else refreshOrClearMarker();
      continue;
    }

    const rawOutput = parseToolMessageOutput(message.content);
    if (isPendingToolExecutionResult(rawOutput)) {
      clearMarker();
      continue;
    }

    if (isDeniedToolResult(rawOutput)) {
      clearMarker();
      continue;
    }

    // Only a BARE `{ error }` is the framework's failure shape. A structured tool result may carry
    // a business `error` field beside real data (an MCP `structuredContent` of
    // `{ error, items }`); the shape-only predicate used here replaced the whole payload with
    // `Error: …` on the wire, while the UI path (which already uses `isBareToolErrorResult`) kept
    // the data. Both readers must answer the same question the same way.
    if (isBareToolErrorResult(rawOutput)) {
      const normalized = normalizeModelToolContent(formatToolErrorForModel(rawOutput));
      cacheProjection(target.toolCallId, toolName, target.messageIndex, message.content, normalized);
      setContent(target.messageIndex, normalized);
      continue;
    }

    // The framework's synthetic cancel marker is not any tool's schema. Passing it to the tool's
    // own `toModelOutput` made every formatter read absent fields (`write_file` told the model
    // "Overwrote file: undefined"), and `session_search` threw. The UI has always short-circuited
    // this shape; the model path must answer the same question the same way.
    if (isSyntheticCancelOutput(rawOutput)) {
      const normalized = normalizeModelToolContent([
        { type: "text" as const, content: syntheticCancelMessage(rawOutput) },
      ]);
      cacheProjection(target.toolCallId, toolName, target.messageIndex, message.content, normalized);
      setContent(target.messageIndex, normalized);
      continue;
    }

    // A call that never ran (truncated arguments, or a run-level interruption) is the same class:
    // a shared marker, not any tool's output. Without this branch the tool's own formatter read
    // absent fields and the MODEL saw a fabricated result — `write_file` said
    // "Overwrote file: undefined", `run_command` said "Exit code: undefined", `todo` threw.
    if (isInterruptedToolOutput(rawOutput)) {
      const normalized = normalizeModelToolContent([
        { type: "text" as const, content: interruptedToolMessage(rawOutput) },
      ]);
      cacheProjection(target.toolCallId, toolName, target.messageIndex, message.content, normalized);
      setContent(target.messageIndex, normalized);
      continue;
    }

    // An extension's refusal (`tool:before:*` → `event.skip`) is the same class of shape: a shared
    // marker, not any tool's output. Without this short-circuit the tool's own formatter read
    // fields that cannot be there — the model saw `write_file` as "Overwrote file: undefined" and
    // `grep` as "0 matches", i.e. a denial rendered as success, and retried against a tool that
    // never ran. The UI path has always handled it (`formatToolOutput`); this is the model side.
    if (isExtensionDeniedOutput(rawOutput)) {
      const normalized = normalizeModelToolContent([
        { type: "text" as const, content: formatExtensionDeniedOutput(rawOutput) },
      ]);
      cacheProjection(target.toolCallId, toolName, target.messageIndex, message.content, normalized);
      setContent(target.messageIndex, normalized);
      continue;
    }

    const input = target.input;
    let transformed: unknown;
    try {
      // Resolve inside the guard too: `registry.get` touches the live tool service, which can
      // refuse a replaced tools record. A resolver failure is the same class of fault as a
      // formatter failure — contain it to this result instead of failing every model call.
      const toModelOutput = options.registry.get(toolName);
      if (!toModelOutput) {
        // No formatter: the projection IS the raw content. Caching that identity is what makes the
        // "cache before parse" rule hold for these tools too — without it the payload was parsed
        // on every model call and the result discarded (only tools that declare a formatter ever
        // reached a cache write). `projected === source`, so a later hit rewrites nothing.
        if (message.content !== null) {
          cacheProjection(target.toolCallId, toolName, target.messageIndex, message.content, message.content);
        }
        refreshOrClearMarker();
        continue;
      }
      transformed = await toModelOutput({
        toolCallId: target.toolCallId,
        input,
        output: rawOutput,
      });
    } catch (error) {
      // Contain it to this result: the raw output is what the model saw before projection existed,
      // and caching it keeps the prefix stable instead of retrying a broken formatter every call.
      options.onProjectionError?.(toolName, error);
      transformed = rawOutput;
    }

    const normalized = normalizeModelToolContent(transformed);
    cacheProjection(target.toolCallId, toolName, target.messageIndex, message.content, normalized);
    // The miss path always materializes a replacement when a tool result is processed: callers
    // treat "there were tool results" as a transformed wire (a string equality coincidence is not
    // proof the caller's input array may be reused).
    setContent(target.messageIndex, normalized);
  }

  if (replaced.size === 0) return messages;

  const next = messages.slice();
  for (const [index, message] of replaced) next[index] = message;
  return next;
}
