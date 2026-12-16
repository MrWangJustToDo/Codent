/* eslint-disable max-lines -- Lifecycle lease regression assertions live in one runnable validator; split when another group lands. */
/**
 * Validates the extension registration lease: a disabled extension cannot register anything.
 *
 * The context handed to `activate` IS the lease. Each incarnation's context is published as
 * `lifecycle.lease`; disabling/destroying revokes it, and re-enabling hands the extension a NEW
 * context + incarnation + registration ledger. Three reported defects came from not having that
 * identity:
 *
 *   1. **Revival after disable.** A callback the extension retained (a timer, a promise
 *      continuation) could call `ctx.registerTool` / `registerCommand` / `registerMessageTransformer`
 *      after the panel said "disabled": the tool reappeared in the live catalog and the
 *      incarnation ledger had already been released, so a later disable could not even find it.
 *   2. **A false toggle result.** `setEnabled(false)` during `activate()` read the state an
 *      activation STARTS from (`inactive`) and answered "already disabled" — then the activation
 *      finished and the extension was active. The caller was told something untrue.
 *   3. **Destroy during activation.** `destroyAll()` emptied the instance table while an in-flight
 *      `activate()` kept registering into that empty table.
 *
 * What this pins:
 *   1. After a disable, late tool registrations are refused (and the refusal is logged once, not
 *      once per tick).
 *   2. Disabling during activation is honored: the lease is revoked, nothing lands, and the
 *      activation ends inactive. (A hung activation must not make the extension impossible to
 *      turn off — that is the one remedy a broken extension needs.)
 *   3. `destroyAll()` during activation leaves no artifacts, no instance, and releases resources
 *      the rest of `activate` acquired after the teardown's `deactivate` ran.
 *   4. Re-enabling hands out a fresh context — a stale `ctx` from the previous incarnation is dead,
 *      which is what closes the "leaked timer fires after re-enable" variant.
 *   5. Replacing/destroying an extension cleans up by incarnation identity: a late activation tail
 *      releases its own artifacts, does not clobber a newer incarnation, and does not wedge a
 *      pending toggle or get installed after the runner was destroyed.
 *
 * Run: pnpm --filter @codent/core run validate:extension-lifecycle-lease
 */

import assert from "node:assert/strict";

import { bridgeTelemetryToAgentLog, createAgentEventBus, ExtensionRunner } from "../dist/dev.mjs";

// ============================================================================
// Harness
// ============================================================================

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A runner whose host side keeps a simple name → owner map, plus the rows its log received. */
function makeRunner(overrides = {}) {
  const tools = new Map();
  const commands = new Map();
  const logEntries = [];
  // `ctx.logger` publishes `extension:log` on the bus; the bridge turns that into one log row. The
  // stub records the bridge's write instead of a file, which is what the assertions below need —
  // "the refusal was recorded once" — without waiting for a flush interval.
  const bus = createAgentEventBus();
  bridgeTelemetryToAgentLog(bus, () => ({
    eventEntry: (level, category, _eventType, message) => {
      logEntries.push({ level, category, message });
      return null;
    },
  }));
  const disabledCalls = [];
  const runner = new ExtensionRunner({
    eventBus: bus,
    onRegisterTool: (def, ownerId) => tools.set(def.name, { ownerId, def }),
    onUnregisterTool: (name, ownerId) => {
      if (tools.get(name)?.ownerId === ownerId) tools.delete(name);
    },
    onRegisterCommand: (cmd) => commands.set(cmd.name, cmd),
    onUnregisterCommand: (name) => commands.delete(name),
    onExtensionDisabled: (extensionId, notice) => disabledCalls.push({ extensionId, notice }),
    ...overrides,
  });
  return { runner, tools, commands, logEntries, bus, disabledCalls };
}

const toolDef = (name) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({}),
});

// ============================================================================
// 1. A late registration after disable is refused (and logged once)
// ============================================================================
{
  const { runner, tools, logEntries, disabledCalls } = makeRunner();
  let captured;
  await runner.loadExtension({
    id: "late",
    name: "late",
    activate(ctx) {
      captured = ctx;
    },
  });
  assert.deepEqual(runner.getTools(), [], "activate registered nothing");

  await runner.setEnabled("late", false);
  assert.equal(runner.getExtensionInfos()[0].state, "inactive");
  assert.equal(disabledCalls.length, 1, "the host is told once about the disable");
  assert.match(disabledCalls[0].notice, /disabled/, "…with the notice the turn snapshot should carry");

  // A retained callback fires after the disable — twice, to prove the warning is per revoke.
  captured.registerTool(toolDef("late-tool"));
  captured.registerTool(toolDef("late-tool-2"));
  await sleep(20);

  assert.deepEqual(runner.getTools(), [], "a post-disable registration must not revive a tool");
  assert.equal(tools.size, 0, "and must not reach the host registry either");
  assert.deepEqual(runner.getExtensionInfos()[0].tools, [], "nor the instance's registrations");

  const refusals = logEntries.filter((entry) => entry.message.includes("registerTool()"));
  assert.equal(refusals.length, 1, "one warning per revoke, not one per leaked callback");
  assert.equal(refusals[0].level, "warn");

  // A second disable still reports the plain answer: there is nothing to clean up.
  assert.deepEqual(await runner.setEnabled("late", false), {
    ok: true,
    message: 'Extension "late" already disabled',
  });
}

// ============================================================================
// 1b. The lease is revoked BEFORE the (slow) deactivate runs
//
// `deactivate()` can await real work (the LSP extension shuts every server down). Removing tools
// and interceptors only after it returned meant a disabled extension kept running tools and
// rewriting the wire for the whole teardown; a message transformer has no per-call lease check of
// its own, so this ordering is the only thing that stops it.
// ============================================================================
{
  const { runner, tools, disabledCalls } = makeRunner();
  let captured;
  let releaseDeactivate;
  const deactivateGate = new Promise((resolve) => {
    releaseDeactivate = resolve;
  });
  await runner.loadExtension({
    id: "slow-off",
    name: "slow-off",
    activate(ctx) {
      captured = ctx;
      ctx.registerTool(toolDef("slow-off-tool"));
    },
    async deactivate() {
      await deactivateGate;
    },
  });
  assert.notEqual(runner.contextFor("slow-off"), undefined, "the active extension has a live lease");

  const disabling = runner.setEnabled("slow-off", false);
  await tick();
  assert.equal(runner.contextFor("slow-off"), undefined, "the lease is gone while deactivate is still awaiting");

  // The disable is PUBLISHED in that same window. The notice withdraws this turn's section
  // snapshot, so waiting for `deactivate()` (LSP shuts every server down) left the model reading a
  // section that still advertised tools already unregistered.
  assert.equal(disabledCalls.length, 1, "the host hears about the disable before deactivate resolves");
  assert.match(disabledCalls[0].notice, /disabled/);
  assert.equal(
    runner.getExtensionInfos()[0].state,
    "inactive",
    "the panel reads disabled while the extension is still shutting down"
  );

  // A retained callback firing in that window must be refused, not land a tool on a disabled ext.
  captured.registerTool(toolDef("slow-off-late"));
  assert.equal(tools.has("slow-off-late"), false, "a release-time registration is refused");

  releaseDeactivate();
  assert.equal((await disabling).ok, true, "the disable completes");
  assert.equal(runner.contextFor("slow-off"), undefined, "and the lease stays revoked");
  assert.equal(disabledCalls.length, 1, "the transition is announced exactly once");
}

