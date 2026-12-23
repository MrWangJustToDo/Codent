import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

import { getServerEnv } from "../server-runtime.js";

import type { ResolvedCoreEnv } from "@codent/core";

/**
 * Ceiling on the encoded request body.
 *
 * The client sends the ORIGINAL file bytes (no client-side pre-shrink: the host reports the source
 * coordinate system used for zoom/pan, and resizing first would make those coordinates disagree),
 * base64-encoded. This bound exists for callers that are not our client too: the route decodes and
 * hands bytes to `sharp`, and an unbounded body is unbounded memory in the server.
 */
const MAX_ENCODED_BYTES = 24_000_000;
const MAX_REQUEST_BODY_BYTES = 25_000_000;
const MAX_PNG_BYTES = 16 * 1024 * 1024;

const imageTextSchema = z.object({
  /** Base64 of the image bytes. */
  data: z.string().max(MAX_ENCODED_BYTES),
  /**
   * Cell budget. Deliberately NOT bounded here: the host clamps it (`@codent/node` floors it to
   * `[1, 200]`), and a 400 rejecting what a local host renders would make the same picture preview
   * on one plane and "Cannot preview" on the other. `z.number()` still refuses NaN/Infinity.
   */
  maxCols: z.number(),
  maxRows: z.number(),
  color: z.boolean().optional(),
  /**
   * Source-pixel window for zoom/pan. Passed through untrimmed: the host owns clamping, and it
   * reports back the window it actually rendered, so the client never guesses what happened.
   */
  region: z
    .object({
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
    })
    .optional(),
});

const imagePngSchema = z.object({
  data: z.string().max(MAX_ENCODED_BYTES),
  maxWidth: z.number(),
  maxHeight: z.number(),
  region: z
    .object({
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
    })
    .optional(),
});

/**
 * Image → terminal text and native-terminal PNG preview routes.
 * The server returns image bytes and geometry, while the connected terminal owns protocol encoding.
 */
export function createImageRoutes(getEnv: () => ResolvedCoreEnv = getServerEnv) {
  return new Hono()
    .post("/text", bodyLimit({ maxSize: MAX_REQUEST_BODY_BYTES }), zValidator("json", imageTextSchema), async (c) => {
      const { data, maxCols, maxRows, color, region } = c.req.valid("json");
      const env = getEnv();
      if (!env.imageToText) return c.json({ result: null });
      try {
        const result = await env.imageToText(env.base64Decode(data), {
          // Clamped here as well as in the host so the JSON response can never be sized by a caller
          // that asks for 100k columns; a real host clamps to the same numbers.
          maxCols: clampCellCount(maxCols, MAX_PREVIEW_COLS),
          maxRows: clampCellCount(maxRows, MAX_PREVIEW_COLS),
          ...(color === undefined ? {} : { color }),
          ...(region === undefined ? {} : { region }),
        });
        return c.json({ result });
      } catch {
        return c.json({ result: null });
      }
    })
    .post("/png", bodyLimit({ maxSize: MAX_REQUEST_BODY_BYTES }), zValidator("json", imagePngSchema), async (c) => {
      const { data, maxWidth, maxHeight, region } = c.req.valid("json");
      const env = getEnv();
      if (!env.imageToPng) return c.json({ result: null });
      try {
        const result = await env.imageToPng(env.base64Decode(data), {
          maxWidth: clampPixelDimension(maxWidth),
          maxHeight: clampPixelDimension(maxHeight),
          ...(region === undefined ? {} : { region }),
        });
        if (!result || result.data.byteLength > MAX_PNG_BYTES || !isValidPngResult(result)) {
          return c.json({ result: null });
        }
        return c.json({ result: { ...result, data: env.base64Encode(result.data) } });
      } catch {
        return c.json({ result: null });
      }
    });
}

export const imageRoutes = createImageRoutes();

/** Cell budget ceiling, matching what the host decodes (`@codent/node` clamps at 200). */
const MAX_PREVIEW_COLS = 200;
const MAX_NATIVE_IMAGE_DIMENSION = 4096;

function isValidPngResult(result: {
  data: Uint8Array;
  imageWidth: number;
  imageHeight: number;
  region: { x: number; y: number; width: number; height: number };
}): boolean {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return (
    result.data.byteLength >= signature.length &&
    signature.every((byte, index) => result.data[index] === byte) &&
    Number.isSafeInteger(result.imageWidth) &&
    Number.isSafeInteger(result.imageHeight) &&
    result.imageWidth > 0 &&
    result.imageHeight > 0 &&
    result.region.x + result.region.width <= result.imageWidth &&
    result.region.y + result.region.height <= result.imageHeight &&
    isValidImageRegion(result.region)
  );
}

function isValidImageRegion(region: { x: number; y: number; width: number; height: number }): boolean {
  return (
    Number.isFinite(region.x) &&
    Number.isFinite(region.y) &&
    Number.isFinite(region.width) &&
    Number.isFinite(region.height) &&
    region.x >= 0 &&
    region.y >= 0 &&
    region.width > 0 &&
    region.height > 0
  );
}

/** Positive integer pixel dimension, floored to 1 and capped at the host limit. */
function clampPixelDimension(value: number): number {
  if (!Number.isFinite(value)) return MAX_NATIVE_IMAGE_DIMENSION;
  return Math.min(MAX_NATIVE_IMAGE_DIMENSION, Math.max(1, Math.floor(value)));
}

/** Positive integer cell count, floored to 1 and capped — the same rule the host applies. */
function clampCellCount(value: number, max: number): number {
  if (!Number.isFinite(value)) return max;
  return Math.min(max, Math.max(1, Math.floor(value)));
}
