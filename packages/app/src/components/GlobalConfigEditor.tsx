import {
  FileError,
  isGlobalConfigSectionId,
  globalConfigSection,
  globalConfigSectionActivation,
  globalConfigSectionLabel,
  imageGenerationHostReason,
  mergeGlobalConfigEdit,
  readGlobalConfigEdit,
} from "@codent/core";
import { Box, Text } from "ink";
import { useRef, useState } from "react";

import { useCoreEnv } from "../context/core-env-context.js";
import { useConfig } from "../hooks/use-config.js";
import { applyGlobalConfigEdit } from "../utils/apply-global-config-edit.js";
import { searchConfigFieldLabel } from "../utils/search-config-fields.js";
import { getActiveSession } from "../utils/session-resolve.js";

import { FullBox } from "./FullBox.js";
import {
  GlobalConfigActive,
  GlobalConfigChoice,
  GlobalConfigHeader,
  GlobalConfigPanel,
  GlobalConfigStep,
} from "./GlobalConfigControls.js";
import { GlobalImageEditor } from "./GlobalImageEditor.js";
import { GlobalSearchEditor } from "./GlobalSearchEditor.js";

import type { GlobalConfigPatch, GlobalConfigSectionId } from "@codent/core";

// Register a section here only when its typed form and patch adapter are implemented.
const EDITOR_SECTION_IDS = ["search", "image"] as const satisfies readonly GlobalConfigSectionId[];

