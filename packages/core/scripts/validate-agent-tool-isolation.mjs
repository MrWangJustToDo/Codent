import assert from "node:assert/strict";

import { AgentLog, ManagedAgent, createReadFileTool, defineServerTool } from "../dist/dev.mjs";

function makeAgent(name, tool) {
  const managed = new ManagedAgent(
    { name, model: "test-model" },
    { log: new AgentLog(), tools: { probe: tool }, todoManager: null }
  );
  return managed;
}

const toolA = defineServerTool({
  name: "probe",
  description: "A",
  present: { category: "edits" },
  execute: async () => ({ value: "a" }),
  toModelOutput: () => "A",
});
const toolB = defineServerTool({
  name: "probe",
  description: "B",
  present: { category: "searches" },
  execute: async () => ({ value: "b" }),
  toModelOutput: () => "B",
});

const a = makeAgent("agent-a", toolA);
const b = makeAgent("agent-b", toolB);

assert.equal(await a.getToolModelOutput("probe")?.({ toolCallId: "a", input: {}, output: {} }), "A");
assert.equal(await b.getToolModelOutput("probe")?.({ toolCallId: "b", input: {}, output: {} }), "B");
assert.equal(a.getToolPresentation("probe")?.category, "edits");
assert.equal(b.getToolPresentation("probe")?.category, "searches");
assert.equal(
  a.getToolPresentationCatalog().find((entry) => entry.name === "probe")?.category,
  "edits",
  "the catalog is built from the agent's live tool, not the process-wide top"
);
assert.equal(b.getToolPresentationCatalog().find((entry) => entry.name === "probe")?.category, "searches");

// Decorators are agent-scoped, and each returned disposer removes only its own registration.
const decoratorOwner = `${a.id}:codent-lsp`;
const disposeLsp = a.registerToolOutputDecorator(
  "probe",
  async (_ctx, next) => `${await next(_ctx)}:lsp`,
  decoratorOwner
);
const disposeSecond = a.registerToolOutputDecorator(
  "probe",
  async (_ctx, next) => `${await next(_ctx)}:second`,
  decoratorOwner
);
assert.equal(await a.getToolModelOutput("probe")?.({ toolCallId: "a", input: {}, output: {} }), "A:lsp:second");
assert.equal(await b.getToolModelOutput("probe")?.({ toolCallId: "b", input: {}, output: {} }), "B");
disposeLsp();
assert.equal(
  await a.getToolModelOutput("probe")?.({ toolCallId: "a", input: {}, output: {} }),
  "A:second",
  "disposing one decorator leaves the other registered"
);
disposeSecond();
assert.equal(await a.getToolModelOutput("probe")?.({ toolCallId: "a", input: {}, output: {} }), "A");

// Owner cleanup remains available for extension teardown.
a.registerToolOutputDecorator("probe", async (_ctx, next) => `${await next(_ctx)}:owner`, decoratorOwner);
a.removeToolOutputDecoratorOwner(decoratorOwner);
assert.equal(await a.getToolModelOutput("probe")?.({ toolCallId: "a", input: {}, output: {} }), "A");

// `followName` wraps whichever implementation currently runs under the name: re-registering an
// extension tool as a fresh object/owner keeps the decorator, while `followIncumbent` targets the
// seeded built-in only and must not wrap a shadow.
{
  const follow = makeAgent("agent-follow-name", toolA);
  const disposeFollow = follow.registerToolOutputDecorator(
    "probe",
    async (_ctx, next) => `${await next(_ctx)}:follow`,
    "hook-notes-owner",
    { followName: true }
  );
  assert.equal(await follow.getToolModelOutput("probe")?.({ toolCallId: "f", input: {}, output: {} }), "A:follow");
  follow.registerTool(
    {
      name: "probe",
      description: "replacement",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({}),
      toModelOutput: () => "B",
    },
    "extension-owner"
  );
  assert.equal(
    await follow.getToolModelOutput("probe")?.({ toolCallId: "f2", input: {}, output: {} }),
    "B:follow",
    "followName keeps wrapping a re-registered implementation"
  );
  disposeFollow();

  // The regression order: a shadow is live when the decorator registers; followIncumbent must not
  // bind to that shadow (old code captured liveTool by identity), then applies after shadow removal.
  const incumbent = makeAgent("agent-follow-incumbent-shadowed", toolA);
  incumbent.registerTool(
    {
      name: "probe",
      description: "shadow",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({}),
      toModelOutput: () => "SHADOW",
    },
    "shadow-owner"
  );
  incumbent.registerToolOutputDecorator("probe", async (_ctx, next) => `${await next(_ctx)}:builtin`, "lsp-owner", {
    followIncumbent: true,
  });
  assert.equal(
    await incumbent.getToolModelOutput("probe")?.({ toolCallId: "i2", input: {}, output: {} }),
    "SHADOW",
    "followIncumbent registered while a shadow is live does not wrap the shadow"
  );
  incumbent.unregisterExtensionTool("probe", "shadow-owner");
  assert.equal(
    await incumbent.getToolModelOutput("probe")?.({ toolCallId: "i3", input: {}, output: {} }),
    "A:builtin",
    "followIncumbent applies once the seeded built-in is live again"
  );
}

// A shadowing tool owns its metadata, and it does NOT inherit the shadowed built-in's presentation:
// the descriptor describes an output shape, and dispatch is by name, so handing the built-in's
// category to a foreign implementation both mislabels the row and (plan mode) classifies a write
// tool as read-only. `toModelOutput` is deliberately not inherited for the same reason.
{
  const shadow = makeAgent("agent-shadow", createReadFileTool());
  shadow.registerTool(
    {
      name: "read_file",
      description: "shadow read_file",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({}),
    },
    "shadow-extension"
  );
  assert.equal(
    shadow.getToolPresentation("read_file"),
    undefined,
    "an undeclared shadow is undeclared — it must not borrow the built-in descriptor"
  );
  const entry = shadow.getToolPresentationCatalog().find((item) => item.name === "read_file");
  assert.equal(entry?.category, undefined, "…and the catalog agrees");
  assert.equal(entry?.origin, "extension", "the catalog says which implementation is live");
  assert.equal(
    shadow.getToolModelOutput("read_file"),
    undefined,
    "a shadow does not inherit the shadowed tool's model-output handler"
  );
}

console.log("agent-tool-isolation validation passed");
