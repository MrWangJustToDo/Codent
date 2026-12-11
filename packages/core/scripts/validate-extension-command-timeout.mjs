/**
 * Extension commands are third-party code on the session's command path.
 *
 * Every other extension callback is bounded (`callback-timeout.ts`): `activate`, `deactivate`,
 * flush, turn-context producers, transformers, bootstrap/shutdown and the disabled-notice
 * producers. `execute` and `getOptions` were the exception — an `execute` that awaited a fetch
 * nobody answers hung `/foo` forever: the TUI blocked, and a remote host hit its HTTP timeout with
 * no way to cancel (Esc stops the RUN, not that promise).
 *
 * Run: pnpm --filter @codent/core run validate:extension-command-timeout
 */

import assert from "node:assert/strict";

import { dispatchLocalAgentSessionCommand } from "../dist/dev.mjs";

/** The slice of `ManagedAgent` the command plane touches for these two commands. */
function fakeManaged(commands) {
  return {
    parentId: undefined,
    isDestroyed: () => false,
    getChatController: () => undefined,
    getExtensionCommands: () => commands,
    getExtensionContextForCommand: () => ({}),
  };
}

const never = () => new Promise(() => {});

// --- execute: a callback that never settles is reported, not awaited ---------
{
  const managed = fakeManaged([
    { name: "slow", description: "", execute: never },
    { name: "fast", description: "", execute: async () => "done" },
  ]);

  const timedOut = await dispatchLocalAgentSessionCommand(
    managed,
    { type: "extension.invokeCommand", name: "slow", args: [] },
    { extensionCommandTimeoutMs: 20 }
  );
  assert.equal(timedOut.ok, false, "a hung command is a failure, not a hang");
  assert.equal(timedOut.code, "failed");
  assert.match(String(timedOut.error), /did not settle within 20ms/, "the receipt names the bound");

  const fast = await dispatchLocalAgentSessionCommand(
    managed,
    { type: "extension.invokeCommand", name: "fast", args: [] },
    { extensionCommandTimeoutMs: 20 }
  );
  assert.equal(fast.ok, true, "a command that settles is unaffected");
  assert.deepEqual(fast.data, { message: "done" });
}

// --- getOptions: the same bound (a menu level is extension code too) ---------
{
  const managed = fakeManaged([{ name: "menu", description: "", execute: async () => "", getOptions: never }]);

  const timedOut = await dispatchLocalAgentSessionCommand(
    managed,
    { type: "extension.getCommandOptions", name: "menu", args: [] },
    { extensionCommandTimeoutMs: 20 }
  );
  assert.equal(timedOut.ok, false, "a hung menu level is a failure");
  assert.match(String(timedOut.error), /did not settle within 20ms/);
}

// --- a non-timeout throw keeps its own message -------------------------------
{
  const managed = fakeManaged([
    {
      name: "boom",
      description: "",
      execute: async () => {
        throw new Error("command blew up");
      },
    },
  ]);

  const failed = await dispatchLocalAgentSessionCommand(
    managed,
    { type: "extension.invokeCommand", name: "boom", args: [] },
    { extensionCommandTimeoutMs: 20 }
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "command blew up", "a real failure is not relabelled as a timeout");
}

// --- an unknown command is still not_found ----------------------------------
{
  const missing = await dispatchLocalAgentSessionCommand(
    fakeManaged([]),
    { type: "extension.invokeCommand", name: "nope", args: [] },
    { extensionCommandTimeoutMs: 20 }
  );
  assert.deepEqual(
    { ok: missing.ok, code: missing.code },
    { ok: false, code: "not_found" },
    "the lookup runs before the bounded call"
  );
}

// --- injectMessage is the same callback surface, one line later -----------------
{
  const never = () => new Promise(() => {});
  const managed = fakeManaged([{ name: "injector", description: "", execute: async () => "ok", injectMessage: never }]);

  const timedOut = await dispatchLocalAgentSessionCommand(
    managed,
    { type: "extension.invokeCommand", name: "injector", args: [] },
    { extensionCommandTimeoutMs: 20 }
  );
  assert.equal(timedOut.ok, false, "a hung injectMessage is a failure");
  assert.match(String(timedOut.error), /did not settle within 20ms/);
}

console.log("extension-command-timeout validation passed");
