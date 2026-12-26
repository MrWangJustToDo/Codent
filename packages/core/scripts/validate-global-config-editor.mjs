import assert from "node:assert/strict";

import { searchConfigSchema } from "../dist/dev.mjs";
import { validateImageEndpoint } from "../dist/index.mjs";

const endpoint = { id: "local", provider: "openai", model: "image", baseURL: "http://localhost:8080/v1", apiKey: "" };
assert.equal(validateImageEndpoint(endpoint).ok, true);
for (const patch of [
  { id: "off" },
  { provider: "other" },
  { model: "" },
  { apiKey: "  " },
  { apiKey: "a\nb" },
  { baseURL: "http://remote.example/v1" },
  { baseURL: "https://user:secret@example.com/v1" },
  { name: "" },
]) {
  const result = validateImageEndpoint({ ...endpoint, ...patch });
  assert.equal(result.ok, false);
  assert.ok(!JSON.stringify(result).includes("secret"));
}
assert.deepEqual(searchConfigSchema.parse({ provider: "future", exaApiKey: "key", unknown: true }), {
  provider: "future",
  exaApiKey: "key",
});
assert.equal(searchConfigSchema.safeParse({ exaApiKey: 1 }).success, false);
console.log("global config field validation passed");

const { mergeGlobalConfigEdit, saveGlobalConfigEdit, readGlobalConfigEdit } = await import("../dist/index.mjs");
const path = "/workspace/.agents/config/models.json";
const files = new Map();
let writes = 0;
let failWrite = false;
const env = {
  localImageGeneration: true,
  async validateGeneratedPng() {
    return true;
  },
  rootPath: "/workspace",
  fs: {
    async readWorkspaceFileBounded() {},
    async checkWorkspaceFileTarget() {},
    async writeWorkspaceFileExclusive() {},
    async readFile(p) {
      if (!files.has(p)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(p);
    },
    async writeFile(p, text) {
      writes++;
      if (failWrite) throw new Error("secret-write-error");
      files.set(p, text);
    },
    async rename(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
    },
    async remove(p) {
      files.delete(p);
    },
    async mkdir() {},
    async exists(p) {
      return files.has(p);
    },
  },
};
const set = (value) => ({ kind: "set", value });
const searchPatch = { section: "search", fields: { exaApiKey: set("new") } };
const seed = {
  $schema: "keep",
  models: [{ headers: { custom: 1 } }],
  active: { entryIndex: 2 },
  global: {
    future: { key: 1 },
    toolConfig: { provider: "future", braveApiKey: "untouched", exaApiKey: "old", extra: 9 },
    imageModels: { active: "local", entries: [{ ...endpoint, extra: "keep", apiKey: "secret" }], future: 3 },
  },
};
files.set(path, JSON.stringify(seed));
assert.equal(await saveGlobalConfigEdit(env, seed, searchPatch), true);
let saved = JSON.parse(files.get(path));
assert.deepEqual(saved, {
  ...seed,
  global: { ...seed.global, toolConfig: { ...seed.global.toolConfig, exaApiKey: "new" } },
});
const written = writes;
assert.equal(await saveGlobalConfigEdit(env, saved, { section: "search", fields: {} }), false);
assert.equal(await saveGlobalConfigEdit(env, saved, { section: "search", fields: { exaApiKey: set("new") } }), false);
assert.equal(writes, written);
for (const value of ["bad JSON secret", "[]", '{"global":null}', '{"global":{"toolConfig":[]}}']) {
  files.set(path, value);
  await assert.rejects(readGlobalConfigEdit(env, "search"), /Could not read global settings/);
  await assert.rejects(saveGlobalConfigEdit(env, seed, searchPatch));
  assert.equal(files.get(path), value);
}
files.delete(path);
assert.equal(await readGlobalConfigEdit(env, "search"), null);
await saveGlobalConfigEdit(env, null, searchPatch);
assert.deepEqual(JSON.parse(files.get(path)), { global: { toolConfig: { exaApiKey: "new" } } });
files.set(path, JSON.stringify(seed));
failWrite = true;
await assert.rejects(saveGlobalConfigEdit(env, seed, searchPatch));
assert.deepEqual(JSON.parse(files.get(path)), seed);
failWrite = false;
console.log("global raw persistence passed");
const latest = globalThis.structuredClone(seed);
latest.global.imageModels.active = null;
latest.global.toolConfig.extra = 10;
assert.equal(mergeGlobalConfigEdit(seed, latest, searchPatch).global.imageModels.active, null);
assert.equal(mergeGlobalConfigEdit(seed, latest, searchPatch).global.toolConfig.extra, 10);
const changed = globalThis.structuredClone(seed);
changed.global.toolConfig.exaApiKey = "changed";
assert.throws(() => mergeGlobalConfigEdit(seed, changed, searchPatch), /Reload/);
assert.throws(() => mergeGlobalConfigEdit(seed, { ...seed, global: {} }, searchPatch), /Reload/);
const legacy = { global: { toolConfig: { websearchProvider: "exa", future: 1 } } };
assert.deepEqual(mergeGlobalConfigEdit(legacy, legacy, searchPatch).global.toolConfig, {
  provider: "exa",
  exaApiKey: "new",
  future: 1,
});
files.set(path, JSON.stringify(seed));
await Promise.all([
  saveGlobalConfigEdit(env, seed, searchPatch),
  saveGlobalConfigEdit(env, seed, { section: "image", entries: [], selection: null }),
]);
saved = JSON.parse(files.get(path));
assert.equal(saved.global.toolConfig.exaApiKey, "new");
assert.equal(saved.global.imageModels.active, null);
console.log("global optimistic conflicts and serialization passed");
const image = (entries, selection) => ({
  section: "image",
  entries,
  ...(selection !== undefined ? { selection } : {}),
});
const edit = (fields) => ({ kind: "edit", id: "local", fields });
assert.throws(() => mergeGlobalConfigEdit(seed, seed, image([{ kind: "delete", id: "local" }])), /explicit/);
assert.throws(() => mergeGlobalConfigEdit(seed, seed, image([edit({ id: set("renamed") })])), /explicit/);
const renamed = mergeGlobalConfigEdit(seed, seed, image([edit({ id: set("renamed"), model: set("next") })], "renamed"));
assert.equal(renamed.global.imageModels.entries[0].extra, "keep");
assert.equal(renamed.global.imageModels.entries[0].apiKey, "secret");
assert.equal(renamed.global.imageModels.active, "renamed");
assert.deepEqual(
  mergeGlobalConfigEdit(seed, seed, image([{ kind: "delete", id: "local" }], null)).global.imageModels.entries,
  []
);
assert.throws(() => mergeGlobalConfigEdit(seed, seed, image([{ kind: "add", value: endpoint }])), /Reload/);
assert.throws(
  () => mergeGlobalConfigEdit(seed, seed, image([edit({ baseURL: set("http://unsafe.example") })])),
  /HTTPS/
);
const extra = { ...endpoint, id: "two" };
const added = mergeGlobalConfigEdit(seed, seed, image([{ kind: "add", value: extra }]));
assert.equal(added.global.imageModels.active, "local");
assert.equal(added.global.imageModels.entries[1].apiKey, "");
assert.throws(() => mergeGlobalConfigEdit(seed, added, image([edit({ id: set("two") })], "two")), /unique/);
console.log("global image endpoint operations passed");

for (const unsupported of [
  { ...env, remote: true },
  { ...env, localImageGeneration: false },
]) {
  const priorWrites = writes;
  await assert.rejects(
    readGlobalConfigEdit(unsupported, "image"),
    /remote workspace|supported local (CLI or ACP )?host/
  );
  await assert.rejects(
    saveGlobalConfigEdit(unsupported, seed, image([], null)),
    /remote workspace|supported local (CLI or ACP )?host/
  );
  assert.equal(writes, priorWrites);
}
console.log("global image editor host isolation passed");

const { FileError } = await import("../dist/index.mjs");
const maliciousFs = {
  ...env,
  fs: {
    ...env.fs,
    async readFile() {
      throw new FileError("invalid", "filesystem-secret-sentinel");
    },
  },
};
await assert.rejects(
  saveGlobalConfigEdit(maliciousFs, seed, searchPatch),
  (error) => !error.message.includes("filesystem-secret-sentinel")
);
console.log("global persistence errors do not echo filesystem secrets");

// Explicit legacy edits map to canonical operations; canonical spelling wins if both are given.
for (const baseline of [
  legacy,
  { global: { toolConfig: { provider: "brave", websearchProvider: "exa" } } },
  { global: { toolConfig: {} } },
]) {
  const update = mergeGlobalConfigEdit(baseline, baseline, {
    section: "search",
    fields: { websearchProvider: set("tavily") },
  });
  assert.equal(update.global.toolConfig.provider, "tavily");
  assert.equal(update.global.toolConfig.websearchProvider, undefined);
  const cleared = mergeGlobalConfigEdit(baseline, baseline, {
    section: "search",
    fields: { websearchProvider: { kind: "delete" } },
  });
  assert.equal(cleared.global.toolConfig.provider, undefined);
  assert.equal(cleared.global.toolConfig.websearchProvider, undefined);
}
assert.equal(
  mergeGlobalConfigEdit(legacy, legacy, {
    section: "search",
    fields: { provider: set("auto"), websearchProvider: set("tavily") },
  }).global.toolConfig.provider,
  "auto"
);
console.log("global explicit legacy preference edits passed");

const { GLOBAL_CONFIG_SECTIONS, GLOBAL_CONFIG_SECTION_IDS, globalConfigDocumentKey, isImageModelsConfigBlock } =
  await import("../dist/dev.mjs");
const { globalConfigSectionActivation, globalConfigSectionLabel, isGlobalConfigSectionId, IMAGE_ENDPOINT_FIELDS } =
  await import("../dist/index.mjs");
assert.deepEqual(Object.keys(GLOBAL_CONFIG_SECTIONS), ["search", "image"]);
assert.deepEqual(GLOBAL_CONFIG_SECTION_IDS, ["search", "image"]);
assert.equal(isGlobalConfigSectionId("search"), true);
assert.equal(isGlobalConfigSectionId("audio"), false);
assert.equal(globalConfigDocumentKey("search"), "toolConfig");
assert.equal(globalConfigDocumentKey("image"), "imageModels");
assert.equal(globalConfigSectionLabel("search"), "Web search");
assert.equal(globalConfigSectionActivation("search"), "restart");
assert.equal(globalConfigSectionActivation("image"), "image-refresh");
assert.deepEqual(IMAGE_ENDPOINT_FIELDS, ["id", "name", "provider", "model", "baseURL", "apiKey"]);
assert.equal(
  isImageModelsConfigBlock({ entries: [], active: 42 }),
  true,
  "catalog structure parser preserves current active validation behavior"
);
assert.equal(isImageModelsConfigBlock({ entries: "invalid" }), false);
console.log("global section routing and domain schema ownership passed");
