import { IMAGE_ENDPOINT_FIELDS, validateImageEndpoint } from "@codent/core";
import { Box } from "ink";
import { useContext, useState } from "react";

import { textNavHint } from "../utils/keyboard-labels.js";
import { optionIndexByValue } from "../utils/select-options.js";

import { ConfigModalError, useConfigModalLayout } from "./ConfigModalChrome.js";
import { GlobalConfigActive, GlobalConfigChoice, GlobalConfigStep } from "./GlobalConfigControls.js";
import { TextInput } from "./TextInput.js";

type EndpointField = (typeof IMAGE_ENDPOINT_FIELDS)[number];

const FIELD_LABELS: Record<EndpointField, string> = {
  id: "Endpoint ID",
  name: "Display name",
  provider: "Provider",
  model: "Model",
  baseURL: "Base URL",
  apiKey: "API key",
};
const fieldLabel = (field: string) => FIELD_LABELS[field as EndpointField] ?? field;

export function GlobalImageEndpointEditor({
  initial,
  onDone,
  onBack,
}: {
  initial: Record<string, unknown>;
  onDone: (value: Record<string, unknown>) => void;
  onBack: () => void;
}) {
  const active = useContext(GlobalConfigActive);
  const { compactChrome } = useConfigModalLayout();
  const [draft, setDraft] = useState(initial);
  const [field, setField] = useState<EndpointField | null>(null);
  const [fieldFocus, setFieldFocus] = useState<EndpointField>(IMAGE_ENDPOINT_FIELDS[0]);
  const [text, setText] = useState("");
  const [replace, setReplace] = useState(false);
  const [error, setError] = useState("");
  function update(value: string | undefined) {
    if (!field) return;
    const next = { ...draft };
    if (value === undefined) delete next[field];
    else next[field] = value;
    setDraft(next);
    setField(null);
    setText("");
    setReplace(false);
    setError("");
  }
  if (field === "apiKey" && !replace)
    return (
      <GlobalConfigChoice
        title="API key"
        description="Choose whether to keep, replace, or clear the workspace file key."
        backLabel="endpoint fields"
        key="key"
        onBack={() => setField(null)}
        onSelect={(value) => {
          if (value === "keep") {
            update(typeof initial.apiKey === "string" ? initial.apiKey : undefined);
            return;
          }
          if (value === "clear") update("");
          else {
            setReplace(true);
            setText("");
          }
        }}
        options={[
          { label: "Keep file key", value: "keep" },
          { label: "Replace file key", value: "replace" },
          { label: "Clear — explicitly keyless gateway", value: "clear" },
        ]}
      />
    );
  if (field === "provider")
    return (
      <GlobalConfigChoice
        title="Provider"
        description="Choose the provider supported by this endpoint type."
        backLabel="endpoint fields"
        key="provider"
        onBack={() => setField(null)}
        onSelect={() => update("openai")}
        options={[{ label: "openai", value: "openai" }]}
      />
    );
  if (field)
    return (
      <GlobalConfigStep
        title={fieldLabel(field)}
        description={
          field === "apiKey"
            ? "Masked replacement key; enter a nonempty value."
            : "Changes stay staged until you accept this endpoint."
        }
        hint={textNavHint("back to endpoint fields", compactChrome)}
      >
        <TextInput
          disabled={!active}
          value={text}
          onChange={setText}
          mask={field === "apiKey"}
          onEscape={() => {
            setField(null);
            setText("");
            setReplace(false);
          }}
          onSubmit={(value) => {
            if (field === "apiKey" && !value) return;
            update(field === "name" && !value ? undefined : value);
          }}
        />
      </GlobalConfigStep>
    );
  const fieldOptions = [
    ...IMAGE_ENDPOINT_FIELDS.map((value) => ({
      value,
      label: `${FIELD_LABELS[value]}: ${draft[value] === undefined ? "unset" : "configured"}`,
    })),
    { label: "Accept endpoint changes", value: "done" },
  ];
  return (
    <Box flexDirection="column">
      <GlobalConfigChoice
        title="Endpoint fields"
        description="Edit the endpoint draft. Changes are staged until you accept the endpoint."
        backLabel="image settings"
        key="fields"
        initialIndex={optionIndexByValue(fieldOptions, fieldFocus)}
        onBack={onBack}
        onSelect={(value) => {
          if (value === "done") {
            const result = validateImageEndpoint(draft);
            if (!result.ok) {
              setError(`${fieldLabel(result.field)}: ${result.error}`);
              return;
            }
            onDone(draft);
            return;
          }
          const nextField = value as EndpointField;
          setFieldFocus(nextField);
          setField(nextField);
          setText(value === "apiKey" ? "" : typeof draft[value] === "string" ? (draft[value] as string) : "");
        }}
        options={fieldOptions}
      />
      <ConfigModalError message={error} />
    </Box>
  );
}
