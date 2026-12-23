/**
 * Image preview for the workspace panel.
 *
 * A half-block renderer gives 1×2 pixels per cell, so the picture on screen is a downscaled raster
 * — at panel size a 2172px screenshot is ~14× reduced. Two things follow, and both live here:
 *
 *  - the whole pane is used (`FileContent` measures it and passes the budget in), and
 *  - detail is reached by **zooming into a source window** rather than by a bigger raster: at 8×
 *    the same cells cover 1/8 of the image, so the pixels per cell are real pixels.
 *
 * The window is computed here and rendered by the host (`CoreEnv.imageToText({ region })`), because
 * only the host decodes — asking it for the whole image at 8× and cropping client-side would mean
 * megabytes of ANSI instead of one screenful.
 */

import { Box, getBoundingBox, Text } from "ink";
import { useEffect, useMemo, useRef, useState } from "react";

import { useCoreEnv } from "../context/core-env-context.js";
import {
  useNativeTerminalImageSnapshot,
  useNativeTerminalImageSurface,
} from "../context/native-terminal-image-context.js";
import { useWorkspacePanel } from "../hooks/use-workspace-panel.js";
import { COLORS } from "../theme/colors.js";
import { loadImagePreview } from "../utils/image-preview-cache.js";
import {
  imagePreviewBudget,
  imageViewRegion,
  nativeImagePixelBudget,
  nativeImageRequestKey,
  TERMINAL_TEXT_CELL_PIXEL_ASPECT,
  terminalCellPixelAspect,
} from "../utils/image-viewport.js";
import { loadNativeImagePreview } from "../utils/native-image-preview-cache.js";

import { PreviewHeader } from "./PreviewHeader.js";

import type { CoreEnvImagePngResult } from "@codent/core";
import type { DOMElement } from "ink";

const IMAGE_PREVIEW_MESSAGE = "Image — preview not available for this file.";

type PreviewState =
  | { status: "loading" }
  | { status: "error" }
  // The path is part of the state: rows and the source size belong to ONE picture. Without it, a
  // file switch kept the previous rows under the new name, and a zoom pressed before the new file
  // landed computed its window from the OLD image's dimensions.
  | { status: "ready"; path: string; rows: string[]; imageWidth: number; imageHeight: number };

interface NativePreviewState {
  /** The exact request geometry this result belongs to. */
  requestKey: string;
  result: CoreEnvImagePngResult;
}

/**
 * How long a pan waits for the next keypress before decoding.
 *
 * Each window is a separate decode (and, over a remote env, a separate upload), so holding an arrow
 * key would otherwise queue one full decode per repeat. Zoom is deliberately NOT delayed: it is a
 * discrete action where the keypress IS the answer.
 */
const PAN_SETTLE_MS = 16;

export interface WorkspaceImagePreviewProps {
  filePath: string;
  /** Pane width in cells, minus the pane's own chrome. */
  width: number;
  /** Pane height in rows, including this component's title row. */
  height?: number;
  /** 24-bit color (false under `NO_COLOR` / a screen reader). */
  color: boolean;
}

