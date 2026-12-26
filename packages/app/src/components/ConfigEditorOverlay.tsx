import { AGENT_DATA_DIR, parseModelsConfig } from "@codent/core";
import { useState } from "react";

import { useCoreEnv } from "../context/core-env-context.js";
import { useCommandOutput } from "../hooks/use-command-output.js";
import { useConfigEditor } from "../hooks/use-config-editor.js";
import { useConfig } from "../hooks/use-config.js";
import { applyModelsConfigEdit, describeEditedEntry } from "../utils/apply-models-config-edit.js";

import { ConfigEditor } from "./ConfigEditor.js";
import { GlobalConfigEditor } from "./GlobalConfigEditor.js";

import type { ModelMetadataEdits } from "../utils/model-metadata-edits.js";
import type { ModelsConfig } from "@codent/core";

/**
 * The model-config wizard, opened over the running app by `/settings config`.
 *
 * Seeded from the entry the session is actually running on (`modelsConfig.active`) so the form
 * opens on the live connection, and saved through {@link applyModelsConfigEdit}, which merges the
 * draft into the existing file (other entries and `global` survive) and reloads the pipeline in
 * place — no restart, no session teardown.
 *
 * It lives beside `ConfigEditor` rather than inside `Agent` because it is a full-screen swap the
 * app returns into, not part of the transcript. `Agent` owns layout and the run loop; this owns
 * one modal's lifecycle.
 */
export const ConfigEditorOverlay = () => {
  const [global, setGlobal] = useState(false);
  const close = useConfigEditor.getActions().close;
  const showOutput = useCommandOutput.getActions().show;
  // The workspace being edited is the host's env, not whatever was registered last process-wide.
  const env = useCoreEnv();

  const mode = useConfigEditor((s) => s.mode);
  const configEntries = useConfig((s) => {
    const loaded = s.modelsConfig;
    if (!loaded) return [];
    return loaded.entries.flatMap((entry, index) => {
      const raw = loaded.config.models[index];
      if (
        raw &&
        ((raw.type === "direct" && entry.type === "direct") ||
          (raw.type === "remote-provider" && entry.type === "remote"))
      ) {
        return [raw];
      }
      if (entry.type === "direct") {
        return [
          {
            type: "direct" as const,
            ...(entry.entryId ? { entryId: entry.entryId } : {}),
            style: entry.style,
            baseURL: entry.baseURL,
            ...(entry.apiKey !== undefined ? { apiKey: entry.apiKey } : {}),
            models: entry.models,
            ...(entry.supportsComputerUse !== undefined ? { supportsComputerUse: entry.supportsComputerUse } : {}),
            ...(entry.modelInfoOverrides ? { modelInfoOverrides: entry.modelInfoOverrides } : {}),
          },
        ];
      }
      return raw ? [raw] : [];
    });
  });
  const activeEntryIndex = useConfig((s) => s.modelsConfig?.active.entryIndex ?? 0);
  const command = "/settings config";

  const handleDone = (
    config: ModelsConfig,
    selectedMode: "edit" | "append",
    entryIndex?: number,
    metadataEdits?: ModelMetadataEdits
  ): void => {
    close();
    void applyModelsConfigEdit(config, { mode: selectedMode, entryIndex, metadataEdits, env }).then((result) => {
      if (!result.ok) {
        showOutput(command, `Config not saved: ${result.error}`);
        return;
      }
      const entryIndex = result.entryIndex;
      showOutput(
        command,
        [
          `${selectedMode === "append" ? "Appended to" : "Saved"} ${AGENT_DATA_DIR}/config/models.json (entry ${entryIndex}: ${describeEditedEntry(result.loaded, entryIndex)})`,
          result.reloadError
            ? `Saved on disk — reloading failed: ${result.reloadError}\nRestart to reload the catalog.`
            : selectedMode === "append"
              ? "Existing entries and active selection kept — run /models to select the new configuration."
              : "Catalog updated. Run /models to apply the edited connection to the current session.",
        ].join("\n")
      );
    });
  };

  if (global)
    return (
      <GlobalConfigEditor
        onBack={() => setGlobal(false)}
        onCancel={close}
        onSaved={(message) => {
          close();
          showOutput(command, message);
        }}
      />
    );
  return (
    <ConfigEditor
      onGlobal={() => setGlobal(true)}
      mode={mode}
      configEntries={configEntries}
      activeEntryIndex={activeEntryIndex}
      onCancel={close}
      onDone={handleDone}
      parseModelsConfig={parseModelsConfig}
      saveModelsConfig={async (config) => {
        // The write is owned by `applyModelsConfigEdit` (it merges the draft into
        // the existing file first), so the editor's own save is a no-op that just
        // resolves — the merge needs the draft, not the raw write.
        void config;
      }}
    />
  );
};
