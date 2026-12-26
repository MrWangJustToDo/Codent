import { FileError } from "../../env/types.js";
import { isRecord } from "../../utils/is-record.js";

import { globalConfigDocumentKey, globalConfigSectionUnavailable } from "./global-config-sections.js";
import { IMAGE_ENDPOINT_FIELDS, validateImageEndpoint } from "./image-endpoint.js";
import { readModelsConfigFile } from "./models-config.js";
import { searchConfigSchema } from "./search-config-schema.js";
import { updateModelsConfigFile } from "./update-models-config.js";

import type { GlobalConfigPatch, GlobalFieldEdit } from "./global-config-edit-types.js";
import type { CoreEnv } from "../../env";

// Only editor-generated validation messages may cross the persistence error boundary.
class GlobalConfigEditError extends FileError {
  constructor(message: string) {
    super("invalid", message);
  }
}

const invalid = () =>
  new GlobalConfigEditError("Invalid global settings structure. Correct the configuration file first.");
const conflict = () => new GlobalConfigEditError("Settings changed since opening. Reload before retrying.");

type Document = Record<string, unknown>;

function object(value: unknown): Document {
  if (value === undefined) return {};
  if (!isRecord(value)) throw invalid();
  return value;
}

/** Extract only the requested section; never return unrelated secrets to a section form.
 * @example const search = globalConfigSection(raw, "search");
 */
