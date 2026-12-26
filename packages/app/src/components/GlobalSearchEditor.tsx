import { Box, Text } from "ink";
import { useContext, useState } from "react";

import { GlobalConfigActive, GlobalConfigChoice } from "./GlobalConfigControls.js";
import { TextInput } from "./TextInput.js";

import type { SearchConfigPatch } from "@codent/core";

type Field = "provider" | "braveApiKey" | "exaApiKey" | "parallelApiKey" | "tavilyApiKey";
const labels: Record<Field, string> = {
  provider: "Provider",
  braveApiKey: "Brave API key",
  exaApiKey: "Exa API key",
  parallelApiKey: "Parallel API key",
  tavilyApiKey: "Tavily API key",
};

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
  const [fields, setFields] = useState<SearchConfigPatch>({});
  const [field, setField] = useState<Field | null>(null);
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
        <Text>{labels[field]} — replacement (masked)</Text>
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
        <Text dimColor>Enter a nonempty replacement · Esc back. Clear is a separate action.</Text>
      </Box>
    );
  if (field === "provider")
    return (
      <GlobalConfigChoice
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
  return (
    <Box flexDirection="column">
      <Text>Web search — file values only</Text>
      <Text dimColor>Restart the host after saving. Host/environment overrides still win.</Text>
      <GlobalConfigChoice
        key="fields"
        onBack={onBack}
        onSelect={(value) => {
          if (value === "review") onConfirm(fields);
          else setField(value as Field);
        }}
        options={[
          ...Object.entries(labels).map(([key, label]) => ({
            value: key,
            label: `${label}: ${fields[key as Field] ? "edited" : current(key as Field) === undefined ? "unset" : "configured"}${overrides[key] ? " · host/environment override" : ""}`,
          })),
          { label: "Review and save search settings", value: "review" },
        ]}
      />
    </Box>
  );
}
