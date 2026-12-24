import assert from "node:assert/strict";
import { test } from "node:test";

import { bindAgentSession, getCommand, useAutocomplete } from "../dist/index.mjs";

const settings = getCommand("settings");
const endpoint = { id: "Studio", model: "custom-image", name: "Image Studio" };
let active = null;
let manuallyDisabled = true;
let failWrite = false;
const commands = [];
const session = {
  async dispatch(command) {
    commands.push(command);
    if (command.type === "imageModels.select") {
      if (failWrite) return { ok: false, error: "Could not save the image endpoint selection." };
      active = command.selection;
    }
    return {
      ok: true,
      data: {
        entries: [
          endpoint,
          { ...endpoint, id: "studio", name: "Lower Studio" },
          { ...endpoint, id: "studio-pro", name: "Studio Pro" },
        ],
        active,
        manuallyDisabled,
        reason: manuallyDisabled ? "Disabled in the extensions panel." : undefined,
      },
    };
  },
};

test("image model submenu accepts a case-sensitive ID and only writes on confirmation", async () => {
  bindAgentSession(session);
  const autocomplete = useAutocomplete.getActions();
  const read = () => useAutocomplete.getReadonlyState();
  const choose = (label) => {
    const index = read().suggestions.findIndex((row) => row.label === label);
    assert.ok(index >= 0, `${label} is in the menu`);
    for (let i = 0; read().selectedIndex !== index && i < read().suggestions.length; ++i) autocomplete.selectNext();
    assert.equal(read().selectedIndex, index);
  };
  try {
    autocomplete.update("/settings ");
    choose("image-model");
    assert.equal(autocomplete.accept("/settings ").value, "/settings image-model ");
    await new Promise(setImmediate);
    assert.ok(!commands.some((command) => command.type === "imageModels.select"));
    choose("Image Studio");
    assert.deepEqual(autocomplete.accept("/settings image-model "), {
      type: "execute",
      value: "/settings image-model Studio",
    });
    const ctx = { getSession: () => session };
    const result = await settings.execute("image-model Studio", ctx);
    assert.match(result.message, /Studio.*Disabled/);
    assert.equal(active, "Studio");
    assert.equal(manuallyDisabled, true);
    for (const id of ["studio", "studio-pro"]) {
      autocomplete.update("/settings ");
      choose("image-model");
      autocomplete.accept("/settings ");
      await new Promise(setImmediate);
      autocomplete.update(`/settings image-model ${id}`);
      assert.equal(autocomplete.accept(`/settings image-model ${id}`).value, `/settings image-model ${id}`);
    }

    failWrite = true;
    assert.equal((await settings.execute("image-model off", ctx)).ok, false);
    assert.equal(active, "Studio");
    failWrite = false;
    assert.equal((await settings.execute("image-model off", ctx)).ok, true);
    assert.equal(active, null);
  } finally {
    autocomplete.dismiss();
    bindAgentSession(null);
  }
});

test("typing a uniquely matching endpoint id in another case selects it", async () => {
  const solo = {
    async dispatch() {
      return {
        ok: true,
        data: {
          entries: [{ id: "Studio", model: "custom-image", name: "Image Studio" }],
          active: "Studio",
        },
      };
    },
  };
  bindAgentSession(solo);
  const autocomplete = useAutocomplete.getActions();
  try {
    autocomplete.update("/settings ");
    const index = useAutocomplete.getReadonlyState().suggestions.findIndex((row) => row.label === "image-model");
    assert.ok(index >= 0);
    while (useAutocomplete.getReadonlyState().selectedIndex !== index) autocomplete.selectNext();
    autocomplete.accept("/settings ");
    await new Promise(setImmediate);
    autocomplete.update("/settings image-model studio");
    await new Promise(setImmediate);
    assert.equal(autocomplete.accept("/settings image-model studio").value, "/settings image-model Studio");
  } finally {
    autocomplete.dismiss();
    bindAgentSession(null);
  }
});
