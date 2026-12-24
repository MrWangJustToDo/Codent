import { resolveCoreEnv, type CoreEnv } from "../../env";
import { FileError } from "../../env/types.js";
import { writeFileAtomic } from "../../utils/atomic-write.js";
import { isRecord } from "../../utils/is-record.js";

import { MODELS_CONFIG_DIR, readModelsConfigFile } from "./models-config.js";
import { updateModelsConfigFile } from "./update-models-config.js";

interface ImageModelChoice {
  id: string;
  name: string;
  model: string;
}

interface ImageEndpoint extends ImageModelChoice {
  baseURL: string;
  apiKey: string;
}

interface EffectiveImageSelection {
  entries: ImageEndpoint[];
  active: string | null | undefined;
  endpoint?: ImageEndpoint;
  reason?: string;
}

export interface ImageModelsStatus {
  entries: ImageModelChoice[];
  active: string | null | undefined;
  manuallyDisabled: boolean;
  reason?: string;
}

const missingCatalog = "No image endpoints configured in global.imageModels.";
const invalidCatalog = "Invalid global.imageModels configuration.";
const manuallyDisabledReason = "Image Generation was disabled in the extensions panel.";
const intentFile = "image-generation.json";

/**
 * Explain why this runtime cannot generate images, before reading any provider configuration.
 * @example const reason = imageGenerationHostReason(env, { remoteProvider: true });
 */
export function imageGenerationHostReason(env: CoreEnv, mode?: { remoteProvider?: boolean }): string | undefined {
  if (mode?.remoteProvider) return "Image generation is unavailable in remote-provider mode.";
  if (env.remote) return "Image generation is unavailable with a remote workspace.";
  if (
    !env.localImageGeneration ||
    !env.fs.rename ||
    !env.validateGeneratedPng ||
    !env.fs.readWorkspaceFileBounded ||
    !env.fs.checkWorkspaceFileTarget ||
    !env.fs.writeWorkspaceFileExclusive
  )
    return "Image generation requires a supported local CLI or ACP host.";
  return undefined;
}

function safeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) && value !== "off";
}

function safeText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/\p{Cc}/u.test(value);
}

function baseURL(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return;
    // A local HTTP gateway may be keyless; never send configured credentials to a remote HTTP URL.
    if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
    return url.href.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function parseCatalog(raw: unknown): EffectiveImageSelection {
  const invalid = (reason: string): EffectiveImageSelection => ({ entries: [], active: undefined, reason });
  if (raw === null) return invalid(missingCatalog);
  if (!isRecord(raw) || (raw.global !== undefined && !isRecord(raw.global))) return invalid(invalidCatalog);
  const block = isRecord(raw.global) ? raw.global.imageModels : undefined;
  if (block === undefined) return invalid(missingCatalog);
  if (!isRecord(block) || !Array.isArray(block.entries)) return invalid(invalidCatalog);
  const { active } = block;
  const ids = new Set<string>();
  const entries: ImageEndpoint[] = [];
  for (const entry of block.entries) {
    if (!isRecord(entry) || !safeId(entry.id)) continue;
    if (ids.has(entry.id)) return invalid("Image endpoint IDs must be unique.");
    ids.add(entry.id);
    const url = baseURL(entry.baseURL);
    if (entry.provider !== "openai" || !url || !safeText(entry.model) || typeof entry.apiKey !== "string") continue;
    if (/\p{Cc}/u.test(entry.apiKey)) continue;
    const apiKey = entry.apiKey.trim();
    if (entry.apiKey !== "" && !apiKey) continue;
    if (entry.name !== undefined && !safeText(entry.name)) continue;
    entries.push({
      id: entry.id,
      name: entry.name?.trim() ?? entry.id,
      model: entry.model.trim(),
      baseURL: url,
      apiKey,
    });
  }
  if (active !== undefined && active !== null && !safeId(active)) {
    return { entries, active: undefined, reason: "The selected image endpoint ID is invalid." };
  }
  if (active === null) return { entries, active, reason: "No image endpoint selected (off)." };
  if (!block.entries.length) return invalid(missingCatalog);
  if (active === undefined) return { entries, active, reason: "Select an image endpoint in /settings image-model." };
  const endpoint = entries.find((entry) => entry.id === active);
  if (!endpoint) {
    return {
      entries,
      active,
      reason: ids.has(active)
        ? "The selected image endpoint is invalid."
        : "The selected image endpoint no longer exists.",
    };
  }
  return { entries, active, endpoint };
}

function intentPath(env: ReturnType<typeof resolveCoreEnv>): string {
  return env.path.join(env.rootPath, MODELS_CONFIG_DIR, intentFile);
}

async function readManualDisable(env: ReturnType<typeof resolveCoreEnv>): Promise<boolean> {
  try {
    const raw: unknown = JSON.parse(await env.fs.readFile(intentPath(env)));
    if (isRecord(raw) && typeof raw.disabled === "boolean") return raw.disabled;
    throw new FileError("invalid", "Invalid image generation preference.");
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "not_found") return false;
    throw error;
  }
}

