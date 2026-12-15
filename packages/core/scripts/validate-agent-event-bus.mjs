/**
 * Validates the unified AgentEventBus: observer error isolation, wildcard
 * (interceptor-excluded) delivery, intercept ordering/mutation/cancel/await,
 * retained replay, and scope isolation + up-flow.
 *
 * Run: pnpm --filter @codent/core run validate:agent-event-bus
 */

import assert from "node:assert/strict";

import { AGENT_EVENT_META, CallbackTimeoutError, createAgentEventBus } from "../dist/dev.mjs";

// ============================================================================
// 1. Observer: ordered, error-isolated
// ============================================================================
{
  const reported = [];
  const bus = createAgentEventBus("root", (info) => reported.push(info));
  const seen = [];
  bus.on("agent:state", () => {
    throw new Error("listener boom");
  });
  bus.on("agent:state", (event) => seen.push(event.payload.status));

  bus.emit("agent:state", { status: "idle", name: "n", error: "", pendingApprovalCount: 0 });
  assert.deepEqual(seen, ["idle"], "second observer still receives after first throws");
  // The throw is contained, not lost: a silently dropped frame was the hardest failure to debug.
  assert.equal(reported.length, 1, "the listener failure is reported");
  assert.equal(reported[0].kind, "observer", "and attributed to the observer dispatch mode");
}

// ============================================================================
// 2. Wildcard receives observers but not interceptors
// ============================================================================
{
  const bus = createAgentEventBus();
  let wildcard = 0;
  bus.on("*", () => wildcard++);

  await bus.intercept({ type: "session:start", payload: { cwd: "/tmp" } });
  assert.equal(wildcard, 0, "interceptor dispatch is excluded from wildcard");

  bus.emit("session:start", { cwd: "/tmp" });
  assert.equal(wildcard, 1, "wildcard receives observer events");
}

// ============================================================================
// 3. Interceptor: order + shared mutation + await + exact/prefix match
// ============================================================================
{
  const bus = createAgentEventBus();
  const order = [];

  bus.onIntercept("tool:before:*", async (event) => {
    await Promise.resolve();
    order.push("a");
    event.payload.args = { x: 2 };
  });
  bus.onIntercept("tool:before:*", (event) => {
    order.push(`b:${event.payload.args.x}`);
  });
  bus.onIntercept("tool:after:read_file", () => {
    order.push("should-not-fire");
  });

  await bus.intercept({ type: "tool:before:run_command", payload: { args: { x: 1 } }, defaultReturn: undefined });
  assert.deepEqual(order, ["a", "b:2"], "ordered, awaited, shared mutable event, exact pattern filtered");
}

// ============================================================================
// 4. Interceptor: cancel short-circuits, is normalized onto `skip`, returns undefined
// ============================================================================
{
  const bus = createAgentEventBus();
  let secondRan = false;
  bus.onIntercept("tool:before:*", () => false);
  bus.onIntercept("tool:before:*", () => {
    secondRan = true;
  });

  const event = {
    type: "tool:before:run_command",
    payload: { args: {} },
    defaultReturn: "default",
  };
  const result = await bus.intercept(event);
  assert.equal(secondRan, false, "cancel stops the chain");
  assert.equal(result, undefined, "cancel returns undefined");
  // The gate reads `skip`, and `emitToolBeforeHook` is the gate. `return false` used to stop the
  // chain while leaving `skip` false, so a documented denial executed the tool and reported success.
  assert.equal(event.skip, true, "`return false` is the same verdict as `event.skip = true`");
}

// ============================================================================
// 4b. Interceptor: an explicit `skip` also stops the chain
// ============================================================================
{
  const bus = createAgentEventBus();
  let secondRan = false;
  bus.onIntercept("tool:before:*", (event) => {
    event.skip = true;
    event.reason = "no writes";
    return undefined;
  });
  bus.onIntercept("tool:before:*", () => {
    secondRan = true;
  });

  const event = { type: "tool:before:write_file", payload: { args: {} }, defaultReturn: undefined };
  await bus.intercept(event);
  assert.equal(secondRan, false, "a handler that set `skip` stops the chain like `return false`");
  assert.equal(event.reason, "no writes", "the reason survives for the denial row");
}

