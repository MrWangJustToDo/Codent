/** Input ordering, ownership and cancellation: fake desktop only, never native input. */
import assert from "node:assert/strict";

import { createComputerUseExtension, createLifecycleMiddleware } from "../dist/dev.mjs";

function gate() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(overrides = {}, env = {}, shared) {
  const calls = [];
  const computer = shared ?? {
    display: { width: 1024, height: 640 },
    environment: "mac",
    capabilities: { zoom: false, cursorPosition: false },
    screenshot: async () => {
      calls.push("capture");
      return new Uint8Array([137, 80, 78, 71]);
    },
    move: async () => {
      calls.push("move");
    },
    dragMove: async () => {
      calls.push("dragMove");
    },
    mouseDown: async () => {
      calls.push("down");
    },
    mouseUp: async () => {
      calls.push("up");
    },
    type: async (text) => {
      calls.push(text);
    },
    ...overrides,
  };
  const extension = createComputerUseExtension(computer, { settleMs: 0 });
  const tools = [];
  const observers = new Map();
  extension.activate({
    agentId: "computer-test",
    events: {
      observe: (type, handler, options) => {
        assert.deepEqual(options, { replay: false }, "do not replay a retained boundary as a new model turn");
        observers.set(type, handler);
        return () => observers.delete(type);
      },
    },
    coreEnv: env,
    registerTool: (tool) => tools.push(tool),
    registerMessageTransformer() {},
  });
  const action = tools.find((tool) => tool.needsApproval);
  const screenshot = tools.find((tool) => !tool.needsApproval);
  const lifecycle = createLifecycleMiddleware({
    usage: {},
    getPricing: () => null,
    emitEvent: (type) => observers.get(type)?.({ agentId: "computer-test" }),
  });
  return {
    calls,
    computer,
    extension,
    modelTurn: (agentId = "computer-test") => {
      if (agentId === "computer-test") lifecycle.onIteration({}, { iteration: 0 });
      else observers.get("turn:start")?.({ agentId });
    },
    continueTools: () => lifecycle.onStart({ messages: [], toolNames: [] }),
    observeCount: () => observers.size,
    act: (input, signal) => action.execute(input, { abortSignal: signal }),
    shot: (signal) => screenshot.execute({}, { abortSignal: signal }),
  };
}

{
  const f = fixture();
  await f.act({ actions: [{ action: "mouse_down" }] });
  await f.act({ actions: [{ action: "move", x: 5, y: 5 }] });
  await f.act({ actions: [{ action: "mouse_up" }] });
  assert.deepEqual(
    f.calls.filter((call) => call !== "capture"),
    ["down", "dragMove", "up"]
  );
  f.calls.length = 0;
  await assert.rejects(
    f.act({ action: "type", text: "lost", actions: [{ action: "type", text: "batch" }] }),
    /unrecognized_keys/
  );
  assert.deepEqual(f.calls, [], "ambiguous payload must fail before input");
}

{
  const f = fixture();
  await f.act({ actions: [{ action: "mouse_down" }] });
  await assert.rejects(f.act({ actions: [{ action: "move", x: -1, y: 0 }] }), /outside/);
  assert.equal(f.calls.at(-1), "up", "a later failed call releases the previous press");
  await f.act({ actions: [{ action: "move", x: 5, y: 5 }] });
  assert.equal(f.calls.at(-2), "move");
  await f.act({ actions: [{ action: "mouse_down" }] });
  await f.extension.deactivate();
  assert.equal(f.calls.at(-1), "up");
  await f.extension.deactivate();
  await assert.rejects(f.act({ actions: [{ action: "type", text: "after dispose" }] }), /abort/i);
}

{
  const f = fixture();
  const cancel = new AbortController();
  await f.act({ actions: [{ action: "mouse_down" }] }, cancel.signal);
  cancel.abort();
  await f.shot(); // joins the queued release
  assert.deepEqual(f.calls, ["down", "capture", "up", "capture"]);
}

{
  const started = gate();
  const release = gate();
  const calls = [];
  const f = fixture({
    type: async (text) => {
      calls.push(text);
      if (text === "first") {
        started.resolve();
        await release.promise;
      }
    },
    screenshot: async () => {
      calls.push("capture");
      return new Uint8Array([1]);
    },
  });
  const first = f.act({ actions: [{ action: "type", text: "first" }] });
  await started.promise;
  const cancel = new AbortController();
  const cancelled = f.act({ actions: [{ action: "type", text: "cancelled" }] }, cancel.signal);
  const second = f.act({ actions: [{ action: "type", text: "second" }] });
  const shot = f.shot();
  cancel.abort();
  await assert.rejects(cancelled, /abort/i);
  assert.deepEqual(calls, ["first"], "queue cancellation cannot release the active operation's lock");
  release.resolve();
  await Promise.all([first, second, shot]);
  assert.deepEqual(calls, ["first", "capture", "second", "capture", "capture"]);
}

{
  const f = fixture();
  await f.act({ actions: [{ action: "mouse_down" }] });
  const other = fixture({}, {}, f.computer);
  await other.act({ actions: [{ action: "move", x: 5, y: 5 }] });
  assert.deepEqual(
    f.calls,
    ["down", "capture", "up", "move", "capture"],
    "another owner cannot inherit a pressed button"
  );
  await other.act({ actions: [{ action: "mouse_down" }] });
  f.calls.length = 0;
  await f.extension.deactivate();
  assert.deepEqual(f.calls, [], "old owner teardown cannot release the new owner's gesture");
  await other.extension.deactivate();
  assert.deepEqual(f.calls, ["up"]);
}