async function readSelection(env: CoreEnv) {
  const resolved = resolveCoreEnv(env);
  const hostReason = imageGenerationHostReason(resolved) ?? (await resolved.imageGenerationUnavailableReason?.());
  if (hostReason) return { entries: [], active: undefined, manuallyDisabled: false, reason: hostReason };
  let manuallyDisabled = false;
  let preferenceError: string | undefined;
  try {
    manuallyDisabled = await readManualDisable(resolved);
  } catch {
    preferenceError = "Cannot read image generation preference; generation is unavailable.";
  }
  let catalog: EffectiveImageSelection;
  try {
    catalog = parseCatalog(await readModelsConfigFile(undefined, resolved));
  } catch {
    catalog = { entries: [], active: undefined, reason: "Cannot read image endpoints from models.json." };
  }
  if (preferenceError) {
    return { entries: catalog.entries, active: catalog.active, manuallyDisabled: false, reason: preferenceError };
  }
  if (!manuallyDisabled) return { ...catalog, manuallyDisabled };
  return {
    entries: catalog.entries,
    active: catalog.active,
    manuallyDisabled,
    reason: catalog.reason ? `${manuallyDisabledReason} ${catalog.reason}` : manuallyDisabledReason,
  };
}

/** Read a fresh endpoint snapshot for execution; never use the chat connection as a fallback. */
export async function readSelectedImageEndpoint(env: CoreEnv) {
  const selection = await readSelection(env);
  return { endpoint: "endpoint" in selection ? selection.endpoint : undefined, reason: selection.reason };
}

/**
 * Read current image settings without exposing provider URLs or credentials to host UI.
 * @example const { active, entries } = await readImageModelsStatus(env);
 */
export async function readImageModelsStatus(env: CoreEnv): Promise<ImageModelsStatus> {
  const { entries, active, manuallyDisabled, reason } = await readSelection(env);
  return { entries: entries.map(({ id, name, model }) => ({ id, name, model })), active, manuallyDisabled, reason };
}

/**
 * Commit the selected endpoint only; unrelated raw keys and manual disable intent stay intact.
 * @example await setImageModelSelection(env, "image-endpoint");
 */
export async function setImageModelSelection(env: CoreEnv, id: string | null): Promise<void> {
  const blocked = imageGenerationHostReason(env);
  if (blocked) throw new FileError("not_supported", blocked);
  try {
    await updateModelsConfigFile(
      env,
      (raw) => {
        const selection = parseCatalog(raw);
        if (
          !raw ||
          !isRecord(raw.global) ||
          !isRecord(raw.global.imageModels) ||
          !Array.isArray(raw.global.imageModels.entries)
        ) {
          throw new FileError("invalid", selection.reason ?? invalidCatalog);
        }
        if (id !== null && !selection.entries.some((entry) => entry.id === id)) {
          throw new FileError("invalid", "Choose a valid configured image endpoint.");
        }
        return {
          config: { ...raw, global: { ...raw.global, imageModels: { ...raw.global.imageModels, active: id } } },
          result: undefined,
        };
      },
      true
    );
  } catch (error) {
    if (error instanceof FileError && error.code === "invalid") throw error;
    throw new FileError("unknown", "Could not save the image endpoint selection.");
  }
}

/** Persist explicit extension-panel intent, even in a workspace without models.json. */
export async function setImageGenerationManuallyDisabled(env: CoreEnv, disabled: boolean): Promise<void> {
  const blocked = imageGenerationHostReason(env);
  if (blocked) throw new FileError("not_supported", blocked);
  const resolved = resolveCoreEnv(env);
  try {
    const path = intentPath(resolved);
    await resolved.fs.mkdir(resolved.path.dirname(path));
    await writeFileAtomic(resolved.fs, path, JSON.stringify({ disabled }), { onError: "throw", mode: 0o600 });
  } catch {
    throw new FileError("unknown", "Could not save the image generation preference.");
  }
}
