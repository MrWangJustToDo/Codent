import { createState } from "reactivity-store";

import { imagePanForZoom, imagePanStep } from "../utils/image-viewport.js";

// ============================================================================
// Types
// ============================================================================

/** Right-pane content mode in the workspace file browser. */
export type WorkspaceMode = "preview" | "diff";

/** Left/right pane focus between file tree and preview/diff pane. */
export type WorkspacePaneFocus = "tree" | "preview";

export type WorkspaceView = "closed" | "workspace";

// ============================================================================
// State
// ============================================================================

/** Active quick-open (fuzzy file finder) session, or null when closed. */
export interface WorkspaceQuickOpenState {
  query: string;
  cursor: number;
}

/**
 * Zoom levels for the image preview, in order. `1` is "fit the whole image".
 *
 * Discrete steps rather than free scaling: each step re-decodes a new source window, and a smooth
 * factor would decode a new grid per keypress for no visible gain.
 */
export const IMAGE_ZOOM_STEPS = [1, 1.5, 2, 3, 4, 6, 8] as const;

/** Deepest zoom. Beyond this the source pixels are upsampled past usefulness. */
export const MAX_IMAGE_ZOOM = IMAGE_ZOOM_STEPS[IMAGE_ZOOM_STEPS.length - 1]!;

/**
 * What the preview needs to know to turn a pan keypress into a step, published by the component.
 *
 * The store cannot derive it: the pane's cell box comes from layout and the image size comes from a
 * render. Without it, all it can do is move by a fixed fraction of the *remaining* range, and that
 * range grows as the window shrinks — which is exactly what made a press at 8× jump a whole screen.
 */
export interface WorkspaceImageGeometry {
  imageWidth: number;
  imageHeight: number;
  maxCols: number;
  maxRows: number;
  pixelAspect: number;
}

