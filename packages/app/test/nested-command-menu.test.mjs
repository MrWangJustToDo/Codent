/**
 * Nested option menus — the generic two-level interaction `/models` relies on.
 *
 * The menu used to be one level deep: every row executed `/cmd <value>`. `/models` needs a model
 * level and, for models that advertise thinking depth, a depth level under it — with `Esc` retreating
 * one level instead of closing the whole menu, and **nothing committed** until a leaf is accepted.
 *
 * This suite drives `useAutocomplete` directly (it is a plain reactivity-store state, no renderer
 * needed), which is also where the retreat / path / in-flight bookkeeping lives. The probe command is
 * registered through the PUBLIC extension-command entry point rather than a test-only export, so the
 * suite exercises the same registration path a real extension command takes.
 *
 * Run: node packages/app/test/nested-command-menu.test.mjs
 */
import assert from "node:assert/strict";

import { getAllCommands, registerExtensionCommand, useAutocomplete, useUserInput } from "../dist/index.mjs";

const autocomplete = useAutocomplete.getActions();
const state = () => useAutocomplete.getReadonlyState();
const labels = () => state().suggestions.map((s) => s.label);

/** Reset between cases: the store is module state shared by every test in this file. */
function reset(input = "/nested-probe ") {
  autocomplete.dismiss();
  useUserInput.getActions().setValue("");
  autocomplete.update(input);
}

/** Move the cursor to the row with this label (fails loudly rather than looping forever). */
function select(label) {
  const target = state().suggestions.findIndex((s) => s.label === label);
  assert.ok(target >= 0, `row "${label}" is in the menu (have: ${labels().join(", ")})`);
  let guard = 0;
  while (state().selectedIndex !== target) {
    autocomplete.selectNext();
    assert.ok((guard += 1) < 100, "selectNext terminates");
  }
}

const DEPTHS = ["low", "high"];

// ---------------------------------------------------------------------------
// Two probe commands: a synchronous one, and one whose submenu resolves later
// (the `/models` shape — a depth list needs a metadata lookup).
// ---------------------------------------------------------------------------
registerExtensionCommand({
  name: "nested-probe",
  description: "probe",
  usage: "/nested-probe",
  immediate: false,
  allowCustomInput: true,
  getOptions: (_ctx, path) => {
    if (path && path.length > 0) return DEPTHS.map((d) => ({ label: d, value: d }));
    return [
      { label: "leaf", value: "leaf", description: "no submenu" },
      { label: "branch", value: "branch", description: "opens a submenu", getOptions: () => buildDepth() },
      // Declares a submenu that answers nothing — must behave like a leaf.
      { label: "empty", value: "empty", description: "empty submenu", getOptions: () => [] },
      // Same, but resolved asynchronously — the case that cannot be known synchronously.
      {
        label: "slow-empty",
        value: "slow-empty",
        description: "async, resolves empty",
        getOptions: () => Promise.resolve([]),
      },
      { label: "slow", value: "slow", description: "async submenu", getOptions: () => deferred.promise },
    ];
  },
  execute: () => ({ ok: true }),
});
function buildDepth() {
  return DEPTHS.map((d) => ({ label: d, value: d }));
}

// A row whose VALUE has uppercase letters, like a real model id (`Qwen/Qwen3`). The typed prefix is
// lowercased before matching, so a case-sensitive prefix comparison would decide the user had typed
// past the level and close the menu the moment it opened.
registerExtensionCommand({
  name: "case-probe",
  description: "probe",
  usage: "/case-probe",
  immediate: false,
  getOptions: (_ctx, path) =>
    path && path.length > 0
      ? [{ label: "high", value: "high" }]
      : [{ label: "Upper-Model", value: "Upper-Model", getOptions: () => [{ label: "high", value: "high" }] }],
  execute: () => ({ ok: true }),
});

// Three levels deep, so one edit can pop more than one: `outer` → `middle` → depth.
registerExtensionCommand({
  name: "chain-probe",
  description: "probe",
  usage: "/chain-probe",
  immediate: false,
  getOptions: () => [
    {
      label: "outer",
      value: "outer",
      getOptions: () => [{ label: "middle", value: "middle", getOptions: () => buildDepth() }],
    },
  ],
  execute: () => ({ ok: true }),
});

