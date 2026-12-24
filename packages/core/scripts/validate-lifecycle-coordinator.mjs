/**
 * Validates the destroy/teardown cascade:
 * recursive child destruction, ownership + bus-scope cleanup, the subagent:destroyed event, and
 * the ordered extension → background-work → log-flush chain that settleTeardowns drains.
 *
 * Run: pnpm --filter @codent/core run validate:lifecycle-coordinator
 */

import assert from "node:assert/strict";

import { AgentRegistry, LifecycleCoordinator, SessionOwnership } from "../dist/dev.mjs";

const events = [];
const scopes = [];

function fakeAgent(id, parentId) {
  let denied = false;
  return {
    id,
    parentId,
    parentTaskId: parentId ? "task-parent" : undefined,
    childIds: [],
    updatedAt: 0,
    // Teardown denies pending approvals BEFORE the scope is dropped, then `markDestroyed` repeats
    // the call; the second one finds nothing (here: an idempotent flag).
    denyPendingApprovalsForTeardown: () => {
      if (denied) return;
      denied = true;
      events.push(`deny:${id}`);
    },
    getMcpManager: () => ({ forceKill: () => events.push(`mcp:${id}`) }),
    // The synchronous teardown covers language servers too: a host that exits without settling the
    // async chain must not orphan them (`LspManager.forceKillAll`).
    getLspManager: () => ({ forceKillAll: () => events.push(`lsp:${id}`) }),
    markDestroyed: () => events.push(`destroyed:${id}`),
    sessionLease: { beginDrain: () => events.push(`drain:${id}`) },
    releaseSessionLease: async () => events.push(`lease-release:${id}`),
    abort: (reason) => events.push(`abort:${id}:${reason}`),
    getExtensionRunner: () => ({
      emitSessionShutdown: async (agentId) => events.push(`shutdown:${agentId}`),
      destroyAll: async () => events.push(`destroyAll:${id}`),
    }),
    destroyBackgroundWork: async () => events.push(`jobs:${id}`),
    session: {
      close: async () => events.push(`close:${id}`),
      awaitPersistIdle: async () => events.push(`persist:${id}`),
    },
    flushLogBeforeTeardown: async () => events.push(`flush:${id}`),
    closeLogAfterTeardown: async () => events.push(`close-log:${id}`),
    flushLogOnDestroy: () => events.push(`flush:${id}`),
    emitEvent: (type, data) => events.push(`event:${id}:${type}:${data.subagentId}`),
    log: { tag: `log-${id}` },
  };
}

const registry = new AgentRegistry();
const ownership = new SessionOwnership();
const lifecycle = new LifecycleCoordinator({
  registry,
  ownership,
  clearAgentScope: (id) => scopes.push(id),
  // The registry entry is removed synchronously while teardown is async; the log has to stay
  // resolvable for the whole chain (a `session:shutdown` / `agent:extension-error` row would
  // otherwise be attributed to a missing agent and dropped).
  retainLog: (id, log) => events.push(`retain:${id}:${log.tag}`),
  releaseLog: (id) => events.push(`release:${id}`),
});

const root = fakeAgent("root");
const child = fakeAgent("child", "root");
const grandchild = fakeAgent("grandchild", "child");
for (const a of [root, child, grandchild]) registry.register(a);
registry.linkChild("root", "child");
registry.linkChild("child", "grandchild");
ownership.acquire("ses-root", "root");
ownership.acquire("ses-child", "child");
ownership.acquire("ses-unrelated", "other");

lifecycle.destroy("root");
assert.equal(registry.has("root"), false, "root removed");
assert.equal(registry.has("child"), false, "child destroyed recursively");
assert.equal(registry.has("grandchild"), false, "grandchild destroyed recursively");
assert.equal(ownership.ownerOf("ses-root"), "root", "root claim stays held until teardown drains");
assert.equal(ownership.ownerOf("ses-child"), "child", "child claim stays held until teardown drains");
assert.equal(ownership.ownerOf("ses-unrelated"), "other", "other agents' claims untouched");
assert.deepEqual(scopes, ["root", "child", "grandchild"], "every agent scope is dropped");