export const useWorkspacePanel = createState(
  () => ({
    view: "closed" as WorkspaceView,
    mode: "preview" as WorkspaceMode,
    paneFocus: "tree" as WorkspacePaneFocus,
    selectedPath: null as string | null,
    quickOpen: null as WorkspaceQuickOpenState | null,
    /**
     * Image preview viewport: zoom level plus the window's position, both axes in [0, 1].
     *
     * It lives in the store rather than in the preview component because the KEYS are handled by
     * `WorkspaceFileMode` while the picture is drawn by `WorkspaceImagePreview` — the store is the
     * only place both can see. `0.5` is centred, and `imageZoom === 1` means "whole image".
     */
    imageZoom: 1 as number,
    imagePanX: 0.5,
    imagePanY: 0.5,
    imageGeometry: null as WorkspaceImageGeometry | null,
  }),
  {
    withActions: (state) => ({
      open: () => {
        state.view = "workspace";
        state.mode = "preview";
        state.selectedPath = null;
        state.paneFocus = "tree";
        state.quickOpen = null;
        state.imageZoom = 1;
        state.imagePanX = 0.5;
        state.imagePanY = 0.5;
        state.imageGeometry = null;
      },
      close: () => {
        state.view = "closed";
        state.selectedPath = null;
        state.quickOpen = null;
        state.imageZoom = 1;
        state.imagePanX = 0.5;
        state.imagePanY = 0.5;
        state.imageGeometry = null;
      },
      openQuickOpen: () => {
        state.quickOpen = { query: "", cursor: 0 };
      },
      closeQuickOpen: () => {
        state.quickOpen = null;
      },
      setQuickOpenQuery: (query: string) => {
        if (state.quickOpen) state.quickOpen = { ...state.quickOpen, query, cursor: 0 };
      },
      setQuickOpenCursor: (cursor: number) => {
        if (state.quickOpen) state.quickOpen = { ...state.quickOpen, cursor };
      },
      moveQuickOpenCursor: (delta: number, total: number) => {
        if (!state.quickOpen) return;
        const count = Math.max(0, total);
        if (count === 0) return;
        const cursor = (((state.quickOpen.cursor + delta) % count) + count) % count;
        state.quickOpen = { ...state.quickOpen, cursor };
      },
      /**
       * Select a file for the content pane.
       *
       * `focus: false` is for a selection the *panel* makes rather than the user — the diff view's
       * default (see `defaultDiffSelection`), which must not pull the keyboard out of the tree the
       * user is browsing just because the pane now has a file in it.
       */
      selectFile: (path: string, options?: { focus?: boolean }) => {
        state.selectedPath = path;
        if (options?.focus !== false) state.paneFocus = "preview";
        // A viewport belongs to the picture being looked at, not to the panel: the next file starts
        // fitted and centred, and publishes its own geometry once it renders.
        state.imageZoom = 1;
        state.imagePanX = 0.5;
        state.imagePanY = 0.5;
        state.imageGeometry = null;
      },
      /**
       * Drop the selection, leaving the content pane with nothing to show.
       *
       * The diff view's own case: a file with no changes has no diff, and a clean worktree has no
       * changed file to fall back to, so keeping the old selection would render an empty document
       * under a highlight that has no row. Focus is left alone — the placeholder pane is a message,
       * not a target, and pulling the keyboard somewhere the user did not ask for is worse than
       * leaving it where their hands are. The image viewport resets for the same reason it does on
       * `selectFile`: it described the picture that is now gone.
       */
      clearSelection: () => {
        state.selectedPath = null;
        state.imageZoom = 1;
        state.imagePanX = 0.5;
        state.imagePanY = 0.5;
        state.imageGeometry = null;
      },
      /**
       * Switch the right pane between preview and diff.
       *
       * Nothing else to reset: the two row sets differ, but the tree cursor is remembered as a
       * **path** and the window is derived from the row that path resolves to
       * (`resolveCursorIndex` + `ensureIndexVisible`), so a mode switch re-resolves both by itself.
       * A stored offset used to live here and had to be reset with the rows — the reset is what left
       * the selection off-screen on the way into the diff view.
       */
      setMode: (mode: WorkspaceMode) => {
        state.mode = mode;
      },
      toggleMode: () => {
        state.mode = state.mode === "preview" ? "diff" : "preview";
      },
      setPaneFocus: (paneFocus: WorkspacePaneFocus) => {
        state.paneFocus = paneFocus;
      },
      togglePaneFocus: () => {
        state.paneFocus = state.paneFocus === "tree" ? "preview" : "tree";
      },
      /** Publish the geometry the preview just rendered with, so panning can size its step. */
      setImageGeometry: (geometry: WorkspaceImageGeometry) => {
        const previous = state.imageGeometry;
        if (
          previous &&
          previous.imageWidth === geometry.imageWidth &&
          previous.imageHeight === geometry.imageHeight &&
          previous.maxCols === geometry.maxCols &&
          previous.maxRows === geometry.maxRows &&
          previous.pixelAspect === geometry.pixelAspect
        ) {
          // Same geometry, new object: assigning anyway would re-render the panel for nothing on
          // every keypress that re-decodes the same size.
          return;
        }
        state.imageGeometry = geometry;
      },
      /** Step one zoom level up/down; panning is clamped by the preview, which knows the geometry. */
      zoomImage: (direction: 1 | -1) => {
        const current = IMAGE_ZOOM_STEPS.findIndex((step) => step >= state.imageZoom);
        const index = current === -1 ? IMAGE_ZOOM_STEPS.length - 1 : current;
        const next = Math.min(IMAGE_ZOOM_STEPS.length - 1, Math.max(0, index + direction));
        const currentZoom = state.imageZoom;
        const nextZoom = IMAGE_ZOOM_STEPS[next]!;
        const geometry = state.imageGeometry;
        if (geometry && nextZoom > 1 && nextZoom !== currentZoom) {
          const pan = imagePanForZoom({
            ...geometry,
            fromZoom: currentZoom,
            toZoom: nextZoom,
            panX: state.imagePanX,
            panY: state.imagePanY,
          });
          state.imagePanX = pan.x;
          state.imagePanY = pan.y;
        } else if (nextZoom === 1) {
          // Zooming out to "fit" means the window IS the whole image, so an offset would be a position
          // inside nothing.
          state.imagePanX = 0.5;
          state.imagePanY = 0.5;
        }
        state.imageZoom = nextZoom;
      },
      /**
       * Pan one visible-window's worth of the picture, in the given directions.
       *
       * Takes DIRECTIONS, not distances: the step depends on the zoom and on the image, and only the
       * store's geometry knows both. Moving by a constant fraction of the visible window is what
       * keeps the on-screen rate the same at every zoom level.
       */
      panImage: (dx: -1 | 0 | 1, dy: -1 | 0 | 1) => {
        if (state.imageZoom <= 1) return;
        const geometry = state.imageGeometry;
        if (!geometry) return;
        const step = imagePanStep({ ...geometry, zoom: state.imageZoom });
        state.imagePanX = Math.min(1, Math.max(0, state.imagePanX + dx * step.x));
        state.imagePanY = Math.min(1, Math.max(0, state.imagePanY + dy * step.y));
      },
      resetImageView: () => {
        state.imageZoom = 1;
        state.imagePanX = 0.5;
        state.imagePanY = 0.5;
      },
    }),
    withNamespace: "useWorkspacePanel",
    withDeepSelector: false,
    withStableSelector: true,
  }
);
