export const SEARCH_CONFIG_FIELDS = [
  { key: "provider", label: "Provider" },
  { key: "braveApiKey", label: "Brave API key" },
  { key: "exaApiKey", label: "Exa API key" },
  { key: "parallelApiKey", label: "Parallel API key" },
  { key: "tavilyApiKey", label: "Tavily API key" },
] as const;

export type SearchConfigField = (typeof SEARCH_CONFIG_FIELDS)[number]["key"];

export function searchConfigFieldLabel(field: string): string {
  return SEARCH_CONFIG_FIELDS.find((entry) => entry.key === field)?.label ?? field;
}
