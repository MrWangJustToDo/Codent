/**
 * Resource cleanup failures must be visible in disable results without preventing lease revocation.
 * Run: pnpm --filter @codent/core run validate:extension-disable-errors
 */
import assert from "node:assert/strict";

import { createAgentEventBus, ExtensionRunner } from "../dist/dev.mjs";

const tool = {
  name: "cleanup-tool",
  description: "cleanup tool",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({}),
};

// Exercise both the ordinary disable and the preemptive disable-during-activation entry points.
for (const activating of [false, true]) {
  for (const failure of ["throw", "reject", "timeout"]) {
    const errors = [];
    const transitions = [];
    const eventBus = createAgentEventBus();
    eventBus.on("agent:extension-error", (event) => errors.push(event.payload));
    const runner = new ExtensionRunner({
      eventBus,
      callbackTimeoutMs: 100,
      onExtensionStateChanged: (id) => transitions.push(id),
    });
    let context;
    let releaseActivation;
    const activationGate = new Promise((resolve) => {
      releaseActivation = resolve;
    });
    let failCleanup = true;
    const extension = {
      id: "cleanup-failure",
      activate(ctx) {
        context = ctx;
        ctx.registerTool(tool);
        ctx.registerCommand({ name: "cleanup-command", description: "cleanup command", execute: async () => {} });
        if (activating) return activationGate;
      },
      deactivate() {
        if (!failCleanup) return;
        if (failure === "throw") throw new Error("cleanup threw");
        if (failure === "reject") return Promise.reject(new Error("cleanup rejected"));
        return new Promise(() => {});
      },
    };
    const loaded = runner.loadExtension(extension);
    if (!activating) await loaded;
    const transitionsBeforeDisable = transitions.length;
    const off = await runner.setEnabled(extension.id, false);
    const label = `${activating ? "activating" : "active"}/${failure}`;
    assert.equal(off.ok, false, `${label}: cleanup failure reaches the result`);
    assert.match(off.message, /disabled.*with errors:/);
    assert.match(off.message, failure === "timeout" ? /did not settle/ : /cleanup (threw|rejected)/);
    assert.equal(runner.getExtensionInfos()[0].state, "inactive", `${label}: dispatch is disabled anyway`);
    assert.equal(runner.getTools().length, 0, `${label}: no tools remain`);
    assert.equal(runner.getCommands().length, 0, `${label}: no commands remain`);
    assert.equal(transitions.length, transitionsBeforeDisable + 1, `${label}: one disable transition`);
    assert.equal(errors.filter((event) => event.phase === "deactivate").length, 1, `${label}: one error event`);
    assert.equal(errors.filter((event) => event.phase === "teardown").length, 0, `${label}: no duplicate error`);

    context.registerTool({ ...tool, name: "late-tool" });
    assert.equal(runner.getTools().length, 0, `${label}: the old lease cannot revive tools`);
    const repeated = await runner.setEnabled(extension.id, false);
    assert.equal(repeated.ok, false, `${label}: already-disabled does not erase the cleanup failure`);
    assert.match(repeated.message, /already disabled with errors:/);

    // Let a revoked activation's late tail finish cleanup before installing the next incarnation.
    failCleanup = false;
    releaseActivation();
    await loaded;
    const on = await runner.setEnabled(extension.id, true);
    assert.equal(on.ok, true, `${label}: the toggle guard was released`);
    assert.equal(runner.getTools().length, 1, `${label}: fresh registrations land`);
    const cleanOff = await runner.setEnabled(extension.id, false);
    assert.equal(cleanOff.ok, true, `${label}: a new incarnation does not inherit the old error`);
    assert.doesNotMatch(cleanOff.message, /with errors/);
    await runner.destroyAll();
  }
}

// Whole-runner teardown remains best-effort: a faulty extension cannot skip the other owners.
{
  const runner = new ExtensionRunner({});
  let otherDeactivated = false;
  await runner.loadExtension({
    id: "broken-cleanup",
    activate() {},
    deactivate() {
      throw new Error("cleanup failed");
    },
  });
  await runner.loadExtension({
    id: "other-owner",
    activate() {},
    deactivate() {
      otherDeactivated = true;
    },
  });
  await runner.destroyAll();
  assert.equal(otherDeactivated, true);
  assert.equal(runner.getExtensionInfos().length, 0);
}

console.log("Extension disable cleanup-error regressions passed.");
