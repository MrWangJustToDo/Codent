/**
 * Geometry for the workspace panel's image preview.
 *
 * Kept out of the component because it is the one part of zooming that can be checked without a
 * terminal: an off-by-one window or a pan that walks off the image is invisible in a screenshot
 * until it is very visible, and a component file cannot be imported by the app's `node:test` suite.
 */

import type { CoreEnvImageRegion } from "@codent/core";

/**
 * Largest sample grid a host will render (`@codent/node` clamps to this).
 *
 * Not a taste ceiling — the pane is used in full below it. It has to be applied HERE as well,
 * because the window geometry is computed from these numbers: asking for 300 columns while the host
 * renders 200 would make the zoom window and the aspect correction describe a grid that does not
 * exist. On a terminal that wide the picture simply stops growing.
 */
export const MAX_PREVIEW_COLS = 200;

/**
 * Cells available to the picture: the pane's box minus the title row and a column of slack.
 *
 * No ceiling below the pane: an earlier 96×32 cap only ever bit on wide terminals, where it threw
 * away space the user had already given the panel.
 */
export function imagePreviewBudget(width: number, height: number | undefined): { maxCols: number; maxRows: number } {
  const maxCols = Math.min(MAX_PREVIEW_COLS, Math.max(8, Math.floor(width) - 2));
  const maxRows = Math.min(MAX_PREVIEW_COLS, Math.max(4, (height === undefined ? 48 : Math.floor(height)) - 1));
  return { maxCols, maxRows };
}

export const TERMINAL_TEXT_CELL_PIXEL_ASPECT = 1 / 2;

/**
 * Fallback terminal cell pixel size when the host did not report one.
 *
 * The spec's fallback aspect is 1:2, so the pixel budget uses the same ratio for cropping and
 * decoding. A host that knows the real cell pixels publishes them on the native image surface and
 * these helpers use that report instead.
 */
export const DEFAULT_TERMINAL_CELL_PIXEL_WIDTH = 9;
export const DEFAULT_TERMINAL_CELL_PIXEL_HEIGHT = 18;
export const NATIVE_TERMINAL_CELL_PIXEL_ASPECT = DEFAULT_TERMINAL_CELL_PIXEL_WIDTH / DEFAULT_TERMINAL_CELL_PIXEL_HEIGHT;

export function terminalCellPixelSize(
  width?: number | null,
  height?: number | null
): { width: number; height: number } {
  if (isPositiveFinite(width) && isPositiveFinite(height)) return { width, height };
  return { width: DEFAULT_TERMINAL_CELL_PIXEL_WIDTH, height: DEFAULT_TERMINAL_CELL_PIXEL_HEIGHT };
}

export function terminalCellPixelAspect(width?: number | null, height?: number | null): number {
  const cell = terminalCellPixelSize(width, height);
  return cell.width / cell.height;
}

/** Pixel budget for `imageToPng` from a terminal cell box, capped at the host's pixel ceiling. */
export function nativeImagePixelBudget(input: {
  maxCols: number;
  maxRows: number;
  cellPixelWidth?: number | null;
  cellPixelHeight?: number | null;
  maxPixelDimension?: number;
}): { maxWidth: number; maxHeight: number } {
  const cell = terminalCellPixelSize(input.cellPixelWidth, input.cellPixelHeight);
  const maxDimension = input.maxPixelDimension ?? 4096;
  const clamp = (value: number): number => Math.min(maxDimension, Math.max(1, Math.floor(value)));
  return {
    maxWidth: clamp(Math.floor(input.maxCols) * cell.width),
    maxHeight: clamp(Math.floor(input.maxRows) * cell.height),
  };
}

/**
 * Treats a non-positive/non-finite cell dimension as "not reported".
 *
 * Callers pass `number | null | undefined`; null means no terminal report and selects the 1:2
 * fallback rather than producing a NaN aspect ratio or zero-sized pixel budget.
 */
