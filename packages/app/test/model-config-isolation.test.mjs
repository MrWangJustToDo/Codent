import { getModelProvider } from "@codent/core";
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applyModelsConfigEdit,
  bindAgentSession,
  createAgentSessionFromConfig,
  initConfig,
  useConfig,
} from "../dist/index.mjs";

function fixture(document, proxyResponse = () => new Response(null, { status: 503 })) {
  let disk = document === undefined ? undefined : JSON.stringify(document);
  let proxyReads = 0;
  let fileReads = 0;
  const env = {
    rootPath: "/model-config-fixture",
    fetch: async (url) => {
      proxyReads++;
      return proxyResponse(url);
    },
    fs: {
      exists: async () => true,
      mkdir: async () => {},
      readFile: async () => {
        fileReads++;
        if (disk === undefined) throw Object.assign(new Error("No file"), { code: "ENOENT" });
        return disk;
      },
      writeFile: async (_path, data) => {
        disk = data;
      },
    },
  };
  return { env, proxyReads: () => proxyReads, fileReads: () => fileReads, read: () => JSON.parse(disk) };
}

const flags = {
  model: "flag-model",
  style: "openai",
  baseURL: "http://flag.example/v1",
  apiKey: "flag-key",
  systemPrompt: "sys",
  modelExplicit: true,
};

await test("flags without a file still produce a selectable startup model", async () => {
  await initConfig(flags, fixture().env);
  const { config, modelsConfig } = useConfig.getReadonlyState();
  assert.equal(config.model, flags.model);
  assert.equal(config.baseURL, flags.baseURL);
  assert.equal(config.apiKey, flags.apiKey);
  assert.deepEqual(modelsConfig.entries[0].models, [flags.model]);
});

await test("explicit flags merge field-by-field even when an inactive proxy is offline", async () => {
  const direct = {
    type: "direct",
    style: "responses",
    baseURL: "https://file.example/v1",
    apiKey: "",
    models: ["file-model"],
  };
  const proxy = { type: "remote-provider", url: "https://offline.example" };
  const state = fixture({ models: [direct, proxy, { ...proxy, url: `${proxy.url}/` }] });
  const modelEnvFallback = {
    model: "env-model",
    style: "openai",
    apiKey: "env-key",
    baseURL: "https://env.example/v1",
  };
  const base = { ...flags, modelEnvFallback };
  await initConfig({ ...base, modelOverrides: { apiKey: "flag-key" } }, state.env);
  assert.equal(useConfig.getReadonlyState().config.model, "file-model");
  assert.equal(useConfig.getReadonlyState().config.style, "responses");
  assert.equal(useConfig.getReadonlyState().config.baseURL, direct.baseURL);
  assert.equal(useConfig.getReadonlyState().config.apiKey, "flag-key");
  assert.equal(state.proxyReads(), 1, "duplicate proxy URLs share the same result, including failure");

  await initConfig({ ...base, modelOverrides: { baseURL: flags.baseURL } }, state.env);
  assert.equal(useConfig.getReadonlyState().config.apiKey, "");
  assert.equal(useConfig.getReadonlyState().config.model, "file-model");
  assert.equal(useConfig.getReadonlyState().config.baseURL, flags.baseURL);

  const saved = await applyModelsConfigEdit(
    { models: [{ ...direct, models: ["file-model", "added"] }] },
    { env: state.env }
  );
  assert.equal(saved.ok, true, saved.error);
  assert.equal(state.read().models[0].apiKey, "", "an explicitly empty key stays explicit on disk");
  const reloaded = useConfig.getReadonlyState().modelsConfig;
  assert.equal(reloaded.entries[0].baseURL, flags.baseURL, "reload still applies the explicit flag connection");
  assert.equal(reloaded.entries[0].apiKey, "", "reload still applies the flag's endpoint/key boundary");
  assert.ok(reloaded.active.entryIndex >= 0, "reload keeps a valid non-negative active index");
});

await test("edit reload keeps explicit flags and host fallback context", async () => {
  const fileDirect = {
    type: "direct",
    name: "File",
    style: "openai",
    baseURL: "https://file.example/v1",
    apiKey: "file-key",
    models: ["file-model"],
  };
  const state = fixture({ models: [fileDirect], active: { entryIndex: 0, model: "file-model" } });
  await initConfig(
    {
      ...flags,
      model: "flag-model",
      modelOverrides: { model: "flag-model", baseURL: flags.baseURL, apiKey: "flag-key" },
      modelEnvFallback: {
        model: "env-model",
        style: "openai",
        baseURL: "https://env.example/v1",
        apiKey: "env-key",
      },
    },
    state.env
  );
  const saved = await applyModelsConfigEdit(
    { models: [{ ...fileDirect, models: ["file-model", "added"] }] },
    { env: state.env, entryIndex: 0 }
  );
  assert.equal(saved.ok, true, saved.error);
  const reloaded = useConfig.getReadonlyState().modelsConfig;
  assert.equal(reloaded.entries[0]?.baseURL, flags.baseURL, "saved reload applies explicit flags again");
  assert.equal(reloaded.entries[0]?.apiKey, "flag-key", "saved reload keeps the explicit flag credential");
  assert.ok(reloaded.entries[0]?.models.includes("flag-model"), "saved reload keeps the flag model selectable");

  const hostState = fixture({ models: [{ type: "direct", models: ["host-model"] }] });
  await initConfig(
    {
      ...flags,
      model: "host-model",
      style: "anthropic",
      baseURL: "https://host.example/v1",
      apiKey: "host-key",
      modelOverrides: undefined,
      modelEnvFallback: undefined,
    },
    hostState.env
  );
  const hostSaved = await applyModelsConfigEdit(
    { models: [{ type: "direct", models: ["host-model", "added"] }] },
    { env: hostState.env, entryIndex: 0 }
  );
  assert.equal(hostSaved.ok, true, hostSaved.error);
  const hostReloaded = useConfig.getReadonlyState().modelsConfig;
  assert.equal(hostReloaded.entries[0]?.baseURL, "https://host.example/v1", "host fallback survives reload");
  assert.equal(hostReloaded.entries[0]?.apiKey, "host-key", "host credential fallback survives reload");
  assert.equal(hostReloaded.entries[0]?.style, "anthropic");
});

