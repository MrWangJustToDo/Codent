/**
 * Validation for extension per-extension turn-context injection
 * (`registerContextProvider` + `collectBeforeAgentStart`).
 *
 * Run: pnpm --filter @codent/core run validate:extension-prompt-hooks
 */

import assert from "node:assert/strict";

import { ExtensionRunner, emitPromptSubmitHook } from "../dist/dev.mjs";

const runner = new ExtensionRunner({});

await runner.loadExtension({
  id: "ext-a",
  name: "A",
  version: "1.0.0",
  description: "first",
  activate(ctx) {
    ctx.registerContextProvider({ content: () => "provider-A" });
  },
});

await runner.loadExtension({
  id: "ext-b",
  name: "B",
  version: "1.0.0",
  description: "second",
  activate(ctx) {
    ctx.registerContextProvider({ content: () => undefined });
  },
});

const collected = await runner.collectBeforeAgentStart("hello world", "agent-1");
// Only non-empty content surfaces; each extension is its own section keyed by id.
assert.deepEqual(collected.turnContextSections, [{ id: "ext:ext-a", content: "provider-A" }]);

// Disabling ext-a keeps its tag but swaps in the disabled notice.
await runner.setEnabled("ext-a", false);
const afterDisable = await runner.collectBeforeAgentStart("x", "id");
assert.deepEqual(afterDisable.turnContextSections, [
  { id: "ext:ext-a", content: 'Extension "A" is disabled — its tools and commands are unavailable.' },
]);

const emptyRunner = new ExtensionRunner({});
const empty = await emptyRunner.collectBeforeAgentStart("x", "id");
assert.deepEqual(empty.turnContextSections, []);

// A throwing handler earlier in the chain must not swallow a later handler's explicit veto.
{
  const vetoRunner = new ExtensionRunner({});
  await vetoRunner.loadExtension({
    id: "broken-guard",
    name: "Broken Guard",
    version: "1.0.0",
    description: "throws",
    activate(ctx) {
      ctx.registerInterceptor("prompt:submit", () => {
        throw new Error("broken guard");
      });
    },
  });
  await vetoRunner.loadExtension({
    id: "real-veto",
    name: "Real Veto",
    version: "1.0.0",
    description: "vetoes",
    activate(ctx) {
      ctx.registerInterceptor("prompt:submit", (event) => {
        event.skip = true;
        event.reason = "blocked by policy";
      });
    },
  });
  const verdict = await emitPromptSubmitHook(vetoRunner, { prompt: "hello", agentId: "agent-1" });
  assert.deepEqual(verdict, { skip: true, reason: "blocked by policy" }, "explicit veto survives an earlier throw");

  const partialRunner = new ExtensionRunner({});
  await partialRunner.loadExtension({
    id: "broken-partial-veto",
    name: "Broken Partial Veto",
    version: "1.0.0",
    description: "sets skip then throws",
    activate(ctx) {
      ctx.registerInterceptor("prompt:submit", (event) => {
        event.skip = true;
        event.reason = "partial decision";
        throw new Error("threw after setting skip");
      });
    },
  });
  const partialVerdict = await emitPromptSubmitHook(partialRunner, { prompt: "hello", agentId: "agent-1" });
  assert.deepEqual(
    partialVerdict,
    { skip: false },
    "a throwing handler's partial skip is rolled back; prompt:submit fails open"
  );
}

console.log("extension-prompt-hooks validation passed");