export function globalConfigSection(raw: unknown, section: GlobalConfigPatch["section"]): Document {
  const root = raw === null ? {} : object(raw);
  const global = object(root.global);
  const block = object(global[globalConfigDocumentKey(section)]);
  if (section === "image" && block.entries !== undefined && !Array.isArray(block.entries)) throw invalid();
  return block;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function applyFields(
  before: Document,
  current: Document,
  fields: Record<string, GlobalFieldEdit<unknown> | undefined>,
  allowed: readonly string[]
): Document {
  const result = { ...current };
  for (const [key, operation] of Object.entries(fields)) {
    if (!operation) continue;
    if (!allowed.includes(key)) throw invalid();
    if (!same(before[key], current[key])) throw conflict();
    if (operation.kind === "delete") delete result[key];
    else result[key] = operation.value;
  }
  return result;
}

const searchKeys = Object.keys(searchConfigSchema.shape);

function searchPatch(before: Document, current: Document, patch: Extract<GlobalConfigPatch, { section: "search" }>) {
  const fields = { ...patch.fields };
  // Canonicalize only on an actual search save; both spellings participate in the conflict check.
  // An explicit alias edit targets the canonical field; an explicit canonical operation wins.
  if (fields.websearchProvider || before.websearchProvider !== undefined || current.websearchProvider !== undefined) {
    if (!same(before.provider, current.provider) || !same(before.websearchProvider, current.websearchProvider))
      throw conflict();
    if (!fields.provider) {
      if (fields.websearchProvider) fields.provider = fields.websearchProvider;
      else if (current.provider === undefined && typeof current.websearchProvider === "string")
        fields.provider = { kind: "set", value: current.websearchProvider };
    }
    fields.websearchProvider = { kind: "delete" };
  }
  const result = applyFields(before, current, fields, searchKeys);
  for (const key of Object.keys(fields)) {
    if (
      result[key] !== undefined &&
      !searchConfigSchema.shape[key as keyof typeof searchConfigSchema.shape].safeParse(result[key]).success
    )
      throw new GlobalConfigEditError("Enter a valid search setting.");
  }
  return result;
}

function entries(block: Document): unknown[] {
  return block.entries === undefined ? [] : (block.entries as unknown[]);
}

function findEntry(list: unknown[], id: string): Document | undefined {
  const found = list.filter((item) => isRecord(item) && item.id === id);
  if (found.length > 1) throw new GlobalConfigEditError("Image endpoint IDs must be unique.");
  return found[0] as Document | undefined;
}

function imagePatch(before: Document, current: Document, patch: Extract<GlobalConfigPatch, { section: "image" }>) {
  let result = [...entries(current)];
  const prior = entries(before);
  const edited = new Set<string>();
  for (const operation of patch.entries) {
    const id = operation.kind === "add" ? operation.value.id : operation.id;
    if (edited.has(id)) throw new GlobalConfigEditError("An endpoint can only be edited once per save.");
    edited.add(id);
    const old = findEntry(prior, id);
    const latest = findEntry(result, id);
    if (operation.kind === "add") {
      if (old || latest) throw conflict();
      const parsed = validateImageEndpoint(operation.value);
      if (!parsed.ok) throw new GlobalConfigEditError(parsed.error);
      result.push(parsed.value);
      continue;
    }
    if (!old || !latest) throw conflict();
    const deleting = operation.kind === "delete";
    if (deleting) {
      if (!same(old, latest)) throw conflict();
      result = result.filter((item) => item !== latest);
    } else {
      const updated = applyFields(old, latest, operation.fields, IMAGE_ENDPOINT_FIELDS);
      const parsed = validateImageEndpoint(updated);
      if (!parsed.ok) throw new GlobalConfigEditError(parsed.error);
      // Normalize only edited fields; untouched keys, including secrets and future fields, stay raw.
      for (const key of Object.keys(operation.fields)) {
        if (updated[key] !== undefined) updated[key] = parsed.value[key as keyof typeof parsed.value];
      }
      result = result.map((item) => (item === latest ? updated : item));
    }
    if (
      (deleting ||
        (operation.kind === "edit" && operation.fields.id?.kind === "set" && operation.fields.id.value !== id)) &&
      current.active === id &&
      patch.selection === undefined
    )
      throw new GlobalConfigEditError(
        "Choose an explicit replacement endpoint or Off before deleting or renaming the selected endpoint."
      );
  }
  const ids = result
    .filter(isRecord)
    .map((item) => item.id)
    .filter((id) => typeof id === "string");
  if (new Set(ids).size !== ids.length) throw new GlobalConfigEditError("Image endpoint IDs must be unique.");
  if (patch.selection !== undefined) {
    if (!same(before.active, current.active)) throw conflict();
    if (patch.selection !== null) {
      const selected = findEntry(result, patch.selection);
      if (!selected || !validateImageEndpoint(selected).ok)
        throw new GlobalConfigEditError("Choose a valid configured image endpoint or Off.");
    }
  }
  return { ...current, entries: result, ...(patch.selection !== undefined ? { active: patch.selection } : {}) };
}

/** Merge owned fields into the latest raw document, refusing stale touched fields.
 * No schema projection is serialized. Serialization protects in-process writes, not cross-process races.
 * @example const next = mergeGlobalConfigEdit(seed, latest, { section: "search", fields: { provider: { kind: "set", value: "auto" } } });
 */
export function mergeGlobalConfigEdit(seed: unknown, latest: unknown, patch: GlobalConfigPatch): Document {
  const before = globalConfigSection(seed, patch.section);
  const current = globalConfigSection(latest, patch.section);
  const root = latest === null ? {} : object(latest);
  const priorRoot = seed === null ? {} : object(seed);
  const key = globalConfigDocumentKey(patch.section);
  // A removed target must not be recreated from a stale form.
  if (
    (object(priorRoot.global)[key] !== undefined && object(root.global)[key] === undefined) ||
    (priorRoot.global !== undefined && root.global === undefined)
  )
    throw conflict();
  let next: Document;
  switch (patch.section) {
    case "search":
      next = searchPatch(before, current, patch);
      break;
    case "image":
      next = imagePatch(before, current, patch);
      break;
    default: {
      const unreachable: never = patch;
      throw new GlobalConfigEditError(`Unsupported global section: ${String(unreachable)}`);
    }
  }
  return { ...root, global: { ...object(root.global), [key]: next } };
}

/** Section-specific no-op detection; new patch variants must be handled exhaustively. */
export function isEmptyGlobalConfigPatch(patch: GlobalConfigPatch): boolean {
  switch (patch.section) {
    case "search":
      return Object.keys(patch.fields).length === 0;
    case "image":
      return patch.entries.length === 0 && patch.selection === undefined;
    default: {
      const unreachable: never = patch;
      return unreachable;
    }
  }
}

/** Save one global section through the owning workspace without touching runtime configuration.
 * @example await saveGlobalConfigEdit(env, seed, patch);
 */
export async function saveGlobalConfigEdit(env: CoreEnv, seed: unknown, patch: GlobalConfigPatch): Promise<boolean> {
  const unavailable = globalConfigSectionUnavailable(patch.section, env);
  if (unavailable) throw new FileError("not_supported", unavailable);
  const empty = isEmptyGlobalConfigPatch(patch);
  if (empty) return false;
  try {
    return await updateModelsConfigFile(
      env,
      (latest) => {
        const config = mergeGlobalConfigEdit(seed, latest, patch);
        const changed = !same(config, latest);
        return { config, result: changed, skipWrite: !changed };
      },
      true
    );
  } catch (error) {
    if (error instanceof GlobalConfigEditError) throw error;
    throw new FileError("unknown", "Could not save global settings. Check file access and configuration JSON.");
  }
}

/** Read a raw editing baseline without parsing away unknown fields; errors never echo the file.
 * @example const seed = await readGlobalConfigEdit(env, "search");
 */
export async function readGlobalConfigEdit(env: CoreEnv, section: GlobalConfigPatch["section"]): Promise<unknown> {
  const unavailable = globalConfigSectionUnavailable(section, env);
  if (unavailable) throw new FileError("not_supported", unavailable);
  try {
    const raw = await readModelsConfigFile(undefined, env);
    globalConfigSection(raw, section);
    return raw;
  } catch {
    throw new GlobalConfigEditError("Could not read global settings. Check file access, JSON, and section structure.");
  }
}
