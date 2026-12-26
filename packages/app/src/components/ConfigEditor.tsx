import { DEFAULT_BASE_URLS, errorMessage, MODEL_STYLES } from "@codent/core";
import { Box, Text } from "ink";
import { useState } from "react";

import { useMainInput } from "../hooks/input";
import { useSelectPicker } from "../hooks/use-select-picker.js";
import { useSize } from "../hooks/use-size.js";
import { WelcomePanel, welcomeTierForWidth } from "../layout/WelcomePanel.js";
import { BG, COLORS } from "../theme/colors.js";
import { KeyLabel, listNavHint, newlineEnterLabel } from "../utils/keyboard-labels.js";
import { applyModelMetadataEdits, modelMetadataSummary } from "../utils/model-metadata-edits.js";

import { FullBox } from "./FullBox.js";
import { ModelMetadataEditor } from "./ModelMetadataEditor.js";
import { SelectListView } from "./SelectList.js";
import { Spinner } from "./Spinner.js";
import { TextInput } from "./TextInput.js";

import type { ModelsConfigEditMode } from "../utils/merge-models-config.js";
import type { ModelMetadataEdits, ModelMetadataOverrides, ModelMetadataPatch } from "../utils/model-metadata-edits.js";
import type { ModelsConfig, ModelsConfigEntry, ModelStyle } from "@codent/core";

// ============================================================================
// ConfigEditor — model configuration editor
//
// Shared by all hosts (CLI etc.). A multi-step form that builds a minimal
// `models.json` with a single `direct` entry. The write/parse functions are
// injected so the app package stays decoupled from the concrete persistence
// implementation (core is a peer dependency); the CLI supplies core's
// parseModelsConfig / saveModelsConfig. After completion the config is written
// and the rest of startup reads it back through the same unified pipeline.
//
// Three modes, one form:
// - `firstRun` (default, host bootstrap): nothing exists yet, so the written
//   config IS the file, and `Step N/M` plus the "First-Run" copy set that up.
// - `edit` (`/settings config` mid-session): the host seeds the draft from the
//   current `models.json` and treats the form's output as the edited entry's
//   connection (see `utils/merge-models-config.ts`), so the save keeps the rest
//   of the file. The chrome drops the first-run framing.
// - `append` (chosen inside `/settings config`): a blank connection appended to the existing
//   file without replacing entries or changing the active selection.
//
// Mid-session Global settings are delegated to a separate form by the host overlay.
// The first-run wizard still writes only a chat connection.
//
// It also only ever emits a `direct` entry, so the schema's other member — `remote-provider`
// (`RemoteProviderConfigEntry`: a server URL that holds the keys) — has no UI at all and must be
// hand-written. Additional direct entries can be added through append mode.
// ============================================================================

type StyleChoice = ModelStyle;

/**
 * The styles the wizard offers, in display order.
 *
 * Read from core's `MODEL_STYLES` rather than restated: the wizard's job is to emit a `style` the
 * schema accepts, and a private copy is how a style the adapters support becomes unselectable
 * here (or a style the schema drops stays on the menu and fails on save).
 */
export const STYLE_OPTIONS: readonly StyleChoice[] = MODEL_STYLES;

type Step = "select" | "name" | "style" | "baseURL" | "apiKey" | "models" | "metadata" | "computerUse" | "confirm";

/** Ordered steps — drives the `Step N/M` progress indicator. */
const BASE_STEP_ORDER: readonly Step[] = [
  "select",
  "name",
  "style",
  "baseURL",
  "apiKey",
  "models",
  "metadata",
  "confirm",
];

/** Responses entries additionally ask how the native hosted computer tool should be exposed. */
function stepOrderForStyle(style: StyleChoice): readonly Step[] {
  return style === "responses"
    ? ["select", "name", "style", "baseURL", "apiKey", "models", "metadata", "computerUse", "confirm"]
    : BASE_STEP_ORDER;
}

