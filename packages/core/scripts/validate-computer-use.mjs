/* eslint-disable max-lines -- one conformance suite for the computer-use contract (two-tool split, screenshot projection/zoom, action schema + dispatch, batch preflight, screenshot budget). The sections share the fake driver and extension harness; splitting them would duplicate that fixture and make the cases order-dependent. */
/**
 * Computer use: the extension is provider-agnostic (tool call + vision) and its boundary is
 * `CoreEnv.computer`, so the whole contract is testable with a fake driver — no display, no native
 * addon, which is exactly why this runs in CI where `@codent/node` can only degrade.
 *
 * What is asserted, and why each one is worth a guard:
 * - **Read and write are two tools.** `needsApproval` is a static boolean in the SDK and in core's
 *   approval registry, so a single mixed tool could only be all-free or all-prompted. If someone
 *   merges them back, "looking is free, acting asks" silently becomes "everything asks" (or worse,
 *   "everything is free") — the one property of this extension a user cannot see until it is too
 *   late.
 * - **The action tool is `edits`.** That is what makes plan mode withhold it; a display-only change
 *   to the category is a capability boundary (`validate:plan-tool-boundary` says so too).
 * - **`toModelOutput` is idempotent.** A re-projection handed its own content part array must pass
 *   it through; reading fields off it would put `undefined` on the wire.
 * - **Screenshot history is capped** on both content encodings (array and TanStack's JSON string),
 *   and stripped entirely for a model without vision.
 *
 * Run: pnpm --filter @codent/core run validate:computer-use
 */

import { chat } from "@tanstack/ai";
import { createAnthropicChat } from "@tanstack/ai-anthropic";
import { resolveComputerUseTool as resolveOpenAIComputerUse } from "@tanstack/openai-base";
import assert from "node:assert/strict";

import {
  isUnsupportedNativeToolTypeError,
  prepareComputerTools,
  supportsNativeResponsesComputerUse,
  ResponsesTextAdapter,
  COMPUTER_ACTIONS,
  COMPUTER_ACTION_TOOL,
  COMPUTER_SCREENSHOT_TOOL,
  SCREENSHOT_MARKER,
  capScreenshotHistory,
  createComputerUseExtension,
} from "../dist/dev.mjs";

// ============================================================================
// Fakes
// ============================================================================

/** A screen the size of a laptop, in the model's coordinate space. */
const DISPLAY = { width: 1280, height: 800 };
/** Opaque bytes: the extension never decodes them, it only encodes and hands them on. */
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);

function fakeComputer(overrides = {}) {
  const calls = [];
  const computer = {
    display: DISPLAY,
    environment: "linux",
    capabilities: { zoom: true, cursorPosition: true },
    screenshot: async () => {
      calls.push(["screenshot"]);
      return PNG_BYTES;
    },
    zoom: async (region) => {
      calls.push(["zoom", region]);
      return PNG_BYTES;
    },
    cursorPosition: async () => ({ x: 10, y: 20 }),
    click: async (x, y, options) => calls.push(["click", x, y, options?.button, options?.count]),
    move: async (x, y) => calls.push(["move", x, y]),
    mouseDown: async (button) => calls.push(["mouseDown", button]),
    mouseUp: async (button) => calls.push(["mouseUp", button]),
    scroll: async (x, y, deltaX, deltaY) => calls.push(["scroll", x, y, deltaX, deltaY]),
    keyDown: async (key) => calls.push(["keyDown", key]),
    keyUp: async (key) => calls.push(["keyUp", key]),
    press: async (keys) => calls.push(["press", keys]),
    type: async (text) => calls.push(["type", text]),
    ...overrides,
  };
  return { computer, calls };
}

/** The narrow slice of `ExtensionContext` the extension touches. */
function activate(computer, config, envOverrides = {}) {
  const tools = new Map();
  let transformer;
  /**
   * The `maxWidth` requested from the host's image codec, in call order.
   *
   * Recorded even though the fake returns `null` (no codec): the REQUESTED width is what decides
   * the image's density, and it is the one thing the extension controls.
   */
  const resizes = [];
  const ctx = {
    agentId: "computer-test",
    events: { observe: () => () => {} },
    coreEnv: {
      rootPath: "/tmp",
      base64Encode: (bytes) => Buffer.from(bytes).toString("base64"),
      async resizeImage(_bytes, options = {}) {
        resizes.push(options.maxWidth);
        return null; // no codec: exercise the PNG fallback path
      },
      ...envOverrides,
    },
    registerTool: (definition) => {
      tools.set(definition.name, definition);
      return () => tools.delete(definition.name);
    },
    registerMessageTransformer: (fn) => {
      transformer = fn;
      return () => {};
    },
  };
  const api = createComputerUseExtension(computer, config);
  api.activate(ctx);
  return { api, tools, transformer: () => transformer, resizes };
}

const OPTS = { toolCallId: "call_1", abortSignal: undefined };

// ============================================================================
// Registration: identity, read/write split, plan-mode boundary
// ============================================================================

{
  const { computer } = fakeComputer();
  const { api, tools } = activate(computer, { settleMs: 0 });

  assert.equal(api.id, "codent-computer-use");
  assert.equal(api.order, -100, "a built-in declares BUILTIN_EXTENSION_ORDER");
  assert.deepEqual([...tools.keys()].sort(), [COMPUTER_ACTION_TOOL, COMPUTER_SCREENSHOT_TOOL].sort());

  const read = tools.get(COMPUTER_SCREENSHOT_TOOL);
  const write = tools.get(COMPUTER_ACTION_TOOL);

  assert.equal(read.needsApproval, undefined, "looking at the screen must not require approval");
  assert.equal(write.needsApproval, true, "acting on the screen must require approval");
  assert.equal(read.present.category, "reads");
  assert.equal(write.present.category, "edits", "`edits` is what withholds the write tool in plan mode");
  assert.equal(read.present.keepRow, true, "a screenshot row carries its whole result");
  assert.ok(read.description.includes(`${DISPLAY.width}x${DISPLAY.height}`), "the model is told the space");
  assert.ok(write.description.includes(`${DISPLAY.width}x${DISPLAY.height}`));

  // The description must not claim the attachment is unscaled: a provider may downscale it (a
  // measured session saw 1280x800 arrive as 1024x640), and every result states the conversion rule.
  // "Exactly the size of the screenshots you see" made the tool contradict its own result, and the
  // model alternated between the two coordinate spaces.
  for (const tool of [read, write]) {
    assert.equal(/exactly the size of the screenshots/.test(tool.description), false, "no unscaled-image claim");
    assert.ok(tool.description.includes("multiply what you measure by declared / seen"), "the scaling rule is stated");
    // The DIRECTION is the rule: a 1024-wide image of a 1280-wide screen needs ×1.25 (declared /
    // seen). The inverse (seen / declared, 0.8) landed the model 20% short — that is the bug this
    // wording replaced, so a future "clarification" must not restore it.
    assert.equal(tool.description.includes("seen / declared"), false, "the ratio is not inverted");
  }
  // There is no open_app action, so the description must not point at one — and it must name a
  // launcher the platform actually has (Meta alone opens nothing on macOS).
  assert.equal(write.description.includes("do that here"), false, "no pointer at a capability the tool lacks");
  assert.ok(write.description.includes("launcher"), "the model is given a way to open an app");
  assert.ok(write.description.includes("Cmd+Space on macOS"), "…that exists on macOS");
  assert.deepEqual(
    write.metadata,
    {
      __kind: "computer_use",
      display: DISPLAY,
      environment: "linux",
      capabilities: { zoom: true, cursorPosition: true },
    },
    "the write tool carries TanStack's portable native-computer marker"
  );

  // The action schema is the model-facing contract; a dropped action is a capability loss.
  for (const action of COMPUTER_ACTIONS) {
    assert.equal(
      write.inputSchema.safeParse({ actions: [{ action }] }).success,
      true,
      `the schema accepts "${action}"`
    );
  }
  assert.equal(write.inputSchema.safeParse({ actions: [{ action: "teleport" }] }).success, false);
}

// ============================================================================
// Native provider input: adapters keep our execute function, but replace the wire shape
// ============================================================================

