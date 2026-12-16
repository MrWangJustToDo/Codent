import { errorMessage } from "@codent/core";
import { Box, Text, useApp, useIsScreenReaderEnabled } from "ink";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useOptionalAdapter } from "../context/adapter-context.js";
import { useCoreEnv } from "../context/core-env-context.js";
import { useWorkspacePanelInput } from "../hooks/input";
import { useEditorHandoff } from "../hooks/use-editor-handoff.js";
import { useWorkspaceGit } from "../hooks/use-workspace-git.js";
import { useWorkspaceLayout } from "../hooks/use-workspace-layout.js";
import { useWorkspacePanel } from "../hooks/use-workspace-panel.js";
import { COLORS } from "../theme/colors.js";
import { isImagePath } from "../utils/file-icons.js";
import { workspacePanelHint } from "../utils/keyboard-labels.js";
import { isIncompleteMouseReport, isMouseReport, parseMouseReports, wheelDirection } from "../utils/mouse-report.js";
import { clearWorkspaceDiffStatsCache } from "../utils/workspace-diff-stats.js";
import { changedFileJumpTarget, defaultDiffSelection } from "../utils/workspace-diff-tree.js";
import { computeDirStatuses } from "../utils/workspace-dir-status.js";
import { clearWorkspaceFileListCache } from "../utils/workspace-file-search.js";
import { clearWorkspaceDiffCache } from "../utils/workspace-git-diff.js";
import { clearGitStatusCache } from "../utils/workspace-git-status.js";
import { FOOTER_LINES } from "../utils/workspace-layout.js";
import { workspaceRelativePath } from "../utils/workspace-path.js";
import { decideReveal } from "../utils/workspace-reveal.js";
import {
  createScrollPacer,
  createScrollStepper,
  createWheelGestureGuard,
  CURSOR_SCROLL_BURST_MS,
  ensureIndexVisible,
  holdCursorIndex,
  PREVIEW_SCROLL_STEP,
  resolveCursorIndex,
  TREE_SCROLL_MARGIN,
  WHEEL_GESTURE_COMMIT_MS,
} from "../utils/workspace-scroll.js";

import { clearContentCache } from "./FileContent.js";
import { clearDirCache, FileTree, useDiffFileTree, useFileTree } from "./FileTree.js";
import { HEADER_LINES, WorkspaceModeHeader } from "./WorkspaceModeHeader.js";
import { WorkspacePane } from "./WorkspacePane.js";
import { WorkspacePreviewPane } from "./WorkspacePreviewPane.js";
import { WorkspaceQuickOpen } from "./WorkspaceQuickOpen.js";
import { WorkspaceSizeGate } from "./WorkspaceSizeGate.js";

import type { EditorTarget } from "../adapter/types.js";
import type { CodeViewRef, DiffViewRef } from "@git-diff-view/cli";
import type { Key } from "ink";

// ============================================================================
// Constants
// ============================================================================

// ============================================================================
// File mode
// ============================================================================