// ============================================================================
// 2. Disabling during activation revokes it, then the activation lands inactive
// ============================================================================
{
  const { runner } = makeRunner();
  let finishActivate;
  const activationGate = new Promise((resolve) => {
    finishActivate = resolve;
  });
  const loading = runner.loadExtension({
    id: "slow",
    name: "slow",
    async activate(ctx) {
      await activationGate;
      ctx.registerTool(toolDef("slow-tool"));
    },
  });
  await tick();

  const during = await runner.setEnabled("slow", false);
  assert.equal(during.ok, true, "disabling during activation is honored, not refused");
  assert.match(during.message, /revoked/i, "and says the activation was revoked");

  finishActivate();
  await loading;
  assert.equal(runner.getExtensionInfos()[0].state, "inactive", "a revoked activation must not become active");
  assert.deepEqual(runner.getTools(), [], "and its registration is refused");
}

// ============================================================================
// 2b. The same during a RUNTIME enable (the runtime toggle guard must not win)
// ============================================================================
//
// A runtime enable holds BOTH `lifecycle.toggle` (the non-reentrancy guard around `applyEnabled`)
// and `lifecycle.activating` (set inside it). Checking the toggle guard first answered "already being
// toggled" and made a hung `activate()` impossible to turn off — the one remedy the revoke branch
// exists for.
{
  const { runner, tools } = makeRunner();
  let finishActivate;
  let activations = 0;
  const activationGate = new Promise((resolve) => {
    finishActivate = resolve;
  });
  await runner.loadExtension({
    id: "slow-enable",
    name: "slow-enable",
    async activate(ctx) {
      activations += 1;
      // The initial load and the post-revoke re-enable return immediately; only the second call
      // (the runtime enable being revoked) hangs.
      if (activations !== 2) return;
      await activationGate;
      ctx.registerTool(toolDef("slow-enable-tool"));
    },
  });
  await runner.setEnabled("slow-enable", false);

  const enabling = runner.setEnabled("slow-enable", true);
  await tick();
  const disabling = await runner.setEnabled("slow-enable", false);
  assert.equal(disabling.ok, true, "a hung RUNTIME activation can still be disabled");
  assert.match(disabling.message, /revoked/i, "and reports the activation as revoked");

  // The revoke must release the toggle guard immediately: the hung enable's `finally` has not run
  // yet, and waiting for an activation that may never settle made the extension unusable.
  const reenabled = await runner.setEnabled("slow-enable", true);
  assert.equal(reenabled.ok, true, "a revoked activation does not block an immediate re-enable");
  assert.equal(runner.getExtensionInfos()[0].state, "active");

  finishActivate();
  await enabling;
  assert.equal(
    runner.getExtensionInfos()[0].state,
    "active",
    "the superseded activation stands down instead of disabling the new incarnation"
  );
  assert.equal(tools.has("slow-enable-tool"), false, "its late registration is refused");
}

// ============================================================================
// 3. destroyAll() during activation leaves nothing behind
// ============================================================================
{
  const { runner, tools } = makeRunner();
  let finishActivate;
  let deactivations = 0;
  const activationGate = new Promise((resolve) => {
    finishActivate = resolve;
  });
  const loading = runner.loadExtension({
    id: "doomed",
    name: "doomed",
    async activate(ctx) {
      await activationGate;
      ctx.registerTool(toolDef("doomed-tool"));
    },
    async deactivate() {
      deactivations += 1;
    },
  });
  await tick();

  await runner.destroyAll();
  finishActivate();
  await assert.rejects(
    () => loading,
    /ExtensionRunner has been destroyed/,
    "an in-flight initial activation must reject instead of returning a dead instance"
  );

  assert.deepEqual(runner.getTools(), [], "a destroyed runner must not gain a tool afterwards");
  assert.equal(tools.size, 0, "the host registry stays empty");
  assert.deepEqual(runner.getExtensionInfos(), [], "and no instance is resurrected");
  assert.equal(
    deactivations,
    2,
    "the revoke branch releases again — the teardown's deactivate ran before activate returned, " +
      "so resources acquired afterwards had no other owner"
  );
}

// ============================================================================
// 3b. A revoke during activate that then FAILS still releases the tail
// ============================================================================
//
// The success path above already re-ran teardown for that race. The catch branch gated on
// `isContextLive`, which is false for an external revoke, so an `activate` that threw AFTER the
// revoke skipped teardown entirely — the LSP extension's case: its `onManager` (and the server
// process) is assigned after an await, so the revoke-time `deactivate` could not see it.
{
  const { runner } = makeRunner();
  let finishActivate;
  let deactivations = 0;
  const activationGate = new Promise((resolve) => {
    finishActivate = resolve;
  });
  const loading = runner.loadExtension({
    id: "doomed-fail",
    name: "doomed-fail",
    async activate(ctx) {
      ctx.registerTool(toolDef("doomed-fail-tool"));
      await activationGate;
      throw new Error("boom after the revoke");
    },
    async deactivate() {
      deactivations += 1;
    },
  });
  await tick();

  await runner.destroyAll();
  finishActivate();
  await assert.rejects(
    () => loading,
    /ExtensionRunner has been destroyed/,
    "a revoked-then-failed activation must not install a dead instance after destroyAll"
  );

  assert.equal(
    deactivations,
    2,
    "the failure path releases again: the revoke's deactivate ran before activate returned, so " +
      "anything acquired afterwards had no other owner"
  );
  // The runtime is already destroyed by `destroyAll`, so this only proves nothing came back — the
  // real subject of the assertion is the second `deactivate()` above.
  assert.deepEqual(runner.getTools(), [], "and nothing the tail registered survives");
}