{
  const { computer, calls } = fakeComputer();
  const { tools } = activate(computer, { settleMs: 0 });
  const write = tools.get(COMPUTER_ACTION_TOOL);

  await write.execute({ action: { type: "click", x: 12, y: 34, button: "left" } }, OPTS);
  await write.execute({ action: { type: "keypress", keys: ["CTRL", "A"] } }, OPTS);
  await write.execute({ action: "left_click", coordinate: [56, 78] }, OPTS);
  await write.execute({ action: "key", text: "CTRL+S" }, OPTS);
  await write.execute({ action: "scroll", coordinate: [60, 80], scroll_direction: "up", scroll_amount: 2 }, OPTS);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "click").map(([, x, y]) => [x, y]),
    [
      [12, 34],
      [56, 78],
    ],
    "native OpenAI and Anthropic click calls normalize into the portable dispatcher"
  );
  assert.ok(calls.some(([kind, keys]) => kind === "press" && keys.join("+") === "Control+A"));
  assert.ok(calls.some(([kind, keys]) => kind === "press" && keys.join("+") === "Control+S"));
  assert.ok(calls.some(([kind, , , , deltaY]) => kind === "scroll" && deltaY === -200));
  await assert.rejects(
    write.execute({ action: { type: "unsupported" } }, OPTS),
    /Unsupported native computer action/,
    "an unrecognized provider action must fail before touching the desktop"
  );

  const openAI = resolveOpenAIComputerUse(write);
  assert.equal(openAI.metadata.__kind, "openai.computer_use");
  assert.equal(openAI.execute, write.execute, "the adapter must preserve Codent's approved executor");
  const before = calls.length;
  for (const checks of [[{ id: "safety_1", message: "Confirm sensitive action" }], "invalid", null]) {
    await assert.rejects(
      write.execute({ action: { type: "click", x: 1, y: 1 }, pending_safety_checks: checks }, OPTS),
      /safety checks require explicit acknowledgement/
    );
  }
  assert.equal(calls.length, before, "unacknowledged safety checks must not touch the device");
  await write.execute(
    {
      actions: [
        { type: "click", x: 90, y: 91 },
        { type: "type", text: "hello" },
      ],
    },
    OPTS
  );
  assert.ok(calls.some(([kind, text]) => kind === "type" && text === "hello"));
  await write.execute(
    {
      action: {
        type: "drag",
        path: [
          { x: 1, y: 2 },
          { x: 5, y: 8 },
          { x: 9, y: 3 },
        ],
      },
    },
    OPTS
  );
  assert.ok(calls.some(([kind, x, y]) => kind === "move" && x === 5 && y === 8));
  assert.ok(calls.some(([kind, x, y]) => kind === "move" && x === 9 && y === 3));
  await write.execute({ action: "left_click" }, OPTS);
  assert.ok(calls.some(([kind, x, y]) => kind === "click" && x === 10 && y === 20));
  await write.execute({ action: "zoom", region: [10, 20, 50, 80] }, OPTS);
  assert.ok(calls.some(([kind, region]) => kind === "zoom" && region.x === 10 && region.width === 40));
  await write.execute({ action: { type: "click", x: 10, y: 20, keys: ["CTRL"] } }, OPTS);
  assert.ok(calls.some(([kind, key]) => kind === "keyDown" && key === "Control"));
  const beforeInvalid = calls.length;
  await assert.rejects(
    write.execute({ action: { type: "click", x: 1, y: 2, button: "invalid" } }, OPTS),
    /Unsupported native mouse button/
  );
  await assert.rejects(
    write.execute(
      {
        action: {
          type: "drag",
          path: [
            { x: 1, y: 2 },
            { x: Infinity, y: 3 },
          ],
        },
      },
      OPTS
    ),
    /finite x/
  );
  assert.equal(calls.length, beforeInvalid, "malformed native actions must fail before desktop input");
}

{
  const { computer, calls } = fakeComputer({
    cursorPosition: async () => {
      throw new Error("cursor unavailable");
    },
  });
  const write = activate(computer, { settleMs: 0 }).tools.get(COMPUTER_ACTION_TOOL);
  await write.execute({ action: { type: "click", x: 1, y: 2, keys: null, button: "wheel" } }, OPTS);
  assert.ok(calls.some(([kind, , , button]) => kind === "click" && button === "middle"));
  await write.execute({ action: "key", text: "a", repeat: 3 }, OPTS);
  assert.equal(calls.filter(([kind, keys]) => kind === "press" && keys.join() === "a").length, 3);
  await write.execute({ action: "type", text: "hello" }, OPTS);
  await write.execute({ action: "wait", duration: 0 }, OPTS);
  await write.execute({ action: "left_click_drag", start_coordinate: [1, 2], coordinate: [3, 4], text: "ctrl" }, OPTS);
  assert.ok(calls.some(([kind, key]) => kind === "keyDown" && key === "Control"));
  assert.ok(calls.some(([kind, key]) => kind === "keyUp" && key === "Control"));
  const before = calls.length;
  await assert.rejects(
    write.execute(
      {
        actions: [
          {
            action: "drag",
            x: 1,
            y: 2,
            to_x: 3,
            to_y: 4,
            path: [
              { x: 1, y: 2 },
              { x: 500, y: 400 },
            ],
          },
        ],
      },
      OPTS
    ),
    /endpoints must match/
  );
  assert.equal(calls.length, before);
  const output = await write.execute(
    {
      actions: [
        {
          action: "drag",
          x: 1,
          y: 2,
          to_x: 3,
          to_y: 4,
          path: [
            { x: 1, y: 2 },
            { x: 3, y: 4 },
          ],
        },
      ],
    },
    OPTS
  );
  assert.doesNotMatch(output.summary, /does not use path/);
}

