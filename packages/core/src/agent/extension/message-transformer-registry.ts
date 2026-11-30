/**
 * Extension message-transformer registry.
 *
 * `ExtensionContext.registerMessageTransformer` is the one extension surface that
 * rewrites the message chain the model sees. The registration/apply mechanics live here
 * rather than in `runner.ts` because they are a self-contained concern: a per-extension
 * map, a fast-path guard for the wire seam, and an ordered chain with failure isolation.
 * The runner only owns the lifecycle wiring (create, disable, destroy).
 *
 * Ownership contract (why {@link MessageTransformerRegistry.apply} copies its input):
 *
 * The compact path hands out the only non-owned array in the pipeline —
 * `WireProjectionCache.getOrCompute` returns the SAME array reference it retains, and the
 * engine's `applyMiddlewareConfig` assigns that reference straight to its live message
 * state. Handing it out as-is would make two documented promises false at once:
 *
 *   1. "in-place edits stay out of the cache" — `m.content = ...` would write through to
 *      the array the cache keeps;
 *   2. "the transformer runs again on the next call" — a cache hit would hand back the
 *      already-mutated array, so a transformer that mutates and returns `void` would
 *      silently become a no-op on the second call.
 *
 * So ownership is granted structurally: a fresh outer array, fresh message objects, and fresh
 * content containers, recursing a few levels through arrays and plain objects (enough for every
 * shape the wire uses: `part → nested container → array element → its own containers`). A
 * transformer that mutates `part.text`, pushes a part, rewrites `part.source.data`, or edits an
 * element of `part.output[]` therefore edits its own copy; without this the edits wrote through to
 * the objects the channel and the persistence path share (the durability rule every wire transform
 * is required to follow).
 *
 * Primitive values (including base64 strings) are shared, not re-allocated: they are immutable,
 * and copying them would duplicate every image on every model call. Exotic objects (a `Date`, a
 * `Map`, a class instance) are kept by reference rather than flattened into a plain object.
 */

import { cloneOwnedValue, MODEL_MESSAGE_OWNERSHIP_DEPTH } from "../../utils/model-messages.js";
import { compareDispatchRank } from "../dispatch-order.js";

import { EXTENSION_CALLBACK_TIMEOUT_MS, withCallbackTimeout } from "./callback-timeout.js";

import type { DispatchRank } from "../dispatch-order.js";
import type { ExtensionContext, MessageTransformContext, MessageTransformer } from "./types.js";
import type { ModelMessage } from "@tanstack/ai";

/**
 * Structural check for a transformer's return value.
 *
 * A transformer is third-party code returning untrusted data into the model wire, so its
 * result is validated before it can replace the message set. Only the contract that
 * matters is enforced: an array whose entries each carry a string `role`.
 */
function isModelMessageArray(value: unknown): value is ModelMessage[] {
  if (!Array.isArray(value)) return false;
  return value.every(
    (entry) => entry != null && typeof entry === "object" && typeof (entry as { role?: unknown }).role === "string"
  );
}

/** Short, log-safe description of an unexpected transformer return value. */
function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array with invalid entries";
  return typeof value;
}

/**
 * Ownership copy for one model message — see the note at the top of this file.
 *
 * The clone itself lives in `utils/model-messages.ts`: `ctx.getMessages()` hands the same wire to
 * an extension, and two copies of "how deep is a copy" is how one of them ends up shallower than
 * the durability invariant it claims.
 */
function cloneModelMessage(message: ModelMessage): ModelMessage {
  return cloneOwnedValue(message, MODEL_MESSAGE_OWNERSHIP_DEPTH) as ModelMessage;
}

export interface MessageTransformerRegistryHost {
  /** Write a warning and emit `agent:extension-error` — supplied by the runner. */
  reportTransformerFailure(extensionId: string, err: unknown): void;
  /** The extension's live context, for the transformer's second argument. */
  getContext?: (extensionId: string) => ExtensionContext | undefined;
  /**
   * The runner's configured callback bound. Lazy so it reads the runner's current value at apply
   * time (the registry is a field initializer, before the runner constructor body assigns it);
   * omitting it keeps the process default for standalone/validator harnesses.
   */
  timeoutMs?: number | (() => number);
}

export class MessageTransformerRegistry {
  /**
   * Per-extension transformer (extension id → transformer + its dispatch rank). A Map, not an
   * array, because the contract is "at most one per extension"; the chaining order is the
   * declared dispatch order (rank), not insertion order.
   */
  private transformers = new Map<
    string,
    { transformer: MessageTransformer; rank: DispatchRank; context?: ExtensionContext }
  >();

  constructor(private readonly host: MessageTransformerRegistryHost) {}

