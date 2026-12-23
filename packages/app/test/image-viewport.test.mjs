/**
 * Validation: the zoom/pan geometry of the workspace image preview.
 *
 * Zooming is the only part of the preview that cannot be judged from a rendered frame — the render is
 * just cells, and a window that is 4 pixels off, or a pan that walks past the image edge, looks like
 * a slightly different picture. So the two properties that matter are pinned here:
 *
 *   1. **The window never leaves the image.** The host clamps too, but the client's own request has
 *      to be legal, or every pan at the edge would silently slide the picture back.
 *   2. **A zoomed-in window fills the pane.** Its aspect is the pane's cell aspect, because a window
 *      that does not match renders into blank margins — rows of nothing spent on a picture that is
 *      already only partly visible.
 *
 * Run: node packages/app/test/image-viewport.test.mjs
 */
import assert from "node:assert/strict";

import {
  DEFAULT_TERMINAL_CELL_PIXEL_HEIGHT,
  DEFAULT_TERMINAL_CELL_PIXEL_WIDTH,
  IMAGE_PAN_VIEWPORT_FRACTION,
  NATIVE_TERMINAL_CELL_PIXEL_ASPECT,
  TERMINAL_TEXT_CELL_PIXEL_ASPECT,
  imagePanForZoom,
  imagePanStep,
  imagePreviewBudget,
  imageViewRegion,
  nativeImagePixelBudget,
  nativeImageRequestKey,
  terminalCellPixelAspect,
} from "../dist/index.mjs";

const IMAGE = { imageWidth: 2172, imageHeight: 1282 };
const PANE = { maxCols: 77, maxRows: 30 };

// ── 1× is "no window": the whole image, fitted ───────────────────────────────
{
  const region = imageViewRegion({ ...IMAGE, ...PANE, zoom: 1, panX: 0.5, panY: 0.5 });
  assert.equal(region, undefined, "at 1× the host fits the whole image; there is no window to send");
}

// ── zoom shrinks the window by the zoom factor ───────────────────────────────
{
  const wide = imageViewRegion({ ...IMAGE, ...PANE, zoom: 2, panX: 0.5, panY: 0.5 });
  const deeper = imageViewRegion({ ...IMAGE, ...PANE, zoom: 4, panX: 0.5, panY: 0.5 });
  assert.ok(wide && deeper);
  assert.ok(deeper.width < wide.width, "a deeper zoom shows less of the image");
  assert.ok(
    Math.abs(wide.width / deeper.width - 2) < 0.05,
    `doubling the zoom halves the window (got ${wide.width} → ${deeper.width})`
  );
}

// ── a zoomed window matches the pane's cell aspect ───────────────────────────
{
  const region = imageViewRegion({ ...IMAGE, ...PANE, zoom: 3, panX: 0.5, panY: 0.5 });
  assert.ok(region);
  const paneAspect = (PANE.maxCols * TERMINAL_TEXT_CELL_PIXEL_ASPECT) / PANE.maxRows;
  const regionAspect = region.width / region.height;
  assert.ok(
    Math.abs(regionAspect - paneAspect) < 0.01,
    `window aspect ${regionAspect.toFixed(3)} matches pane aspect ${paneAspect.toFixed(3)}`
  );
}

// ── native and half-block text cells use different crop aspects ──────────────
{
  const reportedNativeAspect = terminalCellPixelAspect(9, 20);
  const textRegion = imageViewRegion({ ...IMAGE, ...PANE, zoom: 2, panX: 0.5, panY: 0.5 });
  const nativeRegion = imageViewRegion({
    ...IMAGE,
    ...PANE,
    zoom: 2,
    panX: 0.5,
    panY: 0.5,
    pixelAspect: reportedNativeAspect,
  });
  assert.ok(textRegion && nativeRegion);
  const textAspect = textRegion.width / textRegion.height;
  const nativeAspect = nativeRegion.width / nativeRegion.height;
  const expectedTextAspect = (PANE.maxCols * TERMINAL_TEXT_CELL_PIXEL_ASPECT) / PANE.maxRows;
  const expectedNativeAspect = (PANE.maxCols * reportedNativeAspect) / PANE.maxRows;
  assert.ok(Math.abs(textAspect - expectedTextAspect) < 0.02, "half-block text crop matches one column by two samples");
  assert.ok(Math.abs(nativeAspect - expectedNativeAspect) < 0.02, "native crop matches reported terminal cell pixels");
  assert.ok(textAspect > nativeAspect, "a 9×20 cell report is taller than the text half-block crop");
  assert.equal(
    NATIVE_TERMINAL_CELL_PIXEL_ASPECT,
    DEFAULT_TERMINAL_CELL_PIXEL_WIDTH / DEFAULT_TERMINAL_CELL_PIXEL_HEIGHT,
    "native fallback derives from the default cell size"
  );
  assert.equal(NATIVE_TERMINAL_CELL_PIXEL_ASPECT, 1 / 2, "the missing-report fallback is the spec's 1:2 aspect");
  assert.equal(terminalCellPixelAspect(null, null), 1 / 2, "null reports use the 1:2 fallback");
  assert.deepEqual(
    nativeImagePixelBudget({ maxCols: 50, maxRows: 20, cellPixelWidth: 9, cellPixelHeight: 20 }),
    { maxWidth: 450, maxHeight: 400 },
    "a reported 9×20 cell size gives the 450×400 budget from the spec"
  );
  assert.deepEqual(
    nativeImagePixelBudget({ maxCols: 50, maxRows: 20 }),
    {
      maxWidth: 50 * DEFAULT_TERMINAL_CELL_PIXEL_WIDTH,
      maxHeight: 20 * DEFAULT_TERMINAL_CELL_PIXEL_HEIGHT,
    },
    "a missing report uses the 1:2 fallback cells"
  );
}