// Exercise the installed adapters, including their native tool mapping and call parsing.
// All transport traffic stays inside these in-memory fetch implementations.
{
  const { computer, calls } = fakeComputer();
  const write = activate(computer, { settleMs: 0 }).tools.get(COMPUTER_ACTION_TOOL);
  const requests = [];
  const sse = (events) =>
    new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  const fetchFor = (events) => async (_input, init) => {
    requests.push(JSON.parse(init.body));
    return sse(events);
  };
  const model = "claude-opus-4-6";
  const anthropic = createAnthropicChat(model, "test-key", {
    fetch: fetchFor([
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model,
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "call_anthropic", name: "computer", input: {} },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify({ action: "left_click", coordinate: [12, 34] }),
        },
      },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]),
  });
  const item = {
    type: "computer_call",
    id: "item_1",
    call_id: "call_openai",
    actions: [{ type: "click", x: 12, y: 34 }],
    pending_safety_checks: [],
    status: "completed",
  };
  const fetch = fetchFor([
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item] } },
  ]);
  const responses = new ResponsesTextAdapter({ apiKey: "test-key", fetch }, "gpt-5.4");
  const fallbackTools = prepareComputerTools([write], "anthropic", "custom-claude-alias");
  assert.equal(fallbackTools[0].inputSchema, write.inputSchema);
  assert.equal(fallbackTools[0].metadata.__kind, undefined);
  assert.equal(prepareComputerTools([write], "chat-completions", "gpt-5")[0].inputSchema, write.inputSchema);
  assert.equal(
    prepareComputerTools([write], "responses", "gpt-5.4")[0].metadata.__kind,
    undefined,
    "Responses defaults to the portable function tool unless capability says native"
  );
  assert.equal(
    supportsNativeResponsesComputerUse({
      style: "responses",
      model: "gpt-5.4",
      baseURL: "https://api.openai.com/v1",
    }),
    true,
    "official OpenAI Responses + GA gpt-5.4 enables native computer use"
  );
  assert.equal(
    isUnsupportedNativeToolTypeError(new Error("400 unsupported_tool_type for computer")),
    true,
    "provider code/message identifies an unsupported hosted tool type"
  );
  assert.equal(
    isUnsupportedNativeToolTypeError({ error: { message: "Tool type 'computer' is not supported" } }),
    true,
    "prose naming the computer tool type as unsupported triggers fallback"
  );
  assert.equal(
    isUnsupportedNativeToolTypeError(new Error("Invalid arguments for computer tool")),
    false,
    "argument validation errors must not be mistaken for an unsupported tool type"
  );
  assert.equal(
    isUnsupportedNativeToolTypeError({ error: { message: "invalid tool call for computer" } }),
    false,
    "invalid tool-call errors must not be mistaken for an unsupported tool type"
  );
  for (const [label, input, expected] of [
    [
      "official OpenAI older model",
      { style: "responses", model: "gpt-5.3", baseURL: "https://api.openai.com/v1" },
      false,
    ],
    [
      "official OpenAI nano model",
      { style: "responses", model: "gpt-5.4-nano", baseURL: "https://api.openai.com/v1" },
      false,
    ],
    [
      "custom proxy with a GA model name",
      { style: "responses", model: "gpt-5.4", baseURL: "https://proxy.example.com/v1" },
      false,
    ],
    [
      "explicit opt-in on a custom proxy",
      {
        style: "responses",
        model: "gpt-5.4",
        baseURL: "https://proxy.example.com/v1",
        modelInfo: { supportsComputerUse: true },
      },
      true,
    ],
    [
      "explicit opt-out on official OpenAI",
      {
        style: "responses",
        model: "gpt-5.4",
        baseURL: "https://api.openai.com/v1",
        modelInfo: { supportsComputerUse: false },
      },
      false,
    ],
  ]) {
    assert.equal(supportsNativeResponsesComputerUse(input), expected, `native computer gating: ${label}`);
  }
  const aliasAdapter = createAnthropicChat("custom-claude-alias", "test-key", {
    fetch: fetchFor([
      {
        type: "message_start",
        message: {
          id: "alias",
          type: "message",
          role: "assistant",
          model: "custom-claude-alias",
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } },
      { type: "message_stop" },
    ]),
  });
  const beforeAlias = requests.length;
  for await (const chunk of chat({
    threadId: "alias-fallback",
    adapter: aliasAdapter,
    messages: [{ role: "user", content: "Hello" }],
    tools: fallbackTools,
  }))
    void chunk;
  assert.equal(requests.length, beforeAlias + 1, "unknown Anthropic model must still reach transport");
  assert.equal(requests.at(-1).tools.find((tool) => tool.name === "computer").type, "custom");
  assert.equal(calls.length, 0);
  for (const [adapter, expectedType, expectedInput] of [
    [anthropic, "computer_20251124", { action: "left_click", coordinate: [12, 34] }],
    [responses, "computer", { actions: item.actions, pending_safety_checks: [] }],
  ]) {
    const chunks = [];
    for await (const chunk of chat({
      threadId: "native-computer-test",
      adapter,
      messages: [{ role: "user", content: "Click" }],
      tools: prepareComputerTools([write], adapter === responses ? "responses" : "anthropic", adapter.model, {
        nativeResponses: true,
      }),
    }))
      chunks.push(chunk);
    const request = requests.at(-1);
    assert.ok(
      request.tools.some((tool) => tool.type.startsWith("computer")),
      JSON.stringify(request.tools)
    );
    assert.equal(request.tools.find((tool) => tool.type.startsWith("computer")).type, expectedType);
    const snapshot = chunks.findLast((chunk) => chunk.type === "MESSAGES_SNAPSHOT");
    const call = snapshot?.messages.flatMap((message) => message.toolCalls ?? [])[0];
    assert.ok(call, "the real adapter must produce a persisted tool call");
    assert.deepEqual(JSON.parse(call.function.arguments), expectedInput);
    const finished = chunks.findLast((chunk) => chunk.type === "RUN_FINISHED");
    assert.equal(finished?.outcome?.type, "interrupt");
    assert.equal(finished.outcome.interrupts[0].toolCallId, call.id);
    assert.equal(calls.length, 0, "native calls cannot operate the device before approval");

    const stoppedAdapter = {
      kind: "text",
      name: "stopped",
      model: "test",
      "~types": {},
      async *chatStream() {
        yield { type: "RUN_FINISHED", finishReason: "stop" };
      },
    };
    for await (const chunk of chat({
      threadId: "native-computer-test",
      adapter: stoppedAdapter,
      messages: snapshot.messages,
      tools: prepareComputerTools([write], adapter === responses ? "responses" : "anthropic", adapter.model, {
        nativeResponses: true,
      }),
      middleware: [
        {
          name: "approved-native-call",
          onConfig: () => ({ resumeToolState: { approvals: new Map([[call.id, true]]) } }),
        },
      ],
    }))
      void chunk;
    assert.ok(
      calls.some(([kind, x, y]) => kind === "click" && x === 12 && y === 34),
      "an approved native call reaches CoreEnv"
    );
    calls.length = 0;
    const content = write.toModelOutput({
      output: {
        summary: "screen",
        display: DISPLAY,
        environment: "linux",
        base64: Buffer.from(PNG_BYTES).toString("base64"),
        mimeType: "image/png",
      },
    });
    for await (const chunk of chat({
      threadId: "native-computer-replay",
      adapter,
      messages: [...snapshot.messages, { role: "tool", toolCallId: call.id, content }],
      tools: prepareComputerTools([write], adapter === responses ? "responses" : "anthropic", adapter.model, {
        nativeResponses: true,
      }),
    }))
      void chunk;
    const replay = requests.at(-1);
    if (adapter === responses) {
      const result = replay.input.find((entry) => entry.type === "computer_call_output");
      assert.equal(result?.call_id, call.id);
      assert.equal(result.output.type, "computer_screenshot");
      assert.ok(result.output.image_url.endsWith(Buffer.from(PNG_BYTES).toString("base64")));
      const owner = snapshot.messages.find((message) => message.toolCalls?.some((entry) => entry.id === call.id));
      const nativeMetadata = owner.metadata.tanstack.toolCallMetadata[call.id];
      const history = [];
      for (let index = 0; index < 5; index++) {
        const id = `history_${index}`;
        history.push({
          role: "assistant",
          content: "",
          toolCalls: [{ ...call, id, metadata: { ...nativeMetadata, itemId: `item_history_${index}` } }],
        });
        history.push({ role: "tool", toolCallId: id, content: index % 2 ? JSON.stringify(content) : content });
      }
      history.push({ role: "tool", toolCallId: "ordinary_screenshot", content });
      const durable = JSON.stringify(history);
      const projected = capScreenshotHistory(history, 3, true);
      const replayHistory = async (messages) => {
        const before = requests.length;
        for await (const chunk of chat({
          threadId: "native-history",
          adapter,
          messages,
          tools: prepareComputerTools([write], "responses", adapter.model, { nativeResponses: true }),
        }))
          void chunk;
        assert.equal(requests.length, before + 1, "history must reach the actual SDK transport");
        return requests.at(-1).input;
      };
      const wire = await replayHistory(projected);
      assert.equal(wire.filter((entry) => entry.type === "computer_call").length, 2);
      assert.equal(wire.filter((entry) => entry.type === "computer_call_output").length, 2);
      assert.match(JSON.stringify(wire), /Do not repeat them automatically/);
      assert.match(JSON.stringify(wire), /Recorded call/);
      assert.equal(JSON.stringify(history), durable, "wire repair cannot mutate durable history");
      const insertion = { type: "reasoning", id: "reasoning_after_pruned_history", summary: [] };
      const reasoningWire = responses.convertMessagesToInput(
        [...projected, { role: "assistant", content: "Following answer" }],
        responses.model,
        new Map([[projected.length, [insertion]]])
      );
      const insertionIndex = reasoningWire.findIndex((entry) => entry.id === insertion.id);
      assert.ok(insertionIndex >= 0);
      assert.match(JSON.stringify(reasoningWire[insertionIndex + 1]), /Following answer/);
      const failedDevice = fakeComputer({
        screenshot: async () => {
          throw new Error("capture failed");
        },
      });
      const failedWrite = activate(failedDevice.computer, { settleMs: 0 }).tools.get(COMPUTER_ACTION_TOOL);
      const failedResult = await failedWrite.execute(expectedInput, OPTS);
      assert.equal(failedDevice.calls.filter(([kind]) => kind === "click").length, 1);
      assert.equal(failedResult.base64, undefined);
      const failedWire = await replayHistory([
        ...snapshot.messages,
        { role: "tool", toolCallId: call.id, content: failedWrite.toModelOutput({ output: failedResult }) },
      ]);
      assert.equal(failedWire.filter((entry) => entry.type.startsWith("computer_call")).length, 0);
      assert.match(JSON.stringify(failedWire), /may already have executed/);
      for (const error of ["Approval denied", "Invalid input"]) {
        const mixedCall = { ...call, id: "ordinary", function: { name: "ordinary", arguments: "{}" }, metadata: {} };
        const mixed = await replayHistory([
          { ...owner, toolCalls: [call, mixedCall] },
          { role: "tool", toolCallId: call.id, content: "Failed", error },
          { role: "tool", toolCallId: "ordinary", content: "ordinary result" },
        ]);
        const ordinaryResults = mixed.filter(
          (entry) => entry.type === "function_call_output" && entry.call_id === "ordinary"
        );
        assert.equal(ordinaryResults.length, 1, "parallel results must never be duplicated by SDK replay repair");
        assert.equal(ordinaryResults[0].output, "ordinary result");
        assert.match(JSON.stringify(mixed), new RegExp(error));
      }
      for (const encoded of [false, true]) {
        const media = "UNIQUE_PRIVATE_SCREENSHOT_BYTES";
        const errorContent = [
          { type: "text", content: "Failed capture" },
          { type: "image", source: { type: "data", mimeType: "image/png", value: media } },
        ];
        const wireError = await replayHistory([
          owner,
          {
            role: "tool",
            toolCallId: call.id,
            content: encoded ? JSON.stringify(errorContent) : errorContent,
            error: "capture unavailable",
          },
        ]);
        assert.doesNotMatch(JSON.stringify(wireError), new RegExp(media));
        assert.match(JSON.stringify(wireError), /capture unavailable/);
        const repairedImages = [{ type: "image", source: { type: "url", value: "" } }, ...content];
        const imagesWire = await replayHistory([
          owner,
          { role: "tool", toolCallId: call.id, content: encoded ? JSON.stringify(repairedImages) : repairedImages },
        ]);
        assert.ok(
          imagesWire
            .find((entry) => entry.type === "computer_call_output")
            .output.image_url.endsWith(Buffer.from(PNG_BYTES).toString("base64"))
        );
      }
      const secondCall = {
        ...call,
        id: "second_computer",
        metadata: { ...nativeMetadata, itemId: "item_second_computer" },
      };
      const parallel = await replayHistory([
        { ...owner, toolCalls: [call, secondCall] },
        { role: "tool", toolCallId: call.id, content: "observation unavailable" },
        { role: "tool", toolCallId: secondCall.id, content },
      ]);
      assert.equal(parallel.filter((entry) => entry.type === "computer_call_output").length, 1);
      assert.equal(parallel.find((entry) => entry.type === "computer_call_output").call_id, secondCall.id);
    } else {
      const result = replay.messages
        .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .find((entry) => entry.type === "tool_result");
      assert.equal(result?.tool_use_id, call.id);
      assert.ok(result.content.some((entry) => entry.type === "image"));
    }
    assert.equal(calls.length, 0, "replaying tool results must not repeat device actions");
  }
}

// ============================================================================
// Screenshot tool: output shape, model projection, idempotency
// ============================================================================

