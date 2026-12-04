/**
 * Geometry of the workspace browser: how wide the two panes are, and how small a terminal may be
 * before the split cannot be drawn at all.
 *
 * One module rather than constants inside the component, because these numbers are a contract
 * between the layout (which draws the boxes), the size guard (which refuses to draw them) and the
 * footer that tells the user what is missing. `WorkspaceFileMode` used to own them privately, and a
 * body floor that disagreed with its own `Math.max(10, …)` is exactly how a small terminal ended up
 * with a panel taller than the screen.
 */

/** Portion of the width given to the tree; the preview takes the rest. */
export const TREE_WIDTH_RATIO = 0.34;

/** Narrowest useful tree: indentation plus a file name at two levels. */
export const MIN_TREE_WIDTH = 28;

/** Narrowest useful preview: one gutter column plus readable code. */
export const MIN_PREVIEW_WIDTH = 24;

/** Lines reserved for the footer hint bar. */
export const FOOTER_LINES = 1;

/**
 * Body rows the two panes need under the header.
 *
 * Not a taste value: the body is built with a 10-row floor (`Math.max(10, …)`), so a shorter terminal
 * would be handed a body taller than the space it has and the panes would overflow into the chat's
 * rows — clipped, not scrolled, so the last rows were simply unreachable. The two numbers have to
 * agree.
 */
export const MIN_BODY_LINES = 10;

/** Width below which the split cannot be drawn: both pane minimums plus their borders. */
export const MIN_PANEL_WIDTH = MIN_TREE_WIDTH + MIN_PREVIEW_WIDTH + 2;

/** Height below which the split cannot be drawn, for a panel that reserves `headerLines` on top. */
export function minPanelHeight(headerLines: number): number {
  return headerLines + MIN_BODY_LINES + FOOTER_LINES;
}

/**
 * Whether the terminal is too small to draw the split.
 *
 * `screenWidth === 0` means the first size report has not landed yet — unknown, not tiny — so the
 * panel keeps rendering instead of flashing "unavailable" for one frame at startup.
 */
export function isWorkspaceTooSmall(screenWidth: number, screenHeight: number, headerLines: number): boolean {
  if (screenWidth <= 0) return false;
  return screenWidth < MIN_PANEL_WIDTH || screenHeight < minPanelHeight(headerLines);
}
