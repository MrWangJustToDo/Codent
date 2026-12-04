import { HEADER_LINES } from "../components/WorkspaceModeHeader.js";
import { PANE_TITLE_LINES } from "../components/WorkspacePane.js";
import {
  FOOTER_LINES,
  MIN_BODY_LINES,
  MIN_PREVIEW_WIDTH,
  MIN_TREE_WIDTH,
  TREE_WIDTH_RATIO,
} from "../utils/workspace-layout.js";

import { useWorkspaceSize } from "./use-workspace-size.js";

/**
 * Terminal-derived geometry of the workspace split, computed once per render.
 *
 * One hook rather than four expressions in the component because every value is a *pair*: the pane
 * body and the reserved header, the tree width and the remainder the preview gets. Keeping the pairs
 * together is what stopped the body floor and the minimum-height guard from disagreeing
 * (`workspace-layout.ts` has the numbers).
 *
 * Built on {@link useWorkspaceSize}, so the terminal size is read in one place and the "does it fit"
 * question stays with the gate (`WorkspaceSizeGate`) instead of being recomputed here.
 */
export function useWorkspaceLayout(): {
  screenWidth: number;
  screenHeight: number;
  bodyHeight: number;
  paneBodyLines: number;
  treeWidth: number;
  previewWidth: number;
} {
  const { screenWidth, screenHeight } = useWorkspaceSize();

  const bodyHeight = Math.max(MIN_BODY_LINES, screenHeight - HEADER_LINES - FOOTER_LINES);
  const paneBodyLines = Math.max(4, bodyHeight - PANE_TITLE_LINES - 2);
  const treeWidth = Math.max(MIN_TREE_WIDTH, Math.floor(screenWidth * TREE_WIDTH_RATIO));
  const previewWidth = Math.max(MIN_PREVIEW_WIDTH, screenWidth - treeWidth - 2);

  return { screenWidth, screenHeight, bodyHeight, paneBodyLines, treeWidth, previewWidth };
}