// ============================================================================
// 4c. Interceptor: a throw is reported, does NOT stop the chain, and marks the event
// ============================================================================
{
  const reported = [];
  const bus = createAgentEventBus("root", (info) => reported.push(info));
  let secondRan = false;
  bus.onIntercept("tool:before:*", () => {
    throw new Error("gate boom");
  });
  bus.onIntercept("tool:before:*", () => {
    secondRan = true;
  });

  const event = { type: "tool:before:run_command", payload: { args: {} }, defaultReturn: undefined };
  await bus.intercept(event);
  assert.equal(secondRan, true, "one broken gate must not starve the rest of the chain");
  assert.equal(reported.length, 1, "the failure is reported");
  // The verdict is UNKNOWN, not an approval: the gate denies on this flag. Without it a throwing
  // deny-hook silently allowed every tool it matched.
  assert.equal(event.handlerError, true, "a throwing interceptor marks `handlerError`");
  assert.notEqual(event.skip, true, "the bus does not invent a veto the handler never gave");
}

// ============================================================================
// 4d. Interceptor: partial `skip`/`reason` written before a throw are rolled back
// ============================================================================
{
  const bus = createAgentEventBus();
  bus.onIntercept("prompt:submit", (event) => {
    event.skip = true;
    event.reason = "partial decision";
    throw new Error("boom after skip");
  });
  const event = { type: "prompt:submit", payload: { prompt: "hi", agentId: "a1" }, defaultReturn: undefined };
  await bus.intercept(event);
  assert.equal(event.handlerError, true, "the throwing handler is recorded");
  assert.notEqual(event.skip, true, "its partial skip is rolled back");
  assert.equal(event.reason, undefined, "its partial reason is rolled back");
}

// ============================================================================
// 5. Retained replay for late subscribers
// ============================================================================
{
  const bus = createAgentEventBus();
  let value = { mode: "off", autoMode: false };
  bus.retain("session:mode", () => value);

  const seen = [];
  bus.on("session:mode", (event) => seen.push(event.payload.mode));
  assert.deepEqual(seen, ["off"], "late subscriber receives retained value immediately");

  value = { mode: "plan", autoMode: false };
  bus.emit("session:mode", value);
  assert.deepEqual(seen, ["off", "plan"], "retained value then updates");

  bus.retain("session:mode", () => ({ mode: "ready", autoMode: false }));
  const seen2 = [];
  bus.on("session:mode", (event) => seen2.push(event.payload.mode));
  assert.deepEqual(seen2, ["ready"], "re-retain replaces the provider");

  // Re-registering the SAME provider shares the entry via a ref count: one disposer must not drop
  // a retained value another live owner still provides.
  const sharedBus = createAgentEventBus();
  const sharedProvider = () => ({ mode: "plan", autoMode: false });
  const disposeA = sharedBus.retain("session:mode", sharedProvider);
  const disposeB = sharedBus.retain("session:mode", sharedProvider);
  disposeA();
  assert.deepEqual(
    sharedBus.retainedValue("session:mode"),
    { mode: "plan", autoMode: false },
    "the first disposer keeps the provider alive while the second owner remains"
  );
  disposeB();
  assert.equal(sharedBus.retainedValue("session:mode"), undefined, "the last disposer drops the type");
}

// ============================================================================
// 6. Scope isolation + subagent up-flow
// ============================================================================
{
  const root = createAgentEventBus();
  const a = root.scope("agent-a");
  const b = root.scope("agent-b");
  const subA = a.scope("agent-a-sub");

  const rootIds = [];
  const aEvents = [];
  const bEvents = [];
  root.on("session:messages", (event) => rootIds.push(event.agentId));
  a.on("session:messages", (event) => aEvents.push(event));
  b.on("session:messages", (event) => bEvents.push(event));

  a.emit("session:messages", []);
  assert.equal(rootIds.length, 1, "root observes child scope");
  assert.equal(aEvents.length, 1, "own scope observes");
  assert.equal(bEvents.length, 0, "sibling scope isolated");
  assert.equal(aEvents[0].agentId, "agent-a", "agentId defaults to scope id");

  // Retained replay is agent-local by default: a child scope must not inherit the parent's
  // todos/queues first frame merely because it has no local provider.
  root.retain("session:todos", () => ({ items: [], title: "parent" }));
  const childTodos = [];
  subA.on("session:todos", (event) => childTodos.push(event.payload.title));
  assert.deepEqual(childTodos, [], "child on() does not replay a parent retained value");
  const parentTodos = [];
  subA.on("session:todos", (event) => parentTodos.push(event.payload.title), { includeParents: true });
  assert.deepEqual(parentTodos, ["parent"], "includeParents opts into the parent replay");

  subA.emit("session:messages", []);
  assert.equal(aEvents.length, 2, "descendant event up-flows to parent scope");
  assert.equal(rootIds.length, 2, "descendant event reaches root");
  assert.equal(bEvents.length, 0, "unrelated sibling stays isolated");
}

