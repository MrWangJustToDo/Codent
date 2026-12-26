import { Box } from "ink";
import { useContext, useState } from "react";

import { textNavHint } from "../utils/keyboard-labels.js";
import { SEARCH_CONFIG_FIELDS, searchConfigFieldLabel } from "../utils/search-config-fields.js";
import { optionIndexByValue } from "../utils/select-options.js";

import { useConfigModalLayout } from "./ConfigModalChrome.js";
import { GlobalConfigActive, GlobalConfigChoice, GlobalConfigStep } from "./GlobalConfigControls.js";
import { TextInput } from "./TextInput.js";

import type { SearchConfigField as Field } from "../utils/search-config-fields.js";
import type { SearchConfigPatch } from "@codent/core";

export function GlobalSearchEditor({
  block,
  overrides,
  onBack,
  onConfirm,
}: {
  block: Record<string, unknown>;
  overrides: Readonly<Record<string, boolean>>;
  onBack: () => void;
  onConfirm: (fields: SearchConfigPatch) => void;
}) {
  const active = useContext(GlobalConfigActive);
  const { compactChrome } = useConfigModalLayout();
  const [fields, setFields] = useState<SearchConfigPatch>({});
  const [field, setField] = useState<Field | null>(null);
  const [fieldFocus, setFieldFocus] = useState<Field>("provider");
  const [replacing, setReplacing] = useState(false);
  const [text, setText] = useState("");
  const current = (key: Field) =>
    fields[key]?.kind === "delete"
      ? undefined
      : fields[key]?.kind === "set"
        ? fields[key].value
        : (block[key] ?? (key === "provider" ? block.websearchProvider : undefined));
  function update(key: Field, value: string | undefined) {
    setFields((prior) => ({ ...prior, [key]: value === undefined ? { kind: "delete" } : { kind: "set", value } }));
    setReplacing(false);
    setField(null);
    setText("");
  }
  function keep(key: Field) {
    setFields((prior) => {
      const next = { ...prior };
      delete next[key];
      return next;
    });
    setField(null);
    setReplacing(false);
    setText("");
  }
  if (field && replacing)
    return (
      <Box flexDirection="column">
        <GlobalConfigStep
          title={`${searchConfigFieldLabel(field)} replacement`}
          description="Masked replacement; enter a nonempty value to replace the file key."
          hint={textNavHint("back to key actions", compactChrome)}
        >
          <TextInput
            disabled={!active}
            value={text}
            onChange={setText}
            mask
            onEscape={() => {
              setReplacing(false);
              setText("");
            }}
            onSubmit={(value) => {
              if (value) update(field, value);
            }}
          />
        </GlobalConfigStep>
      </Box>
    );
  if (field === "provider")
    return (
      <GlobalConfigChoice
        title="Provider"
        description="Choose the preferred provider stored in this workspace."
        backLabel="search fields"
        key="provider"
        onBack={() => setField(null)}
        onSelect={(value) => {
          if (value === "keep") {
            keep(field);
            return;
          }
          update("provider", value);
        }}
        options={[
          { label: "Keep file preference", value: "keep" },
          ...["auto", "brave", "parallel", "exa", "tavily", "duckduckgo"].map((value) => ({
            label: value === "auto" ? "Automatic selection" : value,
            value,
          })),
        ]}
      />
    );
  if (field)
    return (
      <GlobalConfigChoice
        title={searchConfigFieldLabel(field)}
        description="Choose whether to keep, replace, or clear the workspace file value."
        backLabel="search fields"
        key={field}
        onBack={() => setField(null)}
        onSelect={(value) => {
          if (value === "keep") {
            keep(field);
            return;
          }
          if (value === "clear") update(field, undefined);
          else {
            setText("");
            setReplacing(true);
          }
        }}
        options={[
          { label: "Keep file key", value: "keep" },
          { label: "Replace file key", value: "replace" },
          { label: "Clear file key (host override is unaffected)", value: "clear" },
        ]}
      />
    );
  const fieldOptions = [
    ...SEARCH_CONFIG_FIELDS.map(({ key, label }) => ({
      value: key,
      label: `${label}: ${fields[key] ? "edited" : current(key) === undefined ? "unset" : "configured"}${overrides[key] ? " · host/environment override" : ""}`,
    })),
    { label: "Review and save search settings", value: "review" },
  ];
  return (
    <Box flexDirection="column">
      <GlobalConfigChoice
        title="Web search"
        description="File values only. Restart the host after saving; overrides still win."
        backLabel="Global"
        key="fields"
        initialIndex={optionIndexByValue(fieldOptions, fieldFocus)}
        onBack={onBack}
        onSelect={(value) => {
          if (value === "review") onConfirm(fields);
          else {
            setFieldFocus(value as Field);
            setField(value as Field);
          }
        }}
        options={fieldOptions}
      />
    </Box>
  );
}