// ============================================================================
// 3d. destroyAll() during an in-flight RUNTIME enable fails without callbacks/notices
// ============================================================================
{
  let releaseActivate;
  let activations = 0;
  const activationGate = new Promise((resolve) => {
    releaseActivate = resolve;
  });
  const stateChanges = [];
  const enabledCalls = [];
  const runner = new ExtensionRunner({
    onExtensionStateChanged: (id) => stateChanges.push(id),
    onExtensionEnabled: (id) => enabledCalls.push(id),
  });
  await runner.loadExtension({
    id: "enable-destroyed",
    name: "enable-destroyed",
    async activate() {
      activations += 1;
      if (activations === 1) return;
      await activationGate;
    },
  });
  assert.equal((await runner.setEnabled("enable-destroyed", false)).ok, true);
  const enabling = runner.setEnabled("enable-destroyed", true);
  await tick();
  await runner.destroyAll();
  const stateChangesAfterDestroy = stateChanges.length;
  const enabledAfterDestroy = enabledCalls.length;
  releaseActivate();
  const result = await enabling;
  assert.equal(result.ok, false, "an enable whose runner was destroyed settles as a failure");
  assert.match(result.message, /destroyed/i);
  assert.equal(enabledCalls.length, enabledAfterDestroy, "onExtensionEnabled is not called after destroy");
  assert.equal(stateChanges.length, stateChangesAfterDestroy, "no state-change callback fires after destroy");
}

// ============================================================================
// 3c. A revoke-then-failure does not lock the toggle
// ============================================================================
// This does NOT reproduce the original defect (a pre-fix run also enables again); it guards the
// FIX's side effects — the catch must not leave the instance in `error`, and the toggle token must
// be released so the next enable activates a fresh incarnation.
{
  const { runner } = makeRunner();
  let finishActivate;
  let attempt = 0;
  const activationGate = new Promise((resolve) => {
    finishActivate = resolve;
  });
  const loading = runner.loadExtension({
    id: "revoked-then-enabled",
    name: "revoked-then-enabled",
    async activate(ctx) {
      attempt += 1;
      if (attempt === 1) {
        await activationGate;
        throw new Error("failed after the revoke");
      }
      ctx.registerTool(toolDef("second-incarnation-tool"));
    },
    async deactivate() {},
  });
  await tick();

  await runner.setEnabled("revoked-then-enabled", false);
  finishActivate();
  await loading;

  const on = await runner.setEnabled("revoked-then-enabled", true);
  assert.equal(on.ok, true, "the revoked-then-failed activation releases the toggle");
  assert.ok(
    runner.getTools().some((tool) => tool.name === "second-incarnation-tool"),
    "and the next enable activates a fresh incarnation whose tool is live"
  );
}

// ============================================================================
// 4. Re-enable hands out a fresh context; a stale one is dead
// ============================================================================
{
  const { runner, tools } = makeRunner();
  const contexts = [];
  await runner.loadExtension({
    id: "cycle",
    name: "cycle",
    activate(ctx) {
      contexts.push(ctx);
      ctx.registerTool(toolDef(`cycle-tool-${contexts.length}`));
    },
  });
  assert.equal(contexts.length, 1);

  await runner.setEnabled("cycle", false);
  await runner.setEnabled("cycle", true);
  assert.equal(contexts.length, 2, "re-enable calls activate with a context");
  assert.notEqual(contexts[1], contexts[0], "…a NEW one: the context is the lease");

  // The stale context cannot register into the new incarnation.
  contexts[0].registerTool(toolDef("ghost-tool"));
  assert.equal(tools.has("ghost-tool"), false, "a stale context is dead after re-enable");
  assert.equal(tools.has("cycle-tool-2"), true, "the live context's registration stands");

  // And the live one still can (the lease was re-issued, not locked shut).
  contexts[1].registerTool(toolDef("second-tool"));
  assert.equal(tools.has("second-tool"), true);
}

// ============================================================================
// 5. The lease covers the two side-effecting surfaces: ctx.llm and ctx.events.intercept
// ============================================================================
//
// Both were outside it. `ctx.llm.complete` had no `isLive` check at all, so an extension that kept a
// timer (the documented pattern) could spend the user's tokens and the session's budget after the
// panel said "disabled". `ctx.events.intercept` could still drive OTHER extensions' interceptors.
// Neither reaches the host's own state (`intercept` goes to interception only, never to
// observers/retained), so the fix is a refusal, not a rollback.
{
  const tools = new Map();
  const runner = new ExtensionRunner({
    onRegisterTool: (def, ownerId) => tools.set(def.name, { ownerId, def }),
    onUnregisterTool: (name, ownerId) => {
      if (tools.get(name)?.ownerId === ownerId) tools.delete(name);
    },
    // A runtime is required for the live path to succeed; without it the assertion below would pass
    // for the wrong reason (the "no-adapter" rejection).
    getRuntime: () => ({ complete: async () => ({ text: "ok" }) }),
  });

  let fired = 0;
  let live;
  let revoked;
  await runner.loadExtension({
    id: "interceptor",
    name: "interceptor",
    activate(ctx) {
      live = ctx;
      ctx.registerInterceptor("tool:before:lease_probe", () => {
        fired += 1;
        return false;
      });
    },
  });
  await runner.loadExtension({
    id: "caller",
    name: "caller",
    activate(ctx) {
      revoked = ctx;
    },
  });

  assert.deepEqual(await revoked.llm.complete({ prompt: "hi" }), { text: "ok" }, "a live extension may call the model");
  await revoked.events.intercept({ type: "tool:before:lease_probe", payload: {} });
  assert.equal(fired, 1, "a live extension's emit reaches another extension's interceptor");
  assert.equal(revoked.events.hasInterceptors("tool:before:lease_probe"), true);

  await runner.setEnabled("caller", false);

  await assert.rejects(
    () => revoked.llm.complete({ prompt: "hi" }),
    (error) => error?.code === "revoked",
    "a revoked extension's completion is refused (it must not spend tokens)"
  );
  await revoked.events.intercept({ type: "tool:before:lease_probe", payload: {} });
  assert.equal(fired, 1, "and its emit no longer reaches anyone");
  assert.equal(revoked.events.hasInterceptors("tool:before:lease_probe"), false, "nor does it advertise interceptors");

  // The live extension is unaffected — this is a lease, not a global switch.
  assert.equal(live.events.hasInterceptors("tool:before:lease_probe"), true);
  await live.events.intercept({ type: "tool:before:lease_probe", payload: {} });
  assert.equal(fired, 2);

  await runner.destroyAll();
}

// ----------------------------------------------------------------------------
// `observe` is restricted to the declared observable set at RUNTIME too
//
// The types say `ObservableExtensionEvent`, but an extension is plain JS at runtime:
// `observe("*")` would become a second wildcard consumer (core's Event→Log bridge must stay the
// only one), and an internal event name would deliver exactly what `observeAny` withholds.
// ----------------------------------------------------------------------------
{
  const { runner, logEntries, bus } = makeRunner();
  let observed = 0;
  await runner.loadExtension({
    id: "observe-scope",
    name: "observe-scope",
    activate(ctx) {
      ctx.events.observe("*", () => {
        observed += 1;
      });
      ctx.events.observe("tool:chunk", () => {
        observed += 1;
      });
      ctx.events.observe("session:start", () => {
        observed += 1;
      });
    },
  });

  await bus.emit("session:start", {}, { agentId: "observe-scope" });
  await bus.emit("tool:chunk", {}, { agentId: "observe-scope" });
  assert.equal(observed, 1, "only the valid observable subscription fires");
  assert.equal(
    logEntries.filter((entry) => /not an observable extension event/.test(entry.message)).length,
    2,
    "one warning per refused type"
  );
  await runner.destroyAll();
}

