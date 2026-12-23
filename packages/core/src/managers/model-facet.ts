/**
 * Model facet: persisted-model adoption, metadata refresh and the compaction budget.
 *
 * These three operations share one invariant — the model, its metadata and the token budget are
 * one decision. Keeping them in a facet means `ManagedAgent` delegates instead of owning another
 * cluster, and the rules can be exercised without constructing an agent.
 */

import { withSupportsComputerUse } from "../models/config/model-connection.js";
import { selectModel } from "../models/config/model-selection.js";
import {
  modelEntryMatchesId,
  modelInfoOverrideFor,
  resolveModelInfoFromModelsDev,
  selectableModelIds,
  supportsComputerUseForModel,
} from "../models/config/models-config.js";
import { errorMessage } from "../utils/errors.js";

import { AgentConfigSchema } from "./agent-config.js";

import type { AgentConfig } from "./agent-config.js";
import type { UsageTracker } from "./telemetry/usage-tracker.js";
import type { CompactionConfig } from "../agent/compaction/types.js";
import type { ModelStyle } from "../models/config/model-connection.js";
import type { LoadedModelEntry } from "../models/config/models-config.js";
import type { ModelInfo } from "../models/types.js";
import type { AgentRuntime } from "../runtime/agent-runtime.js";

export interface ModelFacetHost {
  readonly config: AgentConfig;
  readonly usage: UsageTracker;
  readonly runtime?: AgentRuntime;
  getModelInfo(): ModelInfo | null;
  /** Write the metadata field only (the facet owns the budget sync). */
  applyModelInfo(info: ModelInfo | null): void;
  setModel(
    next: {
      model?: string;
      modelStyle?: ModelStyle;
      modelBaseURL?: string;
      modelEntryIndex?: number;
      modelEntryId?: string;
      modelApiKey?: string;
      modelInfo?: ModelInfo | null;
      providerMode?: AgentConfig["providerMode"];
    },
    options?: { emitChange?: boolean }
  ): void;
  getCompactionConfig(): CompactionConfig | null;
  /** Re-emit the L1 state snapshot (`agent:state`), signature-deduped. */
  refreshState(): void;
  /** Drop the cached runner so metadata-derived fields are rebuilt on the next run. */
  invalidateRunner?: () => void;
  emitEvent(type: "model:change", payload: Record<string, unknown>): void;
  emitDiagnostic(
    area: "model",
    message: string,
    options: { level?: "debug" | "info" | "warn"; data?: Record<string, unknown>; error?: string }
  ): void;
}

export class ModelFacet {
  private metadataRevision = 0;

  constructor(private readonly host: ModelFacetHost) {}

