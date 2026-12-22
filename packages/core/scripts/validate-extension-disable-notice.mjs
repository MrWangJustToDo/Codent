/**
 * Validation for the unified `registerContextProvider({ content, disabledContent })`
 * disabled-notice semantics.
 *
 * Verifies that disabling at runtime injects the extension's custom disabledContent
 * into turn-context under the same kind tag; that undefined/absent falls back to a
 * generic notice; that an empty string opts out entirely; and that re-enabling
 * clears the notice.
 *
 * Run: pnpm --filter @codent/core run validate:extension-disable-notice
 */

import assert from "node:assert/strict";

import { clearCoreEnv, ExtensionRunner, registerCoreEnv, TurnContextController } from "../dist/dev.mjs";

import { fakeModeState } from "./helpers/mode-state.mjs";

async function collect(runner, id) {
  await runner.setEnabled(id, false);
  const collected = await runner.collectBeforeAgentStart("x", "id");
  return collected.turnContextSections ?? [];
}

async function disableText(runner, id) {
  const sections = await collect(runner, id);
  // Extension kinds are namespaced: `ext:<id>`.
  const section = sections.find((s) => s.id === `ext:${id}`);
  return section?.content ?? "";
}

// 1. Custom disabledContent via registerContextProvider({ disabledContent }).
{
  const runner = new ExtensionRunner({});
  await runner.loadExtension({
    id: "custom",
    name: "Custom Ext",
    version: "1.0.0",
    description: "custom notice",
    activate(ctx) {
      ctx.registerContextProvider({
        content: () => "widgets on",
        disabledContent: () => "Custom ext is switched off — its widgets are gone.",
      });
    },
  });
  // Enabled: content injected under its own kind.
  const enabled = await runner.collectBeforeAgentStart("x", "id");
  assert.deepEqual(enabled.turnContextSections, [{ id: "ext:custom", content: "widgets on" }]);
  // Disabled: same tag, disabled notice only.
  const text = await disableText(runner, "custom");
  assert.equal(text, "Custom ext is switched off — its widgets are gone.");
}

// 2. No disabledContent -> generic default (still informative).
{
  const runner = new ExtensionRunner({});
  await runner.loadExtension({
    id: "plain",
    name: "Plain Ext",
    version: "1.0.0",
    description: "no custom notice",
    activate(ctx) {
      ctx.registerContextProvider({ content: () => "active" });
    },
  });
  const text = await disableText(runner, "plain");
  assert.match(text, /Plain Ext.*is disabled/);
}

// 3. Empty string -> opt out (no notice at all).
{
  const runner = new ExtensionRunner({});
  await runner.loadExtension({
    id: "muted",
    name: "Muted Ext",
    version: "1.0.0",
    description: "silent on disable",
    activate(ctx) {
      ctx.registerContextProvider({
        content: () => "active",
        disabledContent: () => "   ",
      });
    },
  });
  const text = await disableText(runner, "muted");
  assert.equal(text, "", "empty/whitespace disabledContent should inject nothing");
}

// 4. Re-enabling clears the notice and restores the content under the same tag.
{
  const runner = new ExtensionRunner({});
  await runner.loadExtension({
    id: "toggle",
    name: "Toggle Ext",
    version: "1.0.0",
    description: "clear on enable",
    activate(ctx) {
      ctx.registerContextProvider({
        content: () => "toggle active",
        disabledContent: () => "toggle is off",
      });
    },
  });
  await runner.setEnabled("toggle", false);
  const off = await runner.collectBeforeAgentStart("x", "id");
  assert.match(off.turnContextSections?.[0]?.content ?? "", /toggle is off/);
  await runner.setEnabled("toggle", true);
  const on = await runner.collectBeforeAgentStart("x", "id");
  assert.deepEqual(on.turnContextSections, [{ id: "ext:toggle", content: "toggle active" }]);
}