// ----------------------------------------------------------------------------
// `ctx.logger` is an event, and an observer that logs must not recurse.
//
// `extension:log` is observable (it has to be: the wildcard log consumer is what records it), so an
// extension logging from its own observer is one frame away from an infinite loop. The emitter drops
// a nested log while one is dispatching; this is the only test of that guard.
// ----------------------------------------------------------------------------
{
  const { runner, logEntries } = makeRunner();
  let observed = 0;
  const api = {
    id: "logger-loop",
    name: "logger-loop",
    async activate(ctx) {
      // `observeAny`, not `observe("*")`: the wildcard is refused at runtime now (the Event→Log
      // bridge must stay core's only wildcard consumer). This test is about logger recursion.
      ctx.events.observeAny(() => {
        observed += 1;
        ctx.logger.warn("nested from observer");
      });
      ctx.logger.info("first");
    },
  };
  await runner.loadExtension(api);
  const extensionRows = () => logEntries.filter((entry) => entry.message.includes("[extension:logger-loop]"));
  assert.equal(extensionRows().length, 1, "the first log is recorded");
  assert.equal(extensionRows()[0].category, "extension", "ctx.logger output is categorized `extension`, not `hooks`");
  assert.equal(observed, 1, "the observer saw that one event");

  const ctx = runner.contextFor("logger-loop");
  assert.ok(ctx, "live context");
  ctx.logger.info("second");
  assert.equal(
    extensionRows().length,
    2,
    `a nested log is dropped, so each outer log is one row (got ${extensionRows().length})`
  );
  assert.ok(observed >= 2, "the observer still runs for the outer frame");
  await runner.destroyAll();
}

// ----------------------------------------------------------------------------
// A load config can declare the extension disabled
//
// `ExtensionConfig.enabled` was part of the public type and read nowhere, so a host passing
// `{ id, enabled: false }` activated the extension anyway — and `ctx.env` (the other half of the
// same config object) had no source. The instance must exist for the management panel and for a
// later `setEnabled(id, true)`, but register nothing and own no live context.
// ----------------------------------------------------------------------------
{
  const { runner, tools } = makeRunner();
  let activated = 0;
  const api = {
    id: "pre-disabled",
    name: "Pre-disabled",
    version: "1.0.0",
    description: "",
    async activate(ctx) {
      activated += 1;
      ctx.registerTool({ ...toolDef("pre-disabled-tool") });
    },
  };
  const instance = await runner.loadExtension(api, { id: "pre-disabled", enabled: false });
  assert.equal(instance.state, "inactive", "a disabled load is registered but not activated");
  assert.equal(activated, 0, "activate() is never called");
  assert.deepEqual(runner.getTools(), [], "no tool is registered");
  assert.equal(tools.size, 0, "and nothing reaches the host registry");
  const info = runner.getExtensionInfos().find((entry) => entry.id === "pre-disabled");
  assert.ok(info, "the management panel still sees the instance");
  assert.equal(info.enabled, false);
  assert.equal(runner.contextFor("pre-disabled"), undefined, "a disabled load owns no live context");

  const enabled = await runner.setEnabled("pre-disabled", true);
  assert.equal(enabled.ok, true, "the instance can be enabled later");
  assert.equal(activated, 1);
  assert.ok(tools.has("pre-disabled-tool"), "enabling activates it for real");
  await runner.destroyAll();
}

// ----------------------------------------------------------------------------
// A failed activation is one outcome regardless of the door
//
// `loadExtension` emitted `agent:extension-error` on a throw; a runtime re-enable did not (only
// `deactivate`/`flush` failures emitted). The two activation paths now share one transaction, so a
// failed retry is recorded like a failed initial load.
// ----------------------------------------------------------------------------
{
  const { runner, logEntries } = makeRunner();
  let attempts = 0;
  const instance = await runner.loadExtension({
    id: "fails-on-retry",
    name: "fails-on-retry",
    async activate() {
      attempts += 1;
      if (attempts > 1) throw new Error("retry exploded");
    },
  });
  assert.equal(instance.state, "active", "the first activation succeeds");

  await runner.setEnabled("fails-on-retry", false);
  const retry = await runner.setEnabled("fails-on-retry", true);
  assert.equal(retry.ok, false, "the failed re-enable reports failure");
  assert.match(retry.message, /retry exploded/);
  assert.equal(runner.getExtensionInfos()[0].state, "error", "and the instance is errored");
  assert.ok(
    logEntries.some((entry) => entry.level === "error" && /retry exploded/.test(entry.message)),
    "a failed re-enable emits agent:extension-error, like an initial load failure"
  );
  await runner.destroyAll();
}

// ----------------------------------------------------------------------------
// A lifecycle callback that never settles is bounded
// ----------------------------------------------------------------------------
// Extensions are third-party code and none of these callbacks has a bounded-work contract, while
// bootstrap awaits `activate` serially: one promise that never settles kept the agent — and every
// later extension — from ever existing. A hung `deactivate` was worse: the lifecycle toggle guard
// kept its token forever, so the extension could never be toggled again.
{
  const { runner } = makeRunner({ callbackTimeoutMs: 20 });
  const instance = await runner.loadExtension({
    id: "hung-activate",
    name: "hung-activate",
    activate: () => new Promise(() => {}),
  });
  assert.equal(instance.state, "error", "a hung activate is a failed activation, not an unbounded wait");
  assert.match(String(instance.error?.message), /did not settle/, "and says it timed out");
  assert.equal(runner.getExtensionInfos()[0].enabled, false, "the panel reflects the failure");
  await runner.destroyAll();
}
{
  const { runner } = makeRunner({ callbackTimeoutMs: 20 });
  await runner.loadExtension({
    id: "hung-deactivate",
    name: "hung-deactivate",
    activate() {},
    deactivate: () => new Promise(() => {}),
  });

  const off = await runner.setEnabled("hung-deactivate", false);
  assert.equal(off.ok, false, "a hung deactivate reports incomplete cleanup without blocking the disable");
  assert.match(off.message, /disabled with errors:.*did not settle/);
  assert.equal(runner.getExtensionInfos()[0].enabled, false, "and the extension is disabled");

  const on = await runner.setEnabled("hung-deactivate", true);
  assert.equal(on.ok, true, "a hung deactivate must not lock the toggle token forever");
  await runner.destroyAll();
}

