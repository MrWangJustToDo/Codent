/**
 * Validates the workspace split's minimums.
 *
 * These numbers are a contract, not taste: the body floor the layout builds with and the minimum the
 * size guard refuses to draw under have to agree, or a small terminal gets a panel taller than the
 * screen — overflow clipped by the pane, so the missing rows were simply unreachable rather than
 * scrolled to. The 54×12 figures are what the "Workspace unavailable" notice tells the user, so a
 * change here is a change to that advice.
 *
 * Run: node packages/app/test/workspace-layout.test.mjs
 */
import assert from "node:assert/strict";

import {
  FOOTER_LINES,
  isWorkspaceTooSmall,
  minPanelHeight,
  MIN_BODY_LINES,
  MIN_PANEL_WIDTH,
  MIN_TREE_WIDTH,
  MIN_PREVIEW_WIDTH,
} from "../dist/utils/workspace-layout.mjs";

// Both panes at their minimum, plus one border column each.
assert.equal(MIN_PANEL_WIDTH, MIN_TREE_WIDTH + MIN_PREVIEW_WIDTH + 2);
assert.equal(MIN_PANEL_WIDTH, 54, "the notice quotes 54 columns");

// Header (1) + body floor (10) + footer (1) — the body floor is the number the layout uses, so a
// terminal one row shorter must be refused rather than handed a body it cannot fit.
assert.equal(MIN_BODY_LINES, 10, "the body floor the layout builds with");
assert.equal(FOOTER_LINES, 1);
assert.equal(minPanelHeight(1), 12, "the notice quotes 12 rows");
assert.equal(minPanelHeight(2), 13, "a taller header moves the minimum with it");

// The guard itself.
assert.equal(isWorkspaceTooSmall(120, 40, 1), false, "a normal terminal draws the split");
assert.equal(isWorkspaceTooSmall(54, 12, 1), false, "exactly the minimum is enough");
assert.equal(isWorkspaceTooSmall(53, 40, 1), true, "one column short is refused");
assert.equal(isWorkspaceTooSmall(120, 11, 1), true, "one row short is refused");
// Unknown, not tiny: the first size report has not landed, so the panel must keep rendering instead
// of flashing "unavailable" for a frame at startup.
assert.equal(isWorkspaceTooSmall(0, 0, 1), false, "an unreported size is not a small size");
assert.equal(isWorkspaceTooSmall(0, 40, 1), false);

console.log("workspace-layout validation passed");