  /**
   * Adopt a persisted model on resume.
   *
   * A persisted style belongs to the model it was saved with, so it is not carried onto a model
   * the runtime kept. A no-op when the effective model already matches the live config.
   */
  applyPersistedModel(next: {
    model: string;
    modelStyle?: ModelStyle;
    modelEntryIndex?: number;
    modelEntryId?: string;
  }): {
    changed: boolean;
    model: string;
    modelStyle?: ModelStyle;
    modelEntryIndex?: number;
    modelEntryId?: string;
    /** True when the live connection was kept as-is; the persisted record must not be rewritten. */
    preservePersistedRecord?: boolean;
  } {
    const current = this.host.config;
    const remote = current.providerMode === "remote";
    const catalog = this.host.runtime?.readModels();
    const entries = catalog?.entries ?? [];
    const serverOwned = catalog?.restoreDefault !== undefined;
    // A remote-session client supplying its own connection never adopts server credentials. Keep
    // the target's persisted model/entry record too: a later resume with the server catalog must
    // still be able to read what that session actually saved.
    if (serverOwned && current.modelEntryIndex === undefined && current.modelEntryId === undefined) {
      return { ...this.effectivePersistedModel(false), preservePersistedRecord: true };
    }
    const eligible = (entry: LoadedModelEntry) =>
      entry.type !== "session" &&
      (this.host.runtime?.restoreModelAcrossProviders ||
        (remote ? entry.type === "remote" && entry.baseURL === current.modelBaseURL : entry.type === "direct"));
    const equivalentConnection = (a: LoadedModelEntry, b: LoadedModelEntry) =>
      a.type === b.type && a.style === b.style && a.baseURL === b.baseURL && (a.apiKey ?? "") === (b.apiKey ?? "");
    const findEntry = (id: string | undefined, index: number | undefined, model: string) => {
      const candidates = entries.flatMap((entry, i) =>
        eligible(entry) &&
        (id !== undefined ? modelEntryMatchesId(entry, id) : index === i && entry.entryId === undefined) &&
        entry.models.includes(model)
          ? [i]
          : []
      );
      if (candidates.length === 0) return undefined;
      const first = entries[candidates[0]];
      // Auto-derived IDs can collide for entries with identical connection fields; they may still
      // carry different metadata, so prefer the recorded positional hint among the candidates.
      if (!candidates.every((i) => equivalentConnection(entries[i], first))) return undefined;
      return index !== undefined && candidates.includes(index) ? index : candidates[0];
    };
    const savedIndex = findEntry(next.modelEntryId, next.modelEntryIndex, next.model);
    const currentIndex = findEntry(current.modelEntryId, current.modelEntryIndex, current.model);
    const defaultIndex = catalog?.restoreDefault?.entryIndex;
    const defaultModel = catalog?.restoreDefault?.model;
    const fallbackIndex = currentIndex ?? defaultIndex;
    const fallback = serverOwned && currentIndex === undefined ? defaultModel : current.model;
    const proxyEntries = entries.filter((entry) => entry.type === "remote");
    const remoteEntries = proxyEntries.filter((entry) => entry.baseURL === current.modelBaseURL);
    const identityMissing =
      (next.modelEntryId !== undefined || next.modelEntryIndex !== undefined) &&
      savedIndex === undefined &&
      (!remote || this.host.runtime?.restoreModelAcrossProviders);
    const selection =
      identityMissing || (serverOwned && savedIndex === undefined && currentIndex === undefined)
        ? { model: fallback ?? "", fallback: { requested: next.model, model: fallback ?? "" } }
        : selectModel({
            requested: next.model,
            fallback,
            allowed:
              savedIndex !== undefined
                ? entries[savedIndex].models
                : selectableModelIds({
                    entries: remote
                      ? remoteEntries.length
                        ? remoteEntries
                        : proxyEntries
                      : entries.filter((entry) => entry.type === "direct"),
                  }),
          });
    if (!selection.model) throw new Error("No configured model is available to restore this session");

    if (identityMissing) {
      this.host.emitDiagnostic(
        "model",
        "Saved model entry is unavailable or ambiguous; using the current or default connection",
        { level: "warn" }
      );
    }
    if (selection.fallback) {
      this.host.emitEvent("model:change", {
        from: selection.fallback.requested,
        to: selection.model,
        fallback: true,
        reason: "resume",
        ...(this.host.config.modelStyle ? { style: this.host.config.modelStyle } : {}),
      });
    }

    const style = remote || selection.fallback ? current.modelStyle : next.modelStyle;
    const sameModel = selection.model === current.model;
    const adoptIndex = selection.fallback ? (serverOwned ? fallbackIndex : undefined) : savedIndex;
    const entry = adoptIndex === undefined ? undefined : entries[adoptIndex];
    const adopted = entry
      ? {
          index: adoptIndex,
          entryId: entry.entryId,
          type: entry.type,
          style: entry.style,
          baseURL: entry.baseURL,
          apiKey: entry.apiKey ?? "",
        }
      : !remote && !selection.fallback && (!sameModel || (style && style !== current.modelStyle))
        ? this.connectionOfAdvertisingEntry(selection.model, style, entries)
        : undefined;
    const finalStyle = adopted?.style ?? style;
    const finalIndex = adopted ? adopted.index : sameModel || remote ? current.modelEntryIndex : undefined;
    const finalId = adopted ? adopted.entryId : sameModel || remote ? current.modelEntryId : undefined;
    const providerMode = adopted?.type === "remote" ? "remote" : adopted ? "direct" : current.providerMode;
    if (
      sameModel &&
      (!finalStyle || finalStyle === current.modelStyle) &&
      finalIndex === current.modelEntryIndex &&
      finalId === current.modelEntryId &&
      (!adopted ||
        (adopted.baseURL === current.modelBaseURL &&
          (adopted.apiKey === undefined || adopted.apiKey === current.modelApiKey) &&
          (providerMode ?? "direct") === (current.providerMode ?? "direct")))
    ) {
      return this.effectivePersistedModel(false);
    }

    if (!selection.fallback && !sameModel) {
      this.host.emitEvent("model:change", {
        from: this.host.config.model,
        to: selection.model,
        reason: "resume",
        ...(style ? { style } : {}),
      });
    }

    // Preflight the same schema `updateConfig` will run: a session written by another build can
    // name a style this build no longer accepts, and `setModel` would throw out of the restore.
    try {
      AgentConfigSchema.parse({
        ...this.host.config,
        model: selection.model,
        ...(finalStyle ? { modelStyle: finalStyle } : {}),
      });
    } catch (error) {
      this.host.emitDiagnostic("model", "Persisted model could not be applied; keeping the current model", {
        level: "warn",
        error: errorMessage(error),
        data: { model: selection.model, ...(style ? { modelStyle: style } : {}) },
      });
      return this.effectivePersistedModel(false);
    }

    this.host.setModel(
      {
        model: selection.model,
        modelEntryIndex: finalIndex,
        modelEntryId: finalId,
        providerMode,
        ...(finalStyle ? { modelStyle: finalStyle } : {}),
        ...(adopted
          ? {
              modelBaseURL: adopted.baseURL,
              ...(adopted.apiKey !== undefined ? { modelApiKey: adopted.apiKey } : {}),
            }
          : {}),
      },
      { emitChange: false }
    );
    if (adopted) {
      this.host.emitDiagnostic("model", "Adopted the connection of the entry that advertises the resumed model", {
        level: "info",
        data: {
          model: selection.model,
          baseURL: adopted.baseURL,
          style: adopted.style,
          ...(adopted.apiKey === "" ? { apiKeyCleared: true } : {}),
        },
      });
    }
    // Report the style that was actually WRITTEN. Returning the requested one made the caller (the
    // restore path) "correct" the session record back to a style the adopted connection does not use,
    // so every later resume re-applied the adoption and rewrote the same wrong value.
    return this.effectivePersistedModel(true);
  }

