/** Full append write/reload contract, including disk authority and preservation of the live selection. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  clearCoreEnv,
  createDirectModelProvider,
  getModelProvider,
  loadModels,
  parseModelsConfig,
  registerCoreEnv,
  registerModelProvider,
} from "../../core/dist/index.mjs";
import { TEMP_RM_OPTIONS } from "../../core/scripts/helpers/temp-cleanup.mjs";
import { createNodeEnv } from "../../node/dist/index.mjs";
import { applyModelsConfigEdit, bindAgentSession, useConfig } from "../dist/index.mjs";

const root = mkdtempSync(join(tmpdir(), "codent-config-append-"));
const configPath = join(root, ".agents/config/models.json");
const read = () => JSON.parse(readFileSync(configPath, "utf8"));
const write = (doc) => writeFileSync(configPath, JSON.stringify(doc));
const direct = (name) => ({
  type: "direct",
  style: "openai",
  baseURL: `https://${name}.example/v1`,
  apiKey: `key-${name}`,
  models: [`${name}-model`],
});
const draft = parseModelsConfig(JSON.stringify({ models: [{ ...direct("new"), models: ["new-a", "new-b"] }] }));
try {
  mkdirSync(join(root, ".agents/config"), { recursive: true });
  const env = createNodeEnv({ rootPath: root, mode: "native" });
  registerCoreEnv(env);
  write({
    $schema: "https://example.com/schema",
    global: { futureSetting: true, toolConfig: { websearchProvider: "brave" } },
    models: [direct("first"), { ...direct("second"), headers: { "X-Custom": "keep" } }],
    active: { entryIndex: 0, model: "first-model" },
  });
  const loaded = await loadModels({ kind: "file", env });
  useConfig.getActions().setModelsConfig(loaded);
  bindAgentSession({
    getSnapshot: () => ({ model: "second-model", modelEntryIndex: 1, modelEntryId: loaded.entries[1].entryId }),
  });
  registerModelProvider(createDirectModelProvider({ model: "second-model", style: "openai", apiKey: "key-second" }));
  const provider = getModelProvider();

  // A sibling was added on disk after the form opened. Append must use the latest file length.
  const latest = read();
  latest.models.push(direct("external"));
  write(latest);
  const result = await applyModelsConfigEdit(draft, { mode: "append", entryIndex: 0, env });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.reloadError, undefined);
  assert.equal(result.entryIndex, 3);
  assert.deepEqual(read(), { ...latest, models: [...latest.models, draft.models[0]] });
  assert.equal(result.loaded.entries.length, 4);
  assert.deepEqual(result.loaded.active, latest.active, "the reloaded file reports the startup choice");
  assert.deepEqual(read().active, latest.active, "startup choice stays on disk");
  assert.equal(getModelProvider(), provider, "append must not register a different ambient provider");
  assert.deepEqual(
    useConfig.getReadonlyState().modelsConfig.active,
    { entryIndex: 1, model: "second-model" },
    "the App catalog keeps the bound session's live choice"
  );

  // Malformed JSON is never replaced with a fresh document.
  writeFileSync(configPath, "{broken");
  const bad = await applyModelsConfigEdit(draft, { mode: "append", env });
  assert.equal(bad.ok, false);
  assert.equal(readFileSync(configPath, "utf8"), "{broken");

  // The successful append is durable even when an existing remote entry prevents reload.
  const offline = { models: [{ type: "remote-provider", url: "https://unreachable.example" }] };
  write(offline);
  const failedReload = await applyModelsConfigEdit(draft, {
    mode: "append",
    env: {
      ...env,
      fetch: async () => {
        throw new Error("offline");
      },
    },
  });
  assert.equal(failedReload.ok, true);
  assert.equal(failedReload.entryIndex, 1);
  assert.equal(failedReload.loaded, null);
  assert.ok(failedReload.reloadError);
  assert.deepEqual(read(), { models: [...offline.models, draft.models[0]] });
  assert.equal(getModelProvider(), provider);

  // No file yet: append creates the document and keeps its implicit entry-0 default.
  rmSync(configPath);
  bindAgentSession(null);
  useConfig.getActions().setModelsConfig(null);
  const created = await applyModelsConfigEdit(draft, { mode: "append", env });
  assert.equal(created.ok, true, created.error);
  assert.equal(created.entryIndex, 0);
  assert.deepEqual(read(), { models: [draft.models[0]] });
  assert.equal(created.loaded.active.entryIndex, 0);
  assert.equal(created.loaded.entries.length, 1);
  console.log("models-config-append: ok");
} finally {
  bindAgentSession(null);
  clearCoreEnv();
  rmSync(root, TEMP_RM_OPTIONS);
}
