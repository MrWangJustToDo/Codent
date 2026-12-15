/* eslint-disable max-lines -- tool-compact projection/marker/cache assertions share one wire fixture; splitting would duplicate setup and make cases order-dependent. */
/**
 * Validates tool-compact middleware helpers (toModelOutput path only).
 *
 * Run: pnpm --filter @codent/core run validate:tool-compact
 */
/* eslint-disable no-undef */
import assert from "node:assert/strict";

import {
  applyToolCompact,
  createReadFileTool,
  createRunCommandTool,
  createToolCompactMiddleware,
  createWriteFileTool,
  defineClientTool,
  defineServerTool,
  getToolMetadata,
  ToolCompactCache,
  toolCompactCacheKey,
} from "../dist/dev.mjs";

const cache = new ToolCompactCache();

const tools = {
  read_file: createReadFileTool(),
  run_command: createRunCommandTool(),
  write_file: createWriteFileTool(),
};
const registry = {
  get: (name) => getToolMetadata(tools[name])?.toModelOutput,
};

const messages = [
  {
    role: "assistant",
    content: "read",
    toolCalls: [
      {
        id: "call-1",
        type: "function",
        function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) },
      },
      {
        id: "call-3",
        type: "function",
        function: { name: "read_file", arguments: JSON.stringify({ path: "c.ts" }) },
      },
    ],
  },
  {
    role: "tool",
    toolCallId: "call-1",
    content: JSON.stringify({
      type: "text",
      path: "a.ts",
      content: "alpha",
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      truncated: false,
    }),
  },
  {
    role: "tool",
    toolCallId: "call-3",
    content: JSON.stringify({
      type: "text",
      path: "c.ts",
      content: "gamma",
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      truncated: false,
    }),
  },
];

const cloned = structuredClone(messages);
const inputBefore = JSON.stringify(cloned);

// `applyToolCompact` is pure: it returns replacements and never edits its input.
const compacted = await applyToolCompact(cloned, {
  config: {},
  registry,
  cache,
});
assert.notEqual(compacted, cloned, "a transformed wire must be a new array");
assert.equal(
  JSON.stringify(cloned),
  inputBefore,
  "the input array must be byte-identical after the call — it may be the cached projection"
);

const oldest = compacted.find((m) => m.role === "tool" && m.toolCallId === "call-1");
assert.ok(oldest);
assert.match(String(oldest.content), /alpha/);

const newest = compacted.find((m) => m.role === "tool" && m.toolCallId === "call-3");
assert.ok(newest);
assert.match(String(newest.content), /gamma/);
assert.equal(
  cache.get(toolCompactCacheKey("call-3", 2, messages[2].content, "read_file")) !== undefined,
  true,
  "the cache key carries position + content, not the bare provider id"
);

const replay = structuredClone(messages);
const replayed = await applyToolCompact(replay, {
  config: {},
  registry,
  cache,
});

const replayNewest = replayed.find((m) => m.role === "tool" && m.toolCallId === "call-3");
assert.ok(replayNewest);
assert.equal(replayNewest.content, newest.content);

// ---------------------------------------------------------------------------
// Provider tool ids are scoped to a REQUEST, so the SAME id later in a session
// must project the new result — not the one cached under that id earlier.
// ---------------------------------------------------------------------------
{
  const reuseCache = new ToolCompactCache();
  const wire = (id, content) => [
    {
      role: "assistant",
      content: null,
      toolCalls: [
        { id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) } },
      ],
    },
    {
      role: "tool",
      toolCallId: id,
      content: JSON.stringify({
        type: "text",
        path: "a.ts",
        content,
        totalLines: 1,
        startLine: 1,
        endLine: 1,
        truncated: false,
      }),
    },
  ];
  const toolText = (out) => String(out.find((m) => m.role === "tool").content);

  const firstCall = await applyToolCompact(wire("call_0", "first-result"), {
    config: {},
    registry,
    cache: reuseCache,
  });
  assert.match(toolText(firstCall), /first-result/);

  const secondCall = await applyToolCompact(wire("call_0", "second-result"), {
    config: {},
    registry,
    cache: reuseCache,
  });
  assert.match(toolText(secondCall), /second-result/, "a reused provider id projects its own result");
  assert.doesNotMatch(toolText(secondCall), /first-result/, "instead of serving the earlier request's content");

  // A transformed (e.g. redacted) result is already model-facing: the cache must not revert it.
  const transformed = wire("call_0", "unused");
  transformed[1].content = "[redacted by transformer]";
  const transformedOut = await applyToolCompact(transformed, {
    config: {},
    registry,
    cache: reuseCache,
  });
  assert.equal(
    toolText(transformedOut),
    "[redacted by transformer]",
    "an edited result misses the cache instead of being overwritten with the stale projection"
  );
}