// ============================================================================
// A disable aborts the incarnation's in-flight completion
// ============================================================================
//
// The lease refuses a NEW call from a revoked context, but a request already in flight kept running:
// it billed, emitted side-query rows, and resolved into code the panel already reported as disabled.
// The incarnation's own abort source is what a disable now pulls.
{
  let observedSignal;
  const runner = new ExtensionRunner({
    getRuntime: () => ({
      complete: async (_id, request) => {
        observedSignal = request.signal;
        // Never resolves on its own: only the disable can settle this request.
        return new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    }),
  });
  let ctx;
  await runner.loadExtension({
    id: "in-flight",
    name: "in-flight",
    activate(context) {
      ctx = context;
    },
  });
  assert.equal(observedSignal, undefined, "no request yet");
  const settled = ctx.llm.complete({ prompt: "hi" }).then(
    () => "resolved",
    () => "rejected"
  );
  assert.equal(observedSignal?.aborted, false, "the request carries a live signal");

  await runner.setEnabled("in-flight", false);
  assert.equal(observedSignal?.aborted, true, "disabling aborts the request that incarnation issued");
  assert.equal(await settled, "rejected");
  await runner.destroyAll();
}

// ============================================================================
// 5. A revoked context's UI calls are refused AT THE RUNNER BOUNDARY and reported
// ============================================================================
// `ctx.ui.*` checked the lease but used to drop the call silently, so a late timer's message vanished
// with no line in the timeline. The runner now passes `onRefused` into the bridge's wrapper; this is
// the assertion for that wiring (the bridge's own three branches are covered in
// `validate:extension-ui-bridge` — without this, deleting the 4th argument would stay green).
{
  const { runner, logEntries } = makeRunner();
  let captured;
  await runner.loadExtension({
    id: "ui-late",
    name: "ui-late",
    activate(ctx) {
      captured = ctx;
    },
  });
  await runner.setEnabled("ui-late", false);

  captured.ui.notify("hello");
  await sleep(20);

  const refusals = logEntries.filter((entry) => entry.message.includes("ui.notify()"));
  assert.equal(refusals.length, 1, "a post-disable `ctx.ui.notify` is reported through the runner");
  assert.equal(refusals[0].level, "warn");
  await runner.destroyAll();
}

// ============================================================================
// 6. A partial teardown retry still releases residual artifacts
// ============================================================================
// The first disable deleted the lease and then failed in a host unregister callback; the residual
// ledger stays for retry. The retry must still release residual artifacts, while a superseded
// incarnation (a newer context already owns the id) must not be touched.
{
  let failUnregister = true;
  const unregistered = [];
  const { runner, tools } = makeRunner({
    onRegisterTool: (def, ownerId) => tools.set(def.name, { ownerId, def }),
    onUnregisterTool: (name, ownerId) => {
      if (failUnregister) {
        failUnregister = false;
        throw new Error("host unregister failed once");
      }
      unregistered.push(name);
      if (tools.get(name)?.ownerId === ownerId) tools.delete(name);
    },
  });
  await runner.loadExtension({
    id: "retry-clean",
    name: "retry-clean",
    activate(ctx) {
      ctx.registerTool(toolDef("retry-clean-tool"));
    },
  });
  const disabled = await runner.setEnabled("retry-clean", false);
  assert.equal(disabled.ok, false, "the teardown reports the host callback failure");
  assert.equal(runner.contextFor("retry-clean"), undefined, "the lease was revoked");
  assert.equal(tools.has("retry-clean-tool"), true, "the failed host unregister left the artifact");

  const enabled = await runner.setEnabled("retry-clean", true);
  assert.equal(enabled.ok, true, "a retry enable succeeds");
  assert.deepEqual(unregistered, ["retry-clean-tool"], "the retry cleanup released the residual registration");
  assert.deepEqual(runner.getExtensionInfos()[0].tools, ["retry-clean-tool"], "no duplicate ledger entry");
  assert.equal(tools.has("retry-clean-tool"), true, "the new incarnation registered its tool");
  await runner.destroyAll();
}

// Same retry guarantee for a command whose host unregister callback failed once: the stack can
// already be gone on retry, yet the host must still be told to remove the ghost command.
{
  let failUnregister = true;
  const unregistered = [];
  const { runner, commands } = makeRunner({
    onRegisterCommand: (cmd) => commands.set(cmd.name, cmd),
    onUnregisterCommand: (name) => {
      if (failUnregister) {
        failUnregister = false;
        throw new Error("host command unregister failed once");
      }
      unregistered.push(name);
      commands.delete(name);
    },
  });
  await runner.loadExtension({
    id: "retry-command",
    name: "retry-command",
    activate(ctx) {
      ctx.registerCommand({ name: "retrycmd", description: "retry command", execute: async () => {} });
    },
  });
  const disabled = await runner.setEnabled("retry-command", false);
  assert.equal(disabled.ok, false, "the command teardown reports the host callback failure");
  const enabled = await runner.setEnabled("retry-command", true);
  assert.equal(enabled.ok, true, "retry enable succeeds");
  assert.deepEqual(unregistered, ["retrycmd"], "the retry still notifies the host to remove the command");
  assert.equal(commands.has("retrycmd"), true, "the new incarnation's command is registered");
  await runner.destroyAll();
}

// ============================================================================
// 7. A throwing tool-output-decorator disposer is retried instead of lost
// ============================================================================
// The disposer retired its active flag and ledger entry BEFORE calling the host disposer. If the
// host threw, `release` put it back in the ledger for retry, but the next call returned at
// `if (!active)` and the decorator stayed installed with no record left.
{
  let disposeCalls = 0;
  let disposed = false;
  const { runner } = makeRunner({
    onRegisterToolOutputDecorator: () => () => {
      disposeCalls += 1;
      if (disposeCalls === 1) throw new Error("decorator disposer failed once");
      disposed = true;
    },
  });
  await runner.loadExtension({
    id: "decorator-retry",
    name: "decorator-retry",
    activate(ctx) {
      ctx.registerToolOutputDecorator("probe", async (context, next) => next(context));
    },
  });
  const off = await runner.setEnabled("decorator-retry", false);
  assert.equal(off.ok, false, "the failed disposer is reported");
  assert.equal(disposed, false, "the host disposer did not succeed yet");
  const on = await runner.setEnabled("decorator-retry", true);
  assert.equal(on.ok, true, "enable retries the residual release before activating");
  assert.equal(disposeCalls, 2, "the throwing disposer was called again, not skipped");
  assert.equal(disposed, true, "and the retry released the decorator");
  await runner.destroyAll();
}

// ============================================================================
// 8. events.off / duplicate events.on keep the registration ledger in sync
// ============================================================================
{
  const { runner } = makeRunner();
  const handler = () => {};
  await runner.loadExtension({
    id: "events-off",
    name: "events-off",
    activate(ctx) {
      ctx.events.on("tool:before:lease_probe", handler);
      ctx.events.off("tool:before:lease_probe", handler);
    },
  });
  assert.equal(
    runner.getEventBus().hasInterceptors("tool:before:lease_probe"),
    false,
    "events.off removed the bus interceptor"
  );
  const off = await runner.setEnabled("events-off", false);
  assert.equal(off.ok, true);
  const again = await runner.setEnabled("events-off", false);
  assert.match(again.message, /already disabled/, "the self-retired interceptor left no ledger residue");
  await runner.destroyAll();
}
{
  const { runner } = makeRunner();
  let fired = 0;
  const handler = () => {
    fired += 1;
  };
  await runner.loadExtension({
    id: "duplicate-on",
    name: "duplicate-on",
    activate(ctx) {
      ctx.events.on("tool:before:lease_probe", handler);
      const duplicateDisposer = ctx.events.on("tool:before:lease_probe", handler);
      duplicateDisposer();
      // Old bug: the duplicate call returned the RAW bus disposer, so calling it left the facade
      // map stale and this next registration was silently skipped (no handler ever fired).
      ctx.registerInterceptor("tool:before:lease_probe", handler);
    },
  });
  await runner.getEventBus().intercept({ type: "tool:before:lease_probe", payload: {} });
  assert.equal(fired, 1, "re-registering the same handler after a duplicate-disposer call works");
  await runner.destroyAll();
}

// ============================================================================
// 9. A duplicate-id replacement releases the old in-flight activation tail
// ============================================================================
// The old instance's late `activate` must still run its second teardown/deactivate. Judging
// "superseded" from the id map marked it superseded because the NEW instance owned the id, and
// skipped both artifact removal and old `deactivate()` — leaking whatever the old tail acquired.
{
  let releaseOldActivate;
  let oldDeactivations = 0;
  const { runner } = makeRunner();
  const activationGate = new Promise((resolve) => {
    releaseOldActivate = resolve;
  });
  const oldLoading = runner.loadExtension({
    id: "dup-tail",
    name: "dup-old",
    async activate() {
      await activationGate;
    },
    async deactivate() {
      oldDeactivations += 1;
    },
  });
  await tick();
  const replacement = await runner.loadExtension({
    id: "dup-tail",
    name: "dup-new",
    activate(ctx) {
      ctx.registerCommand({ name: "dupnewcmd", description: "new", execute: async () => {} });
    },
  });
  assert.equal(replacement.api.name, "dup-new");
  releaseOldActivate();
  await oldLoading;
  assert.equal(
    oldDeactivations,
    2,
    "the old incarnation's late activation tail runs teardown again and calls its deactivate"
  );
  assert.ok(
    runner.getCommands().some((command) => command.name === "dupnewcmd"),
    "the replacement's command stays registered"
  );
  await runner.destroyAll();
}

// ============================================================================
// 10. Same-instance immediate re-enable + a late old activation tail
// ============================================================================
// The old incarnation's late tail must release its OWN tracked artifacts by identity and stand down
// from shared state, while the shared `deactivate()` is withheld while a newer incarnation is live
// (calling it could tear down the newer incarnation's resources).
{
  let releaseOldActivate;
  let activations = 0;
  let deactivations = 0;
  const { runner, tools } = makeRunner();
  const activationGate = new Promise((resolve) => {
    releaseOldActivate = resolve;
  });
  const loading = runner.loadExtension({
    id: "re-enable-tail",
    name: "re-enable-tail",
    async activate(ctx) {
      activations += 1;
      if (activations === 1) {
        await activationGate;
        ctx.registerTool(toolDef("old-tail-tool"));
        return;
      }
      ctx.registerTool(toolDef("new-incarnation-tool"));
    },
    async deactivate() {
      deactivations += 1;
    },
  });
  await tick();

  const disabled = await runner.setEnabled("re-enable-tail", false);
  assert.equal(disabled.ok, true, "the hung activation is revocably disabled");
  assert.equal(deactivations, 1, "the revoke tears down the in-flight incarnation once");

  const enabled = await runner.setEnabled("re-enable-tail", true);
  assert.equal(enabled.ok, true, "same instance can be re-enabled immediately after the revoke");
  assert.ok(tools.has("new-incarnation-tool"), "the newer incarnation activated and registered");

  releaseOldActivate();
  await loading;
  assert.equal(
    runner.getExtensionInfos()[0].state,
    "active",
    "the old revoked tail must not overwrite the newer incarnation's state"
  );
  assert.ok(tools.has("new-incarnation-tool"), "the newer incarnation's artifact survives the old tail");
  assert.equal(tools.has("old-tail-tool"), false, "the old tail's late registration is refused");
  assert.equal(deactivations, 1, "shared deactivate is NOT re-invoked while a newer incarnation is live");
  assert.ok(
    runner.getExtensionInfos()[0].tools.includes("new-incarnation-tool"),
    "the displayed registration ledger is the newer incarnation's, not the old tail's"
  );
  await runner.destroyAll();
}

// ----------------------------------------------------------------------------
// 10b. Same-instance re-enable + an old activation tail that REJECTS
// ----------------------------------------------------------------------------
{
  let releaseOldActivate;
  let activations = 0;
  let deactivations = 0;
  const errors = [];
  const { runner, tools, bus } = makeRunner();
  bus.on("agent:extension-error", (event) => errors.push(event.payload));
  const activationGate = new Promise((resolve) => {
    releaseOldActivate = resolve;
  });
  const loading = runner.loadExtension({
    id: "re-enable-reject",
    name: "re-enable-reject",
    async activate(ctx) {
      activations += 1;
      if (activations === 1) {
        await activationGate;
        throw new Error("old tail failed after re-enable");
      }
      ctx.registerTool(toolDef("reject-new-tool"));
    },
    async deactivate() {
      deactivations += 1;
    },
  });
  await tick();

  assert.equal((await runner.setEnabled("re-enable-reject", false)).ok, true);
  assert.equal((await runner.setEnabled("re-enable-reject", true)).ok, true);
  releaseOldActivate();
  await loading;

  assert.equal(
    runner.getExtensionInfos()[0].state,
    "active",
    "a late-rejecting superseded activation must not mark the newer incarnation as errored"
  );
  assert.ok(tools.has("reject-new-tool"), "the newer incarnation's tool stays registered");
  assert.equal(deactivations, 1, "shared deactivate is not re-invoked while the newer incarnation is live");
  assert.ok(
    errors.some((payload) => payload.phase === "activate" && /old tail failed after re-enable/.test(payload.error)),
    "the old activation failure is still reported"
  );
  await runner.destroyAll();
}

// ----------------------------------------------------------------------------
// 10c. Once no newer incarnation is live, the old tail may re-invoke deactivate
// ----------------------------------------------------------------------------
{
  let releaseOldActivate;
  let activations = 0;
  let deactivations = 0;
  const { runner } = makeRunner();
  const activationGate = new Promise((resolve) => {
    releaseOldActivate = resolve;
  });
  const loading = runner.loadExtension({
    id: "re-enable-then-off",
    name: "re-enable-then-off",
    async activate(ctx) {
      activations += 1;
      if (activations === 1) {
        await activationGate;
        return;
      }
      ctx.registerTool(toolDef("temporary-tool"));
    },
    async deactivate() {
      deactivations += 1;
    },
  });
  await tick();
  assert.equal((await runner.setEnabled("re-enable-then-off", false)).ok, true);
  assert.equal((await runner.setEnabled("re-enable-then-off", true)).ok, true);
  assert.equal((await runner.setEnabled("re-enable-then-off", false)).ok, true);
  assert.equal(deactivations, 2, "disable of the newer incarnation deactivated once more");

  releaseOldActivate();
  await loading;
  assert.equal(
    deactivations,
    3,
    "with no newer live/activating incarnation, the old late tail re-invokes the shared deactivate"
  );
  assert.equal(runner.getExtensionInfos()[0].state, "inactive", "the instance stays inactive");
  await runner.destroyAll();
}

// ============================================================================
// 11. A duplicate replacement callback cannot install into a destroyed runner
// ============================================================================
{
  const holder = {};
  let replacementActivated = false;
  const created = makeRunner({
    onExtensionDisabled: () => {
      holder.destroy = holder.runner.destroyAll();
    },
  });
  const runner = created.runner;
  holder.runner = runner;
  await runner.loadExtension({
    id: "replace-destroy",
    name: "old",
    activate() {},
  });

  await assert.rejects(
    () =>
      runner.loadExtension({
        id: "replace-destroy",
        name: "new",
        activate() {
          replacementActivated = true;
        },
      }),
    /ExtensionRunner has been destroyed/,
    "a replacement load must fail once the onExtensionDisabled callback destroyed the runner"
  );
  await holder.destroy;
  assert.equal(replacementActivated, false, "the destroyed runner never installs/activates the replacement");
  assert.deepEqual(runner.getExtensionInfos(), [], "no instance is left behind");
  assert.deepEqual(runner.getTools(), [], "no artifact is left behind");
}

// ============================================================================
// 12. An abandoned runtime-enable toggle cannot wedge same-id replacement
// ============================================================================
// `setEnabled(true)` hangs inside activate(); `destroyExtension` revokes the incarnation but must
// release the paired toggle, otherwise `quiesceForReplacement` awaits its settle forever.
{
  let releaseActivate;
  let activations = 0;
  const { runner, tools } = makeRunner();
  const activationGate = new Promise((resolve) => {
    releaseActivate = resolve;
  });
  const instance = await runner.loadExtension({
    id: "orphan-toggle",
    name: "orphan-toggle",
    async activate() {
      activations += 1;
      if (activations === 1) return;
      await activationGate;
    },
  });
  assert.equal((await runner.setEnabled("orphan-toggle", false)).ok, true);
  const enabling = runner.setEnabled("orphan-toggle", true);
  await tick();
  await runner.destroyExtension(instance);

  let timer;
  const replacement = await Promise.race([
    runner.loadExtension({
      id: "orphan-toggle",
      name: "replacement",
      activate(ctx) {
        ctx.registerTool(toolDef("replacement-tool"));
      },
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("loadExtension hung behind an abandoned activation toggle")), 500);
    }),
  ]);
  clearTimeout(timer);
  assert.equal(replacement.api.name, "replacement", "same-id replacement completes after destroyExtension");
  assert.ok(tools.has("replacement-tool"), "the replacement activated and registered");

  releaseActivate();
  const abandoned = await enabling;
  assert.equal(abandoned.ok, false, "the abandoned enable settles as not enabled");
  await runner.destroyAll();
}

