/**
 * The app's only `useInput` call site.
 *
 * `@my-react/react-terminal` broadcasts every chunk to every subscribed handler: the return value is
 * discarded, there is no `stopPropagation`, and the registration order is not stable (an inline
 * handler re-subscribes on each render). `isActive` is the one exclusivity primitive it offers —
 * `false` skips the subscription entirely.
 *
 * So exclusivity is structural rather than conventional: a handler names its surface, the surface
 * comes from the screen that renders it, and a handler whose name does not match its scope is never
 * subscribed. Nothing else has to remember an early return.
 */

import { useInput } from "ink";

import { useInputScope } from "../../context/input-scope-context.js";
import { createMouseReportFilter } from "../../utils/mouse-report-filter.js";

import type { InputSurface } from "../../context/input-scope-context.js";
import type { Key } from "ink";

export type InputHandler = (input: string, key: Key) => void;

/** One filter for the process: stdin is one stream, and a report can be split across any read. */
const mouseReports = createMouseReportFilter();

/**
 * Wrap a handler so a mouse report never reaches it.
 *
 * The renderer has no mouse parser, so a report arrives as *text* (with the `ESC` stripped) and a
 * surface that types its input — the chat box — inserted it into the prompt as `[<64;37;19M`. This
 * happened on the way OUT of the panel: the mode switch is a write, and a tick the terminal had
 * already queued arrived after it. Recognition is by shape, so no time window is needed and every
 * surface is covered by one rule instead of each handler remembering to ignore text it did not
 * expect. A report split across two reads is finished off by the filter's one read of state
 * (`mouse-report-filter.ts`).
 */
function withoutMouseReports(handler: InputHandler): InputHandler {
  return (input, key) => {
    if (mouseReports.drop(input)) return;
    handler(input, key);
  };
}

/** Options a surface passes to {@link useSurfaceInput}. */
export interface SurfaceInputOptions {
  /** Sub-surface gate: `false` skips the subscription entirely. */
  when?: boolean;
  /**
   * Receive mouse reports instead of having them dropped.
   *
   * Exactly one surface wants them: the workspace browser decodes the wheel (the tree ignores it, the
   * preview scrolls). Everything else — above all the chat's input box — must never see the text of
   * a click.
   */
  acceptsMouseReports?: boolean;
}

/**
 * The activation rule, kept pure so it can be asserted without a terminal.
 *
 * A handler runs only if the screen that rendered it is the surface it named, and its sub-surface
 * is up. `null` scope (rendered outside any screen) means "inert", never "active everywhere".
 */
export function isSurfaceActive(scope: InputSurface | null, surface: InputSurface, when?: boolean): boolean {
  return scope === surface && when !== false;
}

/**
 * Register `handler` for the `surface` it belongs to.
 *
 * `when` is the sub-surface gate *within* one surface — the input mode, `quickOpen`, the subagent
 * panel's list-vs-detail view, the config wizard's text step. At most one sub-surface of a surface
 * may be active for a keystroke; reading another surface's state to decide is the pattern this
 * module removes.
 *
 * @example
 * // Workspace panel: the file tree stops handling keys while quick open is up.
 * useWorkspacePanelInput(handler, { when: !quickOpen });
 */
export function useSurfaceInput(surface: InputSurface, handler: InputHandler, options?: SurfaceInputOptions): void {
  const scope = useInputScope();
  useInput(options?.acceptsMouseReports ? handler : withoutMouseReports(handler), {
    isActive: isSurfaceActive(scope, surface, options?.when),
  });
}

/**
 * Register a handler that is deliberately *not* surface-scoped.
 *
 * Exactly one chord needs this: the process exit. Quitting is not a screen's concern, so it must
 * work with a panel, the config wizard or the resume picker on screen — before this change the
 * always-subscribed global handler happened to provide that, and moving the handlers onto their
 * screens made Ctrl+C a no-op everywhere but the chat.
 *
 * A handler here must match a chord no surface handler claims (`ctrl+c`), because the renderer's
 * broadcast means both would run. It is kept in this module so `useInput` still has one call site.
 */
export function useUnscopedInput(handler: InputHandler): void {
  useInput(withoutMouseReports(handler), { isActive: true });
}
