/** Resolve and dispatch explicit model selections. State events only update the display. */

import {
  modelInfoOverrideFor,
  resolveModelInfoFromModelsDev,
  supportsComputerUseForModel,
  type AgentSession,
  type LoadedModelsState,
} from "@codent/core";
import { toRaw } from "reactivity-store";

import { useConfig } from "../hooks/use-config.js";

export type ModelSelectionResult = { ok: true } | { ok: false; error: string };
/**
 * Deep-clone the loaded models config so entries/models are plain mutable data
 * (the store wraps them in readonly proxies, which provider registration rejects).
 */
export function getLoadedModelsState(): LoadedModelsState | null {
  const raw = toRaw(useConfig.getReadonlyState().modelsConfig) as LoadedModelsState | null;
  if (!raw) return null;
  return JSON.parse(JSON.stringify(raw)) as LoadedModelsState;
}

/** Index of the first entry offering `model`, preferring the active entry. */
export function findModelEntry(state: LoadedModelsState, model: string): number {
  const active = state.active.entryIndex;
  if (state.entries[active]?.models.includes(model)) return active;
  return state.entries.findIndex((entry) => entry.models.includes(model));
}

export function resolveEntryModelInfo(entry: LoadedModelsState["entries"][number], model: string) {
  const envInfo =
    entry.type === "direct" ? useConfig.getReadonlyState().config.resolveEnvModelInfo?.(model, entry.style) : undefined;
  return resolveModelInfoFromModelsDev(
    model,
    entry.style,
    supportsComputerUseForModel(entry, model),
    modelInfoOverrideFor(entry, model),
    envInfo
  );
}

export async function applyModelSelection(
  session: AgentSession,
  state: LoadedModelsState,
  entryIndex: number,
  model: string
): Promise<ModelSelectionResult> {
  const entry = state.entries[entryIndex];
  if (!entry) return { ok: false, error: `Invalid entry index ${entryIndex}` };

  const modelInfo = entry.type === "session" ? undefined : await resolveEntryModelInfo(entry, model);
  const result = await session.dispatch({
    type: "model.set",
    model,
    modelEntryIndex: entry.type === "session" ? entry.sourceEntryIndex : entryIndex,
    modelEntryId: entry.entryId,
    // Session entries carry no baseURL/apiKey — upstream credentials stay on the
    // agent server, which resolves them from its own models.json/.env.
    ...(entry.type !== "session" && {
      modelStyle: entry.style,
      modelBaseURL: entry.baseURL,
      modelApiKey: entry.apiKey ?? "",
      providerMode: entry.type === "remote" ? "remote" : "direct",
    }),
    ...(entry.type !== "session" ? { modelInfo: modelInfo ?? null } : { modelStyle: entry.style }),
  });
  if (!result.ok) {
    return { ok: false, error: result.error ?? "Failed to switch model" };
  }

  // Some hosts deliver state over SSE after the dispatch response. The explicit selection is
  // already acknowledged here; later state frames must never write back to the session.
  useConfig.getActions().selectModel(entryIndex, model, entry);
  return { ok: true };
}