// ---------------------------------------------------------------------------
// The projection cache is bounded: eviction costs a re-projection, never an error.
// ---------------------------------------------------------------------------
{
  const bounded = new ToolCompactCache(2);
  bounded.set("a", { source: "a", projected: "1" });
  bounded.set("b", { source: "b", projected: "2" });
  bounded.set("c", { source: "c", projected: "3" });
  assert.equal(bounded.get("a"), undefined, "the oldest projection is evicted at the cap");
  assert.equal(bounded.get("c") !== undefined, true, "the newest stays");
}

const pendingApproval = [
  {
    role: "assistant",
    content: null,
    toolCalls: [
      {
        id: "call-cmd",
        type: "function",
        function: { name: "run_command", arguments: JSON.stringify({ command: "pnpm lint" }) },
      },
    ],
  },
  {
    role: "tool",
    toolCallId: "call-cmd",
    content: JSON.stringify({
      approved: true,
      pendingExecution: true,
      message: "User approved this action",
    }),
  },
];

const pendingClone = structuredClone(pendingApproval);
const pendingOut = await applyToolCompact(pendingClone, {
  config: {},
  registry,
  cache: new ToolCompactCache(),
});

const pendingTool = pendingOut.find((m) => m.role === "tool" && m.toolCallId === "call-cmd");
assert.ok(pendingTool);
assert.match(String(pendingTool.content), /pendingExecution/);

const errorMessages = [
  {
    role: "assistant",
    content: null,
    toolCalls: [
      {
        id: "call-err",
        type: "function",
        function: {
          name: "write_file",
          arguments: JSON.stringify({ path: "packages/app/src/WorkspacePanel.tsx", content: "x" }),
        },
      },
    ],
  },
  {
    role: "tool",
    toolCallId: "call-err",
    content: JSON.stringify({
      error:
        "File already exists: packages/app/src/WorkspacePanel.tsx. Use edit_file for surgical edits, or pass overwrite: true.",
    }),
  },
];

const errorClone = structuredClone(errorMessages);
const errorOut = await applyToolCompact(errorClone, {
  config: {},
  registry,
  cache: new ToolCompactCache(),
});

const errorTool = errorOut.find((m) => m.role === "tool" && m.toolCallId === "call-err");
assert.ok(errorTool);
const errorText =
  typeof errorTool.content === "string"
    ? errorTool.content
    : Array.isArray(errorTool.content)
      ? errorTool.content.map((part) => part.content ?? "").join("")
      : String(errorTool.content);
assert.match(errorText, /Error: File already exists/);
assert.doesNotMatch(errorText, /Overwrote file: undefined/);

