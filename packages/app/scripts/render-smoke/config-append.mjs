/** Drive append through the real overlay, form inputs, merge, disk write and catalog reload. */
import { loadModels } from "@codent/core";
import { createElement } from "@my-react/react";

import { ConfigEditorOverlay } from "./dist/components/ConfigEditorOverlay.mjs";
import { CoreEnvProvider } from "./dist/context/core-env-context.mjs";
import { InputScopeProvider } from "./dist/context/input-scope-context.mjs";
import { useCommandOutput } from "./dist/hooks/use-command-output.mjs";
import { useConfigEditor } from "./dist/hooks/use-config-editor.mjs";
import { useConfig } from "./dist/hooks/use-config.mjs";

export async function runConfigAppendSmoke({ FakeStdout, fakeStdin, settle, frameLines, record, render }) {
  const rootPath = "/config-append-smoke";
  const configPath = `${rootPath}/.agents/config/models.json`;
  const original = {
    $schema: "https://example.com/models.schema.json",
    global: { futureSetting: "preserved" },
    models: [
      {
        type: "direct",
        style: "responses",
        baseURL: "https://old/v1",
        apiKey: "old-key",
        models: ["old-model"],
        modelInfoOverrides: {
          "old-model": { contextWindow: 4096, pricing: { inputPerM: 1, futurePrice: 2 }, capabilities: [] },
          "unlisted-model": { name: "Keep this" },
        },
      },
    ],
    active: { entryIndex: 0, model: "old-model" },
  };
  let disk = JSON.stringify(original);
  let writes = 0;
  const env = {
    rootPath,
    fs: {
      exists: async () => true,
      readFile: async (path) => {
        if (path !== configPath) throw new Error(`Unexpected read: ${path}`);
        return disk;
      },
      writeFile: async (path, content) => {
        if (path !== configPath) throw new Error(`Unexpected write: ${path}`);
        disk = content;
        writes += 1;
      },
    },
  };
  const previous = useConfig.getReadonlyState().modelsConfig;
  const loaded = await loadModels({ kind: "file", env });
  useConfig.getActions().setModelsConfig(loaded);
  const actions = useConfigEditor.getActions();
  actions.open();
  const Screen = () => {
    const open = useConfigEditor((s) => s.view === "open");
    return createElement(
      CoreEnvProvider,
      { value: env },
      createElement(
        InputScopeProvider,
        { value: "main" },
        open ? createElement(ConfigEditorOverlay) : createElement("ink-text", {}, "Editor closed")
      )
    );
  };
  const stdout = new FakeStdout();
  const stdin = fakeStdin();
  const instance = render(createElement(Screen), { stdout, stdin, exitOnCtrlC: false, patchConsole: false });
  const frame = () => frameLines(stdout).join("\n");
  const send = async (key) => {
    stdin.push(key);
    await settle(100);
  };
  try {
    await settle(200);
    record(
      "config editor shows the active connection and the append choice in the shared selector",
      /Choose a configuration/.test(frame()) &&
        />\s*1\. responses/.test(frame()) &&
        /Append new configuration/.test(frame()),
      {}
    );
    await send("\u001b[B");
    record("down selects append", />\s*＋ Append new configuration/.test(frame()), {});
    await send("\u001b[A");
    record("up selects the existing config", />\s*1\. responses/.test(frame()), {});
    await send("\u001b[B");
    await send("\r");
    record("append opens at the name step", /Append Model/.test(frame()) && /Configuration name/.test(frame()), {});
    await send("New API");
    await send("\r");
    record(
      "append editor opens a blank connection instead of seeding the active one",
      /Provider style/.test(frame()) && />\s*openai/.test(frame()),
      {}
    );
    await send("\r");
    record(
      "accepting style advances once to the URL",
      /Base URL/.test(frame()) && !/API key \(empty/.test(frame()),
      {}
    );
    await send("\u0001"); // Ctrl+A
    await send("\u000b"); // Ctrl+K
    await send("https://new.example/v1");
    await send("\r");
    await send("new-key");
    await send("\r");
    await send("new-a, new-b");
    await send("\r");
    record(
      "appending opens the optional per-model form with a default choice and no JSON",
      /Model metadata \(optional\)/.test(frame()) &&
        />\s*Continue with default model info/.test(frame()) &&
        !/JSON/.test(frame()),
      {}
    );
    await send("\r"); // accept the default option without opening any field
    record(
      "skipping metadata proceeds to confirmation with no explicit overrides",
      /Ready to save/.test(frame()) && /Default model information/.test(frame()) && writes === 0,
      {}
    );
    await send("e");
    for (let i = 0; i < 5; i += 1) await send("\r"); // review the draft and return to metadata
    await send("\u001b[B"); // new-a
    await send("\r");
    for (let i = 0; i < 3; i += 1) await send("\u001b[B"); // context window
    await send("\r");
    await send("-1");
    await send("\r");
    record("invalid token counts stay in the field", /positive whole number/.test(frame()) && writes === 0, {});
    await send("\u0001"); // Ctrl+A
    await send("\u000b"); // Ctrl+K
    await send("8192");
    await send("\r");
    record("an accepted value is shown next to its field", /Context window \(tokens\): 8192/.test(frame()), {});
    await send("\u001b"); // field menu → model menu
    await send("\u001b[A"); // continue
    await send("\r");
    const confirmation = frame();
    record(
      "append confirmation describes preservation and masks the new key",
      /to append/.test(confirmation) &&
        /active selection are kept/.test(confirmation) &&
        /new-a.+Context window \(tokens\): 8192/.test(confirmation) &&
        !confirmation.includes("new-key"),
      { confirmation }
    );
    await send("\r");
    await settle(200);
    const written = JSON.parse(disk);
    const newEntry = written.models[1];
    record(
      "append form writes one complete independent configuration",
      writes === 1 &&
        written.models.length === 2 &&
        newEntry?.name === "New API" &&
        newEntry?.style === "openai" &&
        newEntry?.baseURL === "https://new.example/v1" &&
        newEntry?.apiKey === "new-key" &&
        JSON.stringify(newEntry.models) === JSON.stringify(["new-a", "new-b"]) &&
        JSON.stringify(newEntry.modelInfoOverrides) === JSON.stringify({ "new-a": { contextWindow: 8192 } }),
      { writes, count: written.models.length }
    );
    record(
      "append form preserves the old document and active entry",
      JSON.stringify(written.models[0]) === JSON.stringify(original.models[0]) &&
        JSON.stringify(written.active) === JSON.stringify(original.active) &&
        written.$schema === original.$schema &&
        written.global.futureSetting === "preserved",
      {}
    );
    const output = useCommandOutput.getReadonlyState();
    record(
      "append reloads the catalog without selecting the new connection",
      useConfig.getReadonlyState().modelsConfig.entries.length === 2 &&
        useConfig.getReadonlyState().modelsConfig.active.model === "old-model" &&
        output.title === "/settings config" &&
        output.lines.some((line) => /run \/models to select/.test(line)),
      { title: output.title }
    );

    actions.open();
    await settle(150);
    await send("\u001b[A"); // wrap from the first row to Global
    await send("\u001b[A"); // Append is before Global
    await send("\r");
    await send("\u001b");
    record("cancelling append never writes", writes === 1 && useConfigEditor.getReadonlyState().view === "closed", {
      writes,
    });

    actions.open();
    await settle(150);
    await send("\u001b[B");
    await send("\r");
    record(
      "choosing an existing non-active config seeds its saved name without changing the active entry",
      /Configuration name/.test(frame()) &&
        /New API/.test(frame()) &&
        useConfig.getReadonlyState().modelsConfig.active.entryIndex === 0,
      {}
    );
    await send("\r");
    record("existing config uses the shared style picker", />\s*openai/.test(frame()), {});
    await send("\u001b");
    record(
      "escaping the style picker cancels without saving",
      writes === 1 && useConfigEditor.getReadonlyState().view === "closed",
      {}
    );

    actions.open();
    await settle(150);
    for (let i = 0; i < 6; i += 1) await send("\r"); // choose entry → submit model ids
    record(
      "existing overrides can be kept by accepting the default row",
      />\s*Continue with current overrides/.test(frame()),
      {}
    );
    await send("\u001b[B"); // old-model
    await send("\r");
    for (let i = 0; i < 3; i += 1) await send("\u001b[B");
    await send("\r");
    record("a saved override is prefilled for editing", /4096/.test(frame()), {});
    await send("\u0001");
    await send("\u000b");
    await send("\r");
    record("clearing the field restores the default", /Context window \(tokens\): Default/.test(frame()), {});
    await send("\u001b");
    await send("\u001b[A");
    await send("\r"); // finish metadata
    await send("\r"); // accept Responses computer use
    const external = JSON.parse(disk);
    external.models[0].modelInfoOverrides["old-model"].apiModel = "external-alias";
    disk = JSON.stringify(external);
    await send("\r"); // save
    const edited = JSON.parse(disk).models[0].modelInfoOverrides;
    record(
      "saving clears only the touched override and keeps raw advanced settings, unlisted models and concurrent changes",
      writes === 2 &&
        edited["old-model"].contextWindow === undefined &&
        edited["old-model"].pricing.futurePrice === 2 &&
        edited["old-model"].capabilities.length === 0 &&
        edited["old-model"].apiModel === "external-alias" &&
        edited["unlisted-model"].name === "Keep this",
      { writes, edited }
    );

    disk = JSON.stringify({
      models: Array.from({ length: 14 }, (_, i) => ({ ...original.models[0], name: `Config ${i + 1}` })),
      active: { entryIndex: 11, model: "old-model" },
    });
    useConfig.getActions().setModelsConfig(await loadModels({ kind: "file", env }));
    actions.open();
    await settle(150);
    record(
      "a long config list scrolls to the initially active entry",
      />\s*12\. Config 12 \(active\)/.test(frame()) && /more\)/.test(frame()),
      {}
    );
    for (let i = 0; i < 3; i += 1) await send("\u001b[B");
    record(
      "append stays reachable beyond the first scroll window",
      />\s*＋ Append new configuration/.test(frame()),
      {}
    );
    await send("\r");
    record(
      "the scrolled append row opens a blank named draft",
      /Configuration name/.test(frame()) && /Append Model/.test(frame()),
      {}
    );
    await send("\u001b");
    record("scrolling and cancellation do not write", writes === 2, { writes });
  } finally {
    instance.unmount();
    actions.close();
    useCommandOutput.getActions().dismiss();
    useConfig.getActions().setModelsConfig(previous);
  }
}