/** A submenu whose promise the test settles by hand, to drive the in-flight window. */
function makeDeferred() {
  let settle;
  const promise = new Promise((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}
let deferred = makeDeferred();

const probe = getAllCommands().find((c) => c.name === "nested-probe");
assert.ok(probe, "the probe command is registered through the public entry point");

// ---------------------------------------------------------------------------
// 1. Opening the command shows the root level; nothing has executed
// ---------------------------------------------------------------------------
reset();
assert.equal(state().mode, "options");
assert.deepEqual(
  labels(),
  ["leaf", "branch", "empty", "slow-empty", "slow", "type custom…"],
  "root level rows (plus the typed-argument row)"
);
assert.deepEqual(state().optionPath, [], "the root level has an empty path");
assert.equal(state().suggestions.find((s) => s.label === "branch")?.hasSubmenu, true, "getOptions = submenu");
assert.equal(state().suggestions.find((s) => s.label === "leaf")?.hasSubmenu, false, "no getOptions = leaf");

// ---------------------------------------------------------------------------
// 2. Descending: the path grows and the input becomes the level's prefix
// ---------------------------------------------------------------------------
{
  select("branch");
  assert.deepEqual(autocomplete.accept("/nested-probe "), { type: "input", value: "/nested-probe branch " });
  assert.deepEqual(state().optionPath, ["branch"], "the path records the level");
  assert.deepEqual(labels(), DEPTHS, "the submenu's rows are shown");
  assert.equal(state().visible, true, "descending keeps the menu open");
}

// ---------------------------------------------------------------------------
// 3. Esc retreats one level (and does NOT close the menu)
// ---------------------------------------------------------------------------
{
  // Still one level deep from the previous case.
  assert.equal(autocomplete.back(), "/nested-probe ", "back() returns the parent level's input");
  assert.deepEqual(state().optionPath, [], "the path is popped");
  assert.equal(state().visible, true, "the menu stays open on retreat");
  assert.ok(labels().includes("branch"), "the parent level's rows are restored");
  assert.equal(state().levels.length, state().optionPath.length + 1, "stack and path stay in step");
  // Only the root has nowhere to retreat to — that is when Esc closes.
  assert.equal(autocomplete.back(), null, "the root level has no parent");
}

// ---------------------------------------------------------------------------
// 4. A leaf executes `/cmd <path…> <value>` — the whole chain travels in the args
// ---------------------------------------------------------------------------
{
  select("leaf");
  assert.deepEqual(autocomplete.accept("/nested-probe "), { type: "execute", value: "/nested-probe leaf" });
  assert.equal(state().visible, false, "executing closes the menu");
  assert.deepEqual(state().optionPath, [], "the path is cleared");
}

// ---------------------------------------------------------------------------
// 5. A nested leaf carries the parent's value in its args
// ---------------------------------------------------------------------------
{
  reset();
  select("branch");
  autocomplete.accept("/nested-probe ");
  select("high");
  assert.deepEqual(
    autocomplete.accept("/nested-probe branch "),
    { type: "execute", value: "/nested-probe branch high" },
    "the args are the full chain, which is what the command re-parses"
  );
}

// ---------------------------------------------------------------------------
// 6. A SYNCHRONOUSLY empty submenu is treated as a leaf
// ---------------------------------------------------------------------------
{
  reset();
  select("empty");
  assert.deepEqual(
    autocomplete.accept("/nested-probe "),
    { type: "execute", value: "/nested-probe empty" },
    "an empty submenu executes instead of opening an empty level"
  );
  assert.deepEqual(state().optionPath, [], "no level was pushed for the empty submenu");
}

// ---------------------------------------------------------------------------
// 7. An ASYNCHRONOUS submenu that resolves empty behaves as a LEAF
//
// This is the `/models` case: the depth list needs a metadata lookup, so "does this model have a
// level?" is not knowable when the row is accepted. The accept already wrote the row's full path into
// the input, so when the answer is empty the menu closes and that path stays as the leaf — the next
// Enter runs it. (Restoring the parent was the bug: the input still named the deeper path, so the
// parent's first row was displayed as selected while typing re-filtered back to the row that had just
// answered empty. A model with no thinking depth could never be switched.)
// ---------------------------------------------------------------------------
{
  reset();
  select("slow-empty");
  assert.deepEqual(
    autocomplete.accept("/nested-probe "),
    { type: "input", value: "/nested-probe slow-empty " },
    "the row's path is written to the input before the resolver answers"
  );
  assert.deepEqual(state().optionPath, ["slow-empty"], "the level is entered optimistically");
  // Let the resolver settle.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(state().visible, false, "an empty async level closes instead of stranding the user");
  assert.deepEqual(state().optionPath, [], "no level is left on the path");
  assert.deepEqual(state().levels, [], "no level is left on the stack");
}

// ---------------------------------------------------------------------------
// 8. Retreating WHILE a level is still loading must not let its rows land later
//
// The continuation is positional (`slice(0, -1)`), so without a load token a late answer would
// replace the PARENT level and leave `levels.length` and `optionPath.length` describing different
// depths — rows rendered for a level the user already left.
// ---------------------------------------------------------------------------
{
  deferred = makeDeferred();
  reset();
  select("slow");
  autocomplete.accept("/nested-probe ");
  assert.deepEqual(state().optionPath, ["slow"], "entered the async level");
  assert.equal(state().levels.length, 2);

  assert.equal(autocomplete.back(), "/nested-probe ", "Esc during the load still retreats");
  assert.deepEqual(state().optionPath, [], "back at the root");
  assert.equal(state().levels.length, 1, "one level, not a leaked placeholder");

  // The late answer arrives AFTER the retreat.
  deferred.settle(DEPTHS.map((d) => ({ label: d, value: d })));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(state().optionPath, [], "the stale load did not re-enter the level");
  assert.equal(state().levels.length, 1, "the stale load did not push a level");
  assert.ok(
    state().suggestions.every((s) => !DEPTHS.includes(s.label)),
    `stale rows did not overwrite the parent level (have: ${labels().join(", ")})`
  );
}

// ---------------------------------------------------------------------------
// 9. Dismissing WHILE loading must not reopen the menu
// ---------------------------------------------------------------------------
{
  deferred = makeDeferred();
  reset();
  select("slow");
  autocomplete.accept("/nested-probe ");
  autocomplete.dismiss();
  assert.equal(state().visible, false);
  deferred.settle(DEPTHS.map((d) => ({ label: d, value: d })));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(state().visible, false, "the late answer did not reopen the menu");
  assert.deepEqual(state().levels, [], "no level was written after dismiss");
}

// ---------------------------------------------------------------------------
// 10. Typing past the level closes the menu instead of filtering against it
// ---------------------------------------------------------------------------
{
  reset();
  select("branch");
  autocomplete.accept("/nested-probe ");
  // `hig` is inside the level, so filtering works and the level prefix is stripped first.
  autocomplete.update("/nested-probe branch hig");
  assert.deepEqual(labels(), ["high"], "the level prefix is stripped before matching");
  // A hand-written full argument list is not a level any more.
  autocomplete.update("/nested-probe branch low extra");
  assert.equal(state().visible, false, "typing past the level leaves the menu");
}

// ---------------------------------------------------------------------------
// 11. `/effort` is gone; `/models` owns depth
// ---------------------------------------------------------------------------
{
  assert.equal(
    getAllCommands().find((c) => c.name === "effort"),
    undefined,
    "/effort is no longer a built-in command"
  );
  assert.ok(
    getAllCommands().find((c) => c.name === "models"),
    "/models is the one model command"
  );
}

console.log("nested-command-menu: ok");

// ---------------------------------------------------------------------------
// 12. The typed-argument row belongs to the ROOT level only
//
// `allowCustomInput` describes a command's top-level arguments. A submenu is a closed set (a depth
// list defines every legal value), so offering "type custom…" there would present a value the resolver
// deliberately did not enumerate — and executing it would send the parent path, not a depth.
// ---------------------------------------------------------------------------
{
  reset();
  assert.ok(labels().includes("type custom…"), "the root level offers the typed-argument row");
  select("branch");
  autocomplete.accept("/nested-probe ");
  assert.ok(!labels().includes("type custom…"), "a submenu is a closed set: no freeform row");
}

// ---------------------------------------------------------------------------
// 13. A level value's case does not end the level
// ---------------------------------------------------------------------------
{
  autocomplete.dismiss();
  autocomplete.update("/case-probe ");
  select("Upper-Model");
  assert.deepEqual(autocomplete.accept("/case-probe "), { type: "input", value: "/case-probe Upper-Model " });
  // The input layer lowercases for matching; the path keeps the option's spelling.
  autocomplete.update("/case-probe Upper-Model ");
  assert.equal(state().visible, true, "the level survives the case difference");
  assert.deepEqual(labels(), ["high"], "the level's rows are shown");
}

// ---------------------------------------------------------------------------
// 14. DELETING the path text retreats, exactly as Esc does
//
// The typed text is what names the level on screen, so backspacing out of `/nested-probe branch` must
// return to the root level — filtered by the text that is left — instead of closing the menu. Closing
// made a two-level menu one-way: the list you came from was gone the moment a model id lost a
// character, which is the `/models` depth list throwing the model list away.
// ---------------------------------------------------------------------------
{
  reset();
  select("branch");
  autocomplete.accept("/nested-probe ");
  assert.deepEqual(state().optionPath, ["branch"]);

  // One character short of the level's value.
  autocomplete.update("/nested-probe branc");
  assert.deepEqual(state().optionPath, [], "the level the text no longer names is popped");
  assert.equal(state().visible, true, "the menu retreats instead of closing");
  assert.deepEqual(labels(), ["branch", "type custom…"], "the parent level is filtered by the text left over");
  assert.equal(state().levels.length, state().optionPath.length + 1, "stack and path stay in step");

  // Deleting back to the bare command keeps the root level, unfiltered — the text still names a
  // command that has options, so there is nothing to retreat out of.
  autocomplete.update("/nested-probe ");
  assert.equal(state().visible, true);
  assert.ok(labels().includes("leaf"), "the whole root level is back");

  autocomplete.update("/nested-probe");
  assert.equal(state().mode, "options");
  assert.ok(labels().includes("leaf"), "the root level is still there");
}

// ---------------------------------------------------------------------------
// 15. One edit can pop SEVERAL levels, and text that diverged still closes
// ---------------------------------------------------------------------------
{
  autocomplete.dismiss();
  autocomplete.update("/chain-probe ");
  select("outer");
  autocomplete.accept("/chain-probe ");
  select("middle");
  autocomplete.accept("/chain-probe outer ");
  assert.deepEqual(state().optionPath, ["outer", "middle"], "two levels deep");
  assert.deepEqual(labels(), DEPTHS, "the innermost level is shown");

  autocomplete.update("/chain-probe outer");
  assert.deepEqual(state().optionPath, ["outer"], "the deepest segment pops first");
  assert.deepEqual(labels(), ["middle"], "its parent is filtered by the text left over");

  autocomplete.update("/chain-probe oute");
  assert.deepEqual(state().optionPath, [], "the second segment pops in the same walk");
  assert.equal(state().visible, true, "still retreating, not closing");
  assert.deepEqual(labels(), ["outer"], "the root is filtered by what is left (no typed-arg row on this probe)");
  assert.equal(state().levels.length, state().optionPath.length + 1, "stack and path stay in step");

  // Divergence is not a truncation: `app-command-menu` says an edited path leaves the menu.
  autocomplete.dismiss();
  autocomplete.update("/nested-probe ");
  select("branch");
  autocomplete.accept("/nested-probe ");
  autocomplete.update("/nested-probe brunch");
  assert.equal(state().visible, false, "an edited path closes instead of retreating");
  assert.equal(state().mode, "commands", "the menu is gone, not filtered");
}

// ---------------------------------------------------------------------------
// 16. A built-in whose second level is a VIEW, not a typed argument (`/usage`)
//
// `/usage` used to be `immediate`, so selecting it ran the report and the calendar was reachable
// only by knowing the word. Both views are rows now, and each row's value is what core's
// `parseUsageCommand` reads — which is why the parser accepts `report` explicitly rather than
// inferring the default from an absent argument: a menu row cannot have an empty value and still
// execute `/usage` with no argument.
// ---------------------------------------------------------------------------
{
  reset("/usage ");
  assert.equal(state().mode, "options", "`/usage` opens its view menu instead of executing");
  assert.deepEqual(labels(), ["report", "calendar"], "the two views, and nothing else");

  select("calendar");
  assert.deepEqual(
    autocomplete.accept("/usage "),
    { type: "execute", value: "/usage calendar" },
    "the calendar row executes a value the parser reads as the calendar view"
  );

  reset("/usage ");
  select("report");
  assert.deepEqual(
    autocomplete.accept("/usage "),
    { type: "execute", value: "/usage report" },
    "the default row names itself, so no row depends on an empty argument"
  );

  // Hand-typed words still filter the same level: the menu is a shortcut over the grammar, not a
  // second way to spell it.
  reset("/usage cal");
  assert.deepEqual(labels(), ["calendar"], "the typed prefix filters the view rows");
}

// ---------------------------------------------------------------------------
// 17. `/lsp`'s shape: the first Enter CONFIRMS the command and opens its actions
//
// Like `/usage`, Enter on the command row does not run anything — it fills `/name ` and shows the
// level, so the user is choosing with the choices in front of them. From there a `runOnSelect` row
// acts on the next Enter (status / restart <language>), while a row that is only a prefix for the
// action still leaves the input editable (the `/lsp config <language> <command>` shape).
// ---------------------------------------------------------------------------
registerExtensionCommand({
  name: "menu-probe",
  description: "probe",
  usage: "/menu-probe",
  allowCustomInput: true,
  // What the app's extension bridge sets for every command with options: a selected row stays editable
  // unless the row says it is the whole action.
  insertOnSelect: true,
  // ASYNC, like the real bridge (`getOptions` dispatches through the session): the level must still
  // land, which is what the name-based ownership check in `openLevel` is for.
  getOptions: async (_ctx, path) =>
    path && path.length > 0
      ? buildDepth()
      : [
          { label: "run", value: "run", runOnSelect: true },
          { label: "cfg", value: "cfg", getOptions: async () => [{ label: "java", value: "java" }] },
        ],
  execute: () => ({ ok: true }),
});
{
  autocomplete.dismiss();
  useUserInput.getActions().setValue("");
  autocomplete.update("/menu-probe");
  assert.equal(state().mode, "commands", "the unfinished input is a plain command row");
  assert.deepEqual(
    autocomplete.accept("/menu-probe"),
    { type: "input", value: "/menu-probe " },
    "the first Enter confirms the command instead of running it"
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(state().mode, "options", "the confirming Enter opens the level");
  assert.deepEqual(labels(), ["run", "cfg", "type custom…"], "the (async) actions are in the dropdown");

  // Second Enter on the default row: `runOnSelect` makes it act rather than fill the input again.
  select("run");
  assert.deepEqual(autocomplete.accept("/menu-probe "), { type: "execute", value: "/menu-probe run" });

  // A branch descends; its rows carry no `runOnSelect`, so the language stays editable —
  // that is the `/lsp config <language> <command>` shape.
  autocomplete.update("/menu-probe ");
  await new Promise((resolve) => setTimeout(resolve, 0));
  select("cfg");
  assert.deepEqual(autocomplete.accept("/menu-probe "), { type: "input", value: "/menu-probe cfg " });
  await new Promise((resolve) => setTimeout(resolve, 0));
  select("java");
  assert.deepEqual(
    autocomplete.accept("/menu-probe cfg "),
    { type: "input", value: "/menu-probe cfg java " },
    "a prefix row stays editable (insertOnSelect) instead of running half an action"
  );
}

// ---------------------------------------------------------------------------
// 18. An ASYNC root level renders its rows
//
// `/resume`, `/skill`, `/memory` and every extension command resolve their root list through a session
// call, so "the rows arrive a tick later" is the normal case, not an edge. The ownership check used to
// compare the COMMAND OBJECT, and the store hands back a proxy for what it was given — so the check was
// always false and those menus rendered nothing at all.
// ---------------------------------------------------------------------------
registerExtensionCommand({
  name: "async-root-probe",
  description: "probe",
  usage: "/async-root-probe",
  allowCustomInput: true,
  getOptions: async () => [{ label: "later", value: "later" }],
  execute: () => ({ ok: true }),
});
{
  autocomplete.dismiss();
  useUserInput.getActions().setValue("");
  autocomplete.update("/async-root-probe ");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(labels(), ["later", "type custom…"], "an async root level is rendered, not dropped");
  assert.equal(state().levels.length, 1, "the level landed on the stack");
  select("later");
  assert.deepEqual(autocomplete.accept("/async-root-probe "), { type: "execute", value: "/async-root-probe later" });
}

console.log("nested-command-menu validation passed");