// ── native frame version key covers the complete request geometry ────────────
{
  const base = {
    path: "/w/a.png",
    maxCols: 50,
    maxRows: 20,
    cellPixelWidth: 9,
    cellPixelHeight: 20,
    zoom: 2,
    panX: 0.5,
    panY: 0.5,
    region: { x: 10, y: 20, width: 300, height: 200 },
  };
  assert.equal(nativeImageRequestKey(base), nativeImageRequestKey({ ...base, region: { ...base.region } }));
  assert.notEqual(nativeImageRequestKey(base), nativeImageRequestKey({ ...base, path: "/w/b.png" }));
  assert.notEqual(nativeImageRequestKey(base), nativeImageRequestKey({ ...base, maxCols: 51 }));
  assert.notEqual(nativeImageRequestKey(base), nativeImageRequestKey({ ...base, cellPixelWidth: 10 }));
  assert.equal(
    nativeImageRequestKey(base),
    nativeImageRequestKey({ ...base, zoom: 3, panX: 0.9, panY: 0.1 }),
    "raw pan/zoom that resolves to the same source window does not redraw the frame"
  );
  assert.equal(
    nativeImageRequestKey(base),
    nativeImageRequestKey({ ...base, region: { ...base.region, x: 10.4, y: 19.6 } }),
    "sub-pixel moves that round to the same window reuse the frame"
  );
  assert.notEqual(nativeImageRequestKey(base), nativeImageRequestKey({ ...base, region: { ...base.region, x: 11 } }));
}

{
  for (const pan of [0, 0.5, 1, -5, 42, Number.NaN]) {
    for (const zoom of [1.5, 2, 4, 8]) {
      const region = imageViewRegion({ ...IMAGE, ...PANE, zoom, panX: pan, panY: pan });
      assert.ok(region, "a zoom above 1 always yields a window");
      assert.ok(region.x >= 0 && region.y >= 0, `panned ${pan}: origin stays inside the image`);
      assert.ok(
        region.x + region.width <= IMAGE.imageWidth && region.y + region.height <= IMAGE.imageHeight,
        `panned ${pan} at ${zoom}×: the window stays inside the image`
      );
    }
  }
}

// ── zoom keeps the current source point under the viewport centre ─────────────
{
  const from = imageViewRegion({ ...IMAGE, ...PANE, zoom: 2, panX: 0.8, panY: 0.35 });
  assert.ok(from);
  const pan = imagePanForZoom({
    ...IMAGE,
    ...PANE,
    fromZoom: 2,
    toZoom: 4,
    panX: 0.8,
    panY: 0.35,
  });
  const to = imageViewRegion({ ...IMAGE, ...PANE, zoom: 4, panX: pan.x, panY: pan.y });
  assert.ok(to);
  assert.ok(
    Math.abs(from.x + from.width / 2 - (to.x + to.width / 2)) <= 1,
    "zoom preserves the horizontal source centre"
  );
  assert.ok(
    Math.abs(from.y + from.height / 2 - (to.y + to.height / 2)) <= 1,
    "zoom preserves the vertical source centre"
  );
  assert.deepEqual(
    imagePanForZoom({ ...IMAGE, ...PANE, fromZoom: 4, toZoom: 1, panX: 0.8, panY: 0.35 }),
    { x: 0.5, y: 0.5 },
    "fit resets to the whole-image centre"
  );
}

// ── pan moves the window, and only in a meaningful direction ────────────────
{
  const left = imageViewRegion({ ...IMAGE, ...PANE, zoom: 4, panX: 0, panY: 0.5 });
  const centre = imageViewRegion({ ...IMAGE, ...PANE, zoom: 4, panX: 0.5, panY: 0.5 });
  const right = imageViewRegion({ ...IMAGE, ...PANE, zoom: 4, panX: 1, panY: 0.5 });
  assert.ok(left && centre && right);
  assert.equal(left.x, 0, "pan 0 is the left edge");
  assert.ok(centre.x > left.x && right.x > centre.x, "pan increases x");
  assert.equal(right.x + right.width, IMAGE.imageWidth, "pan 1 is the right edge");
  assert.equal(left.y, centre.y, "x panning does not move the window vertically");
}