// ============================================================================
// 13. Residual-cleanup failure before enable is fail-closed (not a second stack)
// ============================================================================
{
  const unregistered = [];
  let failUnregister = true;
  let activations = 0;
  let deactivations = 0;
  const { runner, tools } = makeRunner({
    onUnregisterTool: (name) => {
      if (failUnregister) throw new Error("host unregister still failing");
      unregistered.push(name);
      tools.delete(name);
    },
  });
  await runner.loadExtension({
    id: "fail-closed",
    name: "fail-closed",
    activate(ctx) {
      activations += 1;
      ctx.registerTool(toolDef("fail-closed-tool"));
    },
    deactivate() {
      deactivations += 1;
    },
  });

  const off = await runner.setEnabled("fail-closed", false);
  assert.equal(off.ok, false, "the failed teardown is reported");
  assert.equal(tools.has("fail-closed-tool"), true, "the failed host unregister left residual artifact");

  const blocked = await runner.setEnabled("fail-closed", true);
  assert.equal(blocked.ok, false, "a still-failing residual cleanup refuses enable (fail-closed)");
  assert.match(blocked.message, /Failed to clean up "fail-closed"/);
  assert.equal(activations, 1, "no second incarnation was activated over the residual artifact");
  assert.equal(tools.has("fail-closed-tool"), true, "the residual artifact was not silently replaced");
  assert.equal(runner.getExtensionInfos()[0].state, "inactive");
  assert.equal(deactivations, 1);

  failUnregister = false;
  const recovered = await runner.setEnabled("fail-closed", true);
  assert.equal(recovered.ok, true, "once cleanup succeeds, enable activates a fresh incarnation");
  assert.equal(activations, 2);
  assert.deepEqual(unregistered, ["fail-closed-tool"], "the retried cleanup released the residual artifact");
  assert.equal(runner.getExtensionInfos()[0].tools.length, 1, "the fresh incarnation has one ledger entry");
  await runner.destroyAll();
}

