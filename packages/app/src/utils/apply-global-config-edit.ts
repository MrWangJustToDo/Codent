import { FileError, globalConfigSectionActivation, saveGlobalConfigEdit } from "@codent/core";

import type { AgentSession, CoreEnv, GlobalConfigPatch } from "@codent/core";

/** Persist first, then reconcile images. Never reload chat or mutate search defaults. */
export async function applyGlobalConfigEdit(
  env: CoreEnv,
  seed: unknown,
  patch: GlobalConfigPatch,
  session: AgentSession | null
) {
  try {
    const changed = await saveGlobalConfigEdit(env, seed, patch);
    if (!changed) return { ok: true as const, message: "No global settings changed." };
  } catch (error) {
    return {
      ok: false as const,
      error:
        error instanceof FileError && error.code === "invalid"
          ? error.message
          : "Could not save global settings. Check file access and retry.",
    };
  }
  const activation = globalConfigSectionActivation(patch.section);
  switch (activation) {
    case "restart":
      return {
        ok: true as const,
        message:
          "Saved workspace search settings. Restart the host to apply them; host/environment overrides still take precedence.",
      };
    case "image-refresh":
      break;
    default: {
      const unreachable: never = activation;
      throw new Error(`Unsupported global activation: ${String(unreachable)}`);
    }
  }
  const warning =
    "Image settings saved, but availability refresh failed. Retry via /settings image-model or restart the host. Availability is not confirmed.";
  try {
    const result = await session?.dispatch({ type: "imageModels.refresh" });
    return {
      ok: true as const,
      message: result?.ok
        ? "Saved image settings and refreshed availability. Manual disable intent is unchanged."
        : warning,
    };
  } catch {
    return { ok: true as const, message: warning };
  }
}