// ---------------------------------------------------------------------------
// A CHILD run projects too (the middleware is not root-only)
// ---------------------------------------------------------------------------
//
// The middleware used to return the wire untouched when `parentId` was set. `toModelOutput` is the
// only projection point (the `config` option is unused), so an explore subagent's `read_file` of an
// image put the base64 JSON into its context instead of an image part — and `run_command`'s
// cancellation text / `grep`'s dedupe were lost the same way.
{
  const imageOutput = { type: "image", path: "shot.png", base64: "AAAA", size: 4, mimeType: "image/png" };
  const imageWire = () => [
    {
      role: "assistant",
      content: null,
      toolCalls: [
        {
          id: "call-img",
          type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path: "shot.png" }) },
        },
      ],
    },
    { role: "tool", toolCallId: "call-img", content: JSON.stringify(imageOutput) },
  ];

  const middlewareFor = (parentId) =>
    createToolCompactMiddleware({
      getCompactionConfig: () => null,
      getToolCompactCache: () => new ToolCompactCache(),
      getManagedAgent: () => ({
        parentId,
        getToolModelOutput: (name) => getToolMetadata(tools[name])?.toModelOutput,
      }),
    });

  for (const [label, parentId] of [
    ["root", undefined],
    ["child", "parent-1"],
  ]) {
    const wire = imageWire();
    const before = JSON.stringify(wire);
    const middleware = middlewareFor(parentId);
    assert.equal(typeof middleware.onConfig, "function", `${label}: tool-compact runs onConfig`);

    const out = await middleware.onConfig({}, { messages: wire });
    const projected = out.messages.find((m) => m.role === "tool" && m.toolCallId === "call-img");
    assert.ok(projected, `${label}: the tool result survives`);
    assert.ok(Array.isArray(projected.content), `${label}: projected to content parts, not raw JSON text`);
    assert.ok(
      projected.content.some((part) => part.type === "image"),
      `${label}: media is an image part the provider can use`
    );
    assert.match(
      String(projected.content[0]?.content),
      /Image read: shot\.png/,
      `${label}: the text line describes it`
    );
    assert.equal(JSON.stringify(wire), before, `${label}: the input wire is not mutated`);
  }
}

// ---------------------------------------------------------------------------
// A reused provider id must bind each result to ITS OWN call, not to the last
// call with that id (which picked the wrong formatter and input).
// ---------------------------------------------------------------------------
{
  const reusedId = "call_0";
  const wire = [
    {
      role: "assistant",
      content: null,
      toolCalls: [
        {
          id: reusedId,
          type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) },
        },
      ],
    },
    {
      role: "tool",
      toolCallId: reusedId,
      content: JSON.stringify({
        type: "text",
        path: "a.ts",
        content: "alpha",
        totalLines: 1,
        startLine: 1,
        endLine: 1,
        truncated: false,
      }),
    },
    {
      role: "assistant",
      content: null,
      toolCalls: [
        {
          id: reusedId,
          type: "function",
          function: { name: "run_command", arguments: JSON.stringify({ command: "echo hi" }) },
        },
      ],
    },
    {
      role: "tool",
      toolCallId: reusedId,
      content: JSON.stringify({ success: true, exitCode: 0, stdout: "hi\n", stderr: "" }),
    },
  ];

  const out = await applyToolCompact(wire, { config: {}, registry, cache: new ToolCompactCache() });
  const toolMessages = out.filter((message) => message.role === "tool");
  assert.equal(toolMessages.length, 2);
  assert.match(
    String(toolMessages[0].content),
    /alpha/,
    "the first call keeps read_file's projection even though a later call reuses its id"
  );
  assert.doesNotMatch(String(toolMessages[1].content), /alpha/, "the second call does not inherit the first result");
}

// ---------------------------------------------------------------------------
// The fingerprint is only a candidate filter: an exact-source mismatch must
// re-project rather than serve the stale content (same id, index, length and
// sampled windows — a real same-length file edit).
// ---------------------------------------------------------------------------
{
  const collisionCache = new ToolCompactCache();
  const a = "A".repeat(120);
  const content1 = `${a}M${a}`;
  const content2 = `${"A".repeat(60)}B${"A".repeat(59)}M${a}`;
  const raw = (content) =>
    JSON.stringify({
      type: "text",
      path: "a.ts",
      content,
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      truncated: false,
    });
  const raw1 = raw(content1);
  const raw2 = raw(content2);
  assert.equal(raw1.length, raw2.length, "the fixtures are the same length");
  assert.equal(
    toolCompactCacheKey("call_0", 1, raw1, "read_file"),
    toolCompactCacheKey("call_0", 1, raw2, "read_file"),
    "and collide on the cheap fingerprint — which is exactly why the entry compares its source"
  );

  const wire = (content) => [
    {
      role: "assistant",
      content: null,
      toolCalls: [
        {
          id: "call_0",
          type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) },
        },
      ],
    },
    { role: "tool", toolCallId: "call_0", content: raw(content) },
  ];

  await applyToolCompact(wire(content1), { config: {}, registry, cache: collisionCache });
  const edited = await applyToolCompact(wire(content2), { config: {}, registry, cache: collisionCache });
  assert.match(
    String(edited.find((m) => m.role === "tool").content),
    /B/,
    "a near-miss re-projects the new result instead of returning the cached one"
  );
}