export function GlobalConfigEditor({
  onBack,
  onCancel,
  onSaved,
}: {
  onBack: () => void;
  onCancel: () => void;
  onSaved: (message: string) => void;
}) {
  const env = useCoreEnv();
  const config = useConfig((state) => state.config);
  const overrides = useConfig((state) => state.searchOverrides);
  const [section, setSection] = useState<GlobalConfigSectionId | null>(null);
  const [drafts, setDrafts] = useState<
    Partial<Record<GlobalConfigPatch["section"], { seed: unknown; revision: number }>>
  >({});
  const seed = section ? drafts[section]?.seed : null;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<GlobalConfigPatch | null>(null);
  const submitting = useRef(false);

  const blocked = config.remoteSession
    ? "Configuration is server-owned in remote-session mode."
    : config.remoteProvider
      ? "Configuration is server-owned in remote-provider mode."
      : undefined;
  const imageReason = blocked ?? imageGenerationHostReason(env);
  async function open(next: GlobalConfigSectionId, reload = false) {
    if (blocked || (next === "image" && imageReason)) {
      setError(blocked ?? imageReason ?? "Unsupported host.");
      return;
    }
    setError("");
    if (drafts[next] && !reload) {
      setSection(next);
      return;
    }
    setBusy(true);
    try {
      const raw = await readGlobalConfigEdit(env, next);
      setDrafts((prior) => ({ ...prior, [next]: { seed: raw, revision: (prior[next]?.revision ?? 0) + 1 } }));
      setSection(next);
      setPending(null);
    } catch {
      setError("Could not read global settings. Check file access, JSON, and section structure.");
    } finally {
      setBusy(false);
    }
  }
  function review(patch: GlobalConfigPatch) {
    try {
      mergeGlobalConfigEdit(seed, seed, patch);
      setPending(patch);
      setError("");
    } catch (error) {
      setError(
        error instanceof FileError && error.code === "invalid"
          ? error.message
          : "Invalid settings. Check endpoint fields, duplicate IDs, and explicit selection before saving."
      );
    }
  }
  async function save() {
    if (!pending || submitting.current || blocked) return;
    submitting.current = true;
    setBusy(true);
    const result = await applyGlobalConfigEdit(env, seed, pending, getActiveSession());
    submitting.current = false;
    setBusy(false);
    if (result.ok) onSaved(result.message);
    else setError(result.error);
  }
  return (
    <FullBox flexDirection="column" paddingX={2} paddingY={1}>
      <GlobalConfigHeader
        title="Global settings"
        subtitle="This workspace · .agents/config/models.json · credentials are masked"
      />
      {error && <Text color="red">{error}</Text>}
      {busy && <Text>Working…</Text>}
      {blocked ? (
        <GlobalConfigChoice
          key="blocked"
          title="Global settings are unavailable"
          description="This host mode owns configuration outside the local workspace editor."
          backLabel="model configurations"
          options={[{ label: blocked, value: "back" }]}
          onSelect={onBack}
          onBack={onBack}
        />
      ) : (
        <>
          {drafts.search && (
            <GlobalConfigPanel active={!busy && !pending && section === "search"}>
              <GlobalSearchEditor
                key={`search-${drafts.search.revision}`}
                block={globalConfigSection(drafts.search.seed, "search")}
                overrides={overrides}
                onBack={() => {
                  setSection(null);
                  setError("");
                }}
                onConfirm={(fields) => review({ section: "search", fields })}
              />
            </GlobalConfigPanel>
          )}
          {drafts.image && (
            <GlobalConfigPanel active={!busy && !pending && section === "image"}>
              <GlobalImageEditor
                key={`image-${drafts.image.revision}`}
                block={globalConfigSection(drafts.image.seed, "image")}
                onBack={() => {
                  setSection(null);
                  setError("");
                }}
                onConfirm={(entries, selection) => review({ section: "image", entries, selection })}
              />
            </GlobalConfigPanel>
          )}
          <GlobalConfigPanel active={!busy && !pending && section === null}>
            <GlobalConfigChoice
              title="Choose a settings group"
              description="Workspace-wide settings are edited independently from chat model entries."
              backLabel="model configurations"
              key="sections"
              onBack={onBack}
              onSelect={(value) => {
                if (value === "cancel") onCancel();
                else if (isGlobalConfigSectionId(value)) void open(value);
              }}
              options={[
                ...EDITOR_SECTION_IDS.map((id) => ({
                  label:
                    id === "search"
                      ? "Web search"
                      : `Image generation${imageReason ? " (unavailable on this host)" : ""}`,
                  value: id,
                })),
                { label: "Cancel without saving", value: "cancel" },
              ]}
            />
          </GlobalConfigPanel>
          {pending && (
            <GlobalConfigActive.Provider value={!busy}>
              <Box flexDirection="column">
                <GlobalConfigStep
                  title={`Review ${globalConfigSectionLabel(pending.section)} changes`}
                  description="Confirm the staged draft before writing the workspace file."
                >
                  <Text dimColor>
                    {globalConfigSectionActivation(pending.section) === "restart"
                      ? "Restart required. Host/environment overrides remain effective."
                      : "Refresh availability after saving; manual disable is preserved."}
                  </Text>
                  {pending.section === "search" ? (
                    Object.entries(pending.fields).map(([field, edit]) => (
                      <Text key={field}>
                        {searchConfigFieldLabel(field)}:{" "}
                        {edit?.kind === "delete" ? "clear file value" : "replace file value"}
                      </Text>
                    ))
                  ) : (
                    <Text>
                      {pending.entries.length} endpoint operation(s); selection:{" "}
                      {pending.selection === undefined
                        ? "keep current"
                        : pending.selection === null
                          ? "Off"
                          : "explicit endpoint"}
                    </Text>
                  )}
                  <Box marginTop={1}>
                    <GlobalConfigChoice
                      backLabel={globalConfigSectionLabel(pending.section)}
                      key="confirm"
                      onBack={() => setPending(null)}
                      onSelect={(value) => {
                        if (value === "save") void save();
                        else if (value === "cancel") onCancel();
                        else if (value === "reload" && section) void open(section, true);
                        else setPending(null);
                      }}
                      options={[
                        { label: "Save changes", value: "save" },
                        { label: "Back to form", value: "back" },
                        { label: "Reload file (discard this draft)", value: "reload" },
                        { label: "Cancel without saving", value: "cancel" },
                      ]}
                    />
                  </Box>
                </GlobalConfigStep>
              </Box>
            </GlobalConfigActive.Provider>
          )}
        </>
      )}
    </FullBox>
  );
}