await test("session model sync falls back safely after entry identity changes", async () => {
  const state = fixture({
    models: [
      { type: "direct", style: "openai", baseURL: "https://a.example/v1", apiKey: "a-key", models: ["a-model"] },
      { type: "direct", style: "anthropic", baseURL: "https://b.example/v1", apiKey: "b-key", models: ["b-model"] },
    ],
    active: { entryIndex: 0, model: "a-model" },
  });
  await initConfig(
    { ...flags, model: "a-model", style: "openai", baseURL: "https://a.example/v1", apiKey: "a-key" },
    state.env
  );
  const initial = useConfig.getReadonlyState().modelsConfig;
  const oldAId = initial.entries[0].entryId;
  bindAgentSession({
    getSnapshot: () => ({ model: "a-model", modelEntryIndex: 0, modelEntryId: oldAId }),
  });
  const saved = await applyModelsConfigEdit(
    {
      models: [
        {
          type: "direct",
          name: "Renamed A",
          style: "openai",
          baseURL: "https://new-a.example/v1",
          models: ["a-model"],
        },
      ],
    },
    { env: state.env, entryIndex: 0 }
  );
  assert.equal(saved.ok, true, saved.error);
  assert.equal(
    useConfig.getReadonlyState().modelsConfig.active.entryIndex,
    0,
    "sync keeps a non-negative active index"
  );
  assert.equal(useConfig.getReadonlyState().modelsConfig.active.model, "a-model");

  // A resumed session selecting entry B updates the display/next-creation connection fields.
  const loaded = useConfig.getReadonlyState().modelsConfig;
  useConfig.getActions().syncSessionModel("b-model", 1, loaded.entries[1]?.entryId);
  const after = useConfig.getReadonlyState();
  assert.equal(after.modelsConfig.active.entryIndex, 1);
  assert.equal(after.config.model, "b-model");
  assert.equal(after.config.style, "anthropic");
  assert.equal(after.config.baseURL, "https://b.example/v1");
  assert.equal(after.config.apiKey, "b-key");
  bindAgentSession(null);
});

await test("explicit remote-provider owns the startup session and fetches its catalog once", async () => {
  const remoteProvider = "https://provider.example";
  const state = fixture({ models: [{ type: "direct", style: "openai", models: [flags.model] }] }, (url) => {
    assert.equal(url, `${remoteProvider}/api/provider/info`);
    return Response.json({
      mode: "remote",
      model: "served-model",
      style: "anthropic",
      basePath: "/api/provider/anthropic",
      config: { models: [{ type: "direct", style: "anthropic", models: [flags.model] }] },
      modelInfoOverrides: { "served-model": { name: "Server label", contextWindow: 8192, capabilities: [] } },
    });
  });
  let localMetadataReads = 0;
  await initConfig(
    {
      ...flags,
      remoteProvider,
      modelOverrides: { model: flags.model, style: flags.style, baseURL: flags.baseURL, apiKey: flags.apiKey },
      modelInfo: { id: "served-model", name: "Local label", contextWindow: 1024 },
      resolveEnvModelInfo: () => {
        localMetadataReads++;
        return { id: "served-model", name: "Local env label" };
      },
    },
    state.env
  );
  const { config, modelsConfig } = useConfig.getReadonlyState();
  let created;
  await createAgentSessionFromConfig({
    name: "test",
    config,
    runtime: {
      getEnv: () => state.env,
      getModelProvider: getModelProvider,
      createSession: async (options) => {
        created = options;
        return { session: {} };
      },
    },
  });
  assert.equal(created.model, "served-model", "even an advertised local flag does not override server startup");
  assert.equal(created.modelStyle, "anthropic");
  assert.equal(created.modelBaseURL, `${remoteProvider}/api/provider/anthropic`);
  assert.equal(created.modelApiKey, "remote-provider");
  assert.equal(created.modelInfo.name, "Server label");
  assert.equal(created.modelInfo.contextWindow, 8192);
  assert.deepEqual(created.modelInfo.capabilities, []);
  assert.ok(modelsConfig.entries[0].models.includes(flags.model), "the advertised alternate remains selectable");
  assert.equal(state.proxyReads(), 1);
  assert.equal(state.fileReads(), 0);
  assert.equal(localMetadataReads, 0);
});