// 5. A mid-turn re-enable takes the notice back out of the CURRENT turn's snapshot.
//
// The disable path is wired through `onExtensionDisabled` → `clearExtensionTurnContext(id, notice)`,
// which replaces the live section with the notice. Without the mirror callback the notice stayed
// for the rest of the turn while the tools were live again (the next prepared turn was correct,
// which is why the runner-level assertions above could not see it).
{
  const env = {
    rootPath: "/repo",
    getPlatform: async () => "linux",
    getArch: async () => "x64",
    getEnv: async () => ({}),
    homedir: async () => "/home/user",
    fs: {
      readFile: async () => {
        throw new Error("ENOENT");
      },
      writeFile: async () => {},
      exists: async () => false,
      readdir: async () => [],
      stat: async () => {
        throw new Error("ENOENT");
      },
    },
    runCommand: async () => ({ stdout: "", stderr: "", code: 0 }),
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    fetch: async () => new Response(),
  };
  registerCoreEnv(env);
  try {
    const events = [];
    // The controller is created after the runner (it needs it) but the callbacks only fire on
    // toggles, which happen below.
    let controller;
    const runner = new ExtensionRunner({
      getCoreEnv: () => env,
      onExtensionDisabled: (extensionId, notice) => {
        events.push(["disabled", extensionId]);
        controller.clearExtensionSections(extensionId, notice);
      },
      onExtensionEnabled: (extensionId) => {
        events.push(["enabled", extensionId]);
        controller.clearExtensionSections(extensionId);
      },
    });
    controller = new TurnContextController({
      agentId: "agent",
      getConfig: () => ({ model: "m", modelStyle: "openai" }),
      getCoreEnv: () => env,
      getSessionId: () => "s",
      getModeState: () => fakeModeState(),
      getExtensionRunner: () => runner,
      getParentId: () => undefined,
      onPromptBefore: () => {},
      invalidateRunner: () => {},
    });

    await runner.loadExtension({
      id: "turn",
      name: "Turn Ext",
      activate(ctx) {
        ctx.registerContextProvider({ content: () => "turn live", disabledContent: () => "turn off" });
      },
    });

    const section = async () =>
      (await controller.getDynamicTurnContextSections()).find((s) => s.key === "ext:turn")?.content;

    await controller.collectExtensionPromptHooks("hi");
    assert.equal(await section(), "turn live", "prepared turn carries the live section");

    await runner.setEnabled("turn", false);
    // The disable publishes the generic notice BEFORE the `disabledContent` producer is awaited
    // (withdrawing the section immediately), then updates the CURRENT turn with the producer's
    // custom wording once captured.
    assert.equal(await section(), "turn off", "the custom notice updates the current turn snapshot");
    assert.deepEqual(
      events,
      [
        ["disabled", "turn"],
        ["disabled", "turn"],
      ],
      "disable notifies once immediately and once with the producer's final wording"
    );
    await controller.collectExtensionPromptHooks("next");
    assert.equal(await section(), "turn off", "the producer's wording also lands on the next prepared turn");

    await runner.setEnabled("turn", true);
    assert.equal(await section(), undefined, "mid-turn re-enable removes the disabled notice from this turn");
    assert.deepEqual(
      events,
      [
        ["disabled", "turn"],
        ["disabled", "turn"],
        ["enabled", "turn"],
      ],
      "enable notifies the host once"
    );

    // A no-op enable is not a transition and must not notify again.
    await runner.setEnabled("turn", true);
    assert.equal(events.filter(([kind]) => kind === "enabled").length, 1, "already-enabled emits nothing");

    await controller.collectExtensionPromptHooks("next");
    assert.equal(await section(), "turn live", "the live section returns on the next prepared turn");

    // A huge custom notice is bounded on the CURRENT turn snapshot too (same 32KB budget as the
    // stored notice), not only on the next prepared turn.
    await runner.loadExtension({
      id: "big-notice",
      name: "Big Notice",
      activate(ctx) {
        ctx.registerContextProvider({
          content: () => "big live",
          // Put an astral character right at the byte boundary: truncation must not split it.
          disabledContent: () => `${"a".repeat(32_749)}😀${"b".repeat(100)}`,
        });
      },
    });
    await controller.collectExtensionPromptHooks("big");
    await runner.setEnabled("big-notice", false);
    const bigNotice =
      (await controller.getDynamicTurnContextSections()).find((s) => s.key === "ext:big-notice")?.content ?? "";
    assert.ok(Buffer.byteLength(bigNotice, "utf8") <= 32_768, "current-turn disabled notice keeps the 32KB budget");
    assert.equal(bigNotice.isWellFormed(), true, "truncation never leaves an unpaired surrogate");
    assert.equal((bigNotice.match(/\[\.\.\. truncated\]/g) ?? []).length, 1, "the notice is bounded exactly once");
    await controller.collectExtensionPromptHooks("next-big");
    const nextBig =
      (await controller.getDynamicTurnContextSections()).find((s) => s.key === "ext:big-notice")?.content ?? "";
    assert.equal(nextBig, bigNotice, "current and next turn carry the same bounded wording");
  } finally {
    clearCoreEnv();
  }
}