{
  const { computer, calls } = fakeComputer();
  const { tools, resizes } = activate(computer, { settleMs: 0 });
  const read = tools.get(COMPUTER_SCREENSHOT_TOOL);

  const output = await read.execute({}, OPTS);
  assert.deepEqual(calls, [["screenshot"]]);
  assert.equal(output.base64, Buffer.from(PNG_BYTES).toString("base64"));
  assert.equal(output.mimeType, "image/png", "no resizeImage ⇒ the raw PNG is sent as-is");
  assert.equal(output.summary, "screen 1280x800 · pointer 10,20");
  assert.deepEqual(output.display, DISPLAY);
  assert.equal(read.present.text(output), output.summary);
  assert.equal(resizes.at(-1), DISPLAY.width, "a full screenshot is capped at the display width");

  const parts = read.toModelOutput({ output });
  assert.ok(Array.isArray(parts), "the projection is content parts");
  assert.ok(parts[0].content.startsWith(SCREENSHOT_MARKER), "the text part is marker-prefixed");
  assert.ok(parts[0].content.includes("1280x800"), "every result restates the coordinate space");
  assert.equal(parts[1].type, "image");
  assert.equal(parts[1].source.value, output.base64);

  // A re-projection is handed its own output (compaction, remote hosts, restart) — pass it through.
  assert.equal(read.toModelOutput({ output: parts }), parts);

  // A failed capture is a failed call, not an empty screen.
  const { computer: blind } = fakeComputer({ screenshot: async () => null });
  const blindTools = activate(blind, { settleMs: 0 }).tools;
  await assert.rejects(() => blindTools.get(COMPUTER_SCREENSHOT_TOOL).execute({}, OPTS), /could not be captured/);

  // An ACTION whose follow-up capture fails still returns its summary; the projection must say that no
  // screenshot is attached instead of describing a frame the model cannot see (and must not carry the
  // screenshot marker, which would make the history cap count it).
  const { computer: blindAction } = fakeComputer({ screenshot: async () => null });
  const blindWrite = activate(blindAction, { settleMs: 0 }).tools.get(COMPUTER_ACTION_TOOL);
  const blindOutput = await blindWrite.execute({ actions: [{ action: "click", x: 1, y: 1 }] }, OPTS);
  assert.equal(blindOutput.base64, undefined, "no image bytes");
  const blindParts = blindWrite.toModelOutput({ output: blindOutput });
  assert.equal(
    blindParts.some((part) => part.type === "image"),
    false
  );
  assert.match(blindParts[0].content, /click 1,1 left/);
  assert.match(blindParts[0].content, /No screenshot is attached to this result/);
  assert.equal(blindParts[0].content.includes(SCREENSHOT_MARKER), false, "not a screenshot for the history cap");

  // Zoom goes through the host's region capture and reports the region, not the screen.
  const zoomed = await read.execute({ zoom: { x: 0, y: 0, width: 320, height: 200 } }, OPTS);
  assert.deepEqual(calls.at(-1), ["zoom", { x: 0, y: 0, width: 320, height: 200 }]);
  assert.equal(zoomed.summary, "screen region 320x200 · pointer 10,20");
  assert.deepEqual(zoomed.region, { x: 0, y: 0, width: 320, height: 200 }, "the region travels with the result");
  // The codec cap is `MAX_ZOOM_WIDTH` (1568), NOT the region's width: the host's resize never
  // enlarges, so capping a zoom at `region.width` (a DISPLAY-space number) re-encoded the driver's
  // native-resolution crop back to display density — the model got a plain crop, labelled
  // "MAGNIFIED", and the whole zoom feature did nothing on a host that owns an image codec.
  assert.equal(resizes.at(-1), 1568, "a zoom keeps the host's native resolution; only the MAX_ZOOM_WIDTH cap applies");

  // Unmeasurable bytes (this fake returns an 8-byte header) must NOT be assumed to be 1:1: the host
  // may have magnified, so the conservative "do not use this image's pixels" rule is the only honest
  // one. A measurable 1:1 crop and the JPEG codec path are asserted below.
  const zoomParts = read.toModelOutput({ output: zoomed });
  assert.equal(zoomed.image, undefined, "unmeasurable bytes carry no size claim");
  assert.equal(zoomed.scale, undefined);
  assert.ok(
    zoomParts[0].content.includes("Do NOT use this image's own pixels"),
    "…and the text falls back to the conservative rule"
  );
  // …and it must NOT name a declared size it does not know: falling back to `display` here would
  // tell the model the crop is 1280x800 and have it multiply by the wrong ratio.
  assert.equal(
    zoomParts[0].content.includes("multiply what you measure by declared / seen"),
    false,
    "an unmeasured crop claims no delivered size"
  );
  assert.ok(zoomParts[0].content.includes("(0,0)-(320,200)"), "…still naming the region in screen space");
  assert.ok(
    read.toModelOutput({ output: output })[0].content.includes("screen pixels with x 0-1279 and y 0-799"),
    "the coordinate space is stated as a half-open range"
  );
  // A provider may downscale the attachment (a measured session saw 1280x800 arrive as 1024x640);
  // the rule is on every result, so the model does not have to discover it by trial and error.
  const fullText = read.toModelOutput({ output: output })[0].content;
  assert.ok(
    fullText.includes("multiply what you measure by declared / seen"),
    "the result states the conversion (declared / seen, not its inverse)"
  );
  assert.ok(fullText.includes("is not 1280x800"), "…naming the size it actually delivered");
  assert.ok(fullText.includes("screen_y = reading_y * 800 / image height"), "…with the y axis as well as x");
  assert.equal(fullText.includes(" band ("), false, "a full screenshot is the screen, not a band of it");
}

// The exact zoom a measured session asked for while aiming at the Dock: 640-710 of an 800-high
// screen is the bottom-center BAND, and it ends at 89% — 11% above the bottom edge. That sentence is
// what the old result lacked; the model read the rect as a label and gave up on zoom.
{
  const { computer } = fakeComputer({ zoom: async () => pngBytes(1568, 157) });
  const { tools } = activate(computer, { settleMs: 0 });
  const read = tools.get(COMPUTER_SCREENSHOT_TOOL);
  const shot = await read.execute({ zoom: { x: 300, y: 640, width: 700, height: 70 } }, OPTS);
  const text = read.toModelOutput({ output: shot })[0].content;
  assert.match(text, /the bottom-center band \(x 23%-78%, y 80%-89% of the screen\)/);
}

// A crop smaller than its region (a capped/oversized-region capture) is SCALED, not "MAGNIFIED 0.7x".
{
  const { computer } = fakeComputer({ zoom: async () => pngBytes(500, 50) });
  const { tools } = activate(computer, { settleMs: 0 });
  const read = tools.get(COMPUTER_SCREENSHOT_TOOL);
  const shot = await read.execute({ zoom: { x: 300, y: 640, width: 700, height: 70 } }, OPTS);
  const text = read.toModelOutput({ output: shot })[0].content;
  assert.match(text, /This is a SCALED view: the image is 500x50 = 0\.71x the screen region/);
  assert.match(text, /screen_x = 300 \+ image_x \* 700 \/ 500/);
}

// A region covering the frame is the screen, not a band that happens to span 0%-100% on both axes.
{
  const { computer } = fakeComputer({ zoom: async () => pngBytes(DISPLAY.width, DISPLAY.height) });
  const { tools } = activate(computer, { settleMs: 0 });
  const read = tools.get(COMPUTER_SCREENSHOT_TOOL);
  const whole = await read.execute({ zoom: { x: 0, y: 0, width: DISPLAY.width, height: DISPLAY.height } }, OPTS);
  assert.match(
    read.toModelOutput({ output: whole })[0].content,
    /the whole screen \(x 0%-100%, y 0%-100%\)/,
    "a full-frame zoom is named as the whole screen"
  );
}

// ============================================================================
// Action tool: dispatch, validation, abort
// ============================================================================

