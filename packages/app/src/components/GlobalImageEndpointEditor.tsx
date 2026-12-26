import { IMAGE_ENDPOINT_FIELDS, validateImageEndpoint } from "@codent/core";
import { Box, Text } from "ink";
import { useContext, useState } from "react";

import { GlobalConfigActive, GlobalConfigChoice } from "./GlobalConfigControls.js";
import { TextInput } from "./TextInput.js";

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
  const [draft, setDraft] = useState(initial);
  const [field, setField] = useState<string | null>(null);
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
        key="provider"
        onBack={() => setField(null)}
        onSelect={() => update("openai")}
        options={[{ label: "openai", value: "openai" }]}
      />
    );
  if (field)
    return (
      <Box flexDirection="column">
        <Text>Image endpoint: {field}</Text>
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
      </Box>
    );
  return (
    <Box flexDirection="column">
      <Text>Image endpoint fields (key is always masked)</Text>
      {error && <Text color="red">{error}</Text>}
      <GlobalConfigChoice
        key="fields"
        onBack={onBack}
        onSelect={(value) => {
          if (value === "done") {
            const result = validateImageEndpoint(draft);
            if (!result.ok) {
              setError(`${result.field}: ${result.error}`);
              return;
            }
            onDone(draft);
            return;
          }
          setField(value);
          setText(value === "apiKey" ? "" : typeof draft[value] === "string" ? (draft[value] as string) : "");
        }}
        options={[
          ...IMAGE_ENDPOINT_FIELDS.map((value) => ({
            value,
            label: `${value}: ${draft[value] === undefined ? "unset" : "configured"}`,
          })),
          { label: "Accept endpoint changes", value: "done" },
        ]}
      />
    </Box>
  );
}
