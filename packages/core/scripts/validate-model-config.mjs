/**
 * Unit validation for model connection resolution (no network).
 *
 * Run: pnpm --filter @codent/core run validate:model-config
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  createTextAdapter,
  createActivationGuard,
  createKeyedSerializer,
  defaultPath,
  maxTokensOption,
  modelsConfigFileKey,
  resolveTextAdapterForManaged,
  workspaceIdentityKey,
} from "../dist/dev.mjs";
import {
  createDirectModelProvider,
  DEFAULT_BASE_URLS,
  DEFAULT_LOCAL_OPENAI_BASE_URL,
  parseModelStyle,
  parseModelsConfig,
  loadModels,
  readModelEnvFields,
  resolveDirectStartupModel,
  resolveLegacyModelEntryId,
  resolveModelConfig,
  resolveModelEntryId,
  resolveModelConfigFromProvider,
  resolveModelConnection,
  resolveModelConnectionFromEnv,
  supportsComputerUseForModel,
} from "../dist/index.mjs";

// Deterministic public metadata fixture; this validator never contacts models.dev.
globalThis.fetch = async (url) => {
  assert.equal(String(url), "https://models.dev/api.json");
  return Response.json({
    openai: {
      models: {
        "priority-model": {
          name: "Public label",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low", "medium"] }],
          cost: { input: 1, output: 2, cache_read: 0.25 },
          limit: { context: 64000, output: 4096 },
        },
      },
    },
  });
};

assert.equal(parseModelStyle("anthropic"), "anthropic");
assert.equal(parseModelStyle("openai"), "openai");
assert.equal(parseModelStyle("responses"), "responses");
assert.equal(parseModelStyle("response"), "responses", "the singular alias resolves to the same style");
assert.equal(parseModelStyle("openai-responses"), "responses");
assert.equal(parseModelStyle("Responses"), "responses", "case-insensitive, like the other styles");
assert.equal(parseModelStyle("ollama"), "openai");
assert.equal(parseModelStyle(undefined), "openai");

// ONE env → connection mapping (CLI / ACP / agent server). The ACP copy used to parse the style
// case-sensitively, so `MODEL_STYLE=Anthropic` meant `anthropic` in the TUI and `openai` over ACP.
{
  const fromEnv = resolveModelConnectionFromEnv({
    MODEL: "env-model",
    MODEL_STYLE: "Anthropic",
    BASE_URL: "https://env.example/v1",
    API_KEY: "env-key",
  });
  assert.deepEqual(fromEnv, {
    model: "env-model",
    style: "anthropic",
    baseURL: "https://env.example/v1",
    apiKey: "env-key",
  });

  const overridden = resolveModelConnectionFromEnv(
    { MODEL: "env-model", MODEL_STYLE: "anthropic" },
    { model: "flag-model", style: "openai" }
  );
  assert.equal(overridden.model, "flag-model", "a flag wins over the record");
  assert.equal(overridden.style, "openai", "a flag wins on the style too");
  assert.equal(resolveModelConnectionFromEnv({}).model, "", "an empty record resolves an empty connection");
}

{
  const envFlag = resolveModelConnectionFromEnv({
    MODEL: "gpt-5.4",
    MODEL_STYLE: "responses",
    MODEL_SUPPORTS_COMPUTER_USE: "false",
  });
  assert.equal(envFlag.supportsComputerUse, false, "an explicit env false is preserved (not dropped as falsy)");
  assert.equal(
    resolveModelConnectionFromEnv({ MODEL: "gpt-5.4", MODEL_STYLE: "responses" }).supportsComputerUse,
    undefined,
    "an unset env flag stays omitted"
  );
  const direct = createDirectModelProvider({ ...envFlag });
  const fromProvider = await resolveModelConfigFromProvider({}, direct);
  assert.equal(fromProvider.modelInfo?.supportsComputerUse, false, "provider env flag reaches ModelInfo");
  const explicitlyEnabled = await resolveModelConfig({
    model: "proxy-model",
    style: "responses",
    baseURL: "https://proxy.example/v1",
    supportsComputerUse: true,
  });
  assert.equal(
    explicitlyEnabled.modelInfo?.supportsComputerUse,
    true,
    "explicit flag survives even when models.dev has no metadata for the model"
  );
  const remoteProvider = {
    getConnection: async () => ({
      mode: "remote",
      style: "responses",
      model: "served",
      baseURL: "https://proxy.example/v1",
      apiKey: "remote-provider",
      models: ["served", "other"],
      supportsComputerUse: true,
    }),
  };
  assert.equal(
    (await resolveModelConfigFromProvider({ model: "served" }, remoteProvider)).modelInfo?.supportsComputerUse,
    true,
    "remote provider flag applies to the served model"
  );
  assert.equal(
    (await resolveModelConfigFromProvider({ model: "other" }, remoteProvider)).modelInfo?.supportsComputerUse,
    undefined,
    "remote provider flag must not leak to another model in its catalog"
  );
  const directEntry = { type: "direct", supportsComputerUse: true };
  assert.equal(supportsComputerUseForModel(directEntry, "any"), true, "a direct entry flag applies to its models");
  assert.equal(
    supportsComputerUseForModel({ type: "remote", supportsComputerUse: true, servedModel: "served" }, "other"),
    undefined,
    "a remote entry flag applies only to its served model"
  );
}

const openaiDefault = resolveModelConnection({ style: "openai", model: "gpt-4.1" });
assert.equal(openaiDefault.baseURL, DEFAULT_BASE_URLS.openai);

const anthropicDefault = resolveModelConnection({ style: "anthropic", model: "claude-sonnet-4" });
assert.equal(anthropicDefault.baseURL, DEFAULT_BASE_URLS.anthropic);

const local = resolveModelConnection({
  style: "openai",
  model: "qwen2.5-coder:7b",
  baseURL: DEFAULT_LOCAL_OPENAI_BASE_URL,
  apiKey: "sk-test",
});
assert.equal(local.style, "openai");
assert.equal(local.baseURL, DEFAULT_LOCAL_OPENAI_BASE_URL);
assert.equal(local.apiKey, "sk-test");

const explicit = resolveModelConnection({
  style: "openai",
  model: "custom",
  baseURL: "https://gateway.example.com/v1",
  apiKey: "key",
});
assert.equal(explicit.baseURL, "https://gateway.example.com/v1");

const noV1 = resolveModelConnection({
  style: "openai",
  model: "custom",
  baseURL: "https://gateway.example.com/api",
  apiKey: "key",
});
assert.equal(noV1.baseURL, "https://gateway.example.com/api");

// One rule for baseURL precedence: an explicit connection field wins over metadata. The async
// resolver used to re-apply `modelInfo.baseURL ?? connection.baseURL` afterwards, which silently
// ignored `--base-url` when metadata carried a URL. Empty `model` skips the models.dev lookup.
{
  const resolved = await resolveModelConfig({
    baseURL: "https://explicit.example/v1",
    modelInfo: {
      id: "m",
      name: "M",
      style: "openai",
      apiModel: "m",
      baseURL: "https://metadata.example/v1",
    },
  });
  assert.equal(
    resolved.connection.baseURL,
    "https://explicit.example/v1",
    "an explicit baseURL must win over modelInfo.baseURL"
  );
}

// --- OpenAI Responses (`responses`) ------------------------------------------
// The third wire style. It shares OpenAI's `/v1` base and `<base>/responses` path, its own
// default URL constant, and its own output-token spelling (`max_output_tokens`).
{
  const responsesDefault = resolveModelConnection({ style: "responses", model: "gpt-5" });
  assert.equal(responsesDefault.baseURL, DEFAULT_BASE_URLS.responses);
  assert.equal(DEFAULT_BASE_URLS.responses, "https://api.openai.com/v1", "Responses shares OpenAI's /v1 base");

  const fromEnv = resolveModelConnectionFromEnv({ MODEL: "gpt-5", MODEL_STYLE: "responses" });
  assert.equal(fromEnv.style, "responses");
  assert.equal(fromEnv.baseURL, DEFAULT_BASE_URLS.responses, "env style selects its own default base");
}

{
  // `maxTokensOption` is the per-style spelling table: three styles, three keys. A cap sent under
  // the wrong name is not a smaller cap, it is an unknown field (400), which is why this asserts
  // each style explicitly instead of only the new one.
  assert.deepEqual(maxTokensOption("responses", 1024), { max_output_tokens: 1024 });
  assert.deepEqual(maxTokensOption("openai", 1024), { max_completion_tokens: 1024 });
  assert.deepEqual(maxTokensOption("anthropic", 1024), { max_tokens: 1024 });
  assert.deepEqual(maxTokensOption("responses", 0), {}, "a non-positive cap is not a cap");
}

{
  // The factory selects the Responses adapter for the style, and the adapter names the wire format
  // it speaks (`adapter.api` is what replay/metadata compares against).
  const config = createTextAdapter({
    style: "responses",
    model: "gpt-5",
    baseURL: DEFAULT_BASE_URLS.responses,
    apiKey: "sk-test",
  });
  assert.equal(config.modelStyle, "responses");
  assert.equal(config.adapter.api, "openai-responses", "the adapter must be the Responses base, not chat-completions");
  assert.equal(config.reasoning, true, "the responses adapter maps reasoning effort, so the flag is on");

  const chat = createTextAdapter({
    style: "openai",
    model: "gpt-5",
    baseURL: DEFAULT_BASE_URLS.openai,
    apiKey: "sk-test",
  });
  assert.notEqual(chat.adapter.api, "openai-responses", "openai style must still use chat-completions");
}

{
  // `models.json` must ACCEPT the style — a schema that still enums two values turns every
  // Responses entry a user writes (or the config wizard emits) into a validation failure.
  const parsed = parseModelsConfig(
    JSON.stringify({
      models: [
        { type: "direct", name: "Work", style: "responses", baseURL: DEFAULT_BASE_URLS.responses, models: ["gpt-5"] },
      ],
    })
  );
  assert.equal(parsed.models[0].style, "responses", "models.json keeps the responses style verbatim");
  assert.equal(parsed.models[0].name, "Work", "models.json preserves the config display name");

  const withOverrides = parseModelsConfig(
    JSON.stringify({
      models: [
        {
          type: "direct",
          style: "responses",
          baseURL: DEFAULT_BASE_URLS.responses,
          models: ["gpt-5"],
          modelInfoOverrides: {
            "gpt-5": {
              apiModel: "gpt-5-custom",
              contextWindow: 131072,
              capabilities: [],
              supportsComputerUse: false,
              baseURL: "https://metadata-must-not-route.example/v1",
            },
          },
        },
      ],
    })
  );
  const metadataOverride =
    withOverrides.models[0].type === "direct" ? withOverrides.models[0].modelInfoOverrides?.["gpt-5"] : undefined;
  assert.equal(metadataOverride?.apiModel, "gpt-5-custom", "a model entry may override its API model name");
  assert.equal(metadataOverride?.contextWindow, 131072, "metadata overrides are parsed per model id");
  assert.deepEqual(metadataOverride?.capabilities, [], "an empty capabilities list is a strict override");
  assert.equal(metadataOverride?.supportsComputerUse, false, "false is an explicit metadata override");
  assert.equal("baseURL" in (metadataOverride ?? {}), false, "metadata overrides cannot redefine connection routing");
}

{
  const [entry] = parseModelsConfig('{"models":[{"type":"direct","models":["file-model"]}]}').models;
  const env = readModelEnvFields({ MODEL: "env-model", MODEL_STYLE: "anthropic", API_KEY: "env-key" });
  const connection = resolveDirectStartupModel({ model: "cli-model" }, entry, "file-model", env);
  assert.deepEqual(connection, {
    model: "cli-model",
    style: "anthropic",
    baseURL: DEFAULT_BASE_URLS.anthropic,
    apiKey: "env-key",
  });
  assert.equal(
    resolveDirectStartupModel({ style: "responses" }, entry, "file-model", env).baseURL,
    DEFAULT_BASE_URLS.responses
  );
  assert.equal(resolveDirectStartupModel({ style: "responses" }, entry, "file-model", env).apiKey, "");
  assert.equal(resolveDirectStartupModel({ apiKey: "" }, entry, "file-model", env).apiKey, "");
}

{
  const model = "priority-model";
  const caller = {
    id: model,
    name: "Env label",
    apiModel: model,
    style: "openai",
    contextWindow: 32000,
    reasoningConfig: { maxBudget: 256 },
    pricing: { cacheWritePerM: 0.5 },
  };
  const { modelInfo, connection } = await resolveModelConfig({
    model,
    style: "responses",
    baseURL: "https://gateway.example/v1",
    modelInfo: caller,
    modelInfoOverride: {
      apiModel: "vendor-deployment",
      capabilities: [],
      supportsComputerUse: false,
      reasoningConfig: { defaultEffort: "low" },
      pricing: { inputPerM: 0 },
    },
  });
  assert.equal(modelInfo.contextWindow, 32000);
  assert.equal(modelInfo.defaultMaxTokens, 4096);
  assert.equal(modelInfo.name, "Env label");
  assert.deepEqual(modelInfo.capabilities, []);
  assert.equal(modelInfo.supportsComputerUse, false);
  assert.deepEqual(modelInfo.reasoningConfig, {
    defaultEffort: "low",
    effortValues: ["low", "medium"],
    maxBudget: 256,
  });
  assert.deepEqual(modelInfo.pricing, { inputPerM: 0, outputPerM: 2, cacheReadPerM: 0.25, cacheWritePerM: 0.5 });
  assert.equal(connection.model, model);
  const stub = (providerMode) => ({
    config: { model, modelStyle: connection.style, modelBaseURL: connection.baseURL, providerMode },
    getModelInfo: () => modelInfo,
    getTextAdapter: () => undefined,
    setTextAdapter() {},
  });
  assert.equal(resolveTextAdapterForManaged(stub("direct")).adapter.model, "vendor-deployment");
  assert.equal(resolveTextAdapterForManaged(stub("remote")).adapter.model, model);
  const different = await resolveModelConfig({
    model,
    modelInfo: { ...caller, id: "other-model", baseURL: "https://different.example" },
  });
  assert.equal(different.modelInfo.contextWindow, 64000);
  assert.equal(different.connection.baseURL, DEFAULT_BASE_URLS.openai);
}

// --- Entry identity is stable across display renames and distinguishes credentials/models ---
{
  const base = parseModelsConfig(
    JSON.stringify({
      models: [
        {
          type: "direct",
          name: "First",
          style: "openai",
          baseURL: "https://gw.example/v1",
          apiKey: "key-a",
          models: ["m"],
        },
      ],
    })
  ).models[0];
  const renamed = { ...base, name: "Renamed" };
  const otherKey = { ...base, apiKey: "key-b" };
  const otherModels = { ...base, models: ["m", "m2"] };
  assert.equal(
    await resolveModelEntryId(base),
    await resolveModelEntryId(renamed),
    "display name is not part of the automatic entry identity"
  );
  assert.notEqual(await resolveModelEntryId(base), await resolveModelEntryId(otherKey), "keys distinguish entries");
  assert.equal(
    await resolveModelEntryId(base),
    await resolveModelEntryId(otherModels),
    "editing the advertised model list keeps the connection identity"
  );
  assert.equal(await resolveModelEntryId({ ...base, entryId: "stable" }), "named:stable");
  const legacy = await resolveLegacyModelEntryId(base);
  const expectedLegacy = `config:${createHash("sha256")
    .update(JSON.stringify(["direct", base.name, base.style, base.baseURL]))
    .digest("hex")}`;
  assert.equal(legacy, expectedLegacy, "the previous auto-derived id shape stays matchable");
  assert.notEqual(legacy, await resolveModelEntryId(base));
  assert.equal(await resolveLegacyModelEntryId({ ...base, entryId: "stable" }), undefined);

  assert.throws(
    () =>
      parseModelsConfig(
        JSON.stringify({
          models: [
            { type: "direct", entryId: "dup", style: "openai", baseURL: "https://a/v1", models: ["m"] },
            { type: "direct", entryId: "dup", style: "openai", baseURL: "https://b/v1", models: ["m"] },
          ],
        })
      ),
    /duplicate explicit entryId/,
    "explicit duplicate entry ids are rejected at validation"
  );

  const fileConfig = JSON.stringify({
    models: [
      {
        type: "direct",
        style: "openai",
        baseURL: "https://file.example/v1",
        apiKey: "file-key",
        models: ["m"],
        supportsComputerUse: true,
        modelInfoOverrides: { m: { apiModel: "deployment-file" } },
      },
    ],
    active: { entryIndex: 0, model: "m" },
  });
  const fakeEnv = {
    rootPath: "/repo",
    path: defaultPath,
    fs: {
      readFile: async (p) => {
        if (String(p).endsWith("models.json")) return fileConfig;
        throw new Error("not found");
      },
      exists: async () => false,
      mkdir: async () => {},
      writeFile: async () => {},
      appendFile: async () => {},
      readdir: async () => [],
      stat: async () => ({ isDirectory: false, isFile: true, size: 1, mtime: new Date() }),
      remove: async () => {},
    },
  };
  const flags = { model: "flag-model", style: "openai", baseURL: "https://flag.example/v1", apiKey: "flag-key" };
  const firstLoad = await loadModels({ kind: "file", env: fakeEnv, modelFlags: flags });
  const secondLoad = await loadModels({ kind: "file", env: fakeEnv, modelFlags: flags });
  assert.equal(
    firstLoad?.entries[0]?.entryId,
    secondLoad?.entries[0]?.entryId,
    "flag-overridden direct entry keeps a stable id across loads"
  );
  assert.ok(firstLoad.entries[0].entryId?.startsWith("flags:"));
  assert.notEqual(firstLoad.entries[0].entryId, (await loadModels({ kind: "file", env: fakeEnv })).entries[0].entryId);
  assert.equal(firstLoad.entries[0].baseURL, flags.baseURL);
  assert.equal(firstLoad.entries[0].apiKey, flags.apiKey);
  assert.equal(
    firstLoad.entries[0].supportsComputerUse,
    undefined,
    "connection-bound computer-use flag is dropped on override"
  );
  assert.equal(firstLoad.entries[0].modelInfoOverrides, undefined, "connection-bound metadata is dropped on override");

  const sameConnection = await loadModels({ kind: "file", env: fakeEnv, modelFlags: { model: "flag-model" } });
  assert.equal(sameConnection.entries[0].supportsComputerUse, true, "unchanged connection keeps entry metadata");
  assert.deepEqual(sameConnection.entries[0].modelInfoOverrides, { m: { apiModel: "deployment-file" } });

  const proxyFile = JSON.stringify({
    models: [{ type: "remote-provider", url: "https://offline.example" }],
    active: { entryIndex: 0 },
  });
  const proxyEnv = {
    ...fakeEnv,
    fetch: async () => {
      throw new Error("offline");
    },
    fs: { ...fakeEnv.fs, readFile: async () => proxyFile },
  };
  const flagProxyA = await loadModels({ kind: "file", env: proxyEnv, modelFlags: flags });
  const flagProxyB = await loadModels({ kind: "file", env: proxyEnv, modelFlags: flags });
  const proxyActiveA = flagProxyA.entries[flagProxyA.active.entryIndex];
  const proxyActiveB = flagProxyB.entries[flagProxyB.active.entryIndex];
  assert.ok(proxyActiveA.entryId?.startsWith("flags:"), "a flag override of a proxy entry gets a stable derived id");
  assert.equal(proxyActiveA.entryId, proxyActiveB.entryId);
  assert.equal(proxyActiveA.baseURL, flags.baseURL);
  assert.equal(proxyActiveA.apiKey, flags.apiKey);
}

// Workspace identity is stable through `resolveCoreEnv` wrappers and trailing-root spelling, including
// remote envs without a declared `remoteKey`; keyed serializers isolate failures and order same-key work.
{
  const rawRemote = {
    rootPath: "/ws/",
    remote: true,
    path: defaultPath,
    fs: {},
  };
  const keyA = await modelsConfigFileKey(rawRemote);
  const keyB = await modelsConfigFileKey(rawRemote);
  assert.equal(keyA, keyB, "a remote env without remoteKey keeps one models-config key across resolutions");
  assert.equal(
    workspaceIdentityKey({ remote: true, remoteKey: "http://srv", rootPath: "/ws/" }),
    workspaceIdentityKey({ remote: true, remoteKey: "http://srv", rootPath: "/ws" }),
    "trailing root separators do not split one remote workspace identity"
  );
  assert.equal(
    workspaceIdentityKey({ rootPath: "/ws/" }),
    workspaceIdentityKey({ rootPath: "/ws" }),
    "trailing root separators do not split one local workspace identity"
  );

  const guard = createActivationGuard();
  const first = guard.begin();
  const second = guard.begin();
  assert.equal(first(), false, "a newer activation supersedes the older token");
  assert.equal(second(), true, "the newest activation stays alive");
  guard.invalidate();
  assert.equal(second(), false, "deactivate invalidates the current activation");

  const serializer = createKeyedSerializer();
  const order = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let active = 0;
  let maxActive = 0;
  const firstRun = serializer.run("same", async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push("first-start");
    await gate;
    order.push("first-end");
    active -= 1;
    return "first";
  });
  const secondRun = serializer.run("same", async () => {
    order.push("second");
    return "second";
  });
  await assert.rejects(
    serializer.run("other", async () => Promise.reject(new Error("boom"))),
    /boom/
  );
  assert.equal(await serializer.run("other", async () => "recovered"), "recovered", "a failed key does not block");
  release();
  assert.deepEqual(await Promise.all([firstRun, secondRun]), ["first", "second"]);
  assert.deepEqual(order, ["first-start", "first-end", "second"], "same-key work runs in submission order");
  assert.equal(maxActive, 1, "same-key operations never overlap");
}

console.log("model-config validation passed");
