import assert from "node:assert/strict";
import test from "node:test";
import { URL } from "node:url";

const {
  clearExtensionCommands,
  getAllCommands,
  getCommand,
  registerExtensionCommand,
  splitExtensionCommandArgs,
  syncExtensionCommands,
} = await import(new URL("../dist/index.mjs", import.meta.url).href);

test("splitExtensionCommandArgs trims and splits argv", () => {
  assert.deepEqual(splitExtensionCommandArgs(""), []);
  assert.deepEqual(splitExtensionCommandArgs("  a  b "), ["a", "b"]);
});

test("registerExtensionCommand skips built-in name conflicts and clears independently", () => {
  clearExtensionCommands();
  assert.equal(getCommand("help")?.name, "help");
  const builtinHelpDescription = getCommand("help")?.description;
  assert.ok(builtinHelpDescription, "built-in help command must carry a description");

  const before = getAllCommands().length;
  const registered = registerExtensionCommand({
    name: "ext-ping",
    description: "extension ping",
    usage: "/ext-ping",
    execute: () => ({ ok: true, message: "pong" }),
  });
  assert.equal(registered, true);
  assert.equal(getCommand("ext-ping")?.description, "extension ping");
  assert.equal(getAllCommands().length, before + 1);

  const skipped = registerExtensionCommand({
    name: "help",
    description: "should not replace",
    usage: "/help",
    execute: () => ({ ok: true }),
  });
  assert.equal(skipped, false);
  // The built-in survives untouched — compare against its own copy rather than a
  // literal, so tweaking the help text never breaks this conflict test.
  assert.equal(getCommand("help")?.description, builtinHelpDescription);

  clearExtensionCommands();
  assert.equal(getCommand("ext-ping"), undefined);
  assert.equal(getCommand("help")?.name, "help");
});

/**
 * A session stub that answers `extension.getCommandOptions` from a per-level table.
 *
 * The bridge's whole contract is "one dispatch per level opened, with the chosen path as args", so
 * recording the dispatches is the assertion — the option objects themselves are built by the bridge.
 */
function optionSession(levels) {
  const calls = [];
  return {
    calls,
    getSnapshot: () => ({
      extensions: { commands: [{ name: "lsp", description: "LSP", hasOptions: true }] },
    }),
    dispatch: async (command) => {
      calls.push(command);
      if (command.type !== "extension.getCommandOptions") return { ok: true };
      return { ok: true, data: { options: levels[command.args?.join(" ") ?? ""] ?? [] } };
    },
  };
}

test("a submenu row of an extension command opens the next level through dispatch", async () => {
  clearExtensionCommands();
  const session = optionSession({
    "": [
      { label: "status", value: "status", runOnSelect: true },
      { label: "restart", value: "restart", submenu: true },
      { label: "config", value: "config", submenu: true },
    ],
    restart: [
      { label: "typescript", value: "typescript", description: "typescript-language-server", runOnSelect: true },
    ],
    config: [{ label: "typescript", value: "typescript", description: "Configure an LSP server" }],
  });
  syncExtensionCommands(session);

  const command = getCommand("lsp");
  assert.ok(command, "the extension command is registered");
  assert.equal(typeof command.getOptions, "function", "hasOptions gives it a root resolver");

  const root = await command.getOptions(undefined, []);
  assert.deepEqual(session.calls.at(-1), { type: "extension.getCommandOptions", name: "lsp", args: [] });
  assert.deepEqual(
    root.map((o) => o.value),
    ["status", "restart", "config"],
    "rows are mapped from the extension's own list"
  );
  assert.equal(root[0].getOptions, undefined, "a leaf row carries no resolver");
  assert.equal(root[0].runOnSelect, true, "a row that is the whole action runs on selection");
  assert.equal(typeof root[1].getOptions, "function", "a submenu row carries one");

  const level = await root[1].getOptions(undefined, ["restart"]);
  assert.deepEqual(
    session.calls.at(-1),
    { type: "extension.getCommandOptions", name: "lsp", args: ["restart"] },
    "the chosen path is what the extension's getOptions(args) receives"
  );
  assert.deepEqual(
    level.map((o) => o.value),
    ["typescript"],
    "the deeper level is the one the extension answered for that path"
  );
  assert.equal(level[0].runOnSelect, true, "a complete action at the deeper level runs on selection");

  const configLevel = await root[2].getOptions(undefined, ["config"]);
  assert.equal(
    configLevel[0].runOnSelect,
    undefined,
    "a prefix row (the language still needs a server command) stays editable"
  );

  clearExtensionCommands();
});

test("a level the extension cannot answer leaves the menu empty instead of throwing", async () => {
  clearExtensionCommands();
  const session = {
    getSnapshot: () => ({ extensions: { commands: [{ name: "broken", description: "", hasOptions: true }] } }),
    dispatch: async () => ({ ok: false, code: "failed", error: "boom" }),
  };
  syncExtensionCommands(session);
  const command = getCommand("broken");
  assert.deepEqual(await command.getOptions(undefined, []), [], "a failed dispatch is an empty level, not a rejection");
  clearExtensionCommands();
});