export interface ConfigEditorProps {
  onDone: (
    config: ModelsConfig,
    mode: ModelsConfigEditMode,
    entryIndex?: number,
    metadataEdits?: ModelMetadataEdits
  ) => void;
  onCancel: () => void;
  onGlobal?: () => void;
  /**
   * Persist a validated config to the file source. Injected by the host so the
   * app package does not depend on a specific storage implementation.
   */
  saveModelsConfig: (config: ModelsConfig) => Promise<void>;
  /** Validate + normalize a draft into a ModelsConfig, or null when invalid. */
  parseModelsConfig: (raw: string) => ModelsConfig;
  /**
   * `firstRun` (default) writes the whole file; `edit` is a re-edit of an
   * existing config; `append` starts a fresh connection. The merge itself happens in the
   * caller's save path, which receives only the draft.
   */
  mode?: ConfigEditorMode;
  /** Seed the form from the entry being edited (defaults to a blank draft). */
  initialEntry?: ModelsConfigEntry;
  /** Existing entries shown in the edit/append picker. */
  configEntries?: readonly ConfigPickerEntry[];
  /** Entry currently active in the model catalog. */
  activeEntryIndex?: number;
}

export type ConfigEditorMode = "firstRun" | ModelsConfigEditMode;

type DeepReadonly<T> = T extends (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

type ConfigPickerEntry = DeepReadonly<ModelsConfigEntry>;

interface Draft {
  name: string;
  style: StyleChoice;
  baseURL: string;
  apiKey: string;
  explicitEmptyKey?: boolean;
  modelsCsv: string;
  supportsComputerUse?: boolean;
  modelInfoOverrides: ModelMetadataOverrides;
}

const DEFAULT_DRAFT: Draft = {
  name: "",
  style: "openai",
  baseURL: DEFAULT_BASE_URLS.openai,
  apiKey: "",
  modelsCsv: "",
  modelInfoOverrides: {},
};

type ComputerUseChoice = "auto" | "enabled" | "disabled";

const COMPUTER_USE_OPTIONS: ReadonlyArray<{ label: string; value: ComputerUseChoice }> = [
  { label: "Auto — native only for known official OpenAI/Azure GA computer-use models", value: "auto" },
  { label: "Enabled — always send the native computer tool", value: "enabled" },
  { label: "Disabled — always use the portable function tool", value: "disabled" },
];

function computerUseChoice(value: boolean | undefined): ComputerUseChoice {
  return value === true ? "enabled" : value === false ? "disabled" : "auto";
}

function computerUseOptionIndex(value: boolean | undefined): number {
  return COMPUTER_USE_OPTIONS.findIndex((option) => option.value === computerUseChoice(value));
}

function computerUseLabel(value: boolean | undefined): string {
  return value === true ? "enabled" : value === false ? "disabled" : "auto";
}

/**
 * Seed the draft from the entry being edited. Only a `direct` entry has
 * connection fields to show; a `remote-provider` entry is proxied server-side and
 * has none, so it falls back to the blank draft (the user is creating the direct
 * entry that replaces it).
 */
function draftFromEntry(entry: ConfigPickerEntry | undefined): Draft {
  if (!entry || entry.type !== "direct") return { ...DEFAULT_DRAFT, name: entry?.name ?? "" };
  return {
    name: entry.name ?? "",
    style: entry.style ?? DEFAULT_DRAFT.style,
    baseURL: entry.baseURL ?? "",
    apiKey: entry.apiKey ?? "",
    explicitEmptyKey: entry.apiKey === "",
    modelsCsv: (entry.models ?? []).join(", "),
    modelInfoOverrides: entry.modelInfoOverrides ?? {},
    ...(entry.supportsComputerUse !== undefined ? { supportsComputerUse: entry.supportsComputerUse } : {}),
  };
}

/**
 * How a style is named on screen. The stored value stays visible next to the description: the list
 * is a list of `models.json` values, and `responses` is the one whose name does not say which API
 * family it belongs to.
 */
const STYLE_LABELS: Record<StyleChoice, string> = {
  openai: "openai",
  anthropic: "anthropic",
  responses: "responses (OpenAI Responses API)",
};

function styleLabel(style: StyleChoice): string {
  return STYLE_LABELS[style];
}

function modelIds(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((model) => model.trim())
    .filter(Boolean);
}

function parseDraft(draft: Draft, parse: ConfigEditorProps["parseModelsConfig"]): ModelsConfig | null {
  const models = modelIds(draft.modelsCsv);
  if (models.length === 0 || !draft.baseURL.trim()) return null;
  const { modelInfoOverrides } = draft;
  try {
    // Emits `{ models: [entry] }` only — no `global`, no `active`. Harmless on first run (there is
    // nothing to lose); a first-run install simply has no `active.model` until a save through the
    // edit path writes one, and the pipeline then starts at entry 0 / the entry's first id.
    return parse(
      JSON.stringify({
        models: [
          {
            type: "direct",
            ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
            style: draft.style,
            baseURL: draft.baseURL.trim(),
            ...(draft.apiKey.trim() || draft.explicitEmptyKey ? { apiKey: draft.apiKey.trim() } : {}),
            models,
            ...(Object.keys(modelInfoOverrides).length ? { modelInfoOverrides } : {}),
            // Preserve a hand-written flag on a non-responses entry while editing it; switching AWAY
            // from responses clears the draft field in the style picker, so WIZARD_ENTRY_KEYS then
            // removes it from the file on save.
            ...(draft.supportsComputerUse !== undefined ? { supportsComputerUse: draft.supportsComputerUse } : {}),
          },
        ],
      })
    );
  } catch {
    return null;
  }
}

/** Confirm-step summary row — fixed-width label column, matching Help's layout. */
const SummaryRow = ({ label, value }: { label: string; value: string }) => (
  <Box>
    <Box width={10}>
      <Text color={COLORS.muted} dimColor>
        {label}
      </Text>
    </Box>
    <Text color={COLORS.text}>{value}</Text>
  </Box>
);

export const ConfigEditor = ({
  onDone,
  onCancel,
  onGlobal,
  saveModelsConfig,
  parseModelsConfig,
  mode = "firstRun",
  initialEntry,
  configEntries = [],
  activeEntryIndex = 0,
}: ConfigEditorProps) => {
  const editing = mode !== "firstRun";
  const [editorMode, setEditorMode] = useState<ModelsConfigEditMode>(mode === "append" ? "append" : "edit");
  const appending = editorMode === "append";
  const [step, setStep] = useState<Step>(mode === "edit" ? "select" : "name");
  const [selectedEntryIndex, setSelectedEntryIndex] = useState(activeEntryIndex);
  const [draft, setDraft] = useState<Draft>(() => draftFromEntry(appending ? undefined : initialEntry));
  const [metadataEdits, setMetadataEdits] = useState<ModelMetadataEdits>(() => new Map());
  const overrides = applyModelMetadataEdits(draft.modelInfoOverrides, metadataEdits);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  // The editor renders before `Agent` (which normally initializes terminal
  // size), so seed the shared size store here too.
  useSize.getActions().useInitTerminalSize();
  const screenWidth = useSize((s) => s.state.screenWidth);
  const tier = welcomeTierForWidth(screenWidth);
  const paddingX = tier === "narrow" ? 1 : 3;
  const innerWidth = Math.max(0, screenWidth - paddingX * 2);
  // Chrome (title + hints) collapses earlier than the logo so rows never crowd.
  const compactChrome = screenWidth < 72;

  const configOptions = [
    ...configEntries.map((entry, i) => ({
      label: `${i + 1}. ${entry.name || (entry.type === "direct" ? `${entry.style ?? "default style"} · ${entry.baseURL ?? "default URL"}` : entry.url)}${i === activeEntryIndex ? " (active)" : ""}`,
      value: String(i),
    })),
    { label: "＋ Append new configuration", value: "append" },
    ...(onGlobal
      ? [
          { label: "", value: "global-divider", kind: "separator" as const, disabled: true },
          { label: "Global settings", value: "global" },
        ]
      : []),
  ];
  const configPicker = useSelectPicker({
    options: configOptions,
    initialIndex: activeEntryIndex,
    onCancel,
    onSelect: (option) => {
      const target =
        option.value === "global"
          ? { kind: "global" as const }
          : option.value === "append"
            ? { kind: "append" as const }
            : { kind: "entry" as const, index: Number(option.value) };
      if (target.kind === "global") {
        onGlobal?.();
        return;
      }
      const index = target.kind === "entry" ? target.index : configEntries.length;
      const selected = target.kind === "entry" ? configEntries[index] : undefined;
      setEditorMode(selected ? "edit" : "append");
      setSelectedEntryIndex(index);
      setDraft(draftFromEntry(selected));
      setMetadataEdits(new Map());
      setStep("name");
      setText(selected?.name ?? "");
      setError("");
    },
  });
  const styleOptions = STYLE_OPTIONS.map((style) => ({ label: styleLabel(style), value: style }));
  const stylePicker = useSelectPicker({
    options: styleOptions,
    initialIndex: Math.max(0, STYLE_OPTIONS.indexOf(draft.style)),
    onCancel,
    onSelect: (_option, index) => {
      const nextStyle = STYLE_OPTIONS[index] ?? draft.style;
      // Follow the API default only while the URL is still a default; keep user-entered URLs.
      const nextBaseURL =
        draft.baseURL.trim() === "" || draft.baseURL === DEFAULT_BASE_URLS[draft.style]
          ? DEFAULT_BASE_URLS[nextStyle]
          : draft.baseURL;
      setDraft((d) => ({
        ...d,
        style: nextStyle,
        baseURL: nextBaseURL,
        ...(d.style === "responses" && nextStyle !== "responses" ? { supportsComputerUse: undefined } : {}),
      }));
      setStep("baseURL");
      setText(nextBaseURL);
      setError("");
    },
  });
  const computerUsePicker = useSelectPicker({
    options: COMPUTER_USE_OPTIONS,
    initialIndex: computerUseOptionIndex(draft.supportsComputerUse),
    onCancel,
    onSelect: (_option, index) => {
      const value = COMPUTER_USE_OPTIONS[index]?.value ?? "auto";
      setDraft((d) => ({
        ...d,
        supportsComputerUse: value === "auto" ? undefined : value === "enabled",
      }));
      setStep("confirm");
      setError("");
    },
  });

  function finishMetadata(): void {
    if (draft.style === "responses") computerUsePicker.reset(computerUseOptionIndex(draft.supportsComputerUse));
    setStep(draft.style === "responses" ? "computerUse" : "confirm");
    setError("");
  }

  function editMetadata(model: string, patch: ModelMetadataPatch): void {
    setMetadataEdits((edits) => new Map(edits).set(model, { ...edits.get(model), ...patch }));
  }

  function commitText(): void {
    if (step === "name") {
      setDraft((d) => ({ ...d, name: text }));
      if (!text.trim() && appending) {
        setError("A configuration name is required.");
        return;
      }
      stylePicker.reset(Math.max(0, STYLE_OPTIONS.indexOf(draft.style)));
      setStep("style");
      setError("");
    } else if (step === "baseURL") {
      setDraft((d) => ({ ...d, baseURL: text }));
      setText(draft.apiKey);
      setStep("apiKey");
      setError("");
    } else if (step === "apiKey") {
      setDraft((d) => ({
        ...d,
        apiKey: text,
        explicitEmptyKey: !text.trim() && (d.explicitEmptyKey || !!d.apiKey.trim()),
      }));
      setText(draft.modelsCsv);
      setStep("models");
      setError("");
    } else if (step === "models") {
      const nextDraft = { ...draft, modelsCsv: text };
      setDraft(nextDraft);
      const config = parseDraft(nextDraft, parseModelsConfig);
      if (!config) {
        setError("Provide at least one model id (one per line).");
        return;
      }
      setStep("metadata");
      setError("");
    }
  }

  // The screen owns input routing; pickers only process keys delegated to the active step.
  // TextInput owns the subscription while a text field is mounted.

  useMainInput(
    (input, key) => {
      // Not a sub-surface gate: saving is a transient state where no key should do anything, but the
      // handler stays subscribed so raw mode stays on until the wizard swaps screens.
      if (saving) return;

      if (step === "select") {
        configPicker.handleInput(input, key);
        return;
      }
      if (step === "style") {
        stylePicker.handleInput(input, key);
        return;
      }
      if (step === "computerUse") {
        computerUsePicker.handleInput(input, key);
        return;
      }

      if (key.escape) {
        onCancel();
        return;
      }

      if (step === "confirm") {
        if (key.return) {
          void (async () => {
            const config = parseDraft({ ...draft, modelInfoOverrides: overrides }, parseModelsConfig);
            if (!config) {
              setError("The model configuration is invalid. Press e to review it.");
              return;
            }
            setSaving(true);
            try {
              await saveModelsConfig(config);
              onDone(config, editorMode, selectedEntryIndex, editing ? metadataEdits : undefined);
            } catch (err) {
              setSaving(false);
              setError(errorMessage(err));
            }
          })();
        } else if (input === "e" || input === "E") {
          setStep("name");
          setText(draft.name);
          setError("");
        }
        return;
      }
    },
    { when: step === "select" || step === "style" || step === "computerUse" || step === "confirm" }
  );

  // ============================================================================
  // Step chrome (title, progress, hint)
  // ============================================================================

  const orderedSteps = stepOrderForStyle(draft.style);
  const visibleSteps = mode === "edit" ? orderedSteps : orderedSteps.filter((item) => item !== "select");
  const stepNo = visibleSteps.indexOf(step) + 1;

  const pageTitle = appending
    ? compactChrome
      ? "Append Model Config"
      : "Append Model Configuration"
    : editing
      ? compactChrome
        ? "Model Config"
        : "Model Configuration"
      : compactChrome
        ? "First-Run Setup"
        : "First-Run Model Configuration";

  const stepTitle =
    step === "select"
      ? "Choose a configuration to edit"
      : step === "name"
        ? "Configuration name"
        : step === "style"
          ? "Provider style"
          : step === "baseURL"
            ? compactChrome
              ? "Base URL"
              : `Base URL for the ${draft.style} API`
            : step === "apiKey"
              ? compactChrome
                ? "API key (optional)"
                : "API key (empty to skip)"
              : step === "models"
                ? "Model ids"
                : step === "metadata"
                  ? "Model metadata (optional)"
                  : step === "computerUse"
                    ? "Native computer tool"
                    : editing
                      ? "Ready to save"
                      : "Ready to write config";

  const stepHint =
    step === "select" || step === "style" || step === "computerUse"
      ? compactChrome
        ? `(${KeyLabel.upDown} ${KeyLabel.enter} ${KeyLabel.esc})`
        : listNavHint("accept", "cancel")
      : step === "name" || step === "baseURL" || step === "apiKey"
        ? compactChrome
          ? `(${KeyLabel.enter} · ${KeyLabel.esc})`
          : `(${KeyLabel.enter} to continue, ${KeyLabel.esc} to cancel)`
        : step === "models"
          ? compactChrome
            ? `(${newlineEnterLabel()} · ${KeyLabel.enter} · ${KeyLabel.esc})`
            : `(${newlineEnterLabel()} for newline, ${KeyLabel.enter} to continue, ${KeyLabel.esc} to cancel)`
          : "";

  const models = modelIds(draft.modelsCsv);
  const metadataSummary = step === "confirm" ? modelMetadataSummary(overrides) : [];

  return (
    <FullBox flexDirection="column">
      <WelcomePanel variant="config" screenWidth={screenWidth} />

      <Box flexDirection="column" paddingX={paddingX}>
        <Text color={BG.border}>{"─".repeat(innerWidth)}</Text>

        {/* Title + progress */}
        <Box marginTop={1} justifyContent="space-between" width="100%" flexShrink={0}>
          <Box flexShrink={1}>
            <Text bold color={COLORS.primary} wrap="truncate">
              {pageTitle}
            </Text>
          </Box>
          <Text color={COLORS.muted} dimColor>
            Step {stepNo}/{visibleSteps.length}
          </Text>
        </Box>

        {/* Step name + hint */}
        <Box justifyContent="space-between" width="100%" flexShrink={0}>
          <Box flexShrink={1}>
            <Text color={COLORS.text} wrap="truncate">
              {stepTitle}
            </Text>
          </Box>
          {stepHint ? (
            <Text color={COLORS.muted} dimColor wrap="truncate">
              {stepHint}
            </Text>
          ) : null}
        </Box>

        {/* Body */}
        {step === "select" && (
          <Box flexDirection="column" marginTop={1}>
            <SelectListView options={configOptions} selectedIndex={configPicker.selectedIndex} />
          </Box>
        )}

        {step === "name" && (
          <Box marginTop={1}>
            <TextInput
              value={text}
              onChange={setText}
              onSubmit={commitText}
              onEscape={onCancel}
              disabled={saving}
              placeholder="e.g. Work / Local / Claude"
            />
          </Box>
        )}

        {step === "style" && (
          <Box flexDirection="column" marginTop={1}>
            <SelectListView options={styleOptions} selectedIndex={stylePicker.selectedIndex} />
          </Box>
        )}

        {step === "baseURL" && (
          <Box marginTop={1}>
            <TextInput
              value={text}
              onChange={setText}
              onSubmit={commitText}
              onEscape={onCancel}
              disabled={saving}
              placeholder="https://..."
            />
          </Box>
        )}

        {step === "apiKey" && (
          <Box marginTop={1}>
            <TextInput
              value={text}
              onChange={setText}
              onSubmit={commitText}
              onEscape={onCancel}
              disabled={saving}
              placeholder="(none)"
              mask
            />
          </Box>
        )}

        {step === "models" && (
          <Box marginTop={1}>
            <TextInput
              value={text}
              onChange={setText}
              onSubmit={commitText}
              onEscape={onCancel}
              disabled={saving}
              placeholder="gpt-4o"
            />
          </Box>
        )}

        {step === "metadata" && (
          <ModelMetadataEditor
            models={[...new Set(models)]}
            overrides={overrides}
            onChange={editMetadata}
            onContinue={finishMetadata}
            onCancel={onCancel}
          />
        )}

        {step === "computerUse" && (
          <Box flexDirection="column" marginTop={1}>
            <SelectListView options={COMPUTER_USE_OPTIONS} selectedIndex={computerUsePicker.selectedIndex} />
          </Box>
        )}

        {step === "confirm" && (
          <>
            <Box flexDirection="column" marginTop={1}>
              <SummaryRow label="name" value={draft.name.trim() || "(unnamed)"} />
              <SummaryRow label="style" value={styleLabel(draft.style)} />
              <SummaryRow label="baseURL" value={draft.baseURL.trim() || "(none)"} />
              <SummaryRow label="apiKey" value={draft.apiKey.trim() ? "••••" : "(none)"} />
              <SummaryRow label="models" value={models.join(", ")} />
              {metadataSummary.length > 0 ? (
                metadataSummary.map((summary) => <SummaryRow key={summary} label="metadata" value={summary} />)
              ) : (
                <SummaryRow label="metadata" value="Default model information" />
              )}
              {draft.style === "responses" && (
                <SummaryRow label="computer" value={computerUseLabel(draft.supportsComputerUse)} />
              )}
              {appending && (
                <Text color={COLORS.muted}>Append a new entry; existing entries and active selection are kept.</Text>
              )}
            </Box>

            <Box flexDirection="column" marginTop={1}>
              <Text color={BG.border}>{"─".repeat(innerWidth)}</Text>
              <Box marginTop={1}>
                <Text color={COLORS.primary}>
                  {KeyLabel.enter} {appending ? "to append" : editing ? "to save" : "to save & start"}
                </Text>
                <Text dimColor>
                  {compactChrome ? ` · e edit · ${KeyLabel.esc} cancel` : ` · e to edit · ${KeyLabel.esc} to cancel`}
                </Text>
              </Box>
            </Box>
          </>
        )}

        {saving && (
          <Box marginTop={1}>
            <Spinner text="Saving config…" />
          </Box>
        )}
        {error && (
          <Box marginTop={1}>
            <Text color={COLORS.danger}>✖ {error}</Text>
          </Box>
        )}
      </Box>
    </FullBox>
  );
};
