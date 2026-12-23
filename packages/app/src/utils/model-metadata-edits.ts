export const MODEL_METADATA_FIELDS = [
  { key: "name", label: "Display name", kind: "text" },
  { key: "apiModel", label: "API model ID", kind: "text" },
  { key: "contextWindow", label: "Context window (tokens)", kind: "tokens" },
  { key: "defaultMaxTokens", label: "Max output (tokens)", kind: "tokens" },
] as const;

export type ModelMetadataField = (typeof MODEL_METADATA_FIELDS)[number]["key"];
export type ModelMetadataPatch = Partial<Record<ModelMetadataField, string | number | null>>;
export type ModelMetadataEdits = ReadonlyMap<string, ModelMetadataPatch>;
export type ModelMetadataOverrides = Readonly<Record<string, unknown>>;

export function metadataObject(value: unknown): ModelMetadataOverrides | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as ModelMetadataOverrides) : undefined;
}

export function metadataForModel(overrides: ModelMetadataOverrides, model: string): ModelMetadataOverrides {
  return (Object.hasOwn(overrides, model) ? metadataObject(overrides[model]) : undefined) ?? {};
}

/** Apply only touched fields to the latest document; null removes an override, not the model. */
export function applyModelMetadataEdits(overrides: ModelMetadataOverrides, edits: ModelMetadataEdits) {
  if (!edits.size) return overrides;
  const entries = new Map(Object.entries(overrides));
  for (const [model, patch] of edits) {
    const row = { ...metadataForModel(overrides, model) };
    for (const { key } of MODEL_METADATA_FIELDS) {
      const value = patch[key];
      if (value === null) delete row[key];
      else if (value !== undefined) row[key] = value;
    }
    if (Object.keys(row).length) entries.set(model, row);
    else entries.delete(model);
  }
  return Object.fromEntries(entries);
}

export function modelMetadataSummary(overrides: ModelMetadataOverrides): string[] {
  return Object.entries(overrides).flatMap(([model, value]) => {
    const row = metadataObject(value);
    if (!row || !Object.keys(row).length) return [];
    const fields = MODEL_METADATA_FIELDS.flatMap(({ key, label }) =>
      row[key] === undefined ? [] : [`${label}: ${String(row[key])}`]
    );
    if (Object.keys(row).length > fields.length) fields.push("advanced overrides kept");
    return [`${model} — ${fields.join(", ")}`];
  });
}