export const WorkspaceFileMode = () => {
  const env = useCoreEnv();
  const adapter = useOptionalAdapter();
  const { setOptions } = useApp();
  const editorNotice = useEditorHandoff((s) => s.notice);
  /** Whether this host can hand the terminal to an editor; browser hosts cannot, and hide the key. */
  const canEdit = typeof adapter?.openInEditor === "function";

  const screenReader = useIsScreenReaderEnabled();

  const { imageZoom, quickOpen, selectedPath, mode, paneFocus } = useWorkspacePanel((s) => ({
    imageZoom: s.imageZoom,
    quickOpen: s.quickOpen,
    selectedPath: s.selectedPath,
    mode: s.mode,
    paneFocus: s.paneFocus,
  }));

  const {
    close,
    openQuickOpen,
    selectFile,
    setPaneFocus,
    toggleMode,
    clearSelection,
    zoomImage,
    panImage,
    resetImageView,
  } = useWorkspacePanel.getActions();

  const previewRef = useRef<CodeViewRef>(null);
  const diffRef = useRef<DiffViewRef>(null);
  /**
   * One gate for every wheel-driven move in this panel, and the one place that says how far a step
   * goes.
   *
   * 1007 hands the wheel to the app as plain arrow keys, so a trackpad's momentum tail arrives as
   * a stream of presses indistinguishable from a held key — that stream IS the inertia users
   * feel. Only the timing separates them (see `createScrollStepper`), and the pane must not be able
   * to tell: a fresh press on either side always moves.
   *
   * Two gates, because the two kinds of pane spend a step differently: content panes move *lines*
   * (a bigger step and a faster admission are exactly the sensitivity the thumb asks for), while
   * cursor panes move one *item* and would overshoot the list at that rate. See
   * `CURSOR_SCROLL_BURST_MS`.
   *
   * The one gesture this gate cannot see is the one still in flight when the panel closes: the mode
   * goes off, but the bytes already in the pipe land on the chat. That boundary is `wheel-settle.ts`.
   */
  const contentStepper = useRef(createScrollStepper());
  /** Rows this event may move the preview / diff content (0 = momentum, drop it). */
  const contentRows = useCallback(() => contentStepper.current.rows(Date.now()), []);
  const cursorPacer = useRef(createScrollPacer(CURSOR_SCROLL_BURST_MS));
  /** Whether this event may move a cursor (file tree, image pan). A cursor move ignores magnitude. */
  const cursorAdmits = useCallback(() => cursorPacer.current.admit(Date.now()), []);
  /**
   * Gate for ←/→, the only keys a trackpad's *horizontal* swipe can produce.
   *
   * 1007 translates the wheel on both axes, so a lateral two-finger swipe arrives as a stream of
   * LEFT/RIGHT keys and used to expand directories and bounce the focus between the panes. The
   * stream is indistinguishable from keys except by speed, so each press is held for one commit
   * window; if a second one lands inside it the pair is a swipe and the whole gesture is dropped.
   */
  const gestureGuard = useRef(createWheelGestureGuard());
  const gestureTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const guardDiscreteKey = useCallback((action: () => void) => {
    const verdict = gestureGuard.current.press(Date.now());
    if (gestureTimer.current) {
      clearTimeout(gestureTimer.current);
      gestureTimer.current = null;
    }
    if (verdict === "swallow") return;
    gestureTimer.current = setTimeout(() => {
      gestureTimer.current = null;
      if (gestureGuard.current.commit()) action();
    }, WHEEL_GESTURE_COMMIT_MS);
  }, []);
  useEffect(
    () => () => {
      if (gestureTimer.current) clearTimeout(gestureTimer.current);
      gestureGuard.current.cancel();
    },
    []
  );
  // A pane that just took focus scrolls on its first key: the gate is about a burst *inside* one
  // gesture, not about how long ago the user scrolled the other pane.
  useEffect(() => {
    contentStepper.current.reset();
    cursorPacer.current.reset();
  }, [paneFocus]);

  const [rootPath, setRootPath] = useState("");
  /**
   * The cursor, remembered by **full path** rather than by row index.
   *
   * The two lists (the workspace tree and the changed-files tree) are different row sets, so an index
   * means a different file in each one — and the store used to reset the window whenever they
   * swapped, which is why a mode switch could leave the selection off-screen. A path means the same
   * file in both: the row is re-resolved from the list that is current, and the window follows the
   * row. No reset, no effect to sequence, nothing to keep in sync.
   *
   * `null` means "no choice yet" and resolves to the first row.
   */
  const [cursorPath, setCursorPath] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  /** Transient footer message (`[]` with nowhere to go), auto-cleared. */
  const [jumpNotice, setJumpNotice] = useState<string | null>(null);
  /**
   * The selected path the tree cursor has already been aligned to.
   *
   * The reveal effect must move the cursor when a selection ARRIVES (a `[` / `]` jump, a quick-open
   * pick, a Right on a file), and must not move it just because `items` was rebuilt. Rows are rebuilt
   * whenever the git status or the diff tree changes, and the reveal effect runs on every identity
   * change — so without this gate a 10s refresh tick re-ran it with a `select` action and yanked the
   * cursor back to the selected file, discarding wherever ↑/↓ had put it.
   *
   * "A selection arrived" is not the same condition as "a row is missing": the mount has no
   * selection yet, and a selection is not raised for every rebuild. Tracking the path the cursor was
   * last aligned to is what separates the two — a ref, because it is bookkeeping for an effect, not
   * rendered state.
   */
  const alignedSelectionRef = useRef<string | null>(null);

  const { gitStatus, gitRenames, gitInfo, diffStats, statusVersion, refreshGit } = useWorkspaceGit(rootPath);

  const { screenWidth, bodyHeight, paneBodyLines, treeWidth, previewWidth } = useWorkspaceLayout();

  const isDiffMode = mode === "diff";

  // The rename source for the selected row, if it is one. `gitRenames` is keyed by relative
  // path and `selectedPath` is absolute, so the lookup goes through the same conversion the
  // tree used to build the row.
  const selectedRenamedFrom = useMemo(() => {
    if (!selectedPath || gitRenames.size === 0) return undefined;
    return gitRenames.get(workspaceRelativePath(rootPath, selectedPath));
  }, [selectedPath, gitRenames, rootPath]);

  const {
    items: fullItems,
    loading: treeLoading,
    toggleDir,
    reload,
    revealPath,
    pendingReveal,
    consumePendingReveal,
  } = useFileTree(rootPath, statusVersion);
  const {
    items: diffItems,
    toggleDir: toggleDiffDir,
    revealDiffDirs,
    resetDiffCollapsed,
  } = useDiffFileTree(gitStatus, rootPath);

  // Diff mode lists only changed files (preprocessed, merged-prefix tree);
  // preview mode shows the full workspace tree.
  const items = isDiffMode ? diffItems : fullItems;
  const handleToggleDir = isDiffMode ? toggleDiffDir : toggleDir;

  // The cursor row, resolved from the remembered paths against the CURRENT list: the cursor's path
  // first (↑/↓ move it without selecting), then the selection. `-1` means this list contains neither —
  // a collapsed ancestor hides the row, or a mode switch changed the row set — and the previously
  // drawn row holds while it still exists. Jumping to the top there reads as the highlight losing the
  // user's place; the reveal chain brings the row back and the path resolves again.
  const cursorIndexRef = useRef(0);
  const cursorIndex = holdCursorIndex(
    resolveCursorIndex(items, cursorPath, selectedPath),
    cursorIndexRef.current,
    items.length
  );
  cursorIndexRef.current = cursorIndex;

  // The window follows the cursor, computed **inside the render** from the previously drawn offset.
  //
  // Derived rather than stored, because a stored offset needs someone to repair it: a mode switch
  // resets it, a shrunken list clamps it, a jump has to move it, and each of those was another place
  // to be a frame behind (that is what made the first Tab miss the selection). Here the only input is
  // "where was the window", so the frame that draws a row always draws it inside the window.
  const treeWindowRef = useRef(0);
  const treeScrollTop = ensureIndexVisible(
    cursorIndex,
    treeWindowRef.current,
    paneBodyLines,
    items.length,
    TREE_SCROLL_MARGIN
  );
  // Idempotent: the same rows and window give the same offset, so a repeated render is a no-op.
  treeWindowRef.current = treeScrollTop;

  const dirStatuses = useMemo(() => computeDirStatuses(env, gitStatus, rootPath), [env, gitStatus, rootPath]);

  const scrollActivePane = useCallback(
    (direction: "up" | "down" | "top", step: number = PREVIEW_SCROLL_STEP) => {
      const ref = mode === "preview" ? previewRef.current : diffRef.current;
      if (!ref) return;
      if (direction === "top") ref.scrollToTop(1);
      else if (direction === "up") ref.scrollUp({ step });
      else ref.scrollDown({ step });
    },
    [mode]
  );

  /**
   * Move the tree cursor to a row of the CURRENT list.
   *
   * Sets the path, nothing else: the row is resolved from it on render, and the window is derived
   * from the row, so "move the cursor" and "keep it visible" are one expression instead of two
   * writes that can disagree.
   */
  const moveCursor = useCallback(
    (nextIndex: number) => {
      const clamped = Math.max(0, Math.min(nextIndex, Math.max(0, items.length - 1)));
      setCursorPath(items[clamped]?.path ?? null);
    },
    [items]
  );

  // Jump between files that have git changes (`[` / `]`), wrapping around.
  //
  // The decision (walk order, wrap-around, reveal chain) is a pure function in
  // `workspace-diff-tree` so it can be pinned by tests; this only applies it. A
  // hidden target is expanded first because its row is absent from `items` —
  // otherwise the cursor would move nowhere while the preview still rendered the
  // file, reading as the jump silently doing nothing. In the full-tree view
  // `revealPath` is the effect's job (keyed off `selectedPath`), so only the
  // diff pane needs the keys.
  const jumpToChanged = useCallback(
    (direction: 1 | -1) => {
      // Input reads may contain several keys, or several reads may arrive before React
      // renders again. Advance from the store, not the selection captured by that render.
      const currentSelection = useWorkspacePanel.getReadonlyState().selectedPath;
      const jump = changedFileJumpTarget(env, gitStatus, rootPath, currentSelection, direction);
      if (!jump) {
        // A silent no-op reads as a dead key. Say why: no changed files at all
        // (the git status may predate the edit the user is looking for — `r`
        // refreshes it), or the walk is already on the only changed file.
        setJumpNotice(gitStatus.size === 0 ? "no changed files — press r to refresh" : "no other changed files");
        return;
      }
      setJumpNotice(null);
      if (isDiffMode) revealDiffDirs(jump.revealKeys);
      selectFile(jump.target);
    },
    [env, gitStatus, rootPath, selectFile, isDiffMode, revealDiffDirs]
  );

  useEffect(() => {
    if (!jumpNotice) return;
    const timer = setTimeout(() => setJumpNotice(null), 2000);
    return () => clearTimeout(timer);
  }, [jumpNotice]);

  // A handoff failure is a message the user has to read after the editor is gone, so it outlives the
  // 2s used for "no other changed files" and clears itself from the store (it is not this screen's
  // state — the screen it was meant for no longer exists when it arrives).
  useEffect(() => {
    if (!editorNotice) return;
    const timer = setTimeout(() => useEditorHandoff.getActions().setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [editorNotice]);

  useEffect(() => {
    setRootPath(env.rootPath);
  }, [env]);

  // A **selection** raises the reveal request; the effect below consumes it.
  //
  // Split from consumption on purpose: the request must be raised exactly once per
  // selection, while consumption has to re-run on every `items` change (the expand
  // it triggers is itself an `items` change). Raising it here rather than inferring
  // it from a missing row is what lets the two cases be told apart — see
  // `decideReveal`.
  //
  // `revealPath` awaits the ancestor directories' loads before posting the request,
  // so consumption only ever expands a chain whose data is already in hand.
  useEffect(() => {
    if (!selectedPath || isDiffMode) return;
    void revealPath(selectedPath);
  }, [selectedPath, isDiffMode, revealPath]);

  // Full-tree view: act on the tree's reveal state.
  //
  // Reveal intent is created by a **selection**, not by a missing row. The two are
  // not the same condition, and conflating them made a directory impossible to
  // collapse: once a file was selected, collapsing its directory removed the file's
  // row, the "row missing" branch fired, and the directory was expanded again — the
  // collapse flickered for one render and came straight back.
  //
  // So a row that is absent **without** an outstanding request is left alone: that is
  // the user's own collapse, and the expand state is theirs to own. `decideReveal`
  // holds the rule; this applies it.
  //
  // Consuming the request is also what keeps this effect from looping. Expanding
  // changes `expanded`, which rebuilds `items`, which re-runs this effect — but the
  // request is consumed by the first run, so the re-run has nothing left to do. That
  // is the property the old `revealedRef` marker provided; `pendingReveal` replaces
  // it at the only point where the intent is actually known.
  //
  // Diff mode does not reveal here: a `[`/`]` jump calls `revealDiffDirs` before
  // selecting, because the row it would read the chain from is exactly the row a
  // collapsed ancestor removed.
  useEffect(() => {
    // A cleared selection forgets the alignment. Without this, re-selecting the path that was
    // selected before the clear looks "already aligned" and the cursor stays wherever it was — the
    // row would read as selected while the highlight sits on another one.
    if (!selectedPath) {
      alignedSelectionRef.current = null;
      return;
    }
    const action = decideReveal({
      rowIndex: items.findIndex((item) => item.path === selectedPath),
      selectedPath,
      pendingReveal,
      isDiffMode,
    });

    if (action.kind === "none") return;
    if (action.kind === "consume") {
      consumePendingReveal(selectedPath!);
      return;
    }

    // `select` fires on every `items` identity change, not only on a new selection. Align the cursor
    // only the first time a given selection is seen; after that the cursor is the user's.
    const alreadyAligned = alignedSelectionRef.current === selectedPath;
    alignedSelectionRef.current = selectedPath;
    if (alreadyAligned) return;

    // The selection becomes the cursor's path: the row and the window follow from it on render.
    setCursorPath(selectedPath);
    // A satisfied request is retired here so the post-expand re-run is a no-op
    // instead of expanding again forever.
    if (pendingReveal === selectedPath) consumePendingReveal(selectedPath!);
  }, [selectedPath, items, isDiffMode, pendingReveal, consumePendingReveal]);

  /**
   * Hand the selected file to the host's editor.
   *
   * The round-trip marker has to be written *before* the handoff: the host unmounts this screen while
   * the editor runs, so the code after the `await` may find a different React tree (or none). The
   * marker is what the resumed panel reads to refresh the caches the edit invalidated.
   */
  const openSelectedInEditor = useCallback(
    async (target: EditorTarget) => {
      if (!adapter?.openInEditor) return;
      useEditorHandoff.getActions().beginRoundTrip(target.path);
      // Give the screen back before the handoff: the editor draws on the primary buffer, and the
      // panel's own alternate buffer is what the host is about to tear down. Doing it here (rather
      // than in the unmount cleanup) keeps the renderer alive and consistent for the switch, and
      // keeps the chat behind it untouched.
      setOptions({ isAlternateBufferEnabled: false });
      try {
        await adapter.openInEditor(target);
      } catch (error) {
        // The handoff never started (remote workspace, no local editor): drop the marker so a later
        // mount does not refresh for nothing, take the panel's screen back, and say why in the footer.
        useEditorHandoff.getActions().consumeRoundTrip();
        useEditorHandoff.getActions().setNotice(errorMessage(error));
        setOptions({ isAlternateBufferEnabled: true });
      }
    },
    [adapter, setOptions]
  );

  // Full manual refresh: drop every cache, reload the tree, reset pane scroll,
  // collapse state in BOTH trees, and re-fetch git state.
  const refreshAll = useCallback(() => {
    clearDirCache();
    clearGitStatusCache();
    clearWorkspaceDiffStatsCache();
    clearWorkspaceFileListCache();
    clearContentCache();
    clearWorkspaceDiffCache();
    reload();
    // Diff mode's collapse state lives in `useDiffFileTree`, not in the store, so
    // `reload()` above does not touch it — without this the diff tree would keep
    // directories collapsed across a refresh while the full tree resets.
    resetDiffCollapsed();
    // The cursor/scroll reset with the trees, so the reveal effect must be allowed to place the
    // cursor on the selected file again — otherwise `r` would leave the cursor wherever the row
    // indices happened to land after the re-list.
    alignedSelectionRef.current = null;
    // ...and the reveal has to be RAISED again, not just re-allowed: `reload()` empties the expand
    // state, so a nested selection has no row left, and `decideReveal` deliberately does not expand
    // for a bare missing row (that rule is what keeps a user's own collapse shut). The effect above
    // only re-runs when the selection changes, which a refresh does not do — so without this `r`
    // collapsed the tree under a highlighted row that was no longer the file in the preview.
    // The diff tree needs nothing here: `resetDiffCollapsed` re-expands every directory.
    if (!isDiffMode && selectedPath) void revealPath(selectedPath);
    scrollActivePane("top");
    setRefreshToken((t) => t + 1);
    void refreshGit(rootPath);
  }, [reload, scrollActivePane, refreshGit, rootPath, resetDiffCollapsed, isDiffMode, selectedPath, revealPath]);

  /**
   * Refresh what an edit can change, without touching the tree.
   *
   * The editor wrote one file, so the caches that describe file *content* and repository *status* are
   * stale — but the tree's own state must survive: `refreshAll` also clears the expanded chain, and
   * that is the one thing the resumed screen cannot rebuild on its own. The selection reveal below
   * (raised by `selectedPath` on mount) is what expands the edited file's chain and puts the cursor
   * back on it, exactly as a `[`/`]` jump or a quick-open pick does.
   */
  const refreshAfterEdit = useCallback(() => {
    clearGitStatusCache();
    clearWorkspaceDiffStatsCache();
    clearWorkspaceFileListCache();
    clearContentCache();
    clearWorkspaceDiffCache();
    setRefreshToken((t) => t + 1);
    void refreshGit(rootPath);
  }, [refreshGit, rootPath]);

  // An editor handoff is the one refresh that happens without a keypress: the panel spent the edit
  // unmounted, so every cache still describes the pre-edit workspace. `rootPath` gates it because the
  // first render still has the empty string and the refresh needs the real root.
  useEffect(() => {
    if (!rootPath) return;
    if (!useEditorHandoff.getReadonlyState().roundTrip) return;
    useEditorHandoff.getActions().consumeRoundTrip();
    refreshAfterEdit();
  }, [rootPath, refreshAfterEdit]);

  /** Keybindings that work regardless of which pane has focus. Returns true when handled. */
  const handleGlobalKey = useCallback(
    (inputChar: string, key: Key): boolean => {
      if (key.tab) {
        // Switching INTO the diff view: a selected file that has no changes has nothing to show
        // there, and no row in the changed-files tree either — so the pane used to open on an empty
        // diff while the highlight sat on an unrelated row. Select the first changed file instead.
        //
        // Applied in the same handler as the mode switch (both are store writes, so they land in one
        // render): the tree, the highlight and the pane change together, with no effect to be a frame
        // behind. `focus: false` keeps the keyboard where the user left it.
        //
        // And when NO file has a diff, the selection is dropped rather than kept: the same stale
        // selection would otherwise render an empty document with no row under the highlight, which
        // reads as "this file is unchanged" only if you already knew the worktree was clean. The
        // verdict needs a completed `git status` read (`statusVersion`), because an empty map before
        // the first read is "not looked yet", not "nothing changed".
        if (!isDiffMode) {
          const advice = defaultDiffSelection(env, gitStatus, rootPath, selectedPath);
          if (advice?.action === "select") {
            revealDiffDirs(advice.revealKeys);
            selectFile(advice.target, { focus: false });
          } else if (advice?.action === "clear" && statusVersion > 0) {
            clearSelection();
          }
        }
        toggleMode();
        return true;
      }
      if (key.escape) {
        close();
        return true;
      }
      if (inputChar === "r" && !key.ctrl) {
        refreshAll();
        return true;
      }
      if (key.ctrl && inputChar === "p") {
        openQuickOpen();
        return true;
      }
      if (key.ctrl && inputChar === "e") {
        // The same chord that opened the panel closes it: the chat screen only ever opens, so the
        // close half lives here, with the screen it belongs to.
        close();
        return true;
      }
      if (inputChar === "e" && !key.ctrl && !key.meta && canEdit) {
        // The cursor row is what "selected" means to every other key in this pane (`enter` opens it);
        // a directory has nothing to edit, and the key is consumed rather than falling through.
        const row = items[cursorIndex];
        if (row?.type === "file") {
          // Carry the first visible source line so the editor opens where the user was reading. Only
          // the preview knows a *source* line: the diff view's scroll state counts display rows
          // (hunks, headers, collapsed regions), which would land somewhere else in the file.
          const line = mode === "preview" ? previewRef.current?.getScrollState().startLine : undefined;
          void openSelectedInEditor({ path: row.path, ...(line ? { line } : {}) });
        }
        return true;
      }
      // The renderer delivers a whole stdin read, not necessarily one character. Only
      // bracket-only chunks are navigation; mixed text and escape/mouse reports are not.
      if (!key.ctrl && !key.meta && /^[[\]]+$/.test(inputChar)) {
        for (const char of inputChar) jumpToChanged(char === "]" ? 1 : -1);
        return true;
      }
      return false;
    },
    [
      toggleMode,
      close,
      refreshAll,
      openQuickOpen,
      jumpToChanged,
      canEdit,
      items,
      cursorIndex,
      mode,
      openSelectedInEditor,
      isDiffMode,
      env,
      gitStatus,
      rootPath,
      selectedPath,
      revealDiffDirs,
      selectFile,
      clearSelection,
      statusVersion,
    ]
  );

  /** Tree-pane navigation (arrows expand/select, enter toggles). */
  const handleTreeKey = useCallback(
    (key: Key) => {
      // Plain cursor moves. The wheel cannot reach this pane — the panel claims the mouse for its
      // whole lifetime and only the preview decodes the reports — so ↑/↓ here are keys and nothing
      // else.
      if (key.upArrow) {
        moveCursor(cursorIndex - 1);
        return;
      }
      if (key.downArrow) {
        moveCursor(cursorIndex + 1);
        return;
      }
      if (key.rightArrow) {
        // A trackpad's horizontal swipe reaches a pane as a stream of ←/→ when the wheel is being
        // translated (the preview), so these go through the gesture guard: a swipe must not expand a
        // directory or move focus between the panes. Over the tree the mouse is claimed for real, and
        // the swipe arrives as an SGR report instead — the guard is what covers the hosts where the
        // mouse modes are unavailable (`MY_AGENT_DISABLE_MOUSE`, a terminal without 1006).
        guardDiscreteKey(() => {
          const current = items[cursorIndex];
          if (!current) return;
          if (current.type === "directory") {
            if (!current.expanded) {
              void handleToggleDir(current.path);
              return;
            }
            setPaneFocus("preview");
            return;
          }
          if (selectedPath === current.path) {
            setPaneFocus("preview");
            return;
          }
          selectFile(current.path);
        });
        return;
      }
      if (key.leftArrow) {
        guardDiscreteKey(() => {
          const current = items[cursorIndex];
          if (current?.type === "directory" && current.expanded) {
            void handleToggleDir(current.path);
            return;
          }
          if (current && current.indent > 0) {
            for (let i = cursorIndex - 1; i >= 0; i--) {
              const candidate = items[i];
              if (candidate && candidate.indent === current.indent - 1) {
                moveCursor(i);
                break;
              }
            }
          }
        });
        return;
      }
      if (key.return) {
        const current = items[cursorIndex];
        if (!current) return;
        if (current.type === "directory") void handleToggleDir(current.path);
        else selectFile(current.path);
      }
    },
    [cursorIndex, items, moveCursor, handleToggleDir, selectedPath, selectFile, setPaneFocus, guardDiscreteKey]
  );

  /**
   * Whether the preview pane is showing the zoomable image view.
   *
   * Only then do `+`/`-`/`0` and the arrow keys mean zoom and pan. Everything else in this pane is
   * text or a diff, where the arrows must keep scrolling exactly as before.
   */
  const imageViewActive =
    mode === "preview" &&
    selectedPath !== null &&
    isImagePath(selectedPath) &&
    Boolean(env.imageToText) &&
    !screenReader;

  /** Preview-pane navigation (scroll the file/diff, ← returns to the tree, `+`/`-`/`0` zoom images). */
  const handlePreviewKey = useCallback(
    (key: Key) => {
      if (imageViewActive) {
        // Zoom/pan owns the arrow keys only while zoomed: at 1× the window is the whole image, so
        // there is nothing to pan and scrolling keeps its old meaning.
        const zoomed = imageZoom > 1;
        if (zoomed) {
          // Directions, not distances: the store sizes the step from the visible window, so a press
          // moves the same number of CELLS at 2× and at 8× (a constant step skipped a whole screen
          // at deep zoom, where the pannable range is large and the window is small).
          if (key.upArrow) {
            if (cursorAdmits()) panImage(0, -1);
            return;
          }
          if (key.downArrow) {
            if (cursorAdmits()) panImage(0, 1);
            return;
          }
          // ←/→ deliberately skip `guardDiscreteKey`: panning is the one horizontal binding where a
          // key press and a trackpad swipe mean the same thing (one step vs. a stream of steps, and
          // a stream is exactly what panning wants). The guard exists to tell "one decision" from "a
          // gesture it must not act on", and here there is no decision to protect — sending it
          // through the guard is what made a swipe over a zoomed image pan NOTHING at all, because
          // the burst was swallowed as a swipe. The pace gate still applies, so a fast swipe pans at
          // the panel's scroll rate instead of one step per notch.
          if (key.leftArrow) {
            if (cursorAdmits()) panImage(-1, 0);
            return;
          }
          if (key.rightArrow) {
            if (cursorAdmits()) panImage(1, 0);
            return;
          }
        }
        if (key.leftArrow) {
          guardDiscreteKey(() => setPaneFocus("tree"));
          return;
        }
        if (key.rightArrow) return;
        if (key.upArrow) {
          const rows = contentRows();
          if (rows > 0) scrollActivePane("up", rows);
          return;
        }
        if (key.downArrow) {
          const rows = contentRows();
          if (rows > 0) scrollActivePane("down", rows);
        }
        return;
      }

      if (key.leftArrow) {
        guardDiscreteKey(() => setPaneFocus("tree"));
        return;
      }
      if (key.rightArrow) return;
      if (!selectedPath) return;
      if (key.upArrow) {
        const rows = contentRows();
        if (rows > 0) scrollActivePane("up", rows);
        return;
      }
      if (key.downArrow) {
        const rows = contentRows();
        if (rows > 0) scrollActivePane("down", rows);
      }
    },
    [
      imageViewActive,
      imageZoom,
      panImage,
      selectedPath,
      scrollActivePane,
      setPaneFocus,
      contentRows,
      cursorAdmits,
      guardDiscreteKey,
    ]
  );

  /** Zoom keys, only while an image preview is on screen. Returns whether the key was consumed. */
  const handleImageZoomKey = useCallback(
    (inputChar: string) => {
      if (!imageViewActive) return false;
      if (inputChar === "+" || inputChar === "=") {
        zoomImage(1);
        return true;
      }
      if (inputChar === "-" || inputChar === "_") {
        zoomImage(-1);
        return true;
      }
      if (inputChar === "0") {
        resetImageView();
        return true;
      }
      return false;
    },
    [imageViewActive, resetImageView, zoomImage]
  );

  useWorkspacePanelInput(
    (inputChar, key) => {
      // A mouse report is text by the time it reaches us (the renderer has no mouse parser). Decode
      // it here, where a wheel means something: the CONTENT pane scrolls, and only while it has
      // focus — the tree never scrolls, so a wheel tick over the tree does nothing at all. Clicks and
      // releases decode to nothing and are dropped. Every other surface is protected one level up
      // (they used to land in the chat box after `Esc`).
      const report = isMouseReport(inputChar) ? parseMouseReports(inputChar) : [];
      if (report.length > 0) {
        // One report per notch: a fast spin arrives as several in one read, and the content stepper
        // paces them exactly as it paced the arrow keys this replaced.
        for (const one of report) {
          const direction = wheelDirection(one);
          const vertical = direction === "up" ? -1 : direction === "down" ? 1 : 0;
          if (vertical === 0 || paneFocus !== "preview") continue;
          // A zoomed image pans instead of scrolling, exactly as the arrow keys make it behave.
          if (imageViewActive && imageZoom > 1) {
            if (cursorAdmits()) panImage(0, vertical);
          } else {
            const rows = contentRows();
            if (rows > 0) scrollActivePane(vertical === 1 ? "down" : "up", rows);
          }
        }
        return;
      }
      if (isIncompleteMouseReport(inputChar)) return;
      if (handleGlobalKey(inputChar, key)) return;
      if (paneFocus === "tree") handleTreeKey(key);
      else if (!handleImageZoomKey(inputChar)) handlePreviewKey(key);
    },
    // The quick-open overlay is the other workspace sub-surface: while it is up it owns the keys.
    // This is the one surface that receives mouse reports — its file view decodes the wheel.
    { when: !quickOpen, acceptsMouseReports: true }
  );

  return (
    <WorkspaceSizeGate>
      <Box flexDirection="column" flexGrow={1} width={screenWidth} height={bodyHeight + HEADER_LINES + FOOTER_LINES}>
        <WorkspaceModeHeader mode={mode} rootPath={rootPath} gitInfo={gitInfo} diffStats={diffStats} />

        {quickOpen ? (
          <WorkspaceQuickOpen rootPath={rootPath} width={screenWidth} height={bodyHeight} />
        ) : (
          <Box flexDirection="row" flexGrow={1} height={bodyHeight} gap={0}>
            <WorkspacePane active={paneFocus === "tree"} width={treeWidth} height={bodyHeight}>
              <FileTree
                items={items}
                gitStatus={gitStatus}
                dirStatuses={dirStatuses}
                rootPath={rootPath}
                cursorIndex={cursorIndex}
                selectedPath={selectedPath}
                scrollTop={treeScrollTop}
                visibleCount={paneBodyLines}
                loading={isDiffMode ? statusVersion === 0 : treeLoading}
                emptyLabel={isDiffMode ? "(no changes)" : undefined}
                diffStats={diffStats?.files ?? null}
              />
            </WorkspacePane>

            <WorkspacePane active={paneFocus === "preview"} width={undefined} height={bodyHeight}>
              <WorkspacePreviewPane
                mode={mode}
                rootPath={rootPath}
                selectedPath={selectedPath}
                {...(selectedRenamedFrom !== undefined ? { renamedFrom: selectedRenamedFrom } : {})}
                refreshToken={refreshToken}
                width={previewWidth - 2}
                height={paneBodyLines}
                previewRef={previewRef}
                diffRef={diffRef}
              />
            </WorkspacePane>
          </Box>
        )}

        <Box flexShrink={0} height={FOOTER_LINES} paddingX={1}>
          <Text color={COLORS.muted} dimColor>
            {jumpNotice ?? editorNotice ?? workspacePanelHint({ edit: canEdit })}
          </Text>
        </Box>
      </Box>
    </WorkspaceSizeGate>
  );
};