{
  const { computer, calls } = fakeComputer();
  const { tools } = activate(computer, { settleMs: 0 });
  const write = tools.get(COMPUTER_ACTION_TOOL);

  const clicked = await write.execute({ actions: [{ action: "click", x: 10, y: 20 }] }, OPTS);
  assert.deepEqual(calls[0], ["click", 10, 20, "left", 1]);
  assert.equal(clicked.summary, "click 10,20 left — screen 1280x800 · pointer 10,20");
  assert.ok(clicked.base64, "every action returns a fresh screenshot");

  await write.execute({ actions: [{ action: "double_click", x: 5, y: 6, button: "right" }] }, OPTS);
  assert.deepEqual(calls.at(-2), ["click", 5, 6, "right", 2]);

  // Modifiers turn three calls (down / action / up) into one — and they are released after it.
  calls.length = 0;
  const modified = await write.execute(
    { actions: [{ action: "click", x: 7, y: 8, modifiers: ["Control", "Shift"] }] },
    OPTS
  );
  assert.deepEqual(calls.slice(0, 4), [
    ["keyDown", "Control"],
    ["keyDown", "Shift"],
    ["click", 7, 8, "left", 1],
    ["keyUp", "Shift"],
  ]);
  assert.equal(calls.filter(([name]) => name !== "screenshot").at(-1)[0], "keyUp", "the gesture ends with the release");
  // BOTH keys, not just the last one: a predicate that only looks at the final `keyUp` passes while
  // Control stays held — and a stuck Control silently rewrites every keystroke after it.
  assert.deepEqual(
    calls.filter(([name]) => name === "keyUp").map(([, key]) => key),
    ["Shift", "Control"],
    "every held modifier is released, in reverse order"
  );
  assert.ok(modified.summary.startsWith("Control+Shift+click 7,8"), modified.summary);

  // A failing gesture must not leave a modifier held down.
  {
    const { computer: failing, calls: failingCalls } = fakeComputer({
      move: async () => {
        throw new Error("move failed");
      },
    });
    const failingTools = activate(failing, { settleMs: 0 }).tools;
    await assert.rejects(
      () =>
        failingTools
          .get(COMPUTER_ACTION_TOOL)
          .execute({ actions: [{ action: "move", x: 1, y: 1, modifiers: ["Alt"] }] }, OPTS),
      /move failed/
    );
    assert.deepEqual(failingCalls, [
      ["keyDown", "Alt"],
      ["keyUp", "Alt"],
    ]);
  }

  calls.length = 0;
  await write.execute({ actions: [{ action: "drag", x: 1, y: 2, to_x: 30, to_y: 40 }] }, OPTS);
  assert.deepEqual(calls.slice(0, 4), [
    ["move", 1, 2],
    ["mouseDown", "left"],
    ["move", 30, 40],
    ["mouseUp", "left"],
  ]);

  // `steps` interpolates, so a drop target actually sees movement (native DnD ignores a jump).
  calls.length = 0;
  await write.execute({ actions: [{ action: "drag", x: 0, y: 0, to_x: 30, to_y: 0, steps: 3 }] }, OPTS);
  assert.deepEqual(
    calls.filter(([name]) => name === "move").map(([, x, y]) => [x, y]),
    [
      [0, 0],
      [10, 0],
      [20, 0],
      [30, 0],
    ]
  );
  assert.deepEqual(
    calls.filter(([name]) => name !== "screenshot").at(-1),
    ["mouseUp", "left"],
    "the button is released after the path"
  );

  // A host with a real drag event must use it for every step. `mouseDown` + plain `move` is the
  // FALLBACK, and it is the shape that silently fails on a canvas: the application never sees
  // `kCGEventLeftMouseDragged`, so a stroke that reports success leaves no mark. The fake above has
  // no `dragMove`, which is why the assertions above (correctly) see `move`.
  {
    const dragCalls = [];
    const { computer: dragging } = fakeComputer({
      dragMove: async (x, y, button) => dragCalls.push(["dragMove", x, y, button]),
    });
    const dragTools = activate(dragging, { settleMs: 0 }).tools;
    await dragTools
      .get(COMPUTER_ACTION_TOOL)
      .execute({ actions: [{ action: "drag", x: 0, y: 0, to_x: 30, to_y: 0, steps: 3 }] }, OPTS);
    assert.deepEqual(
      dragCalls.filter(([name]) => name === "dragMove"),
      [
        ["dragMove", 10, 0, "left"],
        ["dragMove", 20, 0, "left"],
        ["dragMove", 30, 0, "left"],
      ],
      "every interpolated step is a drag event when the host has one"
    );
  }

  // The same gesture written one action at a time — `mouse_down` → `move` → `mouse_up` — is the
  // hand-built drag, and it fails the same way: the button is what makes a move a DRAG, so `move`
  // consults what the batch is holding instead of always posting a plain move. The hovers around it
  // must stay plain moves, or the pointer would drag wherever it goes.
  {
    const dragCalls = [];
    const { computer: dragging } = fakeComputer({
      dragMove: async (x, y, button) => dragCalls.push(["dragMove", x, y, button]),
    });
    const dragTools = activate(dragging, { settleMs: 0 }).tools;
    await dragTools.get(COMPUTER_ACTION_TOOL).execute(
      {
        actions: [
          { action: "move", x: 5, y: 5 },
          { action: "mouse_down", button: "left" },
          { action: "move", x: 25, y: 5 },
          { action: "mouse_up", button: "left" },
          { action: "move", x: 40, y: 40 },
        ],
      },
      OPTS
    );
    assert.deepEqual(
      dragCalls,
      [["dragMove", 25, 5, "left"]],
      "only the move between mouse_down and mouse_up is a drag event"
    );
  }

  calls.length = 0;
  await write.execute({ actions: [{ action: "type", text: "hello" }] }, OPTS);
  assert.deepEqual(calls[0], ["type", "hello"]);

  calls.length = 0;
  await write.execute({ actions: [{ action: "key", keys: ["Control", "c"] }] }, OPTS);
  assert.deepEqual(calls[0], ["press", ["Control", "c"]]);

  calls.length = 0;
  await write.execute({ actions: [{ action: "scroll", x: 100, y: 100, delta_y: 200 }] }, OPTS);
  assert.deepEqual(calls[0], ["scroll", 100, 100, 0, 200]);

  // mouse_down presses WHERE THE POINTER IS. It used to accept a point ("move there first"), but a
  // strict tool schema (OpenAI) forces every property into `required` — the model could only send
  // x:0,y:0 and every press jumped to the screen origin. A hand-built drag moves first.
  calls.length = 0;
  await write.execute({ actions: [{ action: "mouse_down", x: 4, y: 5 }] }, OPTS);
  assert.deepEqual(
    calls.filter(([name]) => name !== "screenshot"),
    [["mouseDown", "left"]],
    "the coordinates are ignored: pressing never moves the pointer"
  );

  // Validation is the model's error message, so it has to name the missing argument.
  await assert.rejects(() => write.execute({ actions: [{ action: "click" }] }, OPTS), /needs x and y/);

  // A scroll with no delta is a no-op that still costs an approval and a screenshot, and its
  // summary reads as success — refuse it instead of returning "scroll 0,0 at x,y".
  await assert.rejects(
    () => write.execute({ actions: [{ action: "scroll", x: 1, y: 1 }] }, OPTS),
    /non-zero delta_x or delta_y/
  );
  await assert.rejects(
    () => write.execute({ actions: [{ action: "scroll", x: 1, y: 1, delta_x: 0, delta_y: 0 }] }, OPTS),
    /non-zero delta_x or delta_y/
  );
  assert.equal(
    write.inputSchema.safeParse({ actions: [{ action: "scroll", x: 1, y: 1, delta_y: 200 }] }).success,
    true
  );
  await assert.rejects(() => write.execute({ actions: [{ action: "drag", x: 1, y: 2 }] }, OPTS), /needs to_x and to_y/);
  await assert.rejects(() => write.execute({ actions: [{ action: "type", text: "" }] }, OPTS), /needs text/);
  await assert.rejects(() => write.execute({ actions: [{ action: "key" }] }, OPTS), /needs `keys`/);
  await assert.rejects(() => write.execute({}, OPTS), /actions/);

  // A cancelled run must not sit out a wait.
  const aborted = AbortSignal.abort(new Error("cancelled by the user"));
  await assert.rejects(
    () => write.execute({ actions: [{ action: "wait", ms: 5_000 }] }, { ...OPTS, abortSignal: aborted }),
    /cancelled/
  );
}

// ============================================================================
// Batched actions
// ============================================================================