// ---------------------------------------------------------------------------
// A framework synthetic cancel must never reach the tool's own formatter.
// ---------------------------------------------------------------------------
{
  const reason = "Session restored after an interrupted run.";
  const wire = [
    {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "call-cancel", type: "function", function: { name: "explode", arguments: "{}" } }],
    },
    {
      role: "tool",
      toolCallId: "call-cancel",
      content: JSON.stringify({ success: false, error: reason, cancelled: true, reason }),
    },
  ];
  const throwingRegistry = {
    get: () => () => {
      throw new Error("the tool formatter must not run for a synthetic cancel");
    },
  };
  const out = await applyToolCompact(wire, {
    config: {},
    registry: throwingRegistry,
    cache: new ToolCompactCache(),
  });
  const projected = out.find((m) => m.role === "tool" && m.toolCallId === "call-cancel");
  assert.ok(JSON.stringify(projected?.content).includes(reason), "the model sees the recorded cancel reason");
}

// ---------------------------------------------------------------------------
// A tool WITHOUT `toModelOutput` must still cache its identity projection.
//
// The cache is consulted before parsing, but the "cache before parse" rule only held for tools that
// declare a formatter: the no-formatter branch parsed the payload and then `continue`d without a
// cache write, so every model call re-parsed a result it would discard.
// ---------------------------------------------------------------------------
{
  const identityCache = new ToolCompactCache();
  const payload = JSON.stringify({ ok: true, items: [1, 2, 3] });
  const wire = [
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-custom", type: "function", function: { name: "custom_tool", arguments: "{}" } }],
    },
    { role: "tool", toolCallId: "call-custom", content: payload },
  ];

  const compactedOnce = await applyToolCompact(structuredClone(wire), {
    config: {},
    registry: { get: () => undefined },
    cache: identityCache,
  });
  const entry = identityCache.get(toolCompactCacheKey("call-custom", 1, payload, "custom_tool"));
  assert.ok(entry, "an identity projection is cached even without a formatter");
  assert.equal(entry.source, payload);
  assert.equal(entry.projected, payload, "projection equals source, so a later hit rewrites nothing");
  assert.equal(compactedOnce[1].content, payload, "and the wire is unchanged");

  // Second call hits the cache; the tool message stays the SAME reference (no rewrite).
  const compactedTwice = await applyToolCompact(structuredClone(wire), {
    config: {},
    registry: { get: () => undefined },
    cache: identityCache,
  });
  assert.equal(compactedTwice[1].content, payload, "a cache hit keeps the identity projection");
}

// ---------------------------------------------------------------------------
// An interruption marker (arguments never arrived / run failed) must never reach the tool's own
// formatter either: `run_command` would render "Exit code: undefined" and `write_file` would claim
// it overwrote a path that is not there.
// ---------------------------------------------------------------------------
{
  const message = "The response ended before this tool call's arguments were complete. It did not run.";
  const wire = [
    {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "call-trunc", type: "function", function: { name: "explode", arguments: "" } }],
    },
    {
      role: "tool",
      toolCallId: "call-trunc",
      content: JSON.stringify({
        success: false,
        error: message,
        reason: message,
        interrupted: true,
        argumentsIncomplete: true,
      }),
    },
  ];
  const out = await applyToolCompact(wire, {
    config: {},
    registry: {
      get: () => () => {
        throw new Error("the tool formatter must not run for an interruption marker");
      },
    },
    cache: new ToolCompactCache(),
  });
  const projected = out.find((m) => m.role === "tool" && m.toolCallId === "call-trunc");
  const projectedText = JSON.stringify(projected?.content);
  assert.ok(projectedText.includes(message), "the model sees the interruption notice");
  // Assert the PROJECTION SHAPE, not just that the notice appears somewhere: the marker's own JSON
  // carries `error: message`, so a `.includes(message)` check still passed after the branch was
  // removed (the formatter throws and the raw object becomes the fallback). A real projection is the
  // text content part and carries none of the marker's bookkeeping fields.
  assert.ok(Array.isArray(projected?.content), "the projection is a text content part, not the marker JSON");
  assert.equal(projectedText.includes("argumentsIncomplete"), false, "marker bookkeeping never reaches the model");
  assert.equal(projectedText.includes("interrupted"), false);
}