export function isPositiveFinite(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * The source window a zoom/pan state asks for, or `undefined` for "the whole image, fitted".
 *
 * `zoom` is a multiple of the fitted view. `pixelAspect` is the source-image aspect represented by
 * one terminal cell. Half-block text maps square pixels into one column by two samples, while native
 * images map to the terminal's physical cell pixels. Cropping to the matching ratio makes either
 * renderer fill its viewport without distorting the source.
 */
export function imageViewRegion(input: {
  imageWidth: number;
  imageHeight: number;
  maxCols: number;
  maxRows: number;
  zoom: number;
  panX: number;
  panY: number;
  pixelAspect?: number;
}): CoreEnvImageRegion | undefined {
  const { imageWidth, imageHeight, maxCols, maxRows, zoom, panX, panY } = input;
  if (zoom <= 1 || imageWidth <= 0 || imageHeight <= 0) return undefined;

  const pixelAspect = input.pixelAspect ?? TERMINAL_TEXT_CELL_PIXEL_ASPECT;
  const paneAspect = (maxCols * pixelAspect) / Math.max(1, maxRows);
  let width = imageWidth / zoom;
  let height = imageHeight / zoom;
  if (width / height > paneAspect) width = height * paneAspect;
  else height = width / paneAspect;

  width = Math.min(imageWidth, Math.max(1, Math.round(width)));
  height = Math.min(imageHeight, Math.max(1, Math.round(height)));

  // `pan` is a position in [0, 1] over what is left to pan, so the window cannot leave the image.
  const x = Math.round((imageWidth - width) * clamp01(panX));
  const y = Math.round((imageHeight - height) * clamp01(panY));
  return { x, y, width, height };
}

export function imagePanForZoom(input: {
  imageWidth: number;
  imageHeight: number;
  maxCols: number;
  maxRows: number;
  fromZoom: number;
  toZoom: number;
  panX: number;
  panY: number;
  pixelAspect?: number;
}): { x: number; y: number } {
  const { imageWidth, imageHeight, maxCols, maxRows, fromZoom, toZoom, panX, panY } = input;
  if (toZoom <= 1 || imageWidth <= 0 || imageHeight <= 0) return { x: 0.5, y: 0.5 };

  const pixelAspect = input.pixelAspect ?? TERMINAL_TEXT_CELL_PIXEL_ASPECT;
  const from = imageViewRegion({
    imageWidth,
    imageHeight,
    maxCols,
    maxRows,
    zoom: fromZoom,
    panX,
    panY,
    pixelAspect,
  });
  const to = imageViewRegion({
    imageWidth,
    imageHeight,
    maxCols,
    maxRows,
    zoom: toZoom,
    panX: 0.5,
    panY: 0.5,
    pixelAspect,
  });
  if (!to) return { x: 0.5, y: 0.5 };

  const fromCenterX = from ? from.x + from.width / 2 : imageWidth / 2;
  const fromCenterY = from ? from.y + from.height / 2 : imageHeight / 2;
  return {
    x: normalizedPanForCenter(fromCenterX, to.x + to.width / 2, imageWidth - to.width),
    y: normalizedPanForCenter(fromCenterY, to.y + to.height / 2, imageHeight - to.height),
  };
}

function normalizedPanForCenter(center: number, fallbackCenter: number, range: number): number {
  if (range <= 0) return 0.5;
  return clamp01((center - fallbackCenter + range * 0.5) / range);
}
/** Clamp a value into [0, 1], treating a non-finite pan as centred. */
function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

/**
 * Identity for one native image request.
 *
 * Used to pair an async result with the exact request that produced it, and as the terminal frame
 * placement version. It includes the file path, complete cell geometry (budget + reported cell
 * pixel size) and the rounded source window — the exact inputs the cache and host see. Raw pan/zoom
 * values are deliberately excluded: a clamped pan or a sub-pixel move that lands on the same window
 * is the same picture and must not clear/redraw the frame.
 */
export function nativeImageRequestKey(input: {
  path: string;
  maxCols: number;
  maxRows: number;
  cellPixelWidth?: number | null;
  cellPixelHeight?: number | null;
  region?: CoreEnvImageRegion;
}): string {
  const cell = terminalCellPixelSize(input.cellPixelWidth, input.cellPixelHeight);
  const region = input.region
    ? `${Math.round(input.region.x)},${Math.round(input.region.y)},${Math.round(input.region.width)},${Math.round(input.region.height)}`
    : "fit";
  return [input.path, `${input.maxCols}x${input.maxRows}`, `${cell.width}x${cell.height}`, region].join("|");
}

/**
 * How far one pan keypress moves the picture, as a fraction of the VISIBLE WINDOW.
 *
 * This is the whole point of computing a step instead of using a constant: the store's pan is a
 * position over the *pannable range* (`image - window`), and that range GROWS as the window shrinks.
 * A constant fraction of the range therefore moved further the deeper you zoomed — a press that
 * shifted ~25 cells at 2× shifted more than a whole pane at 8×.
 *
 * Sizing the step by the window keeps the on-screen rate constant: `window × fraction` source pixels
 * map to `maxCols × fraction` cells at every zoom, because the window is exactly what fills the pane.
 */
export const IMAGE_PAN_VIEWPORT_FRACTION = 0.1;

/**
 * The normalized pan delta for one keypress at the current zoom.
 *
 * Returned in the same [0, 1] space as the store's pan, so the caller adds it and clamps — no
 * geometry leaks into the key handler. Zero when there is nothing to pan along that axis (a window
 * that already spans the image), which is also what stops a press from moving a picture that cannot
 * move.
 */
export function imagePanStep(input: {
  imageWidth: number;
  imageHeight: number;
  maxCols: number;
  maxRows: number;
  zoom: number;
  fraction?: number;
  pixelAspect?: number;
}): { x: number; y: number } {
  const { imageWidth, imageHeight, maxCols, maxRows, zoom } = input;
  const fraction = input.fraction ?? IMAGE_PAN_VIEWPORT_FRACTION;
  const pixelAspect = input.pixelAspect ?? TERMINAL_TEXT_CELL_PIXEL_ASPECT;
  const window = imageViewRegion({
    imageWidth,
    imageHeight,
    maxCols,
    maxRows,
    zoom,
    panX: 0,
    panY: 0,
    pixelAspect,
  });
  if (!window) return { x: 0, y: 0 };

  const rangeX = imageWidth - window.width;
  const rangeY = imageHeight - window.height;
  return {
    x: rangeX > 0 ? Math.min(1, (window.width * fraction) / rangeX) : 0,
    y: rangeY > 0 ? Math.min(1, (window.height * fraction) / rangeY) : 0,
  };
}
