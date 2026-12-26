import { IMAGE_ENDPOINT_FIELDS, validateImageEndpoint } from "@codent/core";
import { Box, Text } from "ink";
import { useState } from "react";

import { optionIndexByValue } from "../utils/select-options.js";

import { GlobalConfigChoice } from "./GlobalConfigControls.js";
import { GlobalImageEndpointEditor } from "./GlobalImageEndpointEditor.js";

import type { ImageEndpointPatch, ImageEntryEdit } from "@codent/core";

interface Row {
  original?: Record<string, unknown>;
  value: Record<string, unknown>;
  removed?: boolean;
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function GlobalImageEditor({
  block,
  onBack,
  onConfirm,
}: {
  block: Record<string, unknown>;
  onBack: () => void;
  onConfirm: (entries: ImageEntryEdit[], selection?: string | null) => void;
}) {
  const [rows, setRows] = useState<Row[]>(() =>
    (Array.isArray(block.entries) ? block.entries : [])
      .filter(record)
      .filter((entry) => typeof entry.id === "string")
      .map((value) => ({ original: value, value }))
  );
  const [editing, setEditing] = useState<number | "add" | null>(null);
  const [detail, setDetail] = useState<number | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [catalogFocus, setCatalogFocus] = useState("0");
  const [selection, setSelection] = useState<string | null | undefined>();
  const [error, setError] = useState("");
  const visibleRows = rows.flatMap((row, index) => (row.removed ? [] : [{ row, index }]));
  const endpointNumber = (index: number) => visibleRows.findIndex((entry) => entry.index === index) + 1;
  function review() {
    const operations: ImageEntryEdit[] = [];
    for (const row of rows) {
      if (!row.original) {
        if (!row.removed) {
          const parsed = validateImageEndpoint(row.value);
          if (!parsed.ok) {
            setError(parsed.error);
            return;
          }
          operations.push({ kind: "add", value: parsed.value });
        }
      } else if (row.removed) operations.push({ kind: "delete", id: row.original.id as string });
      else {
        const fields: ImageEndpointPatch = {};
        for (const key of IMAGE_ENDPOINT_FIELDS) {
          if (row.value[key] !== row.original[key])
            Object.assign(fields, {
              [key]: row.value[key] === undefined ? { kind: "delete" } : { kind: "set", value: row.value[key] },
            });
        }
        if (Object.keys(fields).length) operations.push({ kind: "edit", id: row.original.id as string, fields });
      }
    }
    if (
      selection === undefined &&
      rows.some(
        (row) =>
          row.original !== undefined &&
          row.original.id === block.active &&
          (row.removed || row.value.id !== row.original.id)
      )
    ) {
      setError("Choose an explicit replacement endpoint or Off before deleting or renaming the selected endpoint.");
      return;
    }
    const ids = rows.filter((row) => !row.removed).map((row) => row.value.id);
    if (new Set(ids).size !== ids.length) {
      setError("Image endpoint IDs must be unique.");
      return;
    }
    onConfirm(operations, selection);
  }
  if (editing !== null)
    return (
      <GlobalImageEndpointEditor
        key={`edit-${editing}`}
        initial={
          editing === "add"
            ? { id: "", provider: "openai", model: "", baseURL: "https://api.openai.com/v1" }
            : rows[editing].value
        }
        onBack={() => setEditing(null)}
        onDone={(value) => {
          setRows((prior) =>
            editing === "add"
              ? [...prior, { value }]
              : prior.map((row, index) => (index === editing ? { ...row, value } : row))
          );
          setEditing(null);
          setDetail(null);
          setError("");
        }}
      />
    );
  if (selecting)
    return (
      <GlobalConfigChoice
        title="Image generation · Active endpoint"
        description="Choose the endpoint used for image generation, or turn it Off."
        backLabel="image generation settings"
        key="selection"
        onBack={() => setSelecting(false)}
        onSelect={(value) => {
          setSelection(value === "off" ? null : value === "keep" ? undefined : value.slice("endpoint:".length));
          setSelecting(false);
          setError("");
        }}
        options={[
          { label: "Keep current selection", value: "keep" },
          { label: "Off", value: "off" },
          ...visibleRows.flatMap(({ row }, position) =>
            validateImageEndpoint(row.value).ok
              ? [
                  {
                    label: `Endpoint ${position + 1}: ${row.value.id}`,
                    value: `endpoint:${row.value.id}`,
                  },
                ]
              : []
          ),
        ]}
      />
    );
  if (detail !== null)
    return (
      <GlobalConfigChoice
        title={`Image generation · Endpoint ${endpointNumber(detail)}`}
        description="Delete is staged and can still be reviewed before saving."
        backLabel="image generation settings"
        key={`detail-${detail}`}
        onBack={() => setDetail(null)}
        onSelect={(value) => {
          if (value === "edit") setEditing(detail);
          else {
            setRows((prior) => prior.map((row, index) => (index === detail ? { ...row, removed: true } : row)));
            setDetail(null);
          }
        }}
        options={[
          { label: "Edit endpoint", value: "edit" },
          { label: "Delete endpoint (staged until Save)", value: "delete" },
        ]}
      />
    );
  const catalogOptions = [
    ...visibleRows.map(({ row, index }, position) => ({
      label: `Endpoint ${position + 1}: ${row.value.id}`,
      value: String(index),
    })),
    { label: "Add endpoint", value: "add" },
    { label: "Select endpoint or Off", value: "select" },
    { label: "Review and save image settings", value: "review" },
  ];
  return (
    <Box flexDirection="column">
      {error && <Text color="red">{error}</Text>}
      <GlobalConfigChoice
        title="Image generation settings"
        description={`Changes staged until Save. Selection: ${selection === undefined ? "keep current" : selection === null ? "Off" : "explicit endpoint"}.`}
        backLabel="Global settings"
        key="catalog"
        initialIndex={optionIndexByValue(catalogOptions, catalogFocus)}
        onBack={onBack}
        onSelect={(value) => {
          setCatalogFocus(value);
          if (value === "add") setEditing("add");
          else if (value === "select") setSelecting(true);
          else if (value === "review") review();
          else setDetail(Number(value));
        }}
        options={catalogOptions}
      />
    </Box>
  );
}
