import { Box, Text, getBoundingBox, useIsScreenReaderEnabled } from "ink";
import { useEffect, useMemo, useRef, useState } from "react";

import { useCoreEnv } from "../context/core-env-context.js";
import {
  useNativeTerminalImageSnapshot,
  useNativeTerminalImageSurface,
} from "../context/native-terminal-image-context.js";
import { useArtifactPreview } from "../hooks/use-artifact-preview.js";
import { useInputMode } from "../hooks/use-input-mode.js";
import { useSize } from "../hooks/use-size.js";
import { COLORS } from "../theme/colors.js";
import { formatByteCount } from "../utils/format.js";
import { loadImagePreview } from "../utils/image-preview-cache.js";
import { imagePreviewBudget, nativeImagePixelBudget, nativeImageRequestKey } from "../utils/image-viewport.js";
import { KeyLabel } from "../utils/keyboard-labels.js";
import { loadNativeImagePreview } from "../utils/native-image-preview-cache.js";
import { terminalColorEnabled } from "../utils/terminal-color.js";

import { PreviewHeader } from "./PreviewHeader.js";

import type { PreviewArtifact } from "../utils/preview-artifacts.js";
import type { CoreEnvImagePngResult } from "@codent/core";
import type { DOMElement } from "ink";

/** Fixed body height when the preview is opened with Ctrl+G (header + borders included). */
export const ARTIFACT_PREVIEW_HEIGHT = 12;

type ImagePreviewState =
  | { status: "loading"; path: string; rows: [] }
  | { status: "ready"; path: string; rows: string[] }
  | { status: "error"; path: string; rows: [] };

interface NativeFrameState {
  path: string;
  requestKey: string;
  result: CoreEnvImagePngResult;
}

const KIND_LABEL: Record<PreviewArtifact["kind"], string> = {
  image: "image",
  video: "video",
  audio: "audio",
  document: "document",
  file: "file",
};

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function detailFor(artifact: PreviewArtifact): string {
  const parts = [KIND_LABEL[artifact.kind]];
  if (artifact.width && artifact.height) parts.push(`${artifact.width}×${artifact.height}`);
  if (artifact.bytes !== undefined) parts.push(formatByteCount(artifact.bytes));
  parts.push(artifact.path);
  return parts.join(" · ");
}

function placeholderFor(artifact: PreviewArtifact): string {
  switch (artifact.kind) {
    case "video":
      return "Video preview is not available in the terminal.";
    case "audio":
      return "Audio preview is not available in the terminal.";
    case "document":
      return "Document preview is not available in the terminal.";
    case "file":
      return "Preview is not available for this file.";
    case "image":
      return "";
  }
}

/**
 * Generated-file preview banner, shown only once a tool produced at least one artifact.
 *
 * Collapsed it is two hint rows; Ctrl+G opens a fixed-height bordered preview and ←/→ switch the
 * active artifact. Previews are read-only (no zoom/pan) so they cannot steal the input's arrows.
 */
