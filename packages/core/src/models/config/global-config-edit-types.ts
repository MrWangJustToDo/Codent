import type { GlobalConfigSectionId } from "./global-config-sections.js";
import type { ImageEndpointConfig } from "./image-endpoint.js";
import type { SearchConfigFields } from "./search-config-schema.js";

/** Omitted operations keep the latest value; delete is explicit, never a masked string. */
export type GlobalFieldEdit<T> = { kind: "set"; value: T } | { kind: "delete" };
export type SearchConfigPatch = Partial<{ [K in keyof SearchConfigFields]: GlobalFieldEdit<string> }>;
export type ImageEndpointPatch = Partial<{ [K in keyof ImageEndpointConfig]: GlobalFieldEdit<ImageEndpointConfig[K]> }>;
export type ImageEntryEdit =
  | { kind: "add"; value: ImageEndpointConfig }
  | { kind: "edit"; id: string; fields: ImageEndpointPatch }
  | { kind: "delete"; id: string };
export type GlobalConfigPatch =
  | { section: Extract<GlobalConfigSectionId, "search">; fields: SearchConfigPatch }
  | { section: Extract<GlobalConfigSectionId, "image">; entries: ImageEntryEdit[]; selection?: string | null };
