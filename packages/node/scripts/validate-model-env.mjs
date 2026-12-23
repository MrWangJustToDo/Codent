/**
 * Validation for host-owned MODEL_* metadata parsing (moved from the CLI to @codent/node).
 * Ensures pricing remains compatible when only one of input/output is configured and that the
 * dead metadata-layer style field is no longer parsed from MODEL_STYLE.
 *
 * Run: pnpm --filter @codent/node run validate:model-env
 */
import assert from "node:assert/strict";

import { parseModelEnvConfig, resolveStartupEnvModelInfo } from "../dist/index.mjs";

{
  const inputOnly = resolveStartupEnvModelInfo({ MODEL: "m", MODEL_PRICE_INPUT: "1.5" }, "m", "openai");
  assert.equal(inputOnly.pricing?.inputPerM, 1.5);
  assert.equal(
    inputOnly.pricing?.outputPerM,
    undefined,
    "missing output price stays unspecified so a lower-priority source can fill it"
  );
  const outputOnly = resolveStartupEnvModelInfo({ MODEL: "m", MODEL_PRICE_OUTPUT: "2" }, "m", "openai");
  assert.equal(outputOnly.pricing?.outputPerM, 2);
  assert.equal(outputOnly.pricing?.inputPerM, undefined);
  const withCache = resolveStartupEnvModelInfo(
    { MODEL: "m", MODEL_PRICE_INPUT: "1", MODEL_PRICE_OUTPUT: "2", MODEL_PRICE_CACHE_READ: "0.25" },
    "m",
    "openai"
  );
  assert.deepEqual(withCache.pricing, { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.25 });
  const cacheOnly = resolveStartupEnvModelInfo({ MODEL: "m", MODEL_PRICE_CACHE_READ: "0.25" }, "m", "openai");
  assert.deepEqual(cacheOnly.pricing, { cacheReadPerM: 0.25 }, "cache-only pricing is preserved for merge");
  const parsed = parseModelEnvConfig({ MODEL_NAME: "named", MODEL_STYLE: "anthropic" });
  assert.ok(parsed, "a real metadata variable makes the config present");
  assert.equal("style" in parsed, false, "MODEL_STYLE belongs to the connection layer, not metadata");
}

console.log("model-env validation passed");
