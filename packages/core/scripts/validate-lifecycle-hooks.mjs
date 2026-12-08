/**
 * The lifecycle interceptor point, and the points that are NOT interceptors.
 *
 * There is exactly ONE new interceptor in the hooks surface: `prompt:submit`, the veto a hook gets
 * over a user message before it reaches the transcript. Everything else a hook observes —
 * `agent:stop`, `subagent:stop`, `compact:before` — is backed by an event the run ALREADY emits
 * (`agent:stop`, `compaction:<kind>-start`), so a hook subscribes to it. Adding an interceptor for
 * those would mean a second dispatch call in the controller and a second payload to keep in step with
 * the observer payload; this file pins that they are NOT interceptor names, so the duplication cannot
 * creep back.
 *
 * `prompt:submit` cannot be an observer: extension observers are synchronous and cannot await a shell
 * command, and the veto has to land BEFORE the transcript row exists.
 *
 * Run: pnpm --filter @codent/core run validate:lifecycle-hooks
 */

import assert from "node:assert/strict";

import {
  emitPromptSubmitHook,
  isInterceptorHook,
  observableExtensionEvents,
  OBSERVER_HOOK_POINTS,
  OBSERVER_HOOK_SOURCES,
  STATIC_INTERCEPTOR_HOOKS,
} from "../dist/dev.mjs";

const pass = (name) => console.log(`  ✓ ${name}`);

/** A runner whose bus answers with a fixed verdict, recording what it was asked. */
function fakeRunner(answer) {
  const seen = [];
  return {
    seen,
    getEventBus: () => ({
      intercept: async (event) => {
        seen.push(event);
        if (answer) await answer(event);
      },
    }),
  };
}

// ============================================================================
// 1. One new interceptor, and it is the one that needs a verdict
// ============================================================================

{
  assert.equal(isInterceptorHook("prompt:submit"), true, "the prompt veto is registerable");

  // The observer-backed points must NOT be interceptors: an interceptor would need a controller to
  // dispatch it, which is the out-of-band call this design removes.
  for (const point of ["agent:stop", "subagent:stop", "compact:before"]) {
    assert.equal(isInterceptorHook(point), false, `"${point}" must be observer-backed, not an interceptor`);
    assert.equal(
      STATIC_INTERCEPTOR_HOOKS.includes(point),
      false,
      `"${point}" must not be in the interceptor closed set`
    );
  }
  pass("`prompt:submit` is the only new interceptor; the observe points are not interceptors");

  // …and every observer-backed point is backed by an event extensions can actually subscribe to.
  const observable = new Set(observableExtensionEvents());
  for (const point of OBSERVER_HOOK_POINTS) {
    const sources = OBSERVER_HOOK_SOURCES[point];
    assert.ok(sources.length > 0, `"${point}" must name at least one source event`);
    for (const source of sources) {
      assert.equal(observable.has(source), true, `"${point}" is backed by "${source}", which must be observable`);
    }
  }
  pass("every observer-backed config point is backed by an observable event");
}

// ============================================================================
// 2. Verdict reading: explicit skip honoured, failures fail OPEN
// ============================================================================

{
  const explicit = fakeRunner((event) => {
    event.skip = true;
    event.reason = "no secrets in the prompt";
  });
  const verdict = await emitPromptSubmitHook(explicit, { prompt: "api_key=…", agentId: "a1" });
  assert.deepEqual(verdict, { skip: true, reason: "no secrets in the prompt" });
  pass("an explicit skip carries its reason back");

  const quiet = fakeRunner();
  assert.deepEqual(await emitPromptSubmitHook(quiet, { prompt: "hi", agentId: "a1" }), { skip: false });
  pass("no interceptor means admitted");

  // A throwing handler is marked `handlerError` by the bus; the prompt must still be admitted.
  const throwing = fakeRunner((event) => {
    event.handlerError = true;
    event.skip = true; // the bus also sets the veto on the failure path
  });
  assert.deepEqual(
    await emitPromptSubmitHook(throwing, { prompt: "hi", agentId: "a1" }),
    { skip: false },
    "a broken hook must not swallow the user's message"
  );
  pass("a failed prompt:submit hook fails OPEN");

  const seen = explicit.seen[0];
  assert.equal(seen.type, "prompt:submit");
  assert.deepEqual(seen.payload, { prompt: "api_key=…", agentId: "a1" });
  pass("the event carries the point name and the payload unchanged");
}

// ============================================================================
// 3. The removed dispatch seams stay removed
// ============================================================================

{
  // `finalizeManagedAgentRun` and `CompactionController.begin` must not dispatch hooks: the events
  // they emit ARE the hook surface. Reading the source is the only way to assert an absence, and an
  // absence is exactly what keeps the two payloads from drifting apart again.
  const { readFile } = await import("node:fs/promises");
  const runLifecycle = await readFile(new URL("../src/agent/run/run-lifecycle.ts", import.meta.url), "utf8");
  const compaction = await readFile(
    new URL("../src/agent/compaction/compaction-controller.ts", import.meta.url),
    "utf8"
  );

  for (const [label, source] of [
    ["run-lifecycle.ts", runLifecycle],
    ["compaction-controller.ts", compaction],
  ]) {
    assert.equal(source.includes("dispatchHook"), false, `${label} must not call a hook dispatcher`);
    assert.equal(source.includes("fireInterceptorHook"), false, `${label} must not dispatch interceptors`);
  }
  pass("no controller dispatches hooks: the emitted events are the hook surface");

  // `prompt:submit` goes through the SAME path as `tool:before`: one emitter per moment, wrapping one
  // `bus.intercept`, with the identity folded in by the host. There is no generic dispatcher left to
  // offer a hook point the run does not emit.
  const chatHost = await readFile(new URL("../src/runtime-types/chat-host.ts", import.meta.url), "utf8");
  assert.match(chatHost, /runPromptSubmitHook/, "the port names the moment, like runToolBeforeHook");
  // Comments legitimately NAME the removed shape (that is how the next reader learns why it is gone),
  // so the check runs on code lines only.
  const chatHostCode = chatHost
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith("*") && !trimmed.startsWith("//") && !trimmed.startsWith("/*");
    })
    .join("\n");
  assert.equal(
    /dispatchHook\??\s*[:(]/.test(chatHostCode),
    false,
    "the generic dispatcher must not come back (it was a second authority on which points exist)"
  );
  pass("prompt admission is a moment-named port method, not a generic dispatcher");

  // The emission those hooks rely on is still there.
  assert.match(runLifecycle, /emitEvent\("agent:stop"/, "agent:stop is still emitted");
  assert.match(compaction, /compaction:manual-start/, "the compaction start events are still emitted");
  pass("the events that back the observer points are still emitted");
}

console.log("validate:lifecycle-hooks — all assertions passed");
