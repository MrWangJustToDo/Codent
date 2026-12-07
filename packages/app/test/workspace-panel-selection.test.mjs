/**
 * Validates the workspace panel's selection actions around the diff view's empty case.
 *
 * The panel drops a selection it cannot show (`clearSelection`, called when the diff view opens on a
 * clean worktree): the path goes, the image viewport goes with it, and the keyboard is left where the
 * user's hands are. Pinned here rather than only in the component because the reset rules are store
 * state, and a second write path would silently reintroduce a stale viewport.
 *
 * Run: node packages/app/test/workspace-panel-selection.test.mjs
 */
import assert from "node:assert/strict";

const { useWorkspacePanel } = await import("../dist/hooks/use-workspace-panel.mjs");

const actions = useWorkspacePanel.getActions();
const state = () => useWorkspacePanel.getReadonlyState();

// The panel starts closed with nothing selected (see `open()` for the reset it performs).
actions.open();
assert.equal(state().selectedPath, null, "a fresh panel has no selection");
assert.equal(state().paneFocus, "tree");
assert.equal(state().mode, "preview");

// A user selection: the path lands and the keyboard follows into the content pane.
actions.selectFile("/repo/src/a.ts");
assert.equal(state().selectedPath, "/repo/src/a.ts");
assert.equal(state().paneFocus, "preview");

// A viewport belongs to the picture being looked at, so a zoom is state that a clear has to retire
// too — otherwise the next image opens at the previous one's zoom and pan.
actions.zoomImage(1);
assert.notEqual(state().imageZoom, 1, "the zoom step moved before the clear");
assert.deepEqual([state().imagePanX, state().imagePanY], [0.5, 0.5]);

actions.clearSelection();
assert.equal(state().selectedPath, null, "clearing drops the path");
assert.equal(state().imageZoom, 1, "clearing resets the zoom to fit");
assert.deepEqual([state().imagePanX, state().imagePanY], [0.5, 0.5], "clearing recentres the pan");
assert.equal(state().imageGeometry, null, "the geometry described the gone picture");
assert.equal(state().paneFocus, "preview", "a cleared selection does not move the keyboard");
assert.equal(state().mode, "preview", "clearing is mode-agnostic; the caller owns the mode");

// Clearing an already-empty selection is a no-op, not an error: the diff view can reach it twice.
actions.clearSelection();
assert.equal(state().selectedPath, null);

// Selecting again after a clear still works — the action clears state, it does not close a door.
actions.selectFile("/repo/src/b.ts");
assert.equal(state().selectedPath, "/repo/src/b.ts");

console.log("workspace-panel-selection validation passed");
