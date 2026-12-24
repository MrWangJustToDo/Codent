import assert from "node:assert/strict";

import { readSelectedImageEndpoint, setImageGenerationManuallyDisabled } from "../dist/dev.mjs";
import {
  parseModelsConfig,
  readImageModelsStatus,
  setImageModelSelection,
  updateModelsConfigFile,
} from "../dist/index.mjs";

const path = "/workspace/.agents/config/models.json";
const preference = "/workspace/.agents/config/image-generation.json";
const files = new Map();
let reads = 0;
let failRename = false;
const env = {
  rootPath: "/workspace",
  localImageGeneration: true,
  async validateGeneratedPng() {
    return true;
  },
  fs: {
    async readWorkspaceFileBounded() {},
    async checkWorkspaceFileTarget() {},
    async writeWorkspaceFileExclusive() {},
    async readFile(path) {
      reads++;
      if (!files.has(path)) throw Object.assign(new Error("Not found"), { code: "ENOENT" });
      return files.get(path);
    },
    async writeFile(path, text) {
      files.set(path, text);
    },
    async rename(from, to) {
      if (failRename) throw new Error("Rename failed (provider-secret)");
      files.set(to, files.get(from));
      files.delete(from);
    },
    async remove(path) {
      files.delete(path);
    },
    async exists() {
      return true;
    },
    async mkdir() {},
  },
};
const endpoint = (id) => ({
  id,
  provider: "openai",
  model: `custom-${id}`,
  name: id,
  baseURL: "https://example.com/v1/",
  apiKey: "provider-secret",
});
const chat = { models: [{ type: "direct", models: ["text"] }], active: { entryIndex: 0 }, other: 42 };
const config = (imageModels) => ({ ...chat, global: { unknown: "keep", imageModels } });
const put = (imageModels) => files.set(path, JSON.stringify(config(imageModels)));
const status = () => readImageModelsStatus(env);
const selected = () => readSelectedImageEndpoint(env);

assert.match((await status()).reason, /No image endpoints/);
const count = reads;
for (const unsupported of [
  { ...env, remote: true },
  { ...env, localImageGeneration: false },
]) {
  assert.match((await readImageModelsStatus(unsupported)).reason, /unavailable|requires/);
  await assert.rejects(setImageModelSelection(unsupported, "one"), { code: "not_supported" });
}
assert.equal(reads, count, "unsupported hosts must not read provider configuration");

await setImageGenerationManuallyDisabled(env, true);
assert.equal(files.has(path), false, "manual disable must not create a chat config");
assert.match((await status()).reason, /disabled in the extensions panel/);
put({ entries: [endpoint("one"), endpoint("two")] });
await setImageModelSelection(env, "two");
assert.equal((await selected()).endpoint, undefined);
assert.equal((await status()).manuallyDisabled, true);
assert.equal((await status()).active, "two");
await setImageGenerationManuallyDisabled(env, false);
assert.equal((await selected()).endpoint.apiKey, "provider-secret");
put({ active: "two", entries: [endpoint("two"), endpoint("one")] });
assert.equal((await selected()).endpoint.model, "custom-two");
assert.doesNotMatch(JSON.stringify(await status()), /provider-secret|example\.com/);

for (const [imageModels, expected] of [
  [[], /Invalid/],
  [{ entries: [] }, /No image endpoints/],
  [{ entries: [endpoint("one")] }, /Select an image endpoint/],
  [{ entries: [endpoint("one")], active: "lost" }, /no longer exists/],
  [{ entries: [endpoint("one"), endpoint("one")], active: "one" }, /unique/],
  [{ entries: [{ ...endpoint("one"), baseURL: "https://secret@example.com" }], active: "one" }, /invalid/],
  [{ entries: [{ ...endpoint("one"), apiKey: "sk-bad\nX-Injected: yes" }], active: "one" }, /invalid/],
  [{ entries: [{ ...endpoint("one"), apiKey: "   " }], active: "one" }, /invalid/],
  [{ entries: [endpoint("one")], active: null }, /off/],
]) {
  put(imageModels);
  assert.equal((await selected()).endpoint, undefined);
  assert.match((await status()).reason, expected);
  assert.deepEqual(parseModelsConfig(files.get(path)).models, chat.models);
}
files.set(path, '{ "secret": ');
assert.match((await status()).reason, /Cannot read image endpoints/);
await assert.rejects(updateModelsConfigFile(env, (raw) => ({ config: raw, result: undefined })));
const repaired = await updateModelsConfigFile(
  env,
  (raw) => {
    assert.equal(raw, null, "the recovery path explicitly opts into replacing malformed JSON");
    return { config: { models: [{ type: "direct" }] }, result: "repaired" };
  },
  true,
  { allowMalformed: true }
);
assert.equal(repaired, "repaired");
assert.deepEqual(JSON.parse(files.get(path)), { models: [{ type: "direct" }] });
put({ entries: [endpoint("one"), { ...endpoint("two"), apiKey: "" }], active: "one", unknown: "keep" });
const original = JSON.parse(files.get(path));
await assert.rejects(setImageModelSelection(env, "missing"), { code: "invalid" });
failRename = true;
await assert.rejects(
  setImageModelSelection(env, "two"),
  (error) => error.code === "unknown" && !error.message.includes("provider-secret")
);
assert.deepEqual(JSON.parse(files.get(path)), original);
failRename = false;
await Promise.all([
  setImageModelSelection(env, "two"),
  updateModelsConfigFile(env, (raw) => ({ config: { ...raw, other: 43 } })),
]);
assert.equal((await selected()).endpoint.apiKey, "");
assert.deepEqual(JSON.parse(files.get(path)), {
  ...original,
  other: 43,
  global: { ...original.global, imageModels: { ...original.global.imageModels, active: "two" } },
});
await setImageModelSelection(env, null);
assert.equal((await status()).manuallyDisabled, false);
files.set(preference, "not-json");
put({ entries: [{ ...endpoint("one"), model: "  custom-one  " }], active: "one" });
const preferenceError = await status();
assert.match(preferenceError.reason, /Cannot read image generation preference/);
assert.equal(preferenceError.entries.length, 1, "a broken preference still lets settings show configured endpoints");
assert.equal(preferenceError.entries[0].model, "custom-one", "model ids are trimmed");
files.set(preference, JSON.stringify({ disabled: true }));
put({ entries: [endpoint("one")], active: "lost" });
const disabledWithBrokenCatalog = await status();
assert.equal(disabledWithBrokenCatalog.manuallyDisabled, true);
assert.match(disabledWithBrokenCatalog.reason, /disabled in the extensions panel.*no longer exists/);
console.log("Image endpoint configuration, host isolation, and persistence passed");
