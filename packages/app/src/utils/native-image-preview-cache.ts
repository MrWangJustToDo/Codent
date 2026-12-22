import type { CoreEnv, CoreEnvImagePngResult, CoreEnvImageRegion } from "@codent/core";

const MAX_ENTRIES = 32;
const MAX_BYTES = 16 * 1024 * 1024;

export interface NativeImagePreviewRequest {
  env: CoreEnv;
  path: string;
  maxWidth: number;
  maxHeight: number;
  region?: CoreEnvImageRegion;
}

const cache = new Map<string, CoreEnvImagePngResult | null>();
const pending = new Map<string, Promise<CoreEnvImagePngResult | null>>();
const environmentIds = new WeakMap<CoreEnv, number>();
let nextEnvironmentId = 1;
let cachedBytes = 0;
let generation = 0;

export function clearNativeImagePreviewCache(): void {
  generation++;
  cache.clear();
  pending.clear();
  cachedBytes = 0;
}

export async function loadNativeImagePreview(
  request: NativeImagePreviewRequest
): Promise<CoreEnvImagePngResult | null> {
  const { env, path, maxWidth, maxHeight, region } = request;
  if (!env.imageToPng) return null;
  const requestGeneration = generation;

  let stat;
  try {
    stat = await env.fs.stat(path);
  } catch {
    return null;
  }
  if (!stat.isFile || requestGeneration !== generation) return null;

  const normalizedRegion = region
    ? {
        x: Math.round(region.x),
        y: Math.round(region.y),
        width: Math.round(region.width),
        height: Math.round(region.height),
      }
    : null;
  const key = JSON.stringify([
    environmentId(env),
    path,
    stat.size,
    Math.floor(stat.mtime.getTime()),
    maxWidth,
    maxHeight,
    normalizedRegion,
  ]);

  const cached = cache.get(key);
  if (cached !== undefined || cache.has(key)) {
    cache.delete(key);
    cache.set(key, cached ?? null);
    return cached ?? null;
  }
  const existing = pending.get(key);
  if (existing) return existing;

  const task = Promise.resolve().then(async () => {
    try {
      const bytes = await env.fs.readFile(path, "buffer");
      const result = await env.imageToPng!(bytes, {
        maxWidth,
        maxHeight,
        ...(normalizedRegion ? { region: normalizedRegion } : {}),
      });
      if (result && result.data.byteLength > MAX_BYTES) return null;
      if (requestGeneration !== generation) return null;
      writeCache(key, result);
      return result;
    } catch {
      if (requestGeneration === generation) writeCache(key, null);
      return null;
    } finally {
      if (pending.get(key) === task) pending.delete(key);
    }
  });
  pending.set(key, task);
  return task;
}

function environmentId(env: CoreEnv): number {
  const existing = environmentIds.get(env);
  if (existing !== undefined) return existing;
  const id = nextEnvironmentId++;
  environmentIds.set(env, id);
  return id;
}

function writeCache(key: string, result: CoreEnvImagePngResult | null): void {
  const resultBytes = result?.data.byteLength ?? 0;
  if (resultBytes > MAX_BYTES) return;
  const previous = cache.get(key);
  if (cache.has(key)) cachedBytes -= previous?.data.byteLength ?? 0;
  cache.delete(key);
  cache.set(key, result);
  cachedBytes += resultBytes;
  while (cache.size > MAX_ENTRIES || cachedBytes > MAX_BYTES) {
    const oldest = cache.entries().next();
    if (oldest.done) break;
    const [oldestKey, oldestResult] = oldest.value;
    cachedBytes -= oldestResult?.data.byteLength ?? 0;
    cache.delete(oldestKey);
  }
}
