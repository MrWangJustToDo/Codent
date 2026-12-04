import { HEADER_LINES } from "../components/WorkspaceModeHeader.js";
import { isWorkspaceTooSmall, minPanelHeight, MIN_PANEL_WIDTH } from "../utils/workspace-layout.js";

import { useSize } from "./use-size.js";

/**
 * The terminal, and whether the workspace split fits in it.
 *
 * Size-only on purpose: the gate below asks this question and nothing else, while the geometry
 * (pane widths, body rows) is only worth computing for a split that is actually drawn
 * (`use-workspace-layout.ts` builds on this). `screenWidth === 0` means the first size report has not
 * landed yet; `screenHeight` falls back to 24 for the same reason — a host that reports nothing must
 * not be mistaken for a 1×1 terminal.
 */
export function useWorkspaceSize(): {
  screenWidth: number;
  screenHeight: number;
  /** Columns the split needs, quoted by the notice when it does not fit. */
  minWidth: number;
  /** Rows the split needs, likewise. */
  minHeight: number;
  tooSmall: boolean;
} {
  const screenWidth = useSize((s) => s.state.screenWidth);
  const screenHeight = useSize((s) => s.state.screenHeight) || 24;
  return {
    screenWidth,
    screenHeight,
    minWidth: MIN_PANEL_WIDTH,
    minHeight: minPanelHeight(HEADER_LINES),
    tooSmall: isWorkspaceTooSmall(screenWidth, screenHeight, HEADER_LINES),
  };
}
