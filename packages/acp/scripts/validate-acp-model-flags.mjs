/**
 * Validates that explicit model fields override only matching fields from models.json.
 *
 * CLI model inputs are field-level overrides: unspecified connection values and the selected model
 * still come from the active file entry before `.env` is consulted.
 *
 * Run: pnpm --filter @codent/acp run validate:acp-model-flags
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TEMP_RM_OPTIONS } from "../../core/scripts/helpers/temp-cleanup.mjs";
import { bootstrapLocalAcp } from "../dist/index.mjs";

const rootPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), "acp-model-flags-"));
const configDir = path.join(rootPath, ".agents", "config");
await fs.promises.mkdir(configDir, { recursive: true });
await fs.promises.writeFile(
  path.join(configDir, "models.json"),
  JSON.stringify(
    {
      models: [
        {
          type: "direct",
          style: "openai",
          baseURL: "https://file.example/v1",
          apiKey: "file-key",
          models: ["file-model"],
          modelInfoOverrides: { "file-model": { contextWindow: 8192, capabilities: [], supportsComputerUse: false } },
        },
      ],
      active: { entryIndex: 0, model: "file-model" },
    },
    null,
    2
  )
);

const previousModel = process.env.MODEL;
const previousKey = process.env.API_KEY;
try {
  // No flag: the file owns the connection (unchanged behaviour).
  {
    const boot = await bootstrapLocalAcp({ cwd: rootPath });
    assert.equal(boot.defaults.modelApiKey, "file-key", "without flags the models.json entry is used");
    assert.ok(boot.models, "…and its catalog is advertised");
    assert.equal(boot.defaults.modelInfo.contextWindow, 8192);
    assert.deepEqual(boot.defaults.modelInfo.capabilities, []);
    assert.equal(boot.defaults.modelInfo.supportsComputerUse, false);
  }

  // Only `--api-key`: the file supplies the unprovided model/style/baseURL, while the flag wins for key.
  {
    process.env.MODEL = "flag-model";
    delete process.env.API_KEY;
    const boot = await bootstrapLocalAcp({ cwd: rootPath, model: { apiKey: "flag-key" } });
    assert.equal(boot.defaults.modelApiKey, "flag-key", "an api-key flag overrides the file key");
    assert.equal(boot.defaults.model, "file-model", "the file model wins over env when the flag omits model");
    assert.equal(boot.defaults.modelBaseURL, "https://file.example/v1", "the file fills the omitted baseURL");
    assert.deepEqual(
      boot.models?.entries?.map((entry) => entry.models),
      [["file-model"]],
      "file catalog remains available"
    );
  }

  // Only `--base-url`: the file model stays, but its key may not leave its endpoint.
  {
    process.env.MODEL = "flag-model";
    const boot = await bootstrapLocalAcp({ cwd: rootPath, model: { baseURL: "https://flag.example/v1" } });
    assert.equal(boot.defaults.modelBaseURL, "https://flag.example/v1", "a base-url flag overrides the file");
    assert.equal(boot.defaults.modelApiKey, "", "the file key is not sent to a different endpoint");
    assert.equal(boot.defaults.model, "file-model", "the unprovided model comes from the file");
  }
} finally {
  if (previousModel === undefined) delete process.env.MODEL;
  else process.env.MODEL = previousModel;
  if (previousKey === undefined) delete process.env.API_KEY;
  else process.env.API_KEY = previousKey;
  await fs.promises.rm(rootPath, TEMP_RM_OPTIONS);
}

console.log("acp model flags validation passed");
