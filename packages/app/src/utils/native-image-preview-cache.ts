import { createImagePreviewPool } from "./image-preview-pool.js";

import type { CoreEnv, CoreEnvImagePngResult, CoreEnvImageRegion } from "@codent/core";

const MAX_ENTRIES = 32;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_CONCURRENT = 2;
const MAX_PENDING = 8;

export interface NativeImagePreviewRequest {
  env: CoreEnv;
  path: string;
  maxWidth: number;
  maxHeight: number;
  region?: CoreEnvImageRegion;
  /** Cancels this waiter and, when no other caller shares the request, the host prepare/upload. */
  signal?: AbortSignal;
}

const environmentIds = new WeakMap<CoreEnv, number>();
let nextEnvironmentId = 1;

const pool = createImagePreviewPool<CoreEnvImagePngResult>({
  maxEntries: MAX_ENTRIES,
  maxBytes: MAX_BYTES,
  maxConcurrent: MAX_CONCURRENT,
  maxPending: MAX_PENDING,
  sizeOf: (result) => (result ? result.data.byteLength : 0),
});

/** Files whose decoder rejected the bytes for this file version; later zoom windows skip retrying. */
const failedFiles = new Set<string>();

export function clearNativeImagePreviewCache(): void {
  failedFiles.clear();
  pool.clear();
}

export async function loadNativeImagePreview(
  request: NativeImagePreviewRequest
): Promise<CoreEnvImagePngResult | null> {
  const { env, path, maxWidth, maxHeight, region, signal } = request;
  if (signal?.aborted) return null;
  if (!env.imageToPng) return null;
  const requestGeneration = pool.generation();

  let stat;
  try {
    stat = await env.fs.stat(path);
  } catch {
    return null;
  }
  if (signal?.aborted) return null;
  if (pool.generation() !== requestGeneration) return null;
  if (!stat.isFile) return null;

  const normalizedRegion = region
    ? {
        x: Math.round(region.x),
        y: Math.round(region.y),
        width: Math.round(region.width),
        height: Math.round(region.height),
      }
    : null;
  const fileIdentity = JSON.stringify([environmentId(env), path, stat.size, Math.floor(stat.mtime.getTime())]);
  if (failedFiles.has(fileIdentity)) return null;
  const key = JSON.stringify([fileIdentity, maxWidth, maxHeight, normalizedRegion]);
  let decodeFailed = false;

  const result = await pool.load(key, signal, async (requestSignal) => {
    try {
      const bytes = await env.fs.readFile(path, "buffer");
      if (requestSignal.aborted) return null;
      const result = await env.imageToPng!(bytes, {
        maxWidth,
        maxHeight,
        ...(normalizedRegion ? { region: normalizedRegion } : {}),
        signal: requestSignal,
      });
      if (requestSignal.aborted) return null;
      if (!result) {
        decodeFailed = true;
        return null;
      }
      // An oversized result is a cached failure: returning `null` (not a raw oversized value) keeps
      // the byte-bounded cache's contract and stops the next render from repeating the upload.
      if (result.data.byteLength > MAX_BYTES) return null;
      return result;
    } catch {
      if (!requestSignal.aborted) decodeFailed = true;
      return null;
    }
  });
  if (result === null && decodeFailed && !signal?.aborted) failedFiles.add(fileIdentity);
  return result;
}

function environmentId(env: CoreEnv): number {
  const existing = environmentIds.get(env);
  if (existing !== undefined) return existing;
  const id = nextEnvironmentId++;
  environmentIds.set(env, id);
  return id;
}
