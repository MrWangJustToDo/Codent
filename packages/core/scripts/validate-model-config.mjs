/**
 * Unit validation for model connection resolution (no network).
 *
 * Run: pnpm --filter @codent/core run validate:model-config
 */

import assert from "node:assert/strict";

import { createTextAdapter, maxTokensOption } from "../dist/dev.mjs";
import {
  DEFAULT_BASE_URLS,
  DEFAULT_LOCAL_OPENAI_BASE_URL,
  parseModelStyle,
  parseModelsConfig,
  resolveModelConfig,
  resolveModelConnection,
  resolveModelConnectionFromEnv,
} from "../dist/index.mjs";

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
}

console.log("model-config validation passed");