// ============================================================================
// 7. Metadata registry covers projection + interceptor patterns
// ============================================================================
{
  assert.equal(AGENT_EVENT_META["agent:state"].channel, "state");
  assert.equal(AGENT_EVENT_META["agent:state"].retained, true);
  assert.equal(AGENT_EVENT_META["session:messages"].channel, "messages");
  assert.equal(AGENT_EVENT_META["tool:chunk"].channel, "tool");
  assert.equal(AGENT_EVENT_META["agent:tool-approval-resolved"].channel, "lifecycle");
  assert.equal(AGENT_EVENT_META["subagent:progress-summary-error"].channel, "lifecycle");
  // The pre-fork queue rides the lifecycle channel with the rest of the subagent family, so a host
  // that already watches subagent rows gets the wait state on the same subscription — but it is NOT
  // retained: `lifecycle` is append-only and its one retained slot belongs to a lifecycle fact. The
  // queue survives a late subscribe through the retained `subagents` snapshot (`queued`).
  assert.equal(AGENT_EVENT_META["subagent:queue"].channel, "lifecycle");
  assert.equal(AGENT_EVENT_META["subagent:queue"].retained, undefined, "the queue is an event, not a retained fact");
  assert.equal(AGENT_EVENT_META["session:subagents"].retained, true, "…the retained source is the subagents snapshot");
  assert.equal(AGENT_EVENT_META["session:subagents"].channel, "subagents");
}

// ============================================================================
// 8. A throwing reporter cannot escape dispatch, and async wildcards are contained
// ============================================================================
//
// `onInterceptorError` is host-wired (agent log → pluggable sink). A throw there used to escape
// `emit()` / `intercept()`, turning a contained subscriber failure into a failed tool call or a
// crashed frame; a wildcard listener typed `void` may also be async, and its rejection was
// unhandled (the same shape `Emitter` handles).
{
  const bus = createAgentEventBus("root", () => {
    throw new Error("reporter broke");
  });
  let frames = 0;
  bus.on("*", () => {
    throw new Error("listener broke");
  });
  bus.on("*", () => {
    frames += 1;
  });
  assert.doesNotThrow(() => bus.emit("agent:iteration", { current: 1, max: 1 }), "a throwing reporter is contained");
  assert.equal(frames, 1, "the remaining wildcard listener still receives the frame");

  let asyncFrames = 0;
  const asyncBus = createAgentEventBus("root", () => {});
  asyncBus.on("*", async () => {
    asyncFrames += 1;
    throw new Error("async boom");
  });
  asyncBus.emit("agent:iteration", { current: 1, max: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asyncFrames, 1, "an async wildcard is contained instead of becoming an unhandled rejection");
}

// ============================================================================
// Interceptor bounding: synchronous entry + a hung handler must not hang the chain
// ============================================================================
{
  // Fire-and-forget emitters (`emitSessionShutdown` / `emitSessionBootstrap`) rely on the handler
  // running synchronously before `intercept` yields. Deferring the call behind a microtask made a
  // synchronous observer see the hook never fire — and no other assertion catches that.
  const bus = createAgentEventBus();
  let ran = false;
  bus.onIntercept("session:shutdown", () => {
    ran = true;
  });
  const pending = bus.intercept({ type: "session:shutdown", payload: {} });
  assert.equal(ran, true, "the interceptor is invoked synchronously (before the first await)");
  await pending;
}

{
  const reported = [];
  // Injected budget: a real 60s wait is untestable, and this is the only way to prove the bound.
  const bus = createAgentEventBus("root", (info) => reported.push(info), { interceptorTimeoutMs: 25 });
  let hung = false;
  bus.onIntercept("session:shutdown", () => {
    hung = true;
    return new Promise(() => {});
  });

  const started = Date.now();
  await bus.intercept({ type: "session:shutdown", payload: {} });
  const elapsed = Date.now() - started;

  assert.equal(hung, true, "the handler started");
  assert.ok(elapsed < 1000, `a hung handler cannot hold the chain (waited ${elapsed}ms)`);
  assert.equal(reported.length, 1, "the timeout is reported once, like a throw");
  assert.match(String(reported[0].error), /did not settle within \d+ms/);
  assert.equal(reported[0].cause, "timeout", "a timed-out handler is classified as a timeout, not a throw");
}

{
  // `interceptorTimeoutMs: 0` means "no wall-clock bound" in the same vocabulary as every other
  // extension timeout. It must reach the handler as "no timer", not as `Infinity`: Node CLAMPS an
  // out-of-range `setTimeout` delay to 1ms, so a bounded helper handed `Infinity` timed out every
  // interceptor slower than a millisecond and refused the tool call fail-closed.
  const reported = [];
  const bus = createAgentEventBus("root", (info) => reported.push(info), { interceptorTimeoutMs: 0 });
  let finished = false;
  bus.onIntercept("tool:before:read_file", async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    finished = true;
  });
  const event = { type: "tool:before:read_file", payload: {}, defaultReturn: undefined };
  await bus.intercept(event);
  assert.equal(finished, true, "an unbounded chain actually waits for the handler");
  assert.equal(reported.length, 0, "and reports no timeout");
  assert.notEqual(event.skip, true, "the verdict is not overridden fail-closed");
}