  /**
   * Fast-path guard for the wire seam: when false the caller must take the unchanged
   * (cached) path, so an extension-free workspace pays nothing.
   */
  has(): boolean {
    return this.transformers.size > 0;
  }

  /** Register (or replace) the transformer owned by an extension, with its dispatch rank. */
  register(extensionId: string, transformer: MessageTransformer, rank: DispatchRank): void {
    // Capture the incarnation that registered it. The registration surface is lease-checked at
    // `register` time, but this registry is consumed by the wire seam on every model call and has no
    // per-call lease check of its own — so a disable that is mid-`deactivate()` (the slow LSP path)
    // would otherwise keep rewriting the wire until artifact teardown finished. Comparing the live
    // context is the same identity rule as every other registration.
    const context = this.host.getContext?.(extensionId);
    this.transformers.set(extensionId, { transformer, rank, ...(context ? { context } : {}) });
  }

  /**
   * Drop an extension's transformer, but only when `transformer` is still the registered
   * one — a stale disposer must not clear a later re-registration.
   */
  dispose(extensionId: string, transformer: MessageTransformer): boolean {
    if (this.transformers.get(extensionId)?.transformer !== transformer) return false;
    this.transformers.delete(extensionId);
    return true;
  }

  /** Remove every transformer registered by an extension (disable / destroy). */
  clearExtension(extensionId: string): void {
    this.transformers.delete(extensionId);
  }

  clearAll(): void {
    this.transformers.clear();
  }

  /**
   * Apply every registered transformer in extension load order, chaining each result
   * into the next. Returns the messages to send for this call.
   *
   * Failure isolation: a transformer that throws, or returns something that is not a
   * message array, only costs its own contribution — the last valid message set is kept
   * and the remaining transformers still run. A broken extension must never abort a run,
   * so this method does not throw.
   */
  async apply(ctx: MessageTransformContext): Promise<ModelMessage[]> {
    // Fresh outer array + fresh message objects + fresh content containers (see ownership note).
    let current: ModelMessage[] = ctx.messages.map(cloneModelMessage);
    const timeoutMs =
      typeof this.host.timeoutMs === "function"
        ? this.host.timeoutMs()
        : (this.host.timeoutMs ?? EXTENSION_CALLBACK_TIMEOUT_MS);

    // Declared dispatch order, load sequence as the tie-break — not insertion order.
    const ordered = Array.from(this.transformers, ([extensionId, entry]) => ({ extensionId, ...entry })).sort((a, b) =>
      compareDispatchRank(a.rank, b.rank)
    );

    for (const { extensionId, transformer, context } of ordered) {
      try {
        const liveContext = this.host.getContext?.(extensionId);
        // A stale incarnation's transformer must not reach the wire. Only enforced when both sides
        // are observable: a host without `getContext` keeps the old (permissive) behaviour, which
        // is the validator/embedded harness shape.
        if (context !== undefined && liveContext !== context) continue;
        // This middleware runs inside EVERY model call, so an unbounded await belongs to the
        // "quit does not quit" class the callback timeout exists for: the documented example (an
        // external multimodal endpoint) is network I/O this process does not control. A timeout is
        // reported like any other transformer failure and keeps the last valid message set.
        const result = await withCallbackTimeout(
          Promise.resolve(transformer({ ...ctx, extensionId, messages: current }, liveContext)),
          `message transformer (${extensionId})`,
          timeoutMs
        );
        if (result === undefined) continue;
        if (!isModelMessageArray(result)) {
          this.host.reportTransformerFailure(
            extensionId,
            new Error(`transformer returned ${describeValue(result)} instead of a message array`)
          );
          continue;
        }
        // The NEXT transformer gets its own copy: the one that just returned may keep — and cache —
        // the array it produced, and an in-place edit by the next stage would then leak back into it
        // (and be replayed on a later call). The contract is "exclusively owned for the duration of
        // this call", which has to hold for every stage, not just the first.
        current = result.map(cloneModelMessage);
      } catch (err) {
        // Drop the FAILED transformer's copy: a timeout is not cancellation (see
        // `callback-timeout`), so the transformer may still hold the array it was handed and mutate
        // it afterwards; keeping that array as `current` let a timed-out extension rewrite the wire
        // after this seam returned — and for the next transformer in the chain.
        //
        // In-place edits made BEFORE the throw are not undone (that would need a snapshot taken
        // before every call); this isolates the array from anything the transformer does after the
        // seam gives up on it. That state may be extension-authored, and `apply` must not throw, so
        // a hostile object fails the clone without escaping.
        try {
          current = current.map(cloneModelMessage);
        } catch {
          // Keep the last readable messages; the run continues.
        }
        this.host.reportTransformerFailure(extensionId, err);
      }
    }

    return current;
  }
}