// ============================================================================
// 14. Observer / UI-subscribe / message-transformer share the one ledger rule
// ============================================================================
{
  const { runner, tools, bus } = makeRunner();
  let oldObserverFired = 0;
  let liveObserverFired = 0;
  await runner.loadExtension({
    id: "self-retire",
    name: "self-retire",
    activate(ctx) {
      const offObserver = ctx.events.observe("session:start", () => {
        oldObserverFired += 1;
      });
      const offUi = ctx.ui.subscribe("notify", () => {});
      const offTransformer = ctx.registerMessageTransformer((c) => c.messages);
      offObserver();
      offUi();
      offTransformer();
      ctx.events.observe("session:start", () => {
        liveObserverFired += 1;
      });
      ctx.ui.render("footer", "self-retire", "slot");
    },
  });

  assert.equal(runner.hasMessageTransformers(), false, "self-disposed transformer is gone");
  await bus.emit("session:start", {}, { agentId: "self-retire" });
  assert.equal(oldObserverFired, 0, "self-disposed observer stopped");
  assert.equal(liveObserverFired, 1, "an observer registered after self-retirement is tracked");
  assert.equal(
    runner.getUISlots().footer?.["self-retire"],
    "slot",
    "the self-retired UI subscribe did not affect rendering"
  );

  const off = await runner.setEnabled("self-retire", false);
  assert.equal(off.ok, true, "disable succeeds");
  assert.equal(runner.getUISlots().footer?.["self-retire"], undefined, "disable still clears the extension's UI slot");
  await bus.emit("session:start", {}, { agentId: "self-retire" });
  assert.equal(liveObserverFired, 1, "disable unsubscribes the re-registered observer");
  const again = await runner.setEnabled("self-retire", false);
  assert.match(again.message, /already disabled/, "self-retired ledger entries left no residue");
  assert.deepEqual(runner.getTools(), [], "no tool artifact was involved");
  assert.ok(tools.size === 0);
  await runner.destroyAll();
}

