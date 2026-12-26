import { mergeModelsConfigToolConfig } from "@codent/core";
import assert from "node:assert/strict";
import test from "node:test";

import { applyGlobalConfigEdit } from "../dist/utils/apply-global-config-edit.mjs";
import { searchConfigOverrides } from "../dist/utils/search-config-overrides.mjs";

function workspace(remote = false) {
  let disk = JSON.stringify({
    models: [{ type: "direct", models: ["text"] }],
    active: { entryIndex: 0 },
    global: { toolConfig: { exaApiKey: "old" }, imageModels: { entries: [] } },
  });
  let writes = 0;
  let fails = false;
  const env = {
    rootPath: "/owning-workspace",
    remote,
    localImageGeneration: true,
    async validateGeneratedPng() {
      return true;
    },
    fs: {
      async exists() {
        return true;
      },
      async mkdir() {},
      async readWorkspaceFileBounded() {},
      async checkWorkspaceFileTarget() {},
      async writeWorkspaceFileExclusive() {},
      async readFile(path) {
        assert.equal(path, "/owning-workspace/.agents/config/models.json");
        return disk;
      },
      async writeFile(_path, content) {
        if (fails) throw new Error("private-key-in-error");
        disk = content;
        writes++;
      },
      async rename() {},
      async remove() {},
    },
  };
  return {
    env,
    get disk() {
      return JSON.parse(disk);
    },
    get writes() {
      return writes;
    },
    fail() {
      fails = true;
    },
  };
}
const patch = { section: "search", fields: { exaApiKey: { kind: "delete" } } };

test("host provenance has booleans only and no file-derived false overrides", () => {
  const host = { websearch: { exaApiKey: "host-secret", provider: " ", tavilyApiKey: "" } };
  assert.deepEqual(searchConfigOverrides(host), { exaApiKey: true, provider: false, tavilyApiKey: false });
  assert.deepEqual(searchConfigOverrides(undefined), {});
  assert.ok(!JSON.stringify(searchConfigOverrides(host)).includes("host-secret"));
  const merged = mergeModelsConfigToolConfig(host, { toolConfig: { braveApiKey: "file-key", exaApiKey: "file-key" } });
  assert.equal(merged.websearch.exaApiKey, "host-secret");
  assert.equal(searchConfigOverrides(host).braveApiKey, undefined);
});

test("search save uses owning remote workspace, preserves chat and never touches the session/defaults", async () => {
  const ws = workspace(true),
    seed = globalThis.structuredClone(ws.disk);
  const defaults = { websearch: { exaApiKey: "old" } };
  const result = await applyGlobalConfigEdit(ws.env, seed, patch, {
    dispatch() {
      throw new Error("must not dispatch");
    },
  });
  assert.equal(result.ok, true);
  assert.match(result.message, /Restart the host/);
  assert.doesNotMatch(result.message, /\/models|new conversation/);
  assert.deepEqual(ws.disk.models, seed.models);
  assert.deepEqual(ws.disk.active, seed.active);
  assert.equal(ws.disk.global.toolConfig.exaApiKey, undefined);
  assert.equal(defaults.websearch.exaApiKey, "old");
  assert.equal(
    mergeModelsConfigToolConfig({ websearch: { exaApiKey: "host" } }, ws.disk.global).websearch.exaApiKey,
    "host"
  );
});

test("write failure and conflict have safe messages and no runtime application", async () => {
  const ws = workspace();
  ws.fail();
  const failed = await applyGlobalConfigEdit(ws.env, ws.disk, patch, null);
  assert.equal(failed.ok, false);
  assert.doesNotMatch(JSON.stringify(failed), /private-key/);
  assert.equal(ws.writes, 0);
  const other = workspace();
  const stale = globalThis.structuredClone(other.disk);
  stale.global.toolConfig.exaApiKey = "stale";
  const conflict = await applyGlobalConfigEdit(other.env, stale, patch, null);
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /Reload/);
  assert.equal(other.writes, 0);
});

test("image save has one write, refresh-only dispatch, and honest post-commit failures", async () => {
  for (const outcome of [true, false, "throw"]) {
    const ws = workspace();
    let calls = 0;
    const result = await applyGlobalConfigEdit(
      ws.env,
      ws.disk,
      { section: "image", entries: [], selection: null },
      {
        async dispatch(command) {
          calls++;
          assert.deepEqual(command, { type: "imageModels.refresh" });
          if (outcome === "throw") throw new Error("private-key");
          return { ok: outcome };
        },
      }
    );
    assert.equal(ws.writes, 1);
    assert.equal(calls, 1);
    assert.equal(result.ok, true);
    assert.equal(ws.disk.global.imageModels.active, null);
    assert.match(result.message, outcome === true ? /refreshed/ : /saved, but availability refresh failed/);
    assert.doesNotMatch(JSON.stringify(result), /private-key/);
  }
});

test("unsupported image save does not write or dispatch", async () => {
  const ws = workspace(true);
  const result = await applyGlobalConfigEdit(
    ws.env,
    ws.disk,
    { section: "image", entries: [], selection: null },
    {
      dispatch() {
        throw new Error("must not dispatch");
      },
    }
  );
  assert.equal(result.ok, false);
  assert.equal(ws.writes, 0);
});
