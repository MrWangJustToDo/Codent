import { getEnv, resolveCoreEnv, type CoreEnv } from "../../env";

import { MODELS_CONFIG_DIR, MODELS_CONFIG_FILE, readModelsConfigFile, writeModelsConfigFile } from "./models-config.js";

import type { RawModelsConfig } from "./models-config.js";

const pendingWrites = new Map<string, Promise<unknown>>();

/** Identify a config file consistently across workspace symlinks, including new files. */
export async function modelsConfigFileKey(env: CoreEnv): Promise<string> {
  const resolved = resolveCoreEnv(env);
  let path = resolved.path.resolve(resolved.rootPath, MODELS_CONFIG_DIR, MODELS_CONFIG_FILE);
  if (resolved.fs.realpath) path = await resolved.fs.realpath(path).catch(() => path);
  return `${resolved.remote ? `remote:${resolved.remoteKey ?? ""}` : "local"}\0${path}`;
}

/**
 * Serialize read/modify/write settings operations against the latest raw models.json in this process.
 * The transform returns the document to write and the caller's result. A failed transformation or
 * write does not block the next queued operation.
 * @example await updateModelsConfigFile(env, (raw) => ({ config: { ...raw, active }, result: active }));
 */
export async function updateModelsConfigFile<T>(
  env: CoreEnv | undefined,
  transform: (raw: RawModelsConfig | null) => { config: unknown; result: T },
  strict = false,
  options?: { allowMalformed?: boolean }
): Promise<T> {
  const resolved = env ? resolveCoreEnv(env) : getEnv();
  const key = await modelsConfigFileKey(resolved);
  const previous = pendingWrites.get(key);
  const write = (async () => {
    await previous?.catch(() => undefined);
    let raw: RawModelsConfig | null;
    try {
      raw = await readModelsConfigFile(undefined, resolved);
    } catch (error) {
      if (!options?.allowMalformed || !(error instanceof SyntaxError)) throw error;
      raw = null;
    }
    const { config, result } = transform(raw);
    await writeModelsConfigFile(config, undefined, resolved, strict ? { onError: "throw", mode: 0o600 } : undefined);
    return result;
  })();
  pendingWrites.set(key, write);
  try {
    return await write;
  } finally {
    if (pendingWrites.get(key) === write) pendingWrites.delete(key);
  }
}
