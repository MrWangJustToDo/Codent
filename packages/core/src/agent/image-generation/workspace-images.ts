import { FileError } from "../../env/types.js";
import { isAbortError, isTimeoutError } from "../../runtime-types/abort.js";
import { generateId } from "../../utils/generate-id.js";
import { toPosixPath } from "../../utils/posix-path.js";

import { MAX_IMAGE_BYTES } from "./openai-image.js";

import type { ResolvedCoreEnv } from "../../env";
import type { GeneratedImage, ImagePart, MediaInputMetadata } from "@tanstack/ai";

const MAX_DIMENSION = 4096;
const MAX_REFERENCE_BYTES = 8 * 1024 * 1024;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function matches(data: Uint8Array, at: number, signature: readonly number[]): boolean {
  return signature.every((byte, i) => data[at + i] === byte);
}

function relativeImagePath(path: string): string {
  const normalized = toPosixPath(path);
  if (
    !normalized ||
    /[:\p{Cc}]/u.test(normalized) ||
    normalized.split("/").some((p) => !p || p === "." || p === "..")
  ) {
    throw new FileError("invalid", "Use a workspace-relative image path without traversal segments.");
  }
  return normalized;
}

export async function prepareOutputPaths(env: ResolvedCoreEnv, target: string | undefined, count: number) {
  if (!env.fs.checkWorkspaceFileTarget || !env.fs.writeWorkspaceFileExclusive) {
    throw new FileError("not_supported", "This host cannot save generated images safely.");
  }
  const path = relativeImagePath(target ?? `assets/generated/${generateId("image")}.png`);
  if (!path.toLowerCase().endsWith(".png")) throw new FileError("invalid", "The output path must end in .png.");
  const paths = Array.from({ length: count }, (_, i) => (count === 1 ? path : `${path.slice(0, -4)}-${i + 1}.png`));
  for (const path of paths) await env.fs.checkWorkspaceFileTarget(path);
  return paths;
}

export async function readReferenceImages(env: ResolvedCoreEnv, paths: string[], signal?: AbortSignal) {
  const parts: ImagePart<MediaInputMetadata>[] = [];
  let remaining = MAX_REFERENCE_BYTES;
  for (const path of paths) {
    signal?.throwIfAborted();
    if (!env.fs.readWorkspaceFileBounded)
      throw new FileError("not_supported", "This host cannot read image references safely.");
    const data = await env.fs.readWorkspaceFileBounded(relativeImagePath(path), remaining);
    remaining -= data.byteLength;
    const mimeType = matches(data, 0, PNG_SIGNATURE)
      ? "image/png"
      : matches(data, 0, [255, 216, 255])
        ? "image/jpeg"
        : matches(data, 0, [82, 73, 70, 70]) && matches(data, 8, [87, 69, 66, 80])
          ? "image/webp"
          : undefined;
    if (!mimeType) throw new FileError("invalid", "Reference images must be PNG, JPEG, or WebP.");
    parts.push({ type: "image", source: { type: "data", value: env.base64Encode(data), mimeType } });
  }
  return parts;
}

async function decodePng(env: ResolvedCoreEnv, image: GeneratedImage) {
  const encoded = image.b64Json;
  if (!encoded) throw new FileError("invalid", "The endpoint must return inline PNG data; image URLs are unsupported.");
  if (
    encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded) ||
    encoded.length % 4 !== 0
  ) {
    throw new FileError("invalid", "The endpoint returned invalid or oversized image data.");
  }
  const data = env.base64Decode(encoded);
  if (
    data.byteLength < 33 ||
    data.byteLength > MAX_IMAGE_BYTES ||
    !matches(data, 0, PNG_SIGNATURE) ||
    !matches(data, 8, [0, 0, 0, 13, 73, 72, 68, 82])
  ) {
    throw new FileError("invalid", "The endpoint did not return a bounded PNG image.");
  }
  const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (
    !width ||
    !height ||
    width > MAX_DIMENSION ||
    height > MAX_DIMENSION ||
    !(await env.validateGeneratedPng?.(data))
  ) {
    throw new FileError("invalid", "The endpoint returned an invalid PNG or unsupported image dimensions.");
  }
  return { data, width, height };
}

export async function saveGeneratedImages(
  env: ResolvedCoreEnv,
  paths: string[],
  images: GeneratedImage[],
  signal?: AbortSignal
) {
  if (!env.fs.writeWorkspaceFileExclusive)
    throw new FileError("not_supported", "This host cannot save generated images safely.");
  if (images.length !== paths.length)
    throw new FileError("invalid", "The endpoint returned an unexpected number of images.");
  const decoded = [];
  for (const image of images) {
    signal?.throwIfAborted();
    decoded.push(await decodePng(env, image));
  }
  const files = [];
  for (const [i, { data, width, height }] of decoded.entries()) {
    const path = paths[i]!;
    try {
      signal?.throwIfAborted();
      await env.fs.writeWorkspaceFileExclusive(path, data);
      files.push({ path, mimeType: "image/png", width, height, bytes: data.byteLength });
    } catch (error) {
      if (signal?.aborted) {
        if (!files.length) signal.throwIfAborted();
        if (isTimeoutError(signal.reason)) {
          return { files, success: false, error: "Image generation timed out after saving the listed files." };
        }
        if (isAbortError(error, signal)) {
          return {
            files,
            success: false,
            cancelled: true,
            error: "Image generation was cancelled after saving the listed files.",
          };
        }
      }
      return { files, success: false, error: `Could not save ${path}; no existing file was overwritten.` };
    }
  }
  return { files };
}