for (const id of ["root", "child", "grandchild"]) {
  assert.ok(events.includes(`mcp:${id}`), `${id} MCP killed`);
  assert.ok(events.includes(`lsp:${id}`), `${id} LSP servers killed synchronously`);
  assert.ok(events.includes(`deny:${id}`), `${id} pending approvals denied during teardown`);
  assert.ok(
    events.indexOf(`deny:${id}`) < events.indexOf(`mcp:${id}`),
    `${id} approvals are denied before the scope/child-process teardown`
  );
  assert.ok(events.includes(`abort:${id}:Agent destroyed`), `${id} aborted`);
}
assert.ok(events.includes("event:child:subagent:destroyed:child"), "child destruction is reported");
assert.ok(events.includes("event:grandchild:subagent:destroyed:grandchild"), "grandchild destruction is reported");
assert.ok(!events.includes("event:root:subagent:destroyed:root"), "root has no parent event");
for (const id of ["root", "child", "grandchild"]) {
  assert.ok(events.includes(`retain:${id}:log-${id}`), `${id} log retained for teardown`);
  assert.ok(!events.includes(`release:${id}`), `${id} log not released while teardown is still running`);
}

await lifecycle.settleTeardowns();
assert.equal(ownership.ownerOf("ses-root"), undefined, "root claim released after teardown");
assert.equal(ownership.ownerOf("ses-child"), undefined, "child claim released after teardown");
for (const id of ["root", "child", "grandchild"]) {
  const shutdown = events.indexOf(`shutdown:${id}`);
  const destroyAll = events.indexOf(`destroyAll:${id}`);
  const jobs = events.indexOf(`jobs:${id}`);
  const close = events.indexOf(`close:${id}`);
  const persist = events.indexOf(`persist:${id}`);
  const flush = events.indexOf(`flush:${id}`);
  const leaseRelease = events.indexOf(`lease-release:${id}`);
  const closeLog = events.indexOf(`close-log:${id}`);
  assert.ok(
    shutdown >= 0 && destroyAll > shutdown && jobs > destroyAll && close > jobs && persist > close && flush > persist,
    `${id} teardown order`
  );
  assert.ok(leaseRelease > flush, `${id} lease released after the log flush`);
  assert.ok(closeLog > leaseRelease, `${id} log seam closes only after the lease release`);
}

for (const id of ["root", "child", "grandchild"]) {
  const flush = events.indexOf(`flush:${id}`);
  const closeLog = events.indexOf(`close-log:${id}`);
  const release = events.indexOf(`release:${id}`);
  assert.ok(closeLog > flush, `${id} log close follows its phase-1 flush`);
  assert.ok(release > closeLog, `${id} log released only after its final close/detach`);
}

// A missing id is a no-op, and settle still resolves.
lifecycle.destroy("missing");
await lifecycle.settleTeardowns();

// A rejecting background-work step must not skip the log flush or become an unhandled rejection.
{
  const events2 = [];
  const failing = {
    id: "failing",
    parentId: undefined,
    childIds: [],
    updatedAt: 0,
    getMcpManager: () => null,
    markDestroyed: () => {},
    sessionLease: { beginDrain: () => {} },
    releaseSessionLease: async () => {},
    abort: () => {},
    getExtensionRunner: () => null,
    destroyBackgroundWork: async () => {
      throw new Error("job teardown failed");
    },
    flushLogOnDestroy: () => events2.push("flush"),
    emitEvent: () => {},
  };
  const registry2 = new AgentRegistry();
  registry2.register(failing);
  const lifecycle2 = new LifecycleCoordinator({
    registry: registry2,
    ownership: new SessionOwnership(),
    clearAgentScope: () => {},
  });
  lifecycle2.destroy("failing");
  await lifecycle2.settleTeardowns();
  assert.deepEqual(events2, ["flush"], "a failed background teardown still flushes the log");
}

console.log("lifecycle-coordinator validation passed");