{
  // A `CallbackTimeoutError` raised INSIDE a handler belongs to some other bounded call, not to this
  // chain. `instanceof` alone could not tell them apart: it took the "this handler is hung" branch,
  // which stops the rest of the chain (a later interceptor's deny/rewrite never runs) and marks the
  // event `skip` as if the handler had hung.
  const bus = createAgentEventBus("root", () => {});
  const order = [];
  bus.onIntercept("tool:before:*", () => {
    throw new CallbackTimeoutError("memory-prefetch", 5);
  });
  bus.onIntercept("tool:before:*", () => {
    order.push("second");
  });

  const event = { type: "tool:before:read_file", payload: {}, defaultReturn: undefined };
  await bus.intercept(event);

  assert.deepEqual(order, ["second"], "a nested timeout does not short-circuit the chain");
  assert.equal(event.skip, undefined, "…and is not read as this chain's budget (no fail-closed skip)");
  assert.equal(event.handlerError, true, "but the handler that threw is still marked");
}

{
  // The CHAIN budget (a handler that consumed the deadline, e.g. a long synchronous block) is the one
  // case that must fail closed: the next interceptor — possibly the deny — never ran.
  const reported = [];
  const bus = createAgentEventBus("root", (info) => reported.push(info), { interceptorTimeoutMs: 20 });
  const order = [];
  bus.onIntercept("tool:before:*", () => {
    const start = Date.now();
    while (Date.now() - start < 30) {
      // deliberately occupy the loop so the deadline is gone before the next iteration
    }
    order.push("slow");
  });
  bus.onIntercept("tool:before:*", () => {
    order.push("second");
  });

  const event = { type: "tool:before:read_file", payload: {}, defaultReturn: undefined };
  await bus.intercept(event);

  assert.deepEqual(order, ["slow"], "a consumed chain budget stops the remaining interceptors");
  assert.equal(event.skip, true, "and fails CLOSED (the missing deny is not an approval)");
  assert.equal(event.handlerError, true, "the stop is marked as a handler failure");
  assert.equal(reported.length, 1, "the budget exhaustion is reported once");
  assert.match(String(reported[0].error), /chain exceeded \d+ms/);
  assert.equal(reported[0].cause, "timeout", "chain-budget exhaustion is a timeout too, not a throw");
}

// ============================================================================
// 4d. Interceptor rollback is PER HANDLER
//
// A throwing handler may only undo ITS OWN partial write. Clearing the field reverted a rewrite an
// earlier interceptor legitimately produced (the extension wrapper has always snapshotted; the bus
// cleared), so one broken third-party `tool:after` handler silently discarded another extension's
// result shaping.
// ============================================================================
{
  const bus = createAgentEventBus("root", () => {});
  bus.onIntercept("tool:after:*", (event) => {
    event.modifiedResult = { patched: true };
  });
  bus.onIntercept("tool:after:*", (event) => {
    event.modifiedResult = { halfWritten: true };
    throw new Error("late hook boom");
  });
  let lastRan = false;
  bus.onIntercept("tool:after:*", () => {
    lastRan = true;
  });

  const event = { type: "tool:after:read_file", payload: { result: {} }, defaultReturn: undefined };
  await bus.intercept(event);
  assert.deepEqual(
    event.modifiedResult,
    { patched: true },
    "the failing handler's own write is rolled back, the earlier interceptor's rewrite survives"
  );
  assert.equal(lastRan, true, "the chain continues after a throw (unchanged behaviour)");
  assert.equal(event.handlerError, true, "the failure is still marked fail-closed");
}

console.log("agent-event-bus validation passed");