// A stale transformer disposer declines its release (`false`), so the ledger entry stays attached
// to the live registration and is cleared once by disable — not left behind and not emptied early.
{
  const { runner } = makeRunner();
  let disposeFirst;
  await runner.loadExtension({
    id: "stale-transformer-ledger",
    name: "stale-transformer-ledger",
    activate(ctx) {
      disposeFirst = ctx.registerMessageTransformer((c) => c.messages);
      ctx.registerMessageTransformer((c) => c.messages);
      disposeFirst();
    },
  });
  assert.equal(runner.hasMessageTransformers(), true, "the stale disposer left the newer transformer live");
  const off = await runner.setEnabled("stale-transformer-ledger", false);
  assert.equal(off.ok, true);
  assert.equal(runner.hasMessageTransformers(), false, "disable cleared the live transformer");
  const again = await runner.setEnabled("stale-transformer-ledger", false);
  assert.match(again.message, /already disabled/, "teardown retired the transformer ledger entry exactly once");
  await runner.destroyAll();
}

// ============================================================================
// 15. Duplicate replacement fails closed on old cleanup failure; old tail cannot touch new artifacts
// ============================================================================
{
  const tools = new Map();
  const commands = new Map();
  const owners = [];
  let failUnregister = true;
  const runner = new ExtensionRunner({
    onRegisterTool: (def, ownerId) => {
      owners.push(ownerId);
      tools.set(def.name, { ownerId, def });
    },
    onUnregisterTool: (name, ownerId) => {
      if (failUnregister) throw new Error("old tool unregister failed");
      if (tools.get(name)?.ownerId === ownerId) tools.delete(name);
    },
    onRegisterCommand: (cmd) => commands.set(cmd.name, cmd),
    onUnregisterCommand: (name) => {
      if (failUnregister) throw new Error("old command unregister failed");
      commands.delete(name);
    },
  });

  let releaseOldActivate;
  const oldGate = new Promise((resolve) => {
    releaseOldActivate = resolve;
  });
  const oldLoading = runner.loadExtension({
    id: "dup-cleanup",
    name: "old",
    async activate(ctx) {
      ctx.registerTool({ ...toolDef("shared-tool"), description: "old-tool" });
      ctx.registerCommand({ name: "sharedcmd", description: "old", execute: async () => {} });
      ctx.registerMessageTransformer((c) => c.messages);
      await oldGate;
    },
  });
  await tick();

  await assert.rejects(
    () =>
      runner.loadExtension({
        id: "dup-cleanup",
        name: "new-rejected",
        activate() {},
      }),
    /old tool unregister failed/,
    "a duplicate replacement whose old cleanup fails is refused (fail-closed)"
  );
  const infosAfterFailure = runner.getExtensionInfos();
  assert.equal(infosAfterFailure.length, 1, "the old lifecycle is retained after a failed replacement");
  assert.equal(infosAfterFailure[0].name, "old", "the retained lifecycle is the old instance");
  assert.ok(infosAfterFailure[0].tools.includes("shared-tool"), "its residual ledger stays available for retry");
  assert.equal(tools.get("shared-tool")?.def.description, "old-tool", "the old host artifact was not lost");

  failUnregister = false;
  const replacement = await runner.loadExtension({
    id: "dup-cleanup",
    name: "new",
    activate(ctx) {
      ctx.registerTool({ ...toolDef("shared-tool"), description: "new-tool" });
      ctx.registerCommand({ name: "sharedcmd", description: "new", execute: async () => {} });
      ctx.registerMessageTransformer((c) => c.messages);
    },
  });
  assert.equal(replacement.api.name, "new", "once cleanup succeeds the replacement installs");
  assert.equal(runner.getExtensionInfos().length, 1);
  const replacementToolOwner = tools.get("shared-tool")?.ownerId;
  assert.ok(
    replacementToolOwner && replacementToolOwner !== owners[0],
    "each incarnation registers under its own owner id"
  );
  assert.equal(tools.get("shared-tool")?.def.description, "new-tool");
  assert.equal(commands.get("sharedcmd")?.description, "new");

  // The old activation tail settles after the replacement is live.
  releaseOldActivate();
  await oldLoading;
  assert.equal(
    runner.getTools().find((tool) => tool.name === "shared-tool")?.description,
    "new-tool",
    "old tail cannot unregister the new tool"
  );
  assert.equal(tools.get("shared-tool")?.ownerId, replacementToolOwner, "old tail cannot unregister the new tool");
  assert.equal(commands.get("sharedcmd")?.description, "new", "old tail cannot unregister the new command");
  assert.equal(runner.hasMessageTransformers(), true, "old tail cannot clear the new transformer");
  await runner.destroyAll();
}

// ============================================================================
// 16. Same provider registered twice: old disposer cannot remove the new registration
// ============================================================================
{
  const { runner } = makeRunner();
  const provider = { content: () => "live-provider" };
  let disposeFirst;
  await runner.loadExtension({
    id: "provider-token",
    name: "provider-token",
    activate(ctx) {
      disposeFirst = ctx.registerContextProvider(provider);
      ctx.registerContextProvider(provider);
    },
  });
  disposeFirst();
  const collected = await runner.collectBeforeAgentStart("hello", "agent");
  assert.match(
    collected.turnContextSections?.find((section) => section.id === "ext:provider-token")?.content ?? "",
    /live-provider/,
    "disposing the first registration leaves the second (same-function) provider live"
  );
  const off = await runner.setEnabled("provider-token", false);
  assert.equal(off.ok, true, "disable still tears down the live provider");
  const again = await runner.setEnabled("provider-token", false);
  assert.match(again.message, /already disabled/, "provider ledger has no residue after teardown");
  await runner.destroyAll();
}

console.log("\nvalidate-extension-lifecycle-lease: all assertions passed");
