/**
 * Persist a mid-session `models.json` edit and make it live.
 *
 * The first-run wizard could stop at "write the file": startup continued through
 * the unified pipeline and read it back. Mid-session there is no restart, so a
 * save has to do the second half too, in the same order `initConfig` does:
 *
 * 1. merge the wizard draft into the **raw file on disk** (see
 *    {@link mergeModelsConfig}) and write it back, so nothing the wizard cannot
 *    represent is lost — not other entries, not `global`, not keys this build's
 *    schema does not declare;
 * 2. re-read the **written file** through `loadModels({ kind: "file" })` — not the
 *    in-memory draft — so the live provider is exactly what the next start reads;
 * 3. update the config store's entry list (`modelsConfig`). The connection fields
 *    (`config.model` / `style` / `baseURL` / `apiKey`) are deliberately NOT written:
 *    the running session keeps its own connection, and re-picking the model is
 *    `/models`' job (`applyModelSelection`).
 *
 * The running session is deliberately not torn down: `useAgentChat` does not
 * depend on the connection fields, and `/models` already switches a live session
 * through `session.dispatch({ type: "model.set" })`. Editing the connection of
 * the running entry therefore takes effect once the user re-picks it with `/models`.
 */

import {
  loadModels,
  normalizeRawGlobalToolConfig,
  updateModelsConfigFile,
  type LoadedModelsState,
  type ModelsConfig,
  type RawModelsConfig,
  type CoreEnv,
  errorMessage,
} from "@codent/core";
import { toRaw } from "reactivity-store";

import { useAgent } from "../hooks/use-agent.js";
import { useConfig } from "../hooks/use-config.js";

import { mergeModelsConfig } from "./merge-models-config.js";

import type { MergeModelsConfigOptions } from "./merge-models-config.js";

export interface ApplyModelsConfigEditOptions extends MergeModelsConfigOptions {
  /**
   * The owning app runtime's env. The wizard runs inside the host process, so this is the
   * workspace whose `.agents/config/models.json` the user is editing; omitted = ambient (the
   * single-runtime hosts' compatibility seam).
   */
  env?: CoreEnv;
}

export type ApplyModelsConfigEditResult =
  | {
      ok: true;
      config: RawModelsConfig;
      /** Index actually written, determined against the latest disk document (especially for append). */
      entryIndex: number;
      /** Reloaded pipeline state, or `null` when the reload failed (see `reloadError`). */
      loaded: LoadedModelsState | null;
      /**
       * The file was written, but the live pipeline could not be rebuilt — e.g. a
       * sibling `remote-provider` entry whose server is unreachable (`loadModels`
       * fetches every remote entry). The write stands and the edit is not rolled
       * back; the new connection applies on restart instead of immediately.
       */
      reloadError?: string;
    }
  | { ok: false; error: string };

/**
 * Save a wizard draft into `.agents/config/models.json` and reload the pipeline.
 */
export async function applyModelsConfigEdit(
  draft: ModelsConfig,
  options: ApplyModelsConfigEditOptions = {}
): Promise<ApplyModelsConfigEditResult> {
  try {
    // Read the **raw** document (no schema, no stripping) and merge against it.
    // Two reasons this is not `loadModelsConfigFromFile`:
    // - validation would drop every key the schema does not declare (`$schema`, a
    //   hand-written `headers`, a `global` field a newer build knows), so the write
    //   would silently delete the user's own fields;
    // - the file — not the in-memory store — is what must be preserved. The store
    //   can legitimately be empty (a config that failed to load, or a session
    //   started before the file existed), and merging against that would drop every
    //   entry the user already had.
    const { merged, entryIndex } = await updateModelsConfigFile(options.env, (existing) => {
      const merged = mergeModelsConfig(existing, draft, options);
      const entryIndex =
        options.mode === "append"
          ? (existing?.models.length ?? 0)
          : (options.entryIndex ?? merged.active?.entryIndex ?? 0);

      // Rewrite the legacy `global.toolConfig.websearchProvider` key to `provider` on an edit.
      // Append owns only the new entry: even legacy spellings in existing global settings stay put.
      const normalizedGlobal = options.mode === "append" ? merged.global : normalizeRawGlobalToolConfig(merged.global);
      const toWrite =
        normalizedGlobal === merged.global ? merged : { ...merged, global: normalizedGlobal as ModelsConfig["global"] };

      return { config: toWrite, result: { merged, entryIndex } };
    });

    // Read back what was actually written — the merge and the schema both get a
    // vote here, so a live provider can never disagree with the file. The write is
    // already durable, so a reload failure must NOT be reported as a failed edit
    // and must not be rolled back: it degrades to "restart to apply".
    try {
      const config = useConfig.getReadonlyState().config;
      const loaded = await loadModels({
        kind: "file",
        env: options.env,
        modelEnv: config.modelEnvFallback ?? config,
        modelFlags: config.modelOverrides,
      });
      if (loaded) {
        const snapshot = useAgent.getReadonlyState().session?.getSnapshot();
        const current = toRaw(useConfig.getReadonlyState().modelsConfig);
        const actions = useConfig.getActions();
        actions.setModelsConfig(loaded);
        if (snapshot) {
          actions.syncSessionModel(snapshot.model, snapshot.modelEntryIndex, snapshot.modelEntryId);
        } else if (current?.active.model) {
          actions.syncSessionModel(
            current.active.model,
            current.active.entryIndex,
            current.entries[current.active.entryIndex]?.entryId
          );
        }
      }
      return {
        ok: true,
        config: merged,
        entryIndex,
        loaded,
      };
    } catch (reloadFailure) {
      return {
        ok: true,
        config: merged,
        entryIndex,
        loaded: null,
        reloadError: errorMessage(reloadFailure),
      };
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/**
 * A saved edit's entry described for the confirmation line — e.g. `direct:anthropic@https://…`.
 *
 * `session` and `remote` have no connection fields worth printing, so they report the kind
 * instead. Takes the `loaded` state {@link applyModelsConfigEdit} returns rather than reading the
 * store, because the caller already holds the result of its own save.
 */
export function describeEditedEntry(loaded: LoadedModelsState | null, index: number): string {
  const entry = loaded?.entries[index];
  if (!entry) return "unknown";
  if (entry.type === "session") return "session-server";
  if (entry.type === "remote") return "remote-provider";
  return `direct:${entry.style}@${entry.baseURL.replace(/\/+$/, "")}`;
}