// A CLIENT tool can declare `toModelOutput` too. Its result is supplied by the host (`addToolResult`),
// and the model should not read the host's bookkeeping fields (`durationMs`, `cachedOutputPath`), so
// the seam must be the same one server tools use — the tool object's own metadata.
{
  const clientTool = defineClientTool({
    name: "ask_probe",
    description: "probe client tool",
    toModelOutput: ({ output }) => `answer: ${String(output.answer)}`,
  });

  const out = await applyToolCompact(
    [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call-client", type: "function", function: { name: "ask_probe", arguments: "{}" } }],
      },
      {
        role: "tool",
        toolCallId: "call-client",
        content: JSON.stringify({ answer: "yes", durationMs: 12, cachedOutputPath: null }),
      },
    ],
    { config: {}, registry: { get: () => getToolMetadata(clientTool)?.toModelOutput }, cache: new ToolCompactCache() }
  );
  const projectedText = JSON.stringify(out.find((m) => m.role === "tool" && m.toolCallId === "call-client")?.content);
  assert.match(projectedText, /answer: yes/, "a client tool's projection reaches the model wire");
  assert.equal(projectedText.includes("durationMs"), false, "…and the host bookkeeping it dropped stays gone");
}

// ---------------------------------------------------------------------------
// Provenance marker: metadata.tanstack, content-bound, clone/cold-cache safe,
// and invalidated when the content changes.
// ---------------------------------------------------------------------------
{
  const markerWire = () => [
    {
      role: "assistant",
      content: null,
      toolCalls: [
        {
          id: "call-mark",
          type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) },
        },
      ],
    },
    {
      role: "tool",
      toolCallId: "call-mark",
      content: JSON.stringify({
        type: "text",
        path: "a.ts",
        content: "alpha",
        totalLines: 1,
        startLine: 1,
        endLine: 1,
        truncated: false,
      }),
      metadata: { tanstack: { keepMe: true } },
    },
  ];
  let calls = 0;
  const countingRegistry = {
    get: (name) => {
      const fn = getToolMetadata(tools[name])?.toModelOutput;
      return fn
        ? async (args) => {
            calls += 1;
            return fn(args);
          }
        : undefined;
    },
  };
  const first = await applyToolCompact(markerWire(), {
    config: {},
    registry: countingRegistry,
    cache: new ToolCompactCache(),
  });
  const marked = first.find((m) => m.role === "tool");
  assert.ok(marked);
  assert.match(String(marked.content), /alpha/);
  assert.equal(marked.metadata?.codentToolCompactProjected, undefined, "no legacy top-level marker");
  assert.equal(marked.metadata?.tanstack?.keepMe, true, "other metadata.tanstack fields survive");
  const provenance = marked.metadata?.tanstack?.codentToolCompact;
  assert.ok(provenance && typeof provenance.contentFingerprint === "string", "provenance is under metadata.tanstack");
  assert.equal(calls, 1, "first pass called the formatter");

  // Idempotent: the marked output skips parsing/formatter and returns the same array reference.
  const again = await applyToolCompact(first, {
    config: {},
    registry: countingRegistry,
    cache: new ToolCompactCache(),
  });
  assert.equal(again, first, "a valid marker is idempotent even on a cold cache");
  assert.equal(calls, 1, "a valid marker does not call the formatter again");

  // Clones survive with the marker and a cold cache still recognizes them.
  const clonedMarked = structuredClone(first);
  const cold = await applyToolCompact(clonedMarked, {
    config: {},
    registry: {
      get: () => () => {
        throw new Error("formatter must not run for a valid clone marker");
      },
    },
    cache: new ToolCompactCache(),
  });
  assert.equal(String(cold.find((m) => m.role === "tool")?.content), String(marked.content));

  // Content changed while the marker remained: fingerprint mismatch => re-project.
  const changed = structuredClone(first);
  const changedTool = changed.find((m) => m.role === "tool");
  changedTool.content = JSON.stringify({
    type: "text",
    path: "a.ts",
    content: "omega",
    totalLines: 1,
    startLine: 1,
    endLine: 1,
    truncated: false,
  });
  const reprojected = await applyToolCompact(changed, {
    config: {},
    registry: countingRegistry,
    cache: new ToolCompactCache(),
  });
  const reprojectedTool = reprojected.find((m) => m.role === "tool");
  assert.match(String(reprojectedTool.content), /omega/, "changed content is re-projected");
  assert.equal(calls, 2, "the formatter ran again for the changed content");
  assert.notEqual(
    reprojectedTool.metadata?.tanstack?.codentToolCompact?.contentFingerprint,
    provenance.contentFingerprint,
    "the marker fingerprint is refreshed"
  );
}

