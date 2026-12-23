import { Box, Text } from "ink";
import { useState } from "react";

import { useMainInput } from "../hooks/input";
import { useSelectPicker } from "../hooks/use-select-picker.js";
import { COLORS } from "../theme/colors.js";
import { KeyLabel, listNavHint } from "../utils/keyboard-labels.js";
import { MODEL_METADATA_FIELDS, metadataForModel, metadataObject } from "../utils/model-metadata-edits.js";

import { SelectListView } from "./SelectList.js";
import { TextInput } from "./TextInput.js";

import type { ModelMetadataOverrides, ModelMetadataPatch } from "../utils/model-metadata-edits.js";

interface ModelMetadataEditorProps {
  models: readonly string[];
  overrides: ModelMetadataOverrides;
  onChange: (model: string, patch: ModelMetadataPatch) => void;
  onContinue: () => void;
  onCancel: () => void;
}

/** Optional model metadata step: pick a model, then edit one field at a time. */
export function ModelMetadataEditor({ models, overrides, onChange, onContinue, onCancel }: ModelMetadataEditorProps) {
  const [model, setModel] = useState<string | null>(null);
  const [field, setField] = useState<(typeof MODEL_METADATA_FIELDS)[number] | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const row = model === null ? {} : metadataForModel(overrides, model);
  const hasOverrides = Object.values(overrides).some((value) => Object.keys(metadataObject(value) ?? {}).length > 0);
  const modelOptions = [
    { label: hasOverrides ? "Continue with current overrides" : "Continue with default model info", value: "" },
    ...models.map((id) => ({
      label: `Edit ${id}${Object.keys(metadataForModel(overrides, id)).length ? " (overrides set)" : ""}`,
      value: id,
    })),
  ];
  const fieldOptions = [
    { label: "Done · back to models", value: "" },
    ...MODEL_METADATA_FIELDS.map(({ key, label }) => ({ label: `${label}: ${row[key] ?? "Default"}`, value: key })),
  ];
  const fieldPicker = useSelectPicker({
    options: fieldOptions,
    onCancel: () => setModel(null),
    onSelect: (_option, index) => {
      const next = MODEL_METADATA_FIELDS[index - 1];
      if (!next) {
        setModel(null);
        return;
      }
      setText(String(row[next.key] ?? ""));
      setField(next);
    },
  });
  const modelPicker = useSelectPicker({
    options: modelOptions,
    onCancel,
    onSelect: (option) => {
      if (!option.value) onContinue();
      else {
        setModel(option.value);
        fieldPicker.reset(0);
      }
    },
  });
  const picker = model === null ? modelPicker : fieldPicker;
  useMainInput(picker.handleInput, { when: field === null });

  function closeField(): void {
    setField(null);
    setError("");
  }

  function submit(value: string): void {
    if (!field || model === null) return;
    const trimmed = value.trim();
    const parsed = trimmed ? (field.kind === "tokens" ? Number(trimmed) : trimmed) : null;
    if (
      trimmed &&
      field.kind === "tokens" &&
      (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed === 0)
    ) {
      setError("Enter a positive whole number, or leave blank for the default.");
      return;
    }
    if (/\r|\n/.test(trimmed)) {
      setError("Enter a single line, or leave blank for the default.");
      return;
    }
    if ((row[field.key] ?? null) !== parsed) onChange(model, { [field.key]: parsed });
    closeField();
  }

  return (
    <Box flexDirection="column" marginTop={1}>
      {field ? (
        <>
          <Text bold wrap="truncate">
            {model} · {field.label}
          </Text>
          <Text color={COLORS.muted}>
            Leave blank to use the default. {KeyLabel.enter} to accept · {KeyLabel.esc} to go back
          </Text>
          <TextInput value={text} onChange={setText} onSubmit={submit} onEscape={closeField} placeholder="Default" />
          {error ? <Text color={COLORS.danger}>{error}</Text> : null}
        </>
      ) : (
        <>
          <Text color={COLORS.muted} wrap="truncate">
            {model === null
              ? "Optional. Continue or choose a model to customize."
              : `Editing ${model} · Advanced settings are kept.`}
          </Text>
          <Text color={COLORS.muted} wrap="truncate">
            {listNavHint("select", model === null ? "cancel" : "back")}
          </Text>
          <SelectListView options={model === null ? modelOptions : fieldOptions} selectedIndex={picker.selectedIndex} />
        </>
      )}
    </Box>
  );
}
