/** Real scoped overlay navigation and secret-safe persistence; no paid provider calls. */
import { loadModels } from "@codent/core";
import { createElement } from "@my-react/react";

import { ConfigEditorOverlay } from "./dist/components/ConfigEditorOverlay.mjs";
import { CoreEnvProvider } from "./dist/context/core-env-context.mjs";
import { InputScopeProvider } from "./dist/context/input-scope-context.mjs";
import { useCommandOutput } from "./dist/hooks/use-command-output.mjs";
import { useConfigEditor } from "./dist/hooks/use-config-editor.mjs";
import { useConfig } from "./dist/hooks/use-config.mjs";

export async function runGlobalConfigSmoke({
  FakeStdout,
  fakeStdin,
  settle,
  frameLines,
  record: report,
  render,
  resizeAndPaint,
}) {
  const configPath = "/global-smoke/.agents/config/models.json";
  const original = {
    $schema: "keep",
    models: [{ type: "direct", style: "openai", models: ["text"], apiKey: "chat-secret-sentinel" }],
    active: { entryIndex: 0 },
    global: {
      unknown: true,
      toolConfig: { exaApiKey: "search-secret-sentinel", websearchProvider: "exa" },
      imageModels: {
        active: "one",
        entries: [
          {
            id: "one",
            provider: "openai",
            model: "image",
            baseURL: "https://example.com/v1",
            apiKey: "image-secret-sentinel",
            unknown: 3,
          },
        ],
      },
    },
  };
  let disk = JSON.stringify(original),
    writes = 0,
    fail = false;
  const env = {
    rootPath: "/global-smoke",
    localImageGeneration: true,
    async validateGeneratedPng() {
      return true;
    },
    fs: {
      async exists() {
        return true;
      },
      async mkdir() {},
      async readWorkspaceFileBounded() {},
      async checkWorkspaceFileTarget() {},
      async writeWorkspaceFileExclusive() {},
      async readFile(path) {
        if (path !== configPath) throw Object.assign(new Error("not found"), { code: "ENOENT" });
        return disk;
      },
      async writeFile(_path, text) {
        if (fail) throw new Error("search-secret-sentinel");
        disk = text;
        writes++;
      },
      async rename() {},
      async remove() {},
    },
  };
  const prior = useConfig.getReadonlyState().modelsConfig;
  const priorMode = {
    remoteSession: useConfig.getReadonlyState().config.remoteSession,
    remoteProvider: useConfig.getReadonlyState().config.remoteProvider,
  };
  useConfig.getActions().setModelsConfig(await loadModels({ kind: "file", env }));
  const actions = useConfigEditor.getActions();
  actions.open();
  const Screen = () =>
    createElement(
      CoreEnvProvider,
      { value: env },
      createElement(
        InputScopeProvider,
        { value: "main" },
        useConfigEditor((s) => s.view === "open")
          ? createElement(ConfigEditorOverlay)
          : createElement("ink-text", {}, "Closed")
      )
    );
  const stdout = new FakeStdout(),
    stdin = fakeStdin();
  const instance = render(createElement(Screen), { stdout, stdin, exitOnCtrlC: false, patchConsole: false });
  const frame = () => frameLines(stdout).join("\n");
  const record = (name, pass, detail) => report(name, pass, { ...detail, ...(!pass ? { frame: frame() } : {}) });
  const send = async (value) => {
    stdin.push(value);
    await settle(110);
  };
  const down = () => send("\u001b[B"),
    enter = () => send("\r"),
    back = () => send("\u001b");
  const choose = async (offset = 0) => {
    for (let i = 0; i < offset; i++) await down();
    await enter();
  };
  const openGlobal = async () => {
    actions.open();
    await settle(150);
    await choose(2);
  };
  try {
    await settle(200);
    await down();
    await down();
    const selectorLines = frameLines(stdout);
    const appendRow = selectorLines.findIndex((line) => /Append new configuration/.test(line));
    record(
      "config selector separates Global settings and skips the divider",
      appendRow >= 0 &&
        /^\s*─{40,}\s*$/.test(selectorLines[appendRow + 1] ?? "") &&
        />\s*Global settings/.test(frame()),
      {}
    );
    await enter();
    record(
      "Global opens a separate section selector",
      /Global settings\s+Step 1\/3/.test(frame()) &&
        /Choose a settings group/.test(frame()) &&
        /Web search/.test(frame()) &&
        /Esc back to models/.test(frame()) &&
        /─{8,}/.test(frame()),
      {}
    );
    const frame80 = await resizeAndPaint(stdout, 80);
    record(
      "Global chrome keeps the step title and hint at 80 columns",
      /Choose a settings group\s+\(↑↓ navigate, Enter accept, Esc back to models\)/.test(frame80),
      { frame: frame80 }
    );
    const frame79 = await resizeAndPaint(stdout, 79);
    record(
      "Global chrome collapses hints below the 80-column boundary",
      /Choose a settings group/.test(frame79) && /\(↑↓ Enter Esc\)/.test(frame79),
      { frame: frame79 }
    );
    await resizeAndPaint(stdout, 120);
    await back();
    record(
      "Global Back returns to the model and Append selector",
      /Choose a configuration/.test(frame()) && /Append new/.test(frame()),
      {}
    );
    await choose(2);
    await enter();
    record(
      "search is seeded from file without exposing any key",
      /Web search\s+\(↑↓ navigate, Enter accept, Esc back to Global\)/.test(frame()) &&
        /Step 2\/3/.test(frame()) &&
        /Provider: configured/.test(frame()) &&
        !/secret-sentinel/.test(frame()),
      {}
    );
    await choose(2);
    await choose(1);
    await send("replacement-secret-sentinel");
    record("replacement input masks credentials", !/replacement-secret/.test(frame()), {});
    await enter();
    record("returning from search key editing focuses the edited field", />\s*Exa API key: edited/.test(frame()), {});
    await choose(3);
    record(
      "search confirmation has no secrets and requires restart",
      /Review Web search changes\s+\(↑↓ navigate, Enter accept, Esc back\)/.test(frame()) &&
        /Step 3\/3 · Web search/.test(frame()) &&
        /Restart required/.test(frame()) &&
        !/secret-sentinel/.test(frame()),
      {}
    );
    await back();
    record("back from confirmation retains the search draft", /Exa API key: edited/.test(frame()), {});
    await back(); // form to section picker, still has this section selected
    await enter();
    record("returning through the section selector retains the search draft", /Exa API key: edited/.test(frame()), {});
    await back();
    await choose(1); // visit image without discarding search
    record(
      "another section can be edited without leaking the hidden search draft",
      /Image generation\s+\(↑↓ navigate, Enter accept, Esc back to Global\)/.test(frame()) &&
        /Step 2\/3/.test(frame()) &&
        !/replacement-secret/.test(frame()),
      {}
    );
    await back();
    await send("\u001b[A");
    await enter();
    record("returning from another section retains the search draft", /Exa API key: edited/.test(frame()), {});
    await enter();
    fail = true;
    await enter();
    record(
      "write failure retains confirmation without leaking exceptions",
      /Could not save global settings/.test(frame()) &&
        /Review Web search changes/.test(frame()) &&
        writes === 0 &&
        !/secret-sentinel/.test(frame()),
      {}
    );
    await back();
    record("write failure keeps editable draft", /Exa API key: edited/.test(frame()), {});
    await enter();
    fail = false;
    await enter();
    const saved = JSON.parse(disk);
    record(
      "search saves only touched fields without catalog reload",
      writes === 1 &&
        saved.global.toolConfig.exaApiKey === "replacement-secret-sentinel" &&
        saved.global.toolConfig.provider === "exa" &&
        saved.global.toolConfig.websearchProvider === undefined &&
        JSON.stringify(saved.models) === JSON.stringify(original.models) &&
        saved.global.imageModels.entries[0].apiKey === "image-secret-sentinel",
      { writes }
    );
    record(
      "search completion states restart, not models",
      (useCommandOutput.getReadonlyState().lines ?? []).some((line) => /Restart the host/.test(line)) &&
        !(useCommandOutput.getReadonlyState().lines ?? []).some((line) => /\/models/.test(line)),
      {}
    );
    await openGlobal();
    await choose(1);
    await choose(0);
    await choose(0);
    await choose(5); // key field
    await choose(1); // replace, stage a temporary key
    await send("temporary-image-secret-sentinel");
    await enter();
    record("returning from an endpoint field focuses the edited field", />\s*API key: configured/.test(frame()), {});
    await enter(); // reopen the focused key field
    await enter(); // Keep file key explicitly restores the file value
    record(
      "Keep file key discards the staged replacement without displaying either key",
      !/secret-sentinel/.test(frame()),
      {}
    );
    await send("\u001b[A");
    await send("\u001b[A");
    await enter(); // model
    await send("\u0001");
    await send("\u000b");
    await send("next-image");
    await enter();
    await choose(3); // accept endpoint changes from the focused model field
    await choose(3);
    record(
      "image confirmation does not leak endpoint credentials",
      /Review Image generation changes/.test(frame()) && !/secret-sentinel/.test(frame()),
      {}
    );
    await enter();
    record(
      "image persistence preserves selection and reports missing live refresh honestly",
      writes === 2 &&
        JSON.parse(disk).global.imageModels.entries[0].model === "next-image" &&
        JSON.parse(disk).global.imageModels.active === "one" &&
        JSON.parse(disk).global.imageModels.entries[0].unknown === 3 &&
        JSON.parse(disk).global.imageModels.entries[0].apiKey === "image-secret-sentinel" &&
        (useCommandOutput.getReadonlyState().lines ?? []).some((line) => /availability refresh failed/.test(line)),
      { writes }
    );
    await openGlobal();
    await choose(1); // Image section
    await choose(1); // Add endpoint
    await enter();
    await send("keep");
    await enter(); // ID
    await choose(3);
    await send("new-image");
    await enter(); // model
    await choose(2); // API key field from the focused model field
    await choose(2); // explicit keyless choice
    await choose(1); // accept new endpoint from the focused API key field
    record("new endpoint opens with focus on the add action", />\s*Add endpoint/.test(frame()), {});
    await choose(1); // explicit selection
    await choose(3); // endpoint whose ID is keep, not the Keep action
    await choose(1); // review from the focused selection action
    await enter();
    record(
      "new keyless endpoint with a reserved-looking ID is selectable explicitly",
      writes === 3 &&
        JSON.parse(disk).global.imageModels.active === "keep" &&
        JSON.parse(disk).global.imageModels.entries[1].apiKey === "",
      { writes }
    );
    await openGlobal();
    await enter();
    await choose(2);
    await choose(2);
    await choose(3);
    await choose(3);
    record(
      "cancelled global edit writes nothing",
      writes === 3 && useConfigEditor.getReadonlyState().view === "closed",
      { writes }
    );
    env.remote = true;
    await openGlobal();
    await choose(1);
    record(
      "remote workspace refuses the image section before loading endpoint credentials",
      /unavailable with a remote workspace/.test(frame()) && !/secret-sentinel/.test(frame()),
      {}
    );
    await send("\u001b[A");
    await enter();
    record(
      "remote workspace still opens file search settings",
      /Web search\s+\(↑↓ navigate, Enter accept, Esc back to Global\)/.test(frame()) &&
        /Step 2\/3 · Web search/.test(frame()) &&
        /Provider: configured/.test(frame()),
      {}
    );
    actions.close();
    await settle(150);
    env.remote = false;
    for (const remote of ["remoteSession", "remoteProvider"]) {
      useConfig.getActions().updateConfig({ [remote]: "http://server" });
      await openGlobal();
      record(
        `Global refuses ${remote} before loading form`,
        /server-owned/.test(frame()) && !/secret-sentinel/.test(frame()),
        {}
      );
      actions.close();
      await settle(150);
      useConfig.getActions().updateConfig({ [remote]: undefined });
    }
  } finally {
    instance.unmount();
    actions.close();
    useCommandOutput.getActions().dismiss();
    useConfig.getActions().setModelsConfig(prior);
    useConfig.getActions().updateConfig(priorMode);
  }
}
