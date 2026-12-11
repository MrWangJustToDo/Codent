/**
 * One admission rule for inlining an image into the model context.
 *
 * A byte ceiling says nothing about what DECODING costs: a 1 KB PNG can declare 50000×50000,
 * i.e. ~2.5 gigapixels and ~10 GB once expanded, and both `resizeImage` and the model's own
 * decoder would allocate it. Two tools inline images (`read_file`, `webfetch`) and only one applied
 * the rule, so a page could hand the model a decode bomb through the path that had no gate. This is
 * that rule, defined once: declared dimensions first, then the turn's vision-token budget, with an
 * optional downscale in between.
 */

import { estimateImageInputTokens, tryReadImageDimensions } from "../../../models/estimate-image-tokens.js";
import { formatByteSize } from "../../../utils/byte-size.js";

import { OUTPUT_LIMITS } from "./output-limits.js";

/** The image may be inlined: `data` is what to encode (possibly the downscaled copy). */
interface ImageAdmitted {
  ok: true;
  data: Uint8Array;
  /** Set only when the payload was re-encoded (a downscale produces a JPEG). */
  mimeType?: string;
  /** Estimated vision tokens the part will cost. */
  tokens: number;
}

/** The image must not be inlined; `reason` is written for the model to read. */
interface ImageRejected {
  ok: false;
  reason: string;
}

type ImageAdmission = ImageAdmitted | ImageRejected;

/**
 * Decide whether an image payload may be inlined, downscaling first when it is only over the
 * token budget.
 *
 * @param options.remainingTokens vision-token budget left in this turn (`Infinity` = no tracker)
 * @param options.resize optional downscale capability (`CoreEnv.resizeImage`); absent = reject
 * @param options.subject where the payload came from — picks the closing advice. The caller cannot
 *   act on "read the smaller copy" when the payload is a URL it did not choose, and a model told to
 *   "read fewer images per turn" after a `webfetch` has no lever to pull.
 */
export async function admitImageForInline(options: {
  data: Uint8Array;
  remainingTokens: number;
  resize?: (data: Uint8Array) => Promise<Uint8Array | null | undefined> | Uint8Array | null | undefined;
  subject?: "file" | "url";
}): Promise<ImageAdmission> {
  const originalBytes = options.data.length;
  let data = options.data;
  let mimeType: string | undefined;
  let dimensions = tryReadImageDimensions(data);

  // Before anything decodes. A format whose dimensions are unreadable (WebP/AVIF) keeps the byte
  // ceiling as its only bound.
  if (dimensions) {
    const side = Math.max(dimensions.width, dimensions.height);
    const pixels = dimensions.width * dimensions.height;
    if (side > OUTPUT_LIMITS.MAX_IMAGE_DIMENSION || pixels > OUTPUT_LIMITS.MAX_IMAGE_PIXELS) {
      const advice =
        options.subject === "url"
          ? "Fetch a smaller version of the image, or use the page's text instead."
          : "Downscale the image and read the smaller copy.";
      return {
        ok: false,
        reason:
          `Image too large to decode: ${dimensions.width}x${dimensions.height} ` +
          `(max ${OUTPUT_LIMITS.MAX_IMAGE_DIMENSION}px per side, ` +
          `${OUTPUT_LIMITS.MAX_IMAGE_PIXELS / 1_000_000} megapixels). ` +
          advice,
      };
    }
  }

  let tokens = estimateImageInputTokens(data.length, dimensions);
  if (tokens > options.remainingTokens && options.resize) {
    const resized = await options.resize(data);
    if (resized && resized.length > 0 && resized.length < data.length) {
      data = resized;
      mimeType = "image/jpeg";
      dimensions = tryReadImageDimensions(data);
      tokens = estimateImageInputTokens(data.length, dimensions);
    }
  }

  if (tokens > options.remainingTokens) {
    const dimLabel = dimensions ? `${dimensions.width}x${dimensions.height}` : "unknown size";
    const advice =
      options.subject === "url"
        ? "Fetch fewer images per turn, or use the page's text instead."
        : "Try reading fewer images per turn.";
    return {
      ok: false,
      reason:
        `Skipping image to avoid context overflow: ${formatByteSize(originalBytes)} image ` +
        `(${dimLabel}) would use ~${tokens} vision tokens, but only ~${options.remainingTokens} ` +
        `tokens remain in budget. ${advice}`,
    };
  }

  return { ok: true, data, ...(mimeType ? { mimeType } : {}), tokens };
}
