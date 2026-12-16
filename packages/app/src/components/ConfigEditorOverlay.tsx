import { AGENT_DATA_DIR, parseModelsConfig } from "@codent/core";
import { useState } from "react";

import { useCoreEnv } from "../context/core-env-context.js";
import { useCommandOutput } from "../hooks/use-command-output.js";
import { useConfigEditor } from "../hooks/use-config-editor.js";
import { applyModelsConfigEdit, describeEditedEntry, selectEditedEntry } from "../utils/apply-models-config-edit.js";

import { ConfigEditor } from "./ConfigEditor.js";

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
  const close = useConfigEditor.getActions().close;
  const showOutput = useCommandOutput.getActions().show;
  // The workspace being edited is the host's env, not whatever was registered last process-wide.
  const env = useCoreEnv();

  const mode = useConfigEditor((s) => s.mode);
  // Capture the edit target once, not again when save runs. Append has no target or seed.
  const [target] = useState(() => (mode === "append" ? undefined : selectEditedEntry()));
  const command = mode === "append" ? "/settings config append" : "/settings config";

  const handleDone = (config: ModelsConfig): void => {
    close();
    void applyModelsConfigEdit(config, { mode, entryIndex: target?.entryIndex, env }).then((result) => {
      if (!result.ok) {
        showOutput(command, `Config not saved: ${result.error}`);
        return;
      }
      const entryIndex = result.entryIndex;
      showOutput(
        command,
        [
          `${mode === "append" ? "Appended to" : "Saved"} ${AGENT_DATA_DIR}/config/models.json (entry ${entryIndex}: ${describeEditedEntry(result.loaded, entryIndex)})`,
          result.reloadError
            ? `Saved on disk — reloading failed: ${result.reloadError}\nRestart to reload the catalog.`
            : mode === "append"
              ? "Existing entries and active selection kept — run /models to select the new configuration."
              : result.model
                ? `Live model: ${result.model} — run /models to re-pick if the new list dropped it.`
                : "No model id in the entry — add one to select a model.",
        ].join("\n")
      );
    });
  };

  return (
    <ConfigEditor
      mode={mode}
      initialEntry={target?.entry}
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
