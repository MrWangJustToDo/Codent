/**
 * Validates the root bus + per-agent scope cache:
 * scope identity, subagent up-flow, scope deletion, interceptor-error routing, and the envelope
 * fields the bus resolves from the owning agent.
 *
 * Run: pnpm --filter @codent/core run validate:agent-event-bus-scope
 */

import assert from "node:assert/strict";

import { AgentEventBusScope } from "../dist/dev.mjs";

// A handler failure is reported as an EVENT on the root bus (it used to be a direct AgentLog write
// from the scope). `resolveLogOwner` names the agent whose log the bridge will use.
const scope = new AgentEventBusScope({
  resolveLogOwner: (scopeId) => (scopeId === "child" ? "child" : undefined),
  resolveMeta: (agentId) => (agentId === "child" ? { runId: "run-1", sessionId: "ses_1" } : undefined),
});

assert.equal(scope.of("a"), scope.of("a"), "scope identity is cached");
assert.notEqual(scope.of("a"), scope.of("b"));
scope.of("orphan");
assert.throws(() => scope.of("orphan", "a"), /re-parented/, "a scope cannot be re-parented later");

const rootEvents = [];
scope.on("session:start", (event) => rootEvents.push(event.agentId));
const child = scope.of("child", "a");
child.emit("session:start", { cwd: "/tmp" });
assert.deepEqual(rootEvents, ["child"], "subagent events up-flow to the root with their own id");

// The bus stamps identity the emitter did not supply — the property that makes `plan` / `ui` /
// `stream-hub` (direct bus emitters) produce the same envelope as the telemetry funnel.
const stamped = [];
scope.on("*", (event) => {
  if (event.type === "session:start") stamped.push(event);
});
child.emit("session:start", { cwd: "/tmp" });
const last = stamped.at(-1);
assert.equal(last.runId, "run-1", "runId is resolved from the owning agent");
assert.equal(last.sessionId, "ses_1", "sessionId is resolved from the owning agent");
assert.equal(last.agentId, "child");

// A retained replay is a snapshot of the past and must not inherit the CURRENT run id — but the
// session id IS current (it describes the agent the frame is delivered to), and leaving it out made
// the first frame of a replay un-attributable while `session.subscribe()`'s replay carried it.
child.retain("session:start", () => ({ cwd: "/old" }));
const replayed = [];
child.on("session:start", (event) => replayed.push(event));
assert.equal(replayed.length, 1, "retained value replays immediately");
assert.equal(replayed[0].runId, undefined, "a retained replay carries no run id");
assert.equal(replayed[0].sessionId, "ses_1", "but it carries the delivering agent's current session");

scope.delete("child");
const fresh = scope.of("child", "a");
assert.notEqual(fresh, child, "delete drops the cached scope");

// A throwing interceptor is reported against the scope it was registered on, and the bus continues.
const failures = [];
scope.on("*", (event) => {
  if (event.type === "agent:event-handler-error") failures.push(event);
});
child.onIntercept("tool:before:*", () => {
  throw new Error("boom");
});
await child.intercept({ type: "tool:before:run_command", payload: {}, defaultReturn: undefined });
assert.equal(failures.length, 1, "interceptor failure is reported once");
assert.equal(failures[0].agentId, "child", "attributed to the agent that registered the interceptor");
assert.equal(failures[0].payload.kind, "interceptor");
assert.equal(failures[0].payload.pattern, "tool:before:*");
assert.equal(failures[0].payload.event, "tool:before:run_command");
assert.match(failures[0].payload.error, /boom/);
assert.equal(failures[0].payload.cause, undefined, "a throw carries no cause (absent = throw)");

// A TIMEOUT is a different verdict from a throw: the chain was cut and an approval-gated call is
// refused fail-closed. The reported payload must say which, through the same scope the log uses.
{
  const timeoutScope = new AgentEventBusScope({
    resolveLogOwner: (scopeId) => (scopeId === "slow-child" ? "slow-child" : undefined),
    interceptorTimeoutMs: 20,
  });
  const timeoutFailures = [];
  timeoutScope.on("*", (event) => {
    if (event.type === "agent:event-handler-error") timeoutFailures.push(event);
  });
  const slow = timeoutScope.of("slow-child");
  slow.onIntercept("tool:before:*", () => new Promise(() => {}));
  const timedOut = { type: "tool:before:run_command", payload: {}, defaultReturn: undefined };
  await slow.intercept(timedOut);
  assert.equal(timeoutFailures.length, 1, "the timeout is reported once");
  assert.equal(timeoutFailures[0].payload.cause, "timeout", "the scope forwards the CAUSE");
  assert.equal(timedOut.skip, true, "and the call was refused fail-closed");
}

// Root-scoped failures have no owning log (`resolveLogOwner` returns undefined), so the report
// still reaches root observers but the log bridge cannot record it. The scope must say it on
// stderr instead of dropping it, and must not repeat the same (scope, event, pattern).
scope.root.onIntercept("tool:before:*", () => {
  throw new Error("root boom");
});
const errs = [];
const originalError = console.error;
console.error = (...args) => errs.push(args);
try {
  const before = failures.length;
  await assert.doesNotReject(() =>
    scope.root.intercept({ type: "tool:before:run_command", payload: {}, defaultReturn: undefined })
  );
  await assert.doesNotReject(() =>
    scope.root.intercept({ type: "tool:before:run_command", payload: {}, defaultReturn: undefined })
  );
  assert.equal(failures.length, before + 2, "each report still reaches root observers");
} finally {
  console.error = originalError;
}
assert.equal(errs.length, 1, "an unattributable failure is reported once on stderr");

// ---------------------------------------------------------------------------
// A child of a MISSING parent is rooted, and does not mint a scope for the parent
// ---------------------------------------------------------------------------
// `of(childId, parentId)` is reached by a subagent build whose parent may have been destroyed while
// the build was in flight. Creating the parent scope on demand cached an entry nothing would ever
// delete (one per failed build in a long-lived server); the child belongs to root instead, which is
// also where its events must up-flow.
{
  const cache = new AgentEventBusScope({ resolveLogOwner: () => undefined });
  const baseline = cache.getScopeCount();

  const events = [];
  cache.on("session:start", (event) => events.push(event.agentId));
  const orphan = cache.of("orphan-child", "never-registered-parent");
  orphan.emit("session:start", { cwd: "/tmp" });

  assert.deepEqual(events, ["orphan-child"], "a child of a missing parent still up-flows to root");
  assert.equal(
    cache.getScopeCount(),
    baseline + 1,
    "only the child is cached — the missing parent must not be minted (that entry leaks forever)"
  );

  // A registered parent is a different story: the child is cached too, so the count grows by two.
  cache.of("live-parent");
  cache.of("live-child", "live-parent");
  assert.equal(cache.getScopeCount(), baseline + 3, "a live parent and its child are both cached");

  cache.delete("live-child");
  cache.delete("live-parent");
  assert.equal(cache.getScopeCount(), baseline + 1, "delete drops each entry, leaving the orphan child");
}

console.log("agent-event-bus-scope validation passed");