// ── a degenerate image or pane cannot produce a broken window ───────────────
{
  assert.equal(imageViewRegion({ imageWidth: 0, imageHeight: 0, ...PANE, zoom: 4, panX: 0.5, panY: 0.5 }), undefined);
  const tiny = imageViewRegion({ imageWidth: 24, imageHeight: 16, ...PANE, zoom: 8, panX: 0.5, panY: 0.5 });
  assert.ok(tiny);
  assert.ok(tiny.width >= 1 && tiny.height >= 1, "a window is never zero-sized");
  assert.ok(tiny.width <= 24 && tiny.height <= 16, "and never larger than the image");
}

// ── panning moves the same number of CELLS at every zoom ────────────────────
// The reported bug: a press moved a fixed fraction of the *remaining* range, and that range grows as
// the window shrinks — so ~25 cells per press at 2× became more than a whole pane at 8×. The step is
// now sized by the visible window, which is what makes the on-screen rate independent of the zoom.
{
  const cellsPerPress = (zoom, axis = "x") => {
    const window = imageViewRegion({ ...IMAGE, ...PANE, zoom, panX: 0, panY: 0 });
    assert.ok(window);
    const step = imagePanStep({ ...IMAGE, ...PANE, zoom });
    if (axis === "x") {
      return (step.x * (IMAGE.imageWidth - window.width) * PANE.maxCols) / window.width;
    }
    return (step.y * (IMAGE.imageHeight - window.height) * PANE.maxRows) / window.height;
  };

  const expectedX = PANE.maxCols * IMAGE_PAN_VIEWPORT_FRACTION;
  const expectedY = PANE.maxRows * IMAGE_PAN_VIEWPORT_FRACTION;
  for (const zoom of [1.5, 2, 3, 4, 6, 8]) {
    const x = cellsPerPress(zoom);
    const y = cellsPerPress(zoom, "y");
    assert.ok(
      Math.abs(x - expectedX) <= 1,
      `zoom ${zoom}: one press moves ~${expectedX.toFixed(1)} columns on screen (got ${x.toFixed(1)})`
    );
    assert.ok(
      Math.abs(y - expectedY) <= 1,
      `zoom ${zoom}: one press moves ~${expectedY.toFixed(1)} rows on screen (got ${y.toFixed(1)})`
    );
  }

  // In normalized terms the step therefore SHRINKS with zoom — the old constant did the opposite in
  // screen terms, which is what made deep zoom feel like teleporting.
  const shallow = imagePanStep({ ...IMAGE, ...PANE, zoom: 2 });
  const deep = imagePanStep({ ...IMAGE, ...PANE, zoom: 8 });
  assert.ok(
    deep.x < shallow.x,
    `the normalized step shrinks with zoom (${shallow.x.toFixed(4)} → ${deep.x.toFixed(4)}`
  );
  assert.ok(deep.x > 0 && deep.y > 0, "panning is still possible at the deepest zoom");
}

// ── the step never overshoots the whole range ───────────────────────────────
{
  assert.deepEqual(imagePanStep({ ...IMAGE, ...PANE, zoom: 1 }), { x: 0, y: 0 }, "at 1× there is nothing to pan");

  // A window that is nearly the whole image leaves almost no range; the step is capped at 1 so one
  // press can never ask for more than the entire range (the store clamps, but a >1 step would make
  // the clamp do the work and hide a bad number).
  for (const image of [
    { imageWidth: 2172, imageHeight: 1282 },
    { imageWidth: 100, imageHeight: 4000 },
    { imageWidth: 4000, imageHeight: 100 },
    { imageWidth: 40, imageHeight: 30 },
  ]) {
    for (const zoom of [1.5, 2, 4, 8]) {
      const step = imagePanStep({ ...image, ...PANE, zoom });
      assert.ok(step.x >= 0 && step.x <= 1, `${JSON.stringify(image)} at ${zoom}×: x step within range`);
      assert.ok(step.y >= 0 && step.y <= 1, `${JSON.stringify(image)} at ${zoom}×: y step within range`);
    }
  }
}

// ── the pane's own space is used, with no ceiling below it ──────────────────
{
  assert.deepEqual(imagePreviewBudget(130, 45), { maxCols: 128, maxRows: 44 });
  assert.deepEqual(imagePreviewBudget(30, 12), { maxCols: 28, maxRows: 11 });
  assert.deepEqual(imagePreviewBudget(2, 2), { maxCols: 8, maxRows: 4 }, "the floors still hold");
  assert.deepEqual(imagePreviewBudget(80, undefined), { maxCols: 78, maxRows: 47 }, "no height = a tall pane");
  // The host renders at most 200 cells; asking for more would make the zoom window describe a grid
  // that does not exist, so the budget stops there rather than trusting the host to trim it.
  assert.deepEqual(imagePreviewBudget(400, 300), { maxCols: 200, maxRows: 200 }, "capped at the host's grid");
}

console.log("image-viewport — ok");
