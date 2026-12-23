import { resolveStartupEnvModelInfo } from "@codent/node";

import type { CoreEnv, LoadedModelEntry, ModelConnection, ResolvedModelConfig } from "@codent/core";

export async function readSessionModelCatalog(env: CoreEnv, options?: { envOnly: boolean }) {
  const modelEnv = { ...process.env };
  const {
    loadModelsConfigFromFile,
    readModelEnvFields,
    resolveDirectStartupModel,
    resolveLegacyModelEntryId,
    resolveModelEntryId,
  } = await import("@codent/core");
  const config = options?.envOnly ? null : await loadModelsConfigFromFile(undefined, env);
  const envFields = readModelEnvFields(modelEnv);
  const envConnection = resolveDirectStartupModel({}, undefined, undefined, envFields);
  const raw = config?.models ?? [];
  const recorded = config?.active;
  const preferred = recorded?.entryIndex ?? 0;
  const fileIndex = raw[preferred]?.type === "direct" ? preferred : raw.findIndex((entry) => entry.type === "direct");
  const entries = await Promise.all(
    raw.map(async (entry, index): Promise<LoadedModelEntry> => {
      // Preserve original indices even when this plane cannot run an entry.
      if (entry.type !== "direct") return { type: "session", style: "openai", baseURL: "", models: [] };
      const models = entry.models?.length
        ? entry.models
        : index === fileIndex && envConnection.model
          ? [envConnection.model]
          : [];
      const { style, baseURL, apiKey } = resolveDirectStartupModel({}, { ...entry, models }, undefined, envFields);
      const legacyEntryId = await resolveLegacyModelEntryId(entry);
      return {
        ...entry,
        entryId: await resolveModelEntryId(entry),
        ...(legacyEntryId ? { legacyEntryIds: [legacyEntryId] } : {}),
        style,
        baseURL,
        apiKey,
        models,
      };
    })
  );
  if (
    envConnection.model &&
    !entries.some(
      (entry) =>
        entry.models.includes(envConnection.model) &&
        entry.style === envConnection.style &&
        entry.baseURL === envConnection.baseURL &&
        entry.apiKey === envConnection.apiKey
    )
  ) {
    const { style, baseURL, apiKey, model } = envConnection;
    entries.push({ type: "direct", entryId: "env", style, baseURL, apiKey, models: [model] });
  }
  const defaultIndex = entries[fileIndex]?.models.length
    ? fileIndex
    : entries.findIndex((entry) => entry.models.length > 0);
  const defaultModels = entries[defaultIndex]?.models ?? [];
  const defaultModel =
    recorded?.entryIndex === defaultIndex && recorded.model && defaultModels.includes(recorded.model)
      ? recorded.model
      : (defaultModels[0] ?? envConnection.model);
  return {
    entries,
    restoreDefault: { entryIndex: defaultIndex, model: defaultModel },
    envConnection,
    modelEnv,
    configured: Boolean(config || envFields.baseURL || envFields.apiKey || envFields.model),
  };
}

export type SessionModelCatalog = Awaited<ReturnType<typeof readSessionModelCatalog>>;

/** Resolve a catalog selection without applying client defaults to the server's connection. */
export async function resolveSessionModel(
  catalog: SessionModelCatalog,
  requestedModel: string | undefined,
  entryIndex?: number,
  entryId?: string
): Promise<(ResolvedModelConfig & { modelEntryIndex?: number; modelEntryId?: string }) | undefined> {
  const { modelEntryMatchesId, modelInfoOverrideFor, resolveModelConfig } = await import("@codent/core");
  const model = requestedModel ?? catalog.restoreDefault.model;
  const matches = (entry: LoadedModelEntry | undefined) => entry?.type === "direct" && entry.models.includes(model);
  const candidates = catalog.entries.flatMap((entry, index) => (matches(entry) ? [index] : []));
  const identified =
    entryId === undefined
      ? []
      : catalog.entries.flatMap((entry, index) =>
          modelEntryMatchesId(entry, entryId) && matches(entry) ? [index] : []
        );
  const equivalentConnection = (a: LoadedModelEntry, b: LoadedModelEntry) =>
    a.type === b.type && a.style === b.style && a.baseURL === b.baseURL && (a.apiKey ?? "") === (b.apiKey ?? "");
  const identifiedIndex =
    identified.length === 0
      ? -1
      : identified.every((i) => equivalentConnection(catalog.entries[i], catalog.entries[identified[0]]))
        ? entryIndex !== undefined && identified.includes(entryIndex)
          ? entryIndex
          : identified[0]
        : -1;
  const selectedIndex =
    entryId !== undefined
      ? identifiedIndex
      : (entryIndex ??
        (candidates.includes(catalog.restoreDefault.entryIndex) ? catalog.restoreDefault.entryIndex : candidates[0]));
  const entry = catalog.entries[selectedIndex];
  if (!matches(entry) && (entryIndex !== undefined || entryId !== undefined || (model && catalog.configured)))
    return undefined;
  const connection: ModelConnection =
    entry && matches(entry)
      ? { model, style: entry.style, baseURL: entry.baseURL, apiKey: entry.apiKey ?? "" }
      : { ...catalog.envConnection, model };
  return {
    ...(await resolveModelConfig({
      ...connection,
      modelInfoOverride: modelInfoOverrideFor(entry, model),
      modelInfo: resolveStartupEnvModelInfo(catalog.modelEnv, model, connection.style),
      supportsComputerUse: entry?.supportsComputerUse,
    })),
    ...(matches(entry) ? { modelEntryIndex: selectedIndex, modelEntryId: entry?.entryId } : {}),
  };
}

/** Project only selection data, never connection details, onto the agent client. */
export function publicSessionModels(catalog: SessionModelCatalog) {
  const entries = catalog.entries.flatMap((entry, sourceEntryIndex) =>
    entry.type === "direct"
      ? [{ style: entry.style, models: entry.models, entryId: entry.entryId, sourceEntryIndex }]
      : []
  );
  const entryIndex = Math.max(
    0,
    entries.findIndex((entry) => entry.sourceEntryIndex === catalog.restoreDefault.entryIndex)
  );
  return {
    entries,
    active: { entryIndex, ...(catalog.restoreDefault.model ? { model: catalog.restoreDefault.model } : {}) },
  };
}