// ---------------------------------------------------------------------------
// A JSON-shaped STRING projection must not be re-parsed as a raw payload when
// a valid marker is present on clone/cold cache (the exact case the marker exists for).
// ---------------------------------------------------------------------------
{
  const jsonStringTool = defineServerTool({
    name: "json_string_probe",
    description: "returns a JSON-looking string projection",
    execute: async () => ({ value: 42 }),
    toModelOutput: ({ output }) => JSON.stringify({ projected: output.value }),
  });
  let formatterCalls = 0;
  const registry = {
    get: (name) =>
      name === "json_string_probe"
        ? (args) => {
            formatterCalls += 1;
            return getToolMetadata(jsonStringTool).toModelOutput(args);
          }
        : undefined,
  };
  const wire = [
    {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "call-json", type: "function", function: { name: "json_string_probe", arguments: "{}" } }],
    },
    { role: "tool", toolCallId: "call-json", content: JSON.stringify({ value: 42 }) },
  ];
  const out = await applyToolCompact(wire, { config: {}, registry, cache: new ToolCompactCache() });
  assert.equal(formatterCalls, 1);
  const projected = out.find((m) => m.role === "tool");
  assert.equal(String(projected.content), JSON.stringify({ projected: 42 }));
  assert.ok(projected.metadata?.tanstack?.codentToolCompact, "string projection carries metadata.tanstack marker");
  const cloned = structuredClone(out);
  const cold = await applyToolCompact(cloned, { config: {}, registry, cache: new ToolCompactCache() });
  assert.equal(formatterCalls, 1, "cold cache clone must not re-parse/re-project a marked JSON string");
  assert.equal(String(cold.find((m) => m.role === "tool")?.content), JSON.stringify({ projected: 42 }));
}