export const WorkspaceImagePreview = ({ filePath, width, height, color }: WorkspaceImagePreviewProps) => {
  const env = useCoreEnv();
  const imageSurface = useNativeTerminalImageSurface();
  const nativeSnapshot = useNativeTerminalImageSnapshot();
  const nativeProtocol = nativeSnapshot.protocol;
  const cellPixelWidth = nativeSnapshot.cellPixelWidth;
  const cellPixelHeight = nativeSnapshot.cellPixelHeight;
  const imageRegionRef = useRef<DOMElement | null>(null);
  const [nativePreview, setNativePreview] = useState<NativePreviewState | null>(null);
  const zoom = useWorkspacePanel((state) => state.imageZoom);
  const panX = useWorkspacePanel((state) => state.imagePanX);
  const panY = useWorkspacePanel((state) => state.imagePanY);
  const { setImageGeometry } = useWorkspacePanel.getActions();
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const fileName = useMemo(() => filePath.split("/").pop() || filePath, [filePath]);
  const previousZoom = useRef(zoom);

  const { maxCols, maxRows } = imagePreviewBudget(width, height);
  const nativeCellPixelAspect = terminalCellPixelAspect(cellPixelWidth, cellPixelHeight);
  const nativePixelBudget = useMemo(
    () =>
      nativeImagePixelBudget({
        maxCols,
        maxRows,
        cellPixelWidth,
        cellPixelHeight,
      }),
    [maxCols, maxRows, cellPixelWidth, cellPixelHeight]
  );
  // The window is computed from the size a previous render reported: at 1× there is no window at all,
  // which is also what teaches us the size in the first place. Kept as two numbers (not the result
  // object) so the effect's dependency list is primitive — an object would be new on every render and
  // re-run the decode on its own answer.
  const shown = state.status === "ready" && state.path === filePath ? state : null;
  const imageWidth = shown?.imageWidth ?? 0;
  const imageHeight = shown?.imageHeight ?? 0;
  const textRegion = useMemo(
    () =>
      imageViewRegion({
        imageWidth,
        imageHeight,
        maxCols,
        maxRows,
        zoom,
        panX,
        panY,
        pixelAspect: TERMINAL_TEXT_CELL_PIXEL_ASPECT,
      }),
    [imageWidth, imageHeight, maxCols, maxRows, zoom, panX, panY]
  );
  const nativeRegion = useMemo(
    () =>
      imageViewRegion({
        imageWidth,
        imageHeight,
        maxCols,
        maxRows,
        zoom,
        panX,
        panY,
        pixelAspect: nativeCellPixelAspect,
      }),
    [imageWidth, imageHeight, maxCols, maxRows, zoom, panX, panY, nativeCellPixelAspect]
  );
  const nativeRequestKey = useMemo(
    () =>
      nativeImageRequestKey({
        path: filePath,
        maxCols,
        maxRows,
        cellPixelWidth,
        cellPixelHeight,
        ...(nativeRegion ? { region: nativeRegion } : {}),
      }),
    [filePath, maxCols, maxRows, cellPixelWidth, cellPixelHeight, nativeRegion]
  );

  useEffect(() => {
    if (width <= 0) return;
    const controller = new AbortController();
    const { signal } = controller;
    let cancelled = false;

    setState((previous) =>
      previous.status === "ready" && previous.path === filePath ? previous : { status: "loading" }
    );
    const zoomChanged = previousZoom.current !== zoom;
    previousZoom.current = zoom;
    const delay = imageWidth > 0 && !zoomChanged ? PAN_SETTLE_MS : 0;
    const timer = setTimeout(async () => {
      const canRenderNative = Boolean(nativeProtocol && imageSurface && env.imageToPng);
      if (canRenderNative && env.imageToPng) {
        try {
          const prepared = await loadNativeImagePreview({
            env,
            path: filePath,
            maxWidth: nativePixelBudget.maxWidth,
            maxHeight: nativePixelBudget.maxHeight,
            ...(nativeRegion ? { region: nativeRegion } : {}),
            signal,
          });
          if (cancelled || signal.aborted) return;
          if (prepared) {
            // Keep the previous frame on screen until the result for THIS request arrives; the
            // frame surface pairs this key with the result so an old result can never be stamped
            // with a newer pan/zoom version.
            setNativePreview({ requestKey: nativeRequestKey, result: prepared });
            setImageGeometry({
              imageWidth: prepared.imageWidth,
              imageHeight: prepared.imageHeight,
              maxCols,
              maxRows,
              pixelAspect: nativeCellPixelAspect,
            });
            setState({
              status: "ready",
              path: filePath,
              rows: [],
              imageWidth: prepared.imageWidth,
              imageHeight: prepared.imageHeight,
            });
            return;
          }
        } catch {
          if (cancelled || signal.aborted) return;
          // A failed native preparation uses the existing text preview path below.
        }
      }
      if (cancelled || signal.aborted) return;
      setNativePreview(null);
      try {
        const result = await loadImagePreview({
          env,
          path: filePath,
          maxCols,
          maxRows,
          color,
          ...(textRegion ? { region: textRegion } : {}),
          signal,
        });
        if (cancelled || signal.aborted) return;
        if (result)
          setImageGeometry({
            imageWidth: result.imageWidth,
            imageHeight: result.imageHeight,
            maxCols,
            maxRows,
            pixelAspect: TERMINAL_TEXT_CELL_PIXEL_ASPECT,
          });
        setState(
          result && result.rows.length > 0
            ? {
                status: "ready",
                path: filePath,
                rows: result.rows,
                imageWidth: result.imageWidth,
                imageHeight: result.imageHeight,
              }
            : { status: "error" }
        );
      } catch {
        if (cancelled || signal.aborted) return;
        setState({ status: "error" });
      }
    }, delay);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      // Cancel the in-flight upload/decode so a rapid pan/zoom keeps only the newest request.
      controller.abort();
    };
  }, [
    env,
    filePath,
    maxCols,
    maxRows,
    color,
    nativeProtocol,
    imageSurface,
    zoom,
    panX,
    panY,
    width,
    imageWidth,
    imageHeight,
    nativeCellPixelAspect,
    nativePixelBudget.maxWidth,
    nativePixelBudget.maxHeight,
    nativeRegion,
    textRegion,
    nativeRequestKey,
    setImageGeometry,
  ]);

  // File switches release the previous picture's terminal placement. Pan/zoom must NOT clear it —
  // the previous frame stays visible until the matching result for the new window arrives.
  useEffect(() => {
    imageSurface?.clear();
  }, [imageSurface, filePath]);

  useEffect(() => {
    if (!imageSurface) return;
    return () => imageSurface.clear();
  }, [imageSurface]);

  const nativeResult = nativePreview?.result ?? null;
  const nativeFrameReady =
    nativePreview !== null && nativePreview.requestKey === nativeRequestKey && nativeProtocol !== null;
  const previewPath = state.status === "ready" ? state.path : undefined;

  useEffect(() => {
    if (!imageSurface) return;
    const ready = previewPath === filePath;
    if (!nativeProtocol || !ready || !nativePreview) {
      imageSurface.clear();
      return;
    }
    if (!nativeFrameReady) {
      // Request in flight for a new window: leave the previous frame placed (no blank/collapse).
      return;
    }
    const bounds = imageRegionRef.current ? getBoundingBox(imageRegionRef.current) : null;
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
    const result = nativePreview.result;
    const region = result.region;
    imageSurface.setFrame({
      version: `${nativePreview.requestKey}|src=${result.imageWidth}x${result.imageHeight}|r=${region.x},${region.y},${region.width},${region.height}|b=${result.data.byteLength}`,
      data: result.data,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      aspectRatio: region.width / region.height,
    });
  }, [
    imageSurface,
    nativeProtocol,
    nativeFrameReady,
    nativePreview,
    nativeRequestKey,
    previewPath,
    filePath,
    width,
    height,
  ]);

  if (state.status === "error") {
    return (
      <Box flexDirection="column" paddingY={1}>
        <Text bold color={COLORS.danger}>
          Cannot preview
        </Text>
        <Text color={COLORS.danger}>{IMAGE_PREVIEW_MESSAGE}</Text>
      </Box>
    );
  }

  if (!shown) {
    // Loading, or a file switch whose rows are still the previous picture's — never the latter under
    // the new name, which is what the `path` in the state is for.
    return (
      <Box paddingY={1}>
        <Text color={COLORS.muted}>Loading image...</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" flexShrink={0}>
      <PreviewHeader
        title={fileName}
        detail={`image${zoom > 1 ? ` ${formatZoom(zoom)}×` : ""} · +/- zoom · arrows pan · 0 fit`}
      />

      <Box
        ref={imageRegionRef}
        flexDirection="column"
        flexShrink={0}
        width={maxCols}
        height={nativeResult ? maxRows : undefined}
      >
        {!nativeResult &&
          shown.rows.map((line, index) => (
            // Keyed by position: the rows are a rendered raster, they never reorder. Each row is one
            // `Text` truncated (not wrapped) — a wrapped row would silently double the block's height.
            <Text key={index} wrap="truncate-end">
              {line || " "}
            </Text>
          ))}
      </Box>
    </Box>
  );
};

function formatZoom(zoom: number): string {
  return Number.isInteger(zoom) ? String(zoom) : zoom.toFixed(1);
}