{
  const { computer, calls } = fakeComputer();
  const { tools } = activate(computer, { settleMs: 0 });
  const write = tools.get(COMPUTER_ACTION_TOOL);

  const output = await write.execute(
    {
      actions: [
        { action: "type", text: "search" },
        { action: "key", keys: ["Enter"] },
        { action: "wait", ms: 1 },
      ],
    },
    OPTS
  );

  assert.deepEqual(
    calls.filter(([name]) => name !== "screenshot"),
    [
      ["type", "search"],
      ["press", ["Enter"]],
    ],
    "the batch runs in order"
  );
  assert.equal(
    calls.filter(([name]) => name === "screenshot").length,
    1,
    "a batch costs ONE screenshot — that is the whole point"
  );
  assert.equal(output.summary, 'type "search" → press Enter → wait 1ms — screen 1280x800 · pointer 10,20');

  // `type`/`wait` cannot hold a modifier: they run plain and the summary says what was ignored — the
  // batch as a whole still runs.
  calls.length = 0;
  const mixed = await write.execute(
    {
      actions: [
        { action: "type", text: "hi", modifiers: ["Control"] },
        { action: "click", x: 3, y: 4, modifiers: ["Control"] },
        { action: "wait", ms: 1, modifiers: ["Control"] },
      ],
    },
    OPTS
  );
  assert.deepEqual(
    calls.filter(([name]) => name !== "screenshot"),
    [
      ["type", "hi"],
      ["keyDown", "Control"],
      ["click", 3, 4, "left", 1],
      ["keyUp", "Control"],
    ]
  );
  // The note is per step and names the step: "#1 type ran without Control". The click beside them
  // says "Control+click", so the summary now shows WHERE the modifier went instead of only where it
  // did not — reading it used to suggest no gesture was modified at all.
  assert.match(mixed.summary, /#1 type ran without Control \(type cannot hold modifiers\)/);
  assert.match(mixed.summary, /#3 wait ran without Control \(wait cannot hold modifiers\)/);
  assert.match(mixed.summary, /Control\+click 3,4 left/, "the click that DID hold Control says so");

  // An entry that carries its own modifiers still works (the pointer gesture holds them).
  calls.length = 0;
  await write.execute(
    {
      actions: [
        { action: "click", x: 1, y: 1, modifiers: ["Shift"] },
        { action: "click", x: 2, y: 2, modifiers: ["Shift"] },
      ],
    },
    OPTS
  );
  assert.deepEqual(
    calls.filter(([name]) => name === "keyDown").map(([, key]) => key),
    ["Shift", "Shift"]
  );

  // A `key` chord sends its modifiers WITH the key (the driver turns them into the event's flags) —
  // holding them as separate events typed a literal "a" on macOS.
  calls.length = 0;
  await write.execute({ actions: [{ action: "key", keys: ["a"], modifiers: ["Control"] }] }, OPTS);
  assert.deepEqual(
    calls.filter(([name]) => name !== "screenshot"),
    [["press", ["Control", "a"]]]
  );

  // A payload field the action does not read is NAMED, with the fix. A measured session sent
  // `{"action":"click","keys":["Meta","f"]}` three times: no key was pressed, and the summary said
  // only "click 152,44 left" — so the model kept believing the shortcut had fired.
  calls.length = 0;
  const unusedKeys = await write.execute({ actions: [{ action: "click", x: 1, y: 1, keys: ["Meta", "f"] }] }, OPTS);
  assert.match(unusedKeys.summary, /#1 click does not use keys \(use "key" for keystrokes\)/);
  assert.deepEqual(
    calls.filter(([name]) => name === "press"),
    [],
    "and no key is actually pressed — the note describes what happened, it does not invent it"
  );

  // A coordinate on a `type` is the same class of mistake, and gets the same note without a hint.
  const unusedPoint = await write.execute({ actions: [{ action: "type", text: "hi", x: 5, y: 6 }] }, OPTS);
  assert.match(unusedPoint.summary, /#1 type does not use x\/y/);

  // Fields an action DOES read produce no note at all.
  const clean = await write.execute({ actions: [{ action: "click", x: 2, y: 3, button: "right" }] }, OPTS);
  assert.equal(clean.summary.includes("does not use"), false, clean.summary);

  const click = { action: "click", x: 1, y: 1 };
  assert.deepEqual(Object.keys(write.inputSchema.shape), ["actions"]);
  for (const invalid of [
    {},
    click,
    { action: "click", actions: [click] },
    { modifiers: ["Shift"], actions: [click] },
    { actions: [{}] },
    { actions: Array(13).fill(click) },
  ]) {
    assert.equal(write.inputSchema.safeParse(invalid).success, false);
  }
  assert.equal(write.inputSchema.safeParse({ actions: [] }).success, false);
  assert.equal(write.inputSchema.safeParse({ actions: [{ action: "click", x: 1, y: 1 }] }).success, true);
}

// The three actions the official TanStack tool has and we did not: triple_click, hold_key, repeat.
{
  const { computer, calls } = fakeComputer();
  const { tools } = activate(computer, { settleMs: 0 });
  const write = tools.get(COMPUTER_ACTION_TOOL);

  calls.length = 0;
  await write.execute({ actions: [{ action: "triple_click", x: 5, y: 6 }] }, OPTS);
  assert.deepEqual(
    calls.filter(([name]) => name !== "screenshot"),
    [["click", 5, 6, "left", 3]]
  );

  // `repeat` is one call, N presses of the same chord.
  calls.length = 0;
  const repeated = await write.execute({ actions: [{ action: "key", keys: ["a"], repeat: 3 }] }, OPTS);
  assert.deepEqual(
    calls.filter(([name]) => name !== "screenshot"),
    [
      ["press", ["a"]],
      ["press", ["a"]],
      ["press", ["a"]],
    ]
  );
  assert.match(repeated.summary, /press a ×3/);

  // ...and the presses are SPACED OUT. Posting them back-to-back lets the window server coalesce
  // them (a measured `repeat: 8` Escape arrived as two), so the wall-clock cost of a repeat is part
  // of the contract: N presses must take at least (N-1) gaps.
  {
    const started = Date.now();
    await write.execute({ actions: [{ action: "key", keys: ["Escape"], repeat: 5 }] }, OPTS);
    assert.ok(
      Date.now() - started >= 4 * 12,
      "repeated presses are spaced out, not posted in one burst (which the window server coalesces)"
    );
  }

  // `hold_key` holds for `ms` and always releases — including when the run is cancelled mid-hold.
  calls.length = 0;
  const held = await write.execute({ actions: [{ action: "hold_key", keys: ["Shift"], ms: 1 }] }, OPTS);
  assert.deepEqual(
    calls.filter(([name]) => name !== "screenshot"),
    [
      ["keyDown", "Shift"],
      ["keyUp", "Shift"],
    ]
  );
  assert.match(held.summary, /hold Shift 1ms/);

  calls.length = 0;
  const controller = new AbortController();
  const pending = write.execute(
    { actions: [{ action: "hold_key", keys: ["Shift"], ms: 50 }] },
    { ...OPTS, abortSignal: controller.signal }
  );
  // Let the queued call reach keyDown before cancelling: cancelling before admission must press nothing.
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("cancelled by the user"));
  await assert.rejects(() => pending, /cancelled by the user/);
  await new Promise((resolve) => setImmediate(resolve)); // release finishes inside the device lock
  assert.deepEqual(
    calls.filter(([name]) => name !== "screenshot"),
    [
      ["keyDown", "Shift"],
      ["keyUp", "Shift"],
    ],
    "a cancelled hold still releases the key"
  );

  // A hold is a physical key; an uppercase character is Shift+letter, not one key.
  await assert.rejects(
    () => write.execute({ actions: [{ action: "hold_key", keys: ["A"], ms: 1 }] }, OPTS),
    /holds physical keys, and "A" is Shift\+a/
  );

  // A hold blocks the call like a wait, so it counts toward the batch's time budget.
  await assert.rejects(
    () =>
      write.execute(
        {
          actions: [
            { action: "hold_key", keys: ["Shift"], ms: 10_000 },
            { action: "hold_key", keys: ["Shift"], ms: 10_000 },
            { action: "hold_key", keys: ["Shift"], ms: 10_000 },
          ],
        },
        OPTS
      ),
    /This batch waits 30000ms/
  );
}

// Points outside the display are refused before the OS sees them: an out-of-range click used to
// reach moveMouse(12500,12500) on a 2560-wide screen and land wherever the OS clamped the pointer,
// while the summary still named the requested point.
{
  const { computer, calls } = fakeComputer();
  const { tools } = activate(computer, { settleMs: 0 });
  const write = tools.get(COMPUTER_ACTION_TOOL);

  await assert.rejects(
    () => write.execute({ actions: [{ action: "click", x: 1280, y: 10 }] }, OPTS),
    /"click" point 1280,10 is outside the 1280x800 screen; use x 0-1279, y 0-799/
  );
  await assert.rejects(
    () => write.execute({ actions: [{ action: "drag", x: 1, y: 1, to_x: 1, to_y: 800 }] }, OPTS),
    /"drag" point 1,800 is outside the 1280x800 screen/
  );
  await assert.rejects(
    () => write.execute({ actions: [{ action: "scroll", x: -1, y: 1, delta_y: 10 }] }, OPTS),
    /"scroll" point -1,1 is outside the 1280x800 screen/
  );

  // The last valid pixel is width-1 / height-1.
  calls.length = 0;
  await write.execute({ actions: [{ action: "click", x: 1279, y: 799 }] }, OPTS);
  assert.deepEqual(
    calls.filter(([name]) => name === "click"),
    [["click", 1279, 799, "left", 1]]
  );
}

// A batch is validated BEFORE its first step. A backend validates a key name at the point of the
// call, so a measured batch typed, waited, and only then failed on `Return` — and the model retried
// the whole sequence. Only the host knows its key table, so the check is its optional
// `validatePress`; `keys` also carries the entry's modifiers, which are part of the same chord.
{
  const { computer, calls } = fakeComputer({
    validatePress: (keys) => {
      if (keys.includes("Bogus")) throw new Error('"Bogus" is not a key name this host can press.');
    },
  });
  const { tools } = activate(computer, { settleMs: 0 });
  const write = tools.get(COMPUTER_ACTION_TOOL);

  await assert.rejects(
    () =>
      write.execute(
        {
          actions: [
            { action: "type", text: "search" },
            { action: "wait", ms: 1 },
            { action: "key", keys: ["Bogus"] },
          ],
        },
        OPTS
      ),
    /Action #3 of 3 \(key\) would fail: "Bogus" is not a key name/
  );
  assert.deepEqual(
    calls.filter(([name]) => name !== "screenshot"),
    [],
    "nothing runs before the whole batch is validated"
  );

  // An entry with no `keys` is caught by the same pass (dispatch would only see it at its step).
  await assert.rejects(
    () => write.execute({ actions: [{ action: "type", text: "x" }, { action: "key" }] }, OPTS),
    /Action #2 of 2 \(key\) needs `keys`/
  );

  // `hold_key` is validated the same way, one physical key at a time.
  await assert.rejects(
    () => write.execute({ actions: [{ action: "hold_key", keys: ["Bogus"] }] }, OPTS),
    /Action #1 of 1 \(hold_key\) would fail: "Bogus" is not a key name/
  );
  await assert.rejects(
    () => write.execute({ actions: [{ action: "hold_key", keys: ["A"] }] }, OPTS),
    /Action #1 of 1 \(hold_key\) would fail: "hold_key" holds physical keys/
  );

  // The host sees the chord `press` would receive, modifiers included.
  const seen = [];
  const { computer: spy } = fakeComputer({ validatePress: (keys) => seen.push(keys) });
  await activate(spy, { settleMs: 0 })
    .tools.get(COMPUTER_ACTION_TOOL)
    .execute({ actions: [{ action: "key", keys: ["a"], modifiers: ["Control"] }] }, OPTS);
  assert.deepEqual(seen, [["Control", "a"]]);

  // An already-cancelled call keeps its abort verdict: `runActions` checks the signal before the
  // guards, so a bad key cannot turn a cancel into a validation failure (the classifier reads
  // `signal.aborted` for the neutral row).
  const cancelled = AbortSignal.abort(new Error("cancelled by the user"));
  await assert.rejects(
    () =>
      write.execute(
        {
          actions: [
            { action: "type", text: "search" },
            { action: "key", keys: ["Bogus"] },
          ],
        },
        { ...OPTS, abortSignal: cancelled }
      ),
    /cancelled by the user/
  );

  // A host without the capability keeps the old, step-local failure — documented, not incidental.
  const { computer: unvalidated, calls: unvalidatedCalls } = fakeComputer({
    press: async (keys) => {
      if (keys.includes("Bogus")) throw new Error("bad key");
      unvalidatedCalls.push(["press", keys]);
    },
  });
  const unvalidatedWrite = activate(unvalidated, { settleMs: 0 }).tools.get(COMPUTER_ACTION_TOOL);
  await assert.rejects(
    () =>
      unvalidatedWrite.execute(
        {
          actions: [
            { action: "type", text: "x" },
            { action: "key", keys: ["Bogus"] },
          ],
        },
        OPTS
      ),
    /Action #2 of 2 \(key\) failed after: type "x": bad key/
  );
  assert.ok(
    unvalidatedCalls.some(([name]) => name === "type"),
    "without `validatePress` the earlier step still ran, and the failure names the step that carries it"
  );
}

// ============================================================================
// Action schema: held keys and step-indexed failures
// ============================================================================
{
  const { computer } = fakeComputer();
  const { tools } = activate(computer, { settleMs: 0 });
  const write = tools.get(COMPUTER_ACTION_TOOL);

  // A held key must be a MODIFIER. Anything else belongs in `key` — as a held key it silently
  // rewrites the action (Backspace+click cleared a search box).
  for (const modifier of ["Control", "Shift", "Alt", "Meta"]) {
    assert.equal(
      write.inputSchema.safeParse({ actions: [{ action: "click", x: 1, y: 1, modifiers: [modifier] }] }).success,
      true,
      `${modifier} is a held modifier`
    );
  }
  assert.equal(
    write.inputSchema.safeParse({ actions: [{ action: "click", x: 1, y: 1, modifiers: ["Backspace"] }] }).success,
    false,
    "a non-modifier cannot be held for a gesture"
  );

  // An abort that arrives from ANOTHER signal keeps its identity: the step context must not wrap it
  // into `Action #2 …`, or a cancel is reported as a tool failure.
  {
    const aborted = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    const { computer: aborting } = fakeComputer({
      mouseDown: async () => {
        throw aborted;
      },
    });
    const abortingTools = activate(aborting, { settleMs: 0 }).tools;
    await assert.rejects(
      () =>
        abortingTools
          .get(COMPUTER_ACTION_TOOL)
          .execute({ actions: [{ action: "click", x: 1, y: 1 }, { action: "mouse_down" }] }, OPTS),
      (error) => error === aborted,
      "an abort is rethrown as-is"
    );
  }

  // A failure names the step, so the model does not re-run the whole sequence.
  {
    const { computer: failing } = fakeComputer({
      mouseDown: async () => {
        throw new Error("no button");
      },
    });
    const failingTools = activate(failing, { settleMs: 0 }).tools;
    await assert.rejects(
      () =>
        failingTools
          .get(COMPUTER_ACTION_TOOL)
          .execute({ actions: [{ action: "click", x: 1, y: 1 }, { action: "mouse_down" }] }, OPTS),
      /Action #2 of 2 \(mouse_down\) failed after: click 1,1 left: no button/
    );
  }

  // A press never claims a position it did not use.
  const pressed = (await write.execute({ actions: [{ action: "mouse_down", x: 5, y: 6 }] }, OPTS)).summary;
  assert.ok(pressed.startsWith("mouse down left"), pressed);
  assert.equal(pressed.includes("at 5,6"), false, "the ignored coordinates are not reported as used");
  assert.match((await write.execute({ actions: [{ action: "mouse_up" }] }, OPTS)).summary, /mouse up left/);
}

// ============================================================================
// Zoom reports the factor it magnified by
// ============================================================================
//
// A crop is captured at the panel's physical resolution, so on a 2.25x display a 400x200 region
// comes back 900x450. The model used to be told "this is magnified" and nothing else, assumed 2.0,
// and every click it derived from a zoom landed ~12% short.
function jpegBytes(width, height) {
  // 32 bytes: the dimension probe refuses anything shorter than 24 before it even looks at the
  // signature, so a minimal 20-byte SOF header would have been rejected as "unmeasurable".
  const bytes = Buffer.alloc(32);
  bytes[0] = 0xff;
  bytes[1] = 0xd8; // SOI
  bytes[2] = 0xff;
  bytes[3] = 0xc0; // SOF0
  bytes.writeUInt16BE(17, 4);
  bytes[6] = 8; // precision
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  return new Uint8Array(bytes);
}

function pngBytes(width, height) {
  const bytes = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return new Uint8Array(bytes);
}

{
  const { computer } = fakeComputer({ zoom: async () => pngBytes(900, 450) });
  const { tools } = activate(computer, { settleMs: 0 });
  const read = tools.get(COMPUTER_SCREENSHOT_TOOL);

  const zoomed = await read.execute({ zoom: { x: 100, y: 50, width: 400, height: 200 } }, OPTS);
  assert.deepEqual(zoomed.image, { width: 900, height: 450 }, "the attached image's own size");
  assert.equal(zoomed.scale, 2.25, "…and the factor that maps it back");

  const text = read.toModelOutput({ output: zoomed })[0].content;
  assert.match(text, /900x450 = 2\.25x the screen region \(100,50\)-\(500,250\)/, "the real factor is stated");
  // Exact per-axis arithmetic, not the rounded factor: `w * 0.005` display px of error at 2.25x.
  assert.match(
    text,
    /screen_x = 100 \+ image_x \* 400 \/ 900, screen_y = 50 \+ image_y \* 200 \/ 450/,
    "…with exact arithmetic to apply it"
  );
  assert.match(text, /Coordinates you SEND are always screen pixels/, "and the invariant");

  // The region is placed in the WHOLE screen, not just described by its rect: a measured session
  // zoomed 640-710 on an 800-high screen, saw wallpaper, and concluded zoom was broken — the rect was
  // in the text, but nothing said it was the bottom band ending 11% short of the Dock at 94%+.
  assert.match(
    text,
    /the top-left band \(x 8%-39%, y 6%-31% of the screen\)/,
    "the region's place in the screen is stated"
  );

  // A full screenshot is not magnified: no region, no scale, and the image is the display frame.
  const shot = await read.execute({}, OPTS);
  assert.equal(shot.region, undefined);
  assert.equal(shot.scale, undefined);
  assert.match(read.toModelOutput({ output: shot })[0].content, /screen pixels with x 0-1279 and y 0-799/);
}

// A crop that is exactly the region (a 1x panel) says "1:1", and gives the OFFSET mapping — a model
// that sends the local pixel without adding the region origin lands `x`,`y` away from the target.
{
  const { computer } = fakeComputer({ zoom: async () => pngBytes(320, 200) });
  const { tools } = activate(computer, { settleMs: 0 });
  const read = tools.get(COMPUTER_SCREENSHOT_TOOL);
  const zoomed = await read.execute({ zoom: { x: 100, y: 50, width: 320, height: 200 } }, OPTS);
  assert.equal(zoomed.scale, 1);
  const text = read.toModelOutput({ output: zoomed })[0].content;
  assert.match(text, /at 1:1/, "1:1 is stated as such, not as a magnification");
  assert.match(text, /screen_x = 100 \+ image_x, screen_y = 50 \+ image_y/, "…with the region offset");
}

// The production codec path: with a host that compresses, the attached image is a JPEG, so the size
// must come from a JPEG header (the PNG branch would return null and drop the factor).
{
  const jpeg = jpegBytes(900, 450);
  const { computer } = fakeComputer({ zoom: async () => pngBytes(1800, 900) });
  const { tools } = activate(computer, { settleMs: 0 }, { resizeImage: async () => jpeg });
  const read = tools.get(COMPUTER_SCREENSHOT_TOOL);
  const zoomed = await read.execute({ zoom: { x: 0, y: 0, width: 400, height: 200 } }, OPTS);
  assert.equal(zoomed.mimeType, "image/jpeg");
  assert.deepEqual(zoomed.image, { width: 900, height: 450 }, "measured from the JPEG the host produced");
  assert.equal(zoomed.scale, 2.25);
}

// An OFF-SCREEN region is clamped BEFORE the capture, so the region the text names is the region the
// image shows and `scale` divides by the width actually captured. Before this, `zoom(1200,700,500,500)`
// on a 1280-wide display captured 80x100 while claiming (1200,700)-(1700,1200) at 0.36x.
{
  const { computer, calls } = fakeComputer();
  // Keep recording the region the driver is asked for — that is the assertion: it must be clamped.
  computer.zoom = async (region) => {
    calls.push(["zoom", region]);
    return pngBytes(180, 225);
  };
  const { tools } = activate(computer, { settleMs: 0 });
  const read = tools.get(COMPUTER_SCREENSHOT_TOOL);
  const zoomed = await read.execute({ zoom: { x: 1200, y: 700, width: 500, height: 500 } }, OPTS);
  assert.deepEqual(calls.at(-1), ["zoom", { x: 1200, y: 700, width: 80, height: 100 }], "clamped before capture");
  assert.deepEqual(zoomed.region, { x: 1200, y: 700, width: 80, height: 100 }, "the text names the captured region");
  assert.equal(zoomed.scale, 2.25, "…and the factor divides by the width actually captured");
  assert.match(read.toModelOutput({ output: zoomed })[0].content, /\(1200,700\)-\(1280,800\)/);

  // Nothing usable left (the region starts outside the screen) is an error, not a 1x1 screenshot.
  await assert.rejects(
    () => read.execute({ zoom: { x: 2000, y: 0, width: 400, height: 200 } }, OPTS),
    /outside the 1280x800 screen/
  );
  await assert.rejects(
    () => read.execute({ zoom: { x: 0, y: 0, width: 2, height: 200 } }, OPTS),
    /outside the 1280x800 screen/
  );
}

// A near-1:1 crop (401 px for a 400 px region) is NOT called 1:1, and the formula keeps the ratio:
// the old 1% window rendered it as `x + image_x`, up to 4 display px off at the right edge.
{
  const { computer } = fakeComputer({ zoom: async () => pngBytes(401, 200) });
  const { tools } = activate(computer, { settleMs: 0 });
  const read = tools.get(COMPUTER_SCREENSHOT_TOOL);
  const zoomed = await read.execute({ zoom: { x: 0, y: 0, width: 400, height: 200 } }, OPTS);
  assert.equal(zoomed.scale, 1);
  const text = read.toModelOutput({ output: zoomed })[0].content;
  assert.equal(text.includes("at 1:1"), false, "exact dimensions are what make it 1:1");
  assert.match(text, /screen_x = 0 \+ image_x \* 400 \/ 401/, "the ratio survives the near-1:1 case");
}

// ============================================================================
// Screenshot budget
// ============================================================================

/** One of our tool messages: marker text plus an image. */
function screenshotMessage(index, asString = false) {
  const parts = [
    { type: "text", content: `${SCREENSHOT_MARKER} screen 1280x800 #${index}` },
    { type: "image", source: { type: "data", value: `payload-${index}`, mimeType: "image/png" } },
  ];
  return {
    role: "tool",
    toolCallId: `call_${index}`,
    content: asString ? JSON.stringify(parts) : parts,
  };
}

function hasImage(message) {
  const parts = typeof message.content === "string" ? JSON.parse(message.content) : message.content;
  return parts.some((part) => part.type === "image");
}

{
  const messages = [
    { role: "user", content: "open the settings window" },
    screenshotMessage(1),
    screenshotMessage(2, true), // stringified, as Chat Completions receives it
    { role: "tool", toolCallId: "read", content: [{ type: "text", content: "not ours" }] },
    screenshotMessage(3),
    screenshotMessage(4),
  ];

  const capped = capScreenshotHistory(messages, 2, true);
  assert.equal(capped[0], messages[0], "non-tool messages are untouched");
  assert.equal(hasImage(capped[1]), false, "screenshot 1 is older than the budget ⇒ blinded");
  assert.equal(hasImage(capped[2]), false, "screenshot 2 is older than the budget ⇒ blinded");
  assert.equal(hasImage(capped[3]), false, "a tool message that is not ours is never rewritten");
  assert.equal(hasImage(capped[4]), true, "screenshot 3 is within the budget");
  assert.equal(hasImage(capped[5]), true, "screenshot 4 is within the budget");
  assert.equal(capped[3], messages[3], "…and it keeps its identity");

  // The elided row keeps its text (the transcript must still make sense) and says what happened.
  const elided = typeof capped[1].content === "string" ? JSON.parse(capped[1].content) : capped[1].content;
  assert.ok(elided[0].content.includes("#1"), "the original text line survives");
  assert.ok(
    elided.some((part) => part.content === `${SCREENSHOT_MARKER} (earlier screenshot removed to save context)`)
  );

  // Encoding is preserved: string content stays a string (Chat Completions accepts nothing else).
  assert.equal(typeof capped[2].content, "string");
  assert.equal(typeof capped[1].content, "object");

  // A reused provider id (`call_0` is request-scoped) must not serve another call's text.
  {
    const message = (text) => ({
      role: "tool",
      toolCallId: "call_0",
      content: [
        { type: "text", content: `${SCREENSHOT_MARKER} ${text}` },
        { type: "image", source: { type: "data", value: `payload-${text}`, mimeType: "image/png" } },
      ],
    });
    const first = capScreenshotHistory([message("first")], 0, true)[0];
    const second = capScreenshotHistory([message("second")], 0, true)[0];
    assert.ok(JSON.stringify(second).includes("second"), "a reused id keeps its own text line");
    assert.ok(!JSON.stringify(second).includes("first"), "…and never borrows the previous call's");
    assert.ok(JSON.stringify(first).includes("first"));
  }

  // Nothing to do ⇒ the very same array (no cache invalidation for a run with no screenshots).
  const fewEnough = [screenshotMessage(1), screenshotMessage(2)];
  assert.equal(capScreenshotHistory(fewEnough, 3, true), fewEnough);

  // The elided form is MEMOIZED per message: the same input must yield the same elided bytes on
  // every call. This is the cache property, not an optimization detail — a re-serialized payload
  // that differs by one byte silently invalidates the prefix from that message on.
  {
    const first = capScreenshotHistory(messages, 2, true);
    const second = capScreenshotHistory(messages, 2, true);
    assert.equal(second[1], first[1], "an already-elided message is returned by reference, never re-encoded");
    assert.equal(second[2], first[2], "…for string content too (the stringified tool result)");
    assert.equal(second[1].content, first[1].content);
    assert.equal(second[2].content, first[2].content);
  }

  // A message that is already blinded is returned AS-IS — never re-serialized (the bytes are the
  // cache key), for both content shapes.
  {
    assert.equal(capScreenshotHistory([capped[1]], 1, true)[0], capped[1], "object content: no rewrite");
    assert.equal(capScreenshotHistory([capped[2]], 1, true)[0], capped[2], "string content: no re-encode");
  }

  // `screenshotHistory: false` is the cache-first opt-out: no elision at all, so the wire stays
  // append-only. A vision-less model still gets every image dropped (it cannot read them).
  {
    assert.equal(capScreenshotHistory(messages, false, true), messages, "false disables the cap");
    const blind = capScreenshotHistory(messages, false, false);
    assert.equal(
      blind.filter((message) => message.role === "tool" && hasImage(message)).length,
      0,
      "false does not keep images for a model that cannot see them"
    );
    assert.equal(
      capScreenshotHistory(messages, 0, true).filter((message) => message.role === "tool" && hasImage(message)).length,
      0,
      "an explicit 0 keeps none (it must not degrade to slice(0) = keep all)"
    );

    const wiredOff = activate(fakeComputer().computer, { screenshotHistory: false, settleMs: 0 }).transformer();
    assert.equal(
      wiredOff({ messages, modelHasVision: true }).filter((message) => message.role === "tool" && hasImage(message))
        .length,
      4,
      "the extension accepts the opt-out"
    );
  }

  // The cap only matters if the extension WIRES it: calling the pure function proves the budget
  // arithmetic, not that the budget is applied. Without this, dropping `registerMessageTransformer`
  // (or swapping its arguments) leaves every other assertion here green.
  {
    const wired = activate(fakeComputer().computer, { screenshotHistory: 2, settleMs: 0 });
    const transformer = wired.transformer();
    assert.equal(typeof transformer, "function", "the extension registers a message transformer");
    const projected = transformer({ messages, modelHasVision: true });
    const survivors = projected.filter((message) => message.role === "tool" && hasImage(message));
    assert.equal(survivors.length, 2, "the registered transformer applies the configured budget");

    const blind = activate(fakeComputer().computer, { screenshotHistory: 2, settleMs: 0 }).transformer()({
      messages,
      modelHasVision: false,
    });
    assert.equal(
      blind.filter((message) => message.role === "tool" && hasImage(message)).length,
      0,
      "a model without vision sees no screenshots at all"
    );
  }

  const noVision = capScreenshotHistory(fewEnough, 3, false);
  assert.equal(
    noVision.every((message) => !hasImage(message)),
    true,
    "no vision ⇒ every image is dropped"
  );
}

console.log("validate:computer-use ok");