{
  const started = gate();
  const f = fixture({
    mouseDown: async () => {
      started.resolve();
    },
  });
  const active = f.act({ actions: [{ action: "mouse_down" }, { action: "wait", ms: 10000 }] });
  const rejected = assert.rejects(active, /abort/i);
  await started.promise;
  await f.extension.deactivate();
  await rejected;
  assert.deepEqual(f.calls, ["up"], "disable cancels the live gesture and releases it before returning");
}

{
  const cancel = new AbortController();
  const f = fixture(
    {},
    {
      resizeImage: async () => {
        cancel.abort();
        return new Uint8Array([1]);
      },
      base64Encode: () => {
        assert.fail("cancelled resize must not be encoded");
      },
    }
  );
  await assert.rejects(f.shot(cancel.signal), /abort/i);
}

// A late queued abort cleanup must not release a subsequent call's NEW press.
{
  const f = fixture();
  const cancel = new AbortController();
  await f.act({ actions: [{ action: "mouse_down" }] }, cancel.signal);
  const next = f.act({ actions: [{ action: "mouse_down" }] });
  cancel.abort();
  await next;
  await f.act({ actions: [{ action: "move", x: 5, y: 5 }] });
  assert.deepEqual(f.calls, ["down", "capture", "up", "down", "capture", "dragMove", "capture"]);
  await f.extension.deactivate();
}

// A model's independent calls are admitted together, but failure is checked only under the lock.
{
  const started = gate();
  const release = gate();
  const attempted = [];
  const f = fixture({
    type: async (text) => {
      attempted.push(text);
      if (text === "fail") {
        started.resolve();
        await release.promise;
        throw new Error("input failed");
      }
    },
  });
  f.modelTurn();
  const first = f.act({ actions: [{ action: "type", text: "fail" }] });
  const failed = assert.rejects(first, /input failed/);
  await started.promise;
  const following = f.act({ actions: [{ action: "type", text: "unsafe" }] });
  const blocked = assert.rejects(following, /Not executed: an earlier computer action/);
  release.resolve();
  await Promise.all([failed, blocked]);
  assert.deepEqual(attempted, ["fail"]);
  f.continueTools(); // a fresh pump/approval continuation is not a new model decision
  await assert.rejects(f.act({ actions: [{ action: "type", text: "later continuation" }] }), /Not executed/);
  await f.shot(); // looking cannot unlock the failed turn
  f.modelTurn("child-agent");
  await assert.rejects(f.act({ actions: [{ action: "type", text: "after child model call" }] }), /Not executed/);
  assert.deepEqual(attempted, ["fail"]);
  f.modelTurn();
  await f.act({ actions: [{ action: "type", text: "new decision" }] });
  assert.deepEqual(attempted, ["fail", "new decision"]);
  await f.extension.deactivate();
  assert.equal(f.observeCount(), 0, "the model-boundary observer is removed on teardown");
}

// One incarnation's failure cannot block a different session using the same desktop.
{
  const f = fixture();
  const other = fixture({}, {}, f.computer);
  f.modelTurn();
  other.modelTurn();
  await assert.rejects(f.act({ actions: [{ action: "move", x: -1, y: 0 }] }), /outside/);
  await other.act({ actions: [{ action: "type", text: "other session" }] });
  await assert.rejects(f.act({ actions: [{ action: "type", text: "same failed turn" }] }), /Not executed/);
  assert.deepEqual(f.calls, ["other session", "capture"]);
}

// Read failures are not action failures, and do not prevent acting on an existing screenshot.
{
  const f = fixture({ screenshot: async () => null });
  f.modelTurn();
  await assert.rejects(f.shot(), /could not be captured/);
  await f.act({ actions: [{ action: "type", text: "still allowed" }] });
  assert.deepEqual(f.calls, ["still allowed"]);
}

// Failure still releases a gesture that began in an earlier call of the same model turn.
{
  const f = fixture();
  f.modelTurn();
  await f.act({ actions: [{ action: "mouse_down" }] });
  await assert.rejects(f.act({ actions: [{ action: "move", x: -1, y: 0 }] }), /outside/);
  assert.deepEqual(f.calls, ["down", "capture", "up"]);
  await assert.rejects(f.act({ actions: [{ action: "move", x: 1, y: 1 }] }), /Not executed/);
  f.modelTurn();
  await f.act({ actions: [{ action: "move", x: 1, y: 1 }] });
  assert.equal(f.calls.at(-2), "move", "the failed gesture is no longer held in the new turn");
}

// Resetting for a later model call must not let an older in-flight failure poison the new turn.
{
  const started = gate();
  const release = gate();
  const f = fixture({
    type: async () => {
      started.resolve();
      await release.promise;
      throw new Error("old failure");
    },
  });
  f.modelTurn();
  const old = assert.rejects(f.act({ actions: [{ action: "type", text: "old" }] }), /old failure/);
  await started.promise;
  f.modelTurn();
  const next = f.act({ actions: [{ action: "move", x: 1, y: 1 }] });
  release.resolve();
  await old;
  await next;
  assert.deepEqual(f.calls, ["move", "capture"]);
}

console.log("validate:computer-input-session ok");
