import { IMAGE_GENERATION_EXTENSION_ID } from "../agent/image-generation/extension.js";
import { FileError } from "../env/types.js";
import {
  imageGenerationHostReason,
  readImageModelsStatus,
  setImageGenerationManuallyDisabled,
  setImageModelSelection,
} from "../models/config/image-models-config.js";
import { modelsConfigFileKey } from "../models/config/update-models-config.js";

import type { AgentSessionCommandResult } from "./types.js";
import type { ManagedAgent } from "../managers/managed-agent.js";

const pending = new Map<string, Promise<unknown>>();
const pendingRefreshes = new WeakMap<ManagedAgent, Promise<boolean>>();

function blocked(managed: ManagedAgent) {
  return imageGenerationHostReason(managed.getCoreEnv(), { remoteProvider: managed.config.providerMode === "remote" });
}

export function imageModelsStatus(managed: ManagedAgent) {
  const reason = blocked(managed);
  if (reason) return { entries: [], active: undefined, manuallyDisabled: false, reason };
  return readImageModelsStatus(managed.getCoreEnv());
}

/** Reconcile through the existing extension lifecycle without changing the saved user intent. */
export async function refreshImageGeneration(managed: ManagedAgent) {
  const run = (pendingRefreshes.get(managed) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      const runner = managed.getExtensionRunner();
      if (!runner?.isBuiltinExtensionId(IMAGE_GENERATION_EXTENSION_ID)) return false;
      const current = () => runner.getExtensionInfos().find((info) => info.id === IMAGE_GENERATION_EXTENSION_ID);
      const status = await imageModelsStatus(managed);
      if (status.reason) {
        const info = current();
        if (info?.state === "inactive" && info.inactiveReason === status.reason) return true;
        if (info?.enabled && !(await runner.setEnabled(IMAGE_GENERATION_EXTENSION_ID, false)).ok) return false;
      } else if (current()?.enabled) return true;
      const result = await runner.setEnabled(IMAGE_GENERATION_EXTENSION_ID, true);
      return result.ok || (Boolean(status.reason) && current()?.inactiveReason === status.reason);
    });
  pendingRefreshes.set(managed, run);
  try {
    return await run;
  } finally {
    if (pendingRefreshes.get(managed) === run) pendingRefreshes.delete(managed);
  }
}

export async function updateImageGeneration(
  managed: ManagedAgent,
  update: { selection: string | null } | { enabled: boolean },
  getPeers: () => ManagedAgent[] = () => []
): Promise<AgentSessionCommandResult> {
  const key = await modelsConfigFileKey(managed.getCoreEnv());
  const run = (pending.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async (): Promise<AgentSessionCommandResult> => {
      const reason = blocked(managed);
      if (reason) return { ok: false, code: "unsupported", error: reason };
      if (!managed.getExtensionRunner()?.isBuiltinExtensionId(IMAGE_GENERATION_EXTENSION_ID)) {
        return { ok: false, code: "not_found", error: "Image Generation extension is not loaded." };
      }
      const env = managed.getCoreEnv();
      try {
        if ("selection" in update) {
          if (update.selection !== null && typeof update.selection !== "string") {
            return { ok: false, code: "invalid", error: "Choose a configured image endpoint or off." };
          }
          await setImageModelSelection(env, update.selection);
        } else {
          if (typeof update.enabled !== "boolean")
            return { ok: false, code: "invalid", error: "Expected an enabled flag." };
          await setImageGenerationManuallyDisabled(env, !update.enabled);
        }
      } catch (error) {
        if (error instanceof FileError) {
          return {
            ok: false,
            code: error.code === "invalid" ? "invalid" : error.code === "not_supported" ? "unsupported" : "failed",
            error: error.message,
          };
        }
        throw error;
      }
      const affected = new Set([managed]);
      for (const peer of getPeers()) {
        if (
          !peer.parentId &&
          !peer.isDestroyed() &&
          !blocked(peer) &&
          (await modelsConfigFileKey(peer.getCoreEnv())) === key
        )
          affected.add(peer);
      }
      const refreshed = await Promise.all([...affected].map(refreshImageGeneration));
      if (refreshed.some((ok) => !ok)) {
        return { ok: false, code: "failed", error: "Image settings saved, but the extension could not be refreshed." };
      }
      const status = await imageModelsStatus(managed);
      return { ok: true, data: { ...status, ok: true, message: status.reason ?? "Image Generation is available." } };
    });
  pending.set(key, run);
  try {
    return await run;
  } finally {
    if (pending.get(key) === run) pending.delete(key);
  }
}
