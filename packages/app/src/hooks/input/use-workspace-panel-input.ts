import { useSurfaceInput } from "./use-surface-input.js";

import type { InputHandler, SurfaceInputOptions } from "./use-surface-input.js";

/**
 * The workspace panel's keyboard: tree navigation, preview/diff keys, image zoom and pan.
 *
 * Two sub-surfaces share it — the file/diff view and the quick-open finder — so each passes its own
 * `when`. They never see the same keystroke.
 *
 * This is also the one surface that asks for mouse reports (`acceptsMouseReports`): the panel claims
 * mouse reporting while it is up, and its file view decodes the wheel itself. Every other surface has
 * them dropped at the input layer, because a report is plain text by the time the renderer hands it
 * over and would otherwise be typed into the prompt.
 */
export function useWorkspacePanelInput(handler: InputHandler, options?: SurfaceInputOptions): void {
  useSurfaceInput("workspace", handler, options);
}
