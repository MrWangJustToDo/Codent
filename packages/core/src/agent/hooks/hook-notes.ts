/**
 * How a hook's output reaches the model.
 *
 * Two channels, and the split is a contract rather than a preference:
 *
 * - `_hookNotes` on `modifiedResult` + a tool-output decorator: the note rides the tool result the
 *   model sees. `modifiedResult` is the model-facing copy, but the middleware writes it back into the
 *   stored result (and the session log) — the same lifecycle the LSP diagnostics seam has, so the
 *   note stays in the conversation and reappears after a resume. `present` renderers ignore the extra
 *   field; a `toModelOutput` that rebuilds text (`edit_file` / `write_file`) needs the decorator to
 *   surface it at all.
 * - a turn-context section: everything else. A synthesized message would have to survive the wire's
 *   assistant→tool pairing rules; a context section is delivered next turn and cannot break them.
 */

import { truncateText } from "../../utils/text-truncation.js";
import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";

import { hooksFor } from "./config.js";
import { HOOK_NOTE_FIELD } from "./payload.js";
import { hookInjection } from "./types.js";

import type { HooksConfig } from "./config.js";
import type { ExtensionContext } from "../extension/types.js";

/** Bounds the queued context text: a chatty hook must not own the turn's context budget. */
const CONTEXT_SINK_MAX_ENTRIES = 8;
const CONTEXT_SINK_MAX_CHARS = 4_000;

/** Where a hook's `inject: "context"` output waits for the next turn. */
export interface ContextSink {
  /** Queue one already-formatted note (`formatHookNote` output; it carries its own `<hook>` tag). */
  push(note: string): void;
}

/**
 * Queue hook output for the next turn's context section.
 *
 * A section rather than a message transform on purpose: `registerMessageTransformer` may return a
 * replacement chain that the wire then has to pair again (an assistant `tool_call` must stay adjacent
 * to its result), and a hook has no business rewriting the transcript. Context is the channel with
 * no such contract.
 */
export function createContextSink(ctx: ExtensionContext, config: HooksConfig): ContextSink {
  let pending: string[] = [];
  /**
   * Session the queued notes belong to.
   *
   * The extension instance outlives a session (`/new`, `/resume`), so an untagged queue delivered
   * the PREVIOUS conversation's notes into the new one's first model call — e.g. a `tool:after`
   * context note queued by the turn the user just left. Tagging is the cheapest correct scope: the
   * buffer is dropped as soon as the extension's live session id differs.
   */
  let pendingSession: string | null | undefined;
  const resetIfSwitched = (): void => {
    if (pendingSession === ctx.sessionId) return;
    pending = [];
    pendingSession = ctx.sessionId;
  };
  const wantsContext = config.hooks.some((hook) => hookInjection(hook.entry) === "context");
  if (!wantsContext) return { push: () => {} };

  ctx.registerContextProvider({
    // Delivered ONCE, then drained.
    //
    // `collect()` reads a provider exactly once per model call, so consume-on-read is what a one-shot
    // note needs: keeping the rendered text to make the read "idempotent" made the SAME old note
    // re-inject after every compaction that cut its block out of the wire (hash admission saw a
    // missing kind and admitted it again, with the output of a hook that ran long ago). A standing
    // section would be the wrong shape for this channel — the hook's own note is a moment, not a
    // fact to restate.
    content: () => {
      resetIfSwitched();
      if (pending.length === 0) return "";
      const text = pending.splice(0).join("\n\n");
      return `<hooks>\n${text}\n</hooks>`;
    },
  });

  return {
    push(note) {
      resetIfSwitched();
      if (note.trim().length === 0) return;
      // `formatHookNote` already emits `<hook event=…>` blocks; the provider adds the outer
      // `<hooks>` wrapper. Wrapping again here would nest the tag and mislabel the source.
      pending.push(truncateText(note, CONTEXT_SINK_MAX_CHARS, { marker: "…" }));
      // Oldest first out: a hook that fires every tool call must not accumulate across a long run.
      while (pending.length > CONTEXT_SINK_MAX_ENTRIES) pending.shift();
    },
  };
}

/**
 * Attach a note to the model-facing result.
 *
 * `modifiedResult` is the copy the model reads, but the middleware writes it back into the stored
 * result (the same persistence the LSP diagnostics seam relies on), so the note remains part of the
 * conversation and the session log. `present` renderers ignore the extra field. A non-object result
 * has nowhere to carry it, so the caller drops the note instead of inventing a wrapper.
 */
export function withHookNote(result: unknown, note: string): unknown {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return { ...(result as Record<string, unknown>), [HOOK_NOTE_FIELD]: note };
  }
  return undefined;
}

/**
 * Register the decorator that makes `_hookNotes` visible to the model.
 *
 * Without this the note is inert: `edit_file` / `write_file` rebuild their model text from a few
 * fields in `toModelOutput`, so an extra field on the result never reaches the model. LSP learned
 * this the hard way; the comment at `lsp/extension.ts` names it.
 */
export function registerNotes(ctx: ExtensionContext, config: HooksConfig): void {
  // Only `result` hooks need the decorator; a `context` hook is delivered by the context sink and
  // would otherwise register a decorator that can never find a note.
  const after = hooksFor(config, "tool:after").filter((hook) => hookInjection(hook.entry) === "result");
  if (after.length === 0) return;

  const targets = new Set<string>();
  let wildcard = false;
  for (const hook of after) {
    if (!hook.tools) {
      wildcard = true;
      continue;
    }
    for (const pattern of hook.tools) {
      if (pattern.endsWith("*")) {
        const prefix = pattern.slice(0, -1);
        for (const name of Object.values(BUILTIN_TOOL_NAMES)) if (name.startsWith(prefix)) targets.add(name);
        continue;
      }
      targets.add(pattern);
    }
  }
  // A wildcard hook can annotate any tool, and only the built-ins are knowable at activation; a
  // user extension's or MCP tool gets no decorator, so its `_hookNotes` is not surfaced (the field
  // still rides the stored result). A hook that names one explicitly is registered below.
  if (wildcard) for (const name of Object.values(BUILTIN_TOOL_NAMES)) targets.add(name);

  for (const toolName of targets) {
    ctx.registerToolOutputDecorator(
      toolName,
      async (decoratorCtx, next) => {
        const base = await next(decoratorCtx);
        const output = decoratorCtx.output as Record<string, unknown> | undefined;
        const note = output?.[HOOK_NOTE_FIELD];
        if (typeof note !== "string" || note.length === 0) return base;
        const suffix = `\n\n${note}`;
        if (typeof base === "string") return `${base}${suffix}`;
        if (Array.isArray(base)) return [...base, { type: "text" as const, content: suffix }];
        return base;
      },
      // The note applies to whatever implementation runs under the tool's name (the hook config
      // matches by name; an extension tool reloads with a new object/owner), so follow the NAME,
      // not the captured object or the built-in incumbent.
      { followName: true }
    );
  }
}
