import { updateModelsConfigFile } from "@codent/core";

import type { CoreEnv, ModelsConfig } from "@codent/core";

/**
 * First-run save: write the wizard's model draft while preserving raw keys the wizard cannot
 * represent (notably `global.imageModels` and other unknown top-level/global fields).
 */
export async function saveInitialModelsConfig(env: CoreEnv, config: ModelsConfig): Promise<void> {
  await updateModelsConfigFile(
    env,
    (raw) => {
      const existing = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      // Known top-level fields belong to the draft/wizard; only unknown extension keys survive.
      const { models: _existingModels, active: _existingActive, global: rawGlobal, ...existingUnknown } = existing;
      const existingGlobal =
        rawGlobal && typeof rawGlobal === "object" && !Array.isArray(rawGlobal)
          ? (rawGlobal as Record<string, unknown>)
          : undefined;
      const { global: draftGlobal, models: draftModels, active: draftActive, ...draftRest } = config;
      const mergedGlobal =
        existingGlobal || draftGlobal ? { ...(existingGlobal ?? {}), ...(draftGlobal ?? {}) } : undefined;
      const existingTool =
        existingGlobal?.toolConfig &&
        typeof existingGlobal.toolConfig === "object" &&
        !Array.isArray(existingGlobal.toolConfig)
          ? (existingGlobal.toolConfig as Record<string, unknown>)
          : undefined;
      if (mergedGlobal && existingTool && draftGlobal?.toolConfig) {
        mergedGlobal.toolConfig = { ...existingTool, ...draftGlobal.toolConfig };
      }
      return {
        config: {
          ...existingUnknown,
          ...draftRest,
          ...(draftModels !== undefined ? { models: draftModels } : {}),
          ...(draftActive !== undefined ? { active: draftActive } : {}),
          ...(mergedGlobal ? { global: mergedGlobal } : {}),
        },
        result: undefined,
      };
    },
    true,
    { allowMalformed: true }
  );
}
