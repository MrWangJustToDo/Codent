import { imageGenerationHostReason } from "./image-models-config.js";

import type { CoreEnv } from "../../env";

/** Workspace-global sections have separate domain contracts and activation rules. */
export const GLOBAL_CONFIG_SECTIONS = {
  search: {
    label: "Web search",
    documentKey: "toolConfig",
    activation: "restart",
    unsupportedReason: (_env: CoreEnv) => undefined,
  },
  image: {
    label: "Image generation",
    documentKey: "imageModels",
    activation: "image-refresh",
    unsupportedReason: (env: CoreEnv) => imageGenerationHostReason(env),
  },
} as const;

export type GlobalConfigSectionId = keyof typeof GLOBAL_CONFIG_SECTIONS;

/** Resolve a raw document key from the section's single metadata declaration. */
export function globalConfigSectionLabel(section: GlobalConfigSectionId): string {
  return GLOBAL_CONFIG_SECTIONS[section].label;
}

export function globalConfigSectionActivation(
  section: GlobalConfigSectionId
): (typeof GLOBAL_CONFIG_SECTIONS)[GlobalConfigSectionId]["activation"] {
  return GLOBAL_CONFIG_SECTIONS[section].activation;
}

export function globalConfigDocumentKey(
  section: GlobalConfigSectionId
): (typeof GLOBAL_CONFIG_SECTIONS)[GlobalConfigSectionId]["documentKey"] {
  return GLOBAL_CONFIG_SECTIONS[section].documentKey;
}

/** Keep host-specific gates next to the section registration. */
export function globalConfigSectionUnavailable(section: GlobalConfigSectionId, env: CoreEnv): string | undefined {
  return GLOBAL_CONFIG_SECTIONS[section].unsupportedReason(env);
}

export const GLOBAL_CONFIG_SECTION_IDS = Object.keys(GLOBAL_CONFIG_SECTIONS) as GlobalConfigSectionId[];

export function isGlobalConfigSectionId(value: string): value is GlobalConfigSectionId {
  return Object.hasOwn(GLOBAL_CONFIG_SECTIONS, value);
}