// ---------------------------------------------------------------------------
// A malformed/wrong-version marker is cleaned (other metadata preserved);
// string -> ContentPart[] strips the old marker; toolName is required.
// ---------------------------------------------------------------------------
{
  const assistantCall = (id, name = "custom_probe") => ({
    role: "assistant",
    content: null,
    toolCalls: [{ id, type: "function", function: { name, arguments: "{}" } }],
  });
  const withInvalidMarker = (toolMessage) => ({
    ...toolMessage,
    metadata: {
      tanstack: {
        keepMe: true,
        codentToolCompact: { version: 999, contentFingerprint: "wrong" },
      },
    },
  });
  for (const [label, content] of [
    ["pending", JSON.stringify({ approved: true, pendingExecution: true })],
    ["denied", JSON.stringify({ approved: false })],
  ]) {
    const wire = [
      assistantCall("call-marker-pending"),
      withInvalidMarker({ role: "tool", toolCallId: "call-marker-pending", content }),
    ];
    const out = await applyToolCompact(wire, {
      config: {},
      registry: { get: () => undefined },
      cache: new ToolCompactCache(),
    });
    const tool = out.find((m) => m.role === "tool");
    assert.equal(tool.metadata?.tanstack?.keepMe, true, `${label}: other metadata.tanstack fields survive`);
    assert.equal(
      Object.prototype.hasOwnProperty.call(tool.metadata?.tanstack ?? {}, "codentToolCompact"),
      false,
      `${label}: an invalid marker is stripped`
    );
  }

  // identity branch (no formatter): malformed marker stripped, other fields kept
  const identityWire = [
    assistantCall("call-marker-identity"),
    withInvalidMarker({ role: "tool", toolCallId: "call-marker-identity", content: "plain raw text" }),
  ];
  const identityOut = await applyToolCompact(identityWire, {
    config: {},
    registry: { get: () => undefined },
    cache: new ToolCompactCache(),
  });
  const identityTool = identityOut.find((m) => m.role === "tool");
  assert.equal(identityTool.metadata?.tanstack?.keepMe, true);
  assert.equal(
    Object.prototype.hasOwnProperty.call(identityTool.metadata?.tanstack ?? {}, "codentToolCompact"),
    false,
    "identity branch strips a malformed marker"
  );
  assert.equal(identityTool.content, "plain raw text");

  // string -> ContentPart[]: the previous string marker must not survive on the array projection
  const arrayTool = defineServerTool({
    name: "array_probe",
    description: "projects to content parts",
    execute: async () => ({ ok: true }),
    toModelOutput: () => [{ type: "text", content: "projected array" }],
  });
  const arrayWire = [
    assistantCall("call-array", "array_probe"),
    {
      role: "tool",
      toolCallId: "call-array",
      content: JSON.stringify({ ok: true }),
      metadata: {
        tanstack: {
          keepMe: true,
          // valid shape, stale fingerprint: projection runs and changes the content to an array
          codentToolCompact: { version: 1, contentFingerprint: "stale" },
        },
      },
    },
  ];
  const arrayOut = await applyToolCompact(arrayWire, {
    config: {},
    registry: { get: (name) => (name === "array_probe" ? getToolMetadata(arrayTool)?.toModelOutput : undefined) },
    cache: new ToolCompactCache(),
  });
  const arrayToolMsg = arrayOut.find((m) => m.role === "tool");
  assert.ok(Array.isArray(arrayToolMsg.content));
  assert.equal(arrayToolMsg.metadata?.tanstack?.keepMe, true);
  assert.equal(
    Object.prototype.hasOwnProperty.call(arrayToolMsg.metadata?.tanstack ?? {}, "codentToolCompact"),
    false,
    "a string -> ContentPart[] projection strips the old string marker"
  );

  assert.throws(
    () => toolCompactCacheKey("call-id", 0, "content"),
    /toolName/,
    "toolCompactCacheKey requires toolName"
  );
  assert.throws(() => toolCompactCacheKey("call-id", 0, "content", ""), /toolName/, "an empty toolName is refused");
  assert.notEqual(
    toolCompactCacheKey("call-id", 0, "content", "a"),
    toolCompactCacheKey("call-id", 0, "content", "b"),
    "the tool name is always part of the key"
  );
}

// An anomalous provider response can carry an empty tool name; the wire must not throw inside
// tool-compact (which would fail `onConfig` and every subsequent model call).
{
  const emptyNameWire = [
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-empty-name", type: "function", function: { name: "", arguments: "{}" } }],
    },
    {
      role: "tool",
      toolCallId: "call-empty-name",
      content: JSON.stringify({ ok: true }),
    },
  ];
  const out = await applyToolCompact(emptyNameWire, {
    config: {},
    registry: { get: () => undefined },
    cache: new ToolCompactCache(),
  });
  const toolMsg = out.find((message) => message.role === "tool");
  assert.ok(toolMsg, "the tool result survives an empty provider tool name");
  assert.equal(toolMsg.content, JSON.stringify({ ok: true }), "and is passed through without a formatter");
}

console.log("tool-compact validation passed");