  private metadataEntry(model: string, style?: ModelStyle, baseURL?: string) {
    const catalog = this.host.runtime?.readModels();
    const entries = catalog?.entries ?? [];
    const plane = this.host.config.providerMode === "remote" ? "remote" : "direct";
    const index = this.host.config.modelEntryIndex;
    const id = this.host.config.modelEntryId;
    if (catalog?.restoreDefault && index === undefined && id === undefined) return undefined;
    const active = index === undefined ? undefined : entries[index];
    if (
      active?.type === plane &&
      active.entryId === id &&
      active.models.includes(model) &&
      active.baseURL === baseURL &&
      active.style === style
    ) {
      return active;
    }
    const matches = entries.filter(
      (entry) =>
        (id === undefined || entry.entryId === id) &&
        entry.type === plane &&
        entry.models.includes(model) &&
        (!baseURL || entry.baseURL === baseURL) &&
        (!style || entry.style === style)
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  private resolveEntrySupportsComputerUse(model: string, style?: ModelStyle, baseURL?: string): boolean | undefined {
    const entry = this.metadataEntry(model, style, baseURL);
    return entry && supportsComputerUseForModel(entry, model);
  }

  /**
   * Explicit native computer-tool capability for the active model, resolved at its final use point.
   *
   * Catalog declaration wins over host metadata (`ModelInfo`) so model switches and metadata
   * refreshes do not need to copy the entry flag into stored modelInfo. Structural hosts without a
   * catalog keep the explicit `ModelInfo` value.
   */
  supportsComputerUseForActiveModel(style?: ModelStyle): boolean | undefined {
    const info = this.currentModelInfo();
    const effectiveStyle = style ?? this.host.config.modelStyle ?? info?.style;
    return (
      this.resolveEntrySupportsComputerUse(this.host.config.model, effectiveStyle, this.host.config.modelBaseURL) ??
      info?.supportsComputerUse
    );
  }

  /**
   * Model metadata with the active catalog entry's explicit computer-tool capability overlaid.
   *
   * Stored `modelInfo` remains pure host/models.dev metadata; final consumers (adapter resolution
   * and the native computer-tool decision) read this view instead of mutating `setModelInfo` on
   * every switch/refresh.
   */
  effectiveModelInfo(): ModelInfo | null {
    const info = this.currentModelInfo();
    const supportsComputerUse = this.supportsComputerUseForActiveModel(this.host.config.modelStyle ?? info?.style);
    if (supportsComputerUse === undefined || info?.supportsComputerUse === supportsComputerUse) return info;
    return (
      withSupportsComputerUse(info ?? undefined, {
        model: this.host.config.model,
        style: this.host.config.modelStyle ?? info?.style,
        supportsComputerUse,
      }) ?? null
    );
  }

  /** Prefer the live entry for legacy records without an explicit entry index. */
  private connectionOfAdvertisingEntry(
    model: string,
    style: ModelStyle | undefined,
    entries: readonly LoadedModelEntry[]
  ) {
    const current = this.host.config;
    const advertisers = entries.flatMap((entry, index) =>
      entry.type === "direct" && entry.models.includes(model) ? [{ entry, index }] : []
    );
    const selected =
      advertisers.find(
        ({ index, entry }) => index === current.modelEntryIndex && entry.entryId === current.modelEntryId
      ) ??
      advertisers.find(
        ({ entry }) =>
          entry.baseURL === current.modelBaseURL &&
          entry.style === current.modelStyle &&
          (entry.apiKey ?? "") === (current.modelApiKey ?? "")
      ) ??
      advertisers.find(({ entry }) => entry.style === style) ??
      advertisers[0];
    if (!selected) return undefined;
    const { entry, index } = selected;
    return {
      index,
      entryId: entry.entryId,
      type: entry.type,
      style: entry.style,
      baseURL: entry.baseURL,
      apiKey: entry.apiKey ?? "",
    };
  }

  /**
   * Resolve metadata (capabilities, context window, pricing) for the configured model.
   *
   * Best-effort: an offline lookup keeps bootstrap metadata when it already describes this model,
   * and clears it only when it describes a different one.
   */
  async refreshModelMetadata(): Promise<void> {
    const model = this.host.config.model;
    const modelStyle = this.host.config.modelStyle;
    if (!model) return;

    const { modelBaseURL, providerMode, modelEntryIndex, modelEntryId, modelApiKey } = this.host.config;
    const revision = ++this.metadataRevision;
    const entry = this.metadataEntry(model, modelStyle, modelBaseURL);
    const envInfo =
      providerMode !== "remote" ? this.host.runtime?.resolveEnvModelInfo?.(model, modelStyle ?? "openai") : undefined;
    const info = await resolveModelInfoFromModelsDev(
      model,
      modelStyle,
      entry && supportsComputerUseForModel(entry, model),
      modelInfoOverrideFor(entry, model),
      envInfo
    ).catch(() => undefined);
    // A `/models` switch can land while models.dev is resolving; the late response describes the
    // PREVIOUS model and must not overwrite the new model's metadata / invalidate its runner.
    const currentConfig = this.host.config;
    if (
      this.metadataRevision !== revision ||
      currentConfig.model !== model ||
      currentConfig.modelStyle !== modelStyle ||
      currentConfig.modelBaseURL !== modelBaseURL ||
      currentConfig.providerMode !== providerMode ||
      currentConfig.modelEntryIndex !== modelEntryIndex ||
      currentConfig.modelEntryId !== modelEntryId ||
      currentConfig.modelApiKey !== modelApiKey
    )
      return;
    if (info) {
      this.setModelInfo(providerMode === "remote" ? { ...info, baseURL: undefined } : info);
      this.host.usage.setPricing(info.pricing ?? null);
      this.host.usage.setCapabilities(info.capabilities);
      return;
    }

    const current = this.currentModelInfo();
    if (current && current.id !== model) {
      this.setModelInfo(null);
      this.host.usage.setPricing(null);
      this.host.usage.setCapabilities(undefined);
    }
  }

  /** Replace the model metadata. Pass `null` to clear it (unknown model). */
  setModelInfo(info: ModelInfo | null): void {
    this.metadataRevision++;
    this.host.applyModelInfo(info);
    // `defaultMaxTokens` and the default reasoning effort are folded into the cached runner at
    // build time. Late metadata (a background models.dev lookup finishing after the first message)
    // must invalidate it or those derived fields stay at the stale "no metadata" values.
    this.host.invalidateRunner?.();
    if (info) {
      this.host.emitDiagnostic("model", "Setting model info", {
        level: "debug",
        data: {
          id: info.id,
          ...(info.style ? { style: info.style } : {}),
          ...(info.contextWindow !== undefined ? { contextWindow: info.contextWindow } : {}),
        },
      });
    }
    this.syncCompactionBudget();
    // `agent:state` carries `modelInfo` / `reasoningEffort`, and a remote reducer updates
    // `modelInfo` ONLY from that frame. The restore path happened to call
    // `refreshState()` right after, so a host calling `refreshModelMetadata()` (or `setModelInfo`)
    // on its own updated the local snapshot while push subscribers never heard about it.
    // Signature-deduped, so the restore path's extra call is free.
    this.host.refreshState();
  }

  /** Clamp the persisted compaction budget to the model actually configured. */
  syncCompactionBudget(): void {
    const config = this.host.getCompactionConfig();
    if (!config) return;
    const window = this.currentModelInfo()?.contextWindow;
    this.host.usage.setTokenLimit(window ? Math.min(config.tokenThreshold, window) : config.tokenThreshold);
  }

  private effectivePersistedModel(changed: boolean): {
    changed: boolean;
    model: string;
    modelStyle?: ModelStyle;
    modelEntryIndex?: number;
    modelEntryId?: string;
  } {
    return {
      changed,
      model: this.host.config.model,
      modelEntryIndex: this.host.config.modelEntryIndex,
      modelEntryId: this.host.config.modelEntryId,
      ...(this.host.config.modelStyle ? { modelStyle: this.host.config.modelStyle } : {}),
    };
  }

  private currentModelInfo(): ModelInfo | null {
    return this.host.getModelInfo();
  }
}