// 6. A teardown failure must not suppress the disable notification.
//
// Teardown revokes the lease first, so a throwing HOST callback (unregistering a tool) leaves the
// extension inert — but it used to skip the notice/notification and the state flip entirely, so the
// panel and the model both kept seeing an active extension.
{
  const notified = [];
  const runner = new ExtensionRunner({
    onUnregisterTool: () => {
      throw new Error("host callback failed");
    },
    onExtensionDisabled: (extensionId) => notified.push(extensionId),
  });
  await runner.loadExtension({
    id: "host-fault",
    name: "Host Fault",
    activate(ctx) {
      ctx.registerTool({
        name: "host-fault-tool",
        description: "x",
        inputSchema: { type: "object" },
        execute: async () => ({}),
      });
    },
  });

  const result = await runner.setEnabled("host-fault", false);
  assert.equal(result.ok, false, "the failure is reported to the caller");
  assert.match(result.message, /with errors/, "the message says the disable was partial");
  assert.deepEqual(notified, ["host-fault"], "the disabled notification still fires");
  assert.equal(runner.getExtensionInfos()[0].state, "inactive", "the panel sees the disabled state");
  const collected = await runner.collectBeforeAgentStart("x", "id");
  assert.match(collected.turnContextSections?.[0]?.content ?? "", /is disabled/, "the model is told");
}

// 8. Re-enable retracts the notice for an extension with NO base section.
//
// `memory` / `jobs` only register named sections (or no provider at all), so a re-enable produces
// no block that could supersede the old `ext:<id>` disabled notice. Without an explicit retraction
// the model kept reading "this extension is disabled" for the rest of the session.
{
  const runner = new ExtensionRunner({});
  await runner.loadExtension({
    id: "named-only",
    name: "Named Only",
    version: "1.0.0",
    description: "only named sections",
    activate(ctx) {
      ctx.registerContextProvider({
        sections: [{ name: "selection", content: () => "selected memories" }],
        disabledContent: () => "Named Only is off",
      });
    },
  });
  await runner.setEnabled("named-only", false);
  const off = await runner.collectBeforeAgentStart("x", "id");
  assert.ok(
    off.turnContextSections?.some((section) => section.id === "ext:named-only"),
    "the disabled notice is announced under the base kind"
  );

  await runner.setEnabled("named-only", true);
  const on = await runner.collectBeforeAgentStart("x", "id");
  const base = on.turnContextSections?.find((section) => section.id === "ext:named-only");
  assert.match(base?.content ?? "", /enabled again/, "re-enable retracts the disabled notice");
  const named = on.turnContextSections?.find((section) => section.id === "ext:named-only:selection");
  assert.equal(named?.content, "selected memories", "the real named section wins over its notice");
}

// 9. A non-string disabledContent must not reject setEnabled after teardown.
// Extensions are arbitrary JS: `disabledContent: () => 123` used to reach `.trim()` AFTER the
// extension was torn down, so the disable failed with a TypeError and no generic notice landed.
{
  const runner = new ExtensionRunner({});
  await runner.loadExtension({
    id: "non-string",
    name: "Non String",
    version: "1.0.0",
    description: "malformed disabledContent",
    activate(ctx) {
      ctx.registerContextProvider({
        content: () => "active",
        disabledContent: () => 123,
      });
    },
  });
  const result = await runner.setEnabled("non-string", false);
  assert.equal(result.ok, true, "the disable still resolves instead of rejecting in .trim()");
  const after = await runner.collectBeforeAgentStart("x", "id");
  assert.match(
    after.turnContextSections?.find((section) => section.id === "ext:non-string")?.content ?? "",
    /is disabled/,
    "the generic notice is used when the producer returns a non-string"
  );
}

// 10. Disabling a HUNG activation announces the same custom disabled notice.
// The revoke branch only wrote the generic notice; the provider's disabledContent and named
// section notices were skipped, so "exit mid-activation" read differently from a normal disable.
{
  const runner = new ExtensionRunner({});
  let releaseActivate;
  const gate = new Promise((resolve) => {
    releaseActivate = resolve;
  });
  const loading = runner.loadExtension({
    id: "revoked-notice",
    name: "Revoked Notice",
    async activate(ctx) {
      ctx.registerContextProvider({
        content: () => "live",
        disabledContent: () => "custom revoke notice",
        sections: [{ name: "selection", content: () => "sel", disabledContent: () => "selection off" }],
      });
      await gate;
    },
  });
  await Promise.resolve();
  const result = await runner.setEnabled("revoked-notice", false);
  assert.equal(result.ok, true, "the revoke disables the hung activation");
  const after = await runner.collectBeforeAgentStart("next", "id");
  const base = after.turnContextSections?.find((section) => section.id === "ext:revoked-notice");
  const named = after.turnContextSections?.find((section) => section.id === "ext:revoked-notice:selection");
  assert.equal(base?.content, "custom revoke notice", "revoke uses the provider's custom disabledContent");
  assert.equal(named?.content, "selection off", "revoke uses the named section's disabledContent too");
  releaseActivate();
  await loading;
}

console.log("extension-disable-notice validation passed");