export const ArtifactPreviewBanner = () => {
  const artifacts = useArtifactPreview((state) => state.artifacts);
  const index = useArtifactPreview((state) => state.index);
  const open = useArtifactPreview((state) => state.open);
  const width = useSize((state) => state.state.screenWidth);
  const screenHeight = useSize((state) => state.state.screenHeight) || 24;
  const inputMode = useInputMode((state) => state.mode);
  const env = useCoreEnv();
  const imageSurface = useNativeTerminalImageSurface();
  const nativeSnapshot = useNativeTerminalImageSnapshot();
  const screenReader = useIsScreenReaderEnabled();
  const color = terminalColorEnabled();
  const bodyRef = useRef<DOMElement | null>(null);
  const placeRef = useRef<(() => void) | null>(null);
  const [imageState, setImageState] = useState<ImagePreviewState | null>(null);
  const [nativeFrame, setNativeFrame] = useState<NativeFrameState | null>(null);

  const artifact = artifacts[Math.min(index, Math.max(0, artifacts.length - 1))];
  const isImage = artifact?.kind === "image" && !screenReader;
  const previewWidth = Math.max(8, width - 4);
  const contentWidth = Math.max(8, previewWidth - 4);
  const previewHeight = Math.max(6, Math.min(ARTIFACT_PREVIEW_HEIGHT, screenHeight - 8));
  const bodyRows = Math.max(3, previewHeight - 3);
  const { maxCols, maxRows } = imagePreviewBudget(contentWidth, bodyRows + 1);
  const nativePixelBudget = useMemo(
    () =>
      nativeImagePixelBudget({
        maxCols,
        maxRows,
        cellPixelWidth: nativeSnapshot.cellPixelWidth,
        cellPixelHeight: nativeSnapshot.cellPixelHeight,
      }),
    [maxCols, maxRows, nativeSnapshot.cellPixelWidth, nativeSnapshot.cellPixelHeight]
  );
  const nativeRequestKey = useMemo(
    () =>
      artifact
        ? nativeImageRequestKey({
            path: artifact.path,
            maxCols,
            maxRows,
            cellPixelWidth: nativeSnapshot.cellPixelWidth,
            cellPixelHeight: nativeSnapshot.cellPixelHeight,
          })
        : "",
    [artifact, maxCols, maxRows, nativeSnapshot.cellPixelWidth, nativeSnapshot.cellPixelHeight]
  );

  // The banner is a single preview surface: switching files or closing must release the native
  // frame before another artifact may place one.
  useEffect(() => {
    imageSurface?.clear();
  }, [imageSurface, artifact?.path, open]);

  useEffect(() => {
    if (!imageSurface) return;
    return () => imageSurface.clear();
  }, [imageSurface]);

  // A preview is a normal-mode affordance. Entering approval/select/freeform hands every key to
  // that interaction; close it so the fixed-height panel cannot sit there with dead hints.
  useEffect(() => {
    if (inputMode !== "normal") useArtifactPreview.getActions().hide();
  }, [inputMode]);

  useEffect(() => {
    if (!open || !artifact || !isImage) {
      setImageState(null);
      setNativeFrame(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let cancelled = false;
    setNativeFrame(null);
    setImageState((previous) =>
      previous?.path === artifact.path && previous.status === "ready"
        ? previous
        : { status: "loading", path: artifact.path, rows: [] }
    );
    const timer = setTimeout(async () => {
      const canNative = Boolean(nativeSnapshot.protocol && imageSurface && env.imageToPng);
      if (canNative && env.imageToPng) {
        try {
          const prepared = await loadNativeImagePreview({
            env,
            path: artifact.path,
            maxWidth: nativePixelBudget.maxWidth,
            maxHeight: nativePixelBudget.maxHeight,
            signal,
          });
          if (cancelled || signal.aborted) return;
          if (prepared) {
            setNativeFrame({ path: artifact.path, requestKey: nativeRequestKey, result: prepared });
            setImageState({ status: "ready", path: artifact.path, rows: [] });
            return;
          }
        } catch {
          if (cancelled || signal.aborted) return;
        }
      }
      if (cancelled || signal.aborted) return;
      try {
        const result = await loadImagePreview({
          env,
          path: artifact.path,
          maxCols,
          maxRows,
          color,
          signal,
        });
        if (cancelled || signal.aborted) return;
        setImageState(
          result && result.rows.length > 0
            ? { status: "ready", path: artifact.path, rows: result.rows }
            : { status: "error", path: artifact.path, rows: [] }
        );
      } catch {
        if (cancelled || signal.aborted) return;
        setImageState({ status: "error", path: artifact.path, rows: [] });
      }
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    open,
    artifact,
    isImage,
    env,
    maxCols,
    maxRows,
    color,
    nativeSnapshot.protocol,
    imageSurface,
    nativePixelBudget.maxWidth,
    nativePixelBudget.maxHeight,
    nativeRequestKey,
  ]);

  const placeNativeFrame = () => {
    if (!imageSurface) return;
    const body = bodyRef.current;
    if (
      !open ||
      !isImage ||
      !artifact ||
      !nativeFrame ||
      nativeFrame.path !== artifact.path ||
      nativeSnapshot.protocol === null ||
      !body
    ) {
      imageSurface.clear();
      return;
    }
    const bounds = getBoundingBox(body);
    let root: DOMElement | undefined = body;
    while (root?.parentNode) root = root.parentNode;
    const rootBox = root ? getBoundingBox(root) : null;
    // The main chat root is the full transcript and the terminal viewport is its bottom window;
    // getBoundingBox is root-relative, so subtract the renderer's camera offset before instructing
    // the host where to place the native frame.
    const cameraY = rootBox ? Math.max(0, rootBox.height - screenHeight) : 0;
    const y = bounds.y - cameraY;
    if (bounds.x < 0 || bounds.width <= 0 || bounds.height <= 0 || y < 0 || y + bounds.height > screenHeight) {
      imageSurface.clear();
      return;
    }
    const { result } = nativeFrame;
    const region = result.region;
    imageSurface.setFrame({
      version: `${nativeFrame.requestKey}|src=${result.imageWidth}x${result.imageHeight}|r=${region.x},${region.y},${region.width},${region.height}|b=${result.data.byteLength}`,
      data: result.data,
      x: bounds.x,
      y,
      width: bounds.width,
      height: bounds.height,
      aspectRatio: region.width / region.height,
    });
  };
  placeRef.current = placeNativeFrame;

  // Component effects do not run for sibling-only footer changes. Register a live layout reader
  // with the host so camera-relative coordinates are refreshed after every renderer frame.
  useEffect(() => imageSurface?.registerPlacement(() => placeRef.current?.()), [imageSurface]);

  // Keep component-driven placement for hosts/protocols without safe post-paint refresh.
  useEffect(() => {
    placeRef.current?.();
  });

  if (!artifact) return null;

  const fileName = baseName(artifact.path);
  const position = artifacts.length > 1 ? ` (${index + 1}/${artifacts.length})` : "";
  const hint = open
    ? `${artifacts.length > 1 ? `${KeyLabel.leftRight} switch · ` : ""}${KeyLabel.esc} close · ${KeyLabel.ctrlG} toggle`
    : `${KeyLabel.ctrlG} preview${artifacts.length > 1 ? ` · ${KeyLabel.leftRight} switch when open` : ""}`;

  const renderBody = () => {
    if (!isImage) {
      if (artifact.kind === "image" && screenReader) {
        return (
          <Text color={COLORS.muted} dimColor>
            Image preview hidden for screen reader.
          </Text>
        );
      }
      return (
        <Text color={COLORS.muted} dimColor>
          {placeholderFor(artifact)}
        </Text>
      );
    }
    if (!imageState || imageState.path !== artifact.path) {
      return (
        <Text color={COLORS.muted} dimColor>
          Loading preview...
        </Text>
      );
    }
    if (imageState.status === "error") {
      return (
        <Text color={COLORS.muted} dimColor>
          Preview not available for this file.
        </Text>
      );
    }
    if (nativeFrame?.path === artifact.path) return null;
    return imageState.rows.map((line, rowIndex) => (
      <Text key={rowIndex} wrap="truncate-end">
        {line || " "}
      </Text>
    ));
  };

  return (
    <Box flexDirection="column" paddingX={1} paddingTop={1} gap={1}>
      <Box flexDirection="column">
        <Text color={COLORS.accent} bold wrap="truncate-middle">
          Generated preview{position} · {fileName}
        </Text>
        <Text color={COLORS.muted} dimColor wrap="truncate-end">
          {hint}
        </Text>
      </Box>
      {open && (
        <Box
          flexDirection="column"
          borderStyle="single"
          borderColor={COLORS.accent}
          paddingX={1}
          paddingY={0}
          width={previewWidth}
          height={previewHeight}
          flexShrink={0}
        >
          <PreviewHeader title={`${fileName}${position}`} detail={detailFor(artifact)} />
          <Box ref={bodyRef} flexDirection="column" height={bodyRows} overflow="hidden" flexShrink={0}>
            {renderBody()}
          </Box>
        </Box>
      )}
    </Box>
  );
};
