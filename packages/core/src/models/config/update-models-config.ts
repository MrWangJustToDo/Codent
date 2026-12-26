import { getEnv, resolveCoreEnv, type CoreEnv } from "../../env";
import { workspaceIdentityKey } from "../../utils/env-identity.js";
import { createKeyedSerializer } from "../../utils/keyed-serializer.js";

import { MODELS_CONFIG_DIR, MODELS_CONFIG_FILE, readModelsConfigFile, writeModelsConfigFile } from "./models-config.js";

import type { RawModelsConfig } from "./models-config.js";

const pendingWrites = createKeyedSerializer();

/** Identify a config file consistently across workspace symlinks, including new files. */
export async function modelsConfigFileKey(env: CoreEnv): Promise<string> {
  const resolved = resolveCoreEnv(env);
  let path = resolved.path.resolve(resolved.rootPath, MODELS_CONFIG_DIR, MODELS_CONFIG_FILE);
  if (resolved.fs.realpath) path = await resolved.fs.realpath(path).catch(() => path);
  // A resolved local realpath already names the physical file (including via a symlinked root);
  // only remote connections need their server identity to stay separate when the path matches.
  const scope = resolved.remote === true ? workspaceIdentityKey(resolved) : "local";
  return `${scope}\0${path}`;
}

/**
 * Serialize read/modify/write settings operations against the latest raw models.json in this process.
 * The transform returns the document to write and the caller's result. A failed transformation or
 * write does not block the next queued operation.
 * @example await updateModelsConfigFile(env, (raw) => ({ config: { ...raw, active }, result: active }));
 */
export async function updateModelsConfigFile<T>(
  env: CoreEnv | undefined,
  transform: (raw: RawModelsConfig | null) => { config: unknown; result: T; skipWrite?: boolean },
  strict = false,
  options?: { allowMalformed?: boolean }
): Promise<T> {
  const resolved = env ? resolveCoreEnv(env) : getEnv();
  const key = await modelsConfigFileKey(resolved);
  return pendingWrites.run(key, async () => {
    let raw: RawModelsConfig | null;
    try {
      raw = await readModelsConfigFile(undefined, resolved);
    } catch (error) {
      if (!options?.allowMalformed || !(error instanceof SyntaxError)) throw error;
      raw = null;
    }
    const { config, result, skipWrite } = transform(raw);
    if (!skipWrite)
      await writeModelsConfigFile(config, undefined, resolved, strict ? { onError: "throw", mode: 0o600 } : undefined);
    return result;
  });
}
