import type { AgentToolConfig } from "@codent/core";

/** Capture only host provenance before file merging; no host secret enters the form. */
export function searchConfigOverrides(config: AgentToolConfig | undefined): Record<string, boolean> {
  return Object.fromEntries(
    Object.entries(config?.websearch ?? {}).map(([key, value]) => [key, typeof value === "string" && !!value.trim()])
  );
}
