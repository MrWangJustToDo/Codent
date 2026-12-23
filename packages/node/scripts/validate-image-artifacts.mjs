import {
  CodentAgent,
  IMAGE_GENERATION_EXTENSION_ID,
  setImageModelSelection,
  updateModelsConfigFile,
  writeModelsConfigFile,
} from "@codent/core";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TEMP_RM_OPTIONS } from "../../core/scripts/helpers/temp-cleanup.mjs";
import { createNodeEnv } from "../dist/index.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAACCAIAAADq9gq6AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWP4z8CAFTHgEP8PAI6xD/GRc0rlAAAAAElFTkSuQmCC",
  "base64"
);
const tmp = await fs.mkdtemp(join(tmpdir(), "codent-image-test-"));
try {
  const root = join(tmp, "workspace");
  const outside = join(tmp, "outside");
  await fs.mkdir(root);
  await fs.mkdir(outside);
  const env = createNodeEnv({ rootPath: root, localImageGeneration: true });
  const missingDecoder = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "sharp") throw new Error("Missing optional decoder fixture");
      return next(specifier, context);
    }});
    const { createNodeEnv } = await import(${JSON.stringify(new URL("../dist/index.mjs", import.meta.url).href)});
    const env = createNodeEnv({ rootPath: ${JSON.stringify(root)}, localImageGeneration: true });
    assert.match(await env.imageGenerationUnavailableReason(), /optional sharp/);
  `,
    ],
    { encoding: "utf8" }
  );
  assert.equal(missingDecoder.status, 0, missingDecoder.stderr);
  assert.equal(await env.imageGenerationUnavailableReason(), undefined);
  env.homedir = async () => root;
  env.fetch = async () => {
    throw new Error("Offline fixture must not send requests");
  };
  const imageEndpoint = {
    id: "img",
    provider: "openai",
    model: "fake-image",
    baseURL: "https://image.invalid/v1",
    apiKey: "fake-image-key",
  };
  await writeModelsConfigFile(
    { models: [{ type: "direct" }], global: { imageModels: { active: "img", entries: [imageEndpoint] } } },
    undefined,
    env
  );
  const alias = join(tmp, "alias");
  await fs.symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
  const aliasEnv = createNodeEnv({ rootPath: alias, localImageGeneration: true });
  await Promise.all([
    setImageModelSelection(env, null),
    updateModelsConfigFile(aliasEnv, (raw) => ({ config: { ...raw, fixture: "preserved" }, result: undefined })),
  ]);
  const configPath = join(root, ".agents/config/models.json");
  const savedConfig = JSON.parse(await fs.readFile(configPath, "utf8"));
  assert.equal(savedConfig.global.imageModels.active, null);
  assert.equal(savedConfig.fixture, "preserved");
  if (process.platform !== "win32") assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600);
  const linkedTarget = join(root, ".agents/config/image-settings.json");
  await fs.rename(configPath, linkedTarget);
  await fs.symlink("image-settings.json", configPath);
  await setImageModelSelection(aliasEnv, "img");
  assert.equal((await fs.lstat(configPath)).isSymbolicLink(), true);
  assert.equal(JSON.parse(await fs.readFile(linkedTarget, "utf8")).global.imageModels.active, "img");
  await setImageModelSelection(env, "img");
  const { SessionStore } = await import("../../core/dist/dev.mjs");
  const direct = {
    type: "direct",
    entryId: "local",
    style: "openai",
    baseURL: "https://chat.invalid/v1",
    models: ["local-chat"],
  };
  const remote = {
    type: "remote",
    entryId: "proxy",
    style: "anthropic",
    baseURL: "https://proxy.invalid/api/provider/anthropic",
    apiKey: "fake",
    models: ["proxy-chat"],
  };
  const entries = [remote, direct];
  for (const via of ["create", "dispatch"]) {
    for (const [from, to] of [
      [direct, remote],
      [remote, direct],
    ]) {
      const runtime = await CodentAgent.create({ env, models: { entries }, restoreModelAcrossProviders: true });
      try {
        const store = new SessionStore(runtime.getEnv());
        const target = store.create({
          model: to.models[0],
          modelStyle: to.style,
          modelEntryId: to.entryId,
          modelEntryIndex: entries.indexOf(to),
        });
        target.uiMessages = [{ id: "u1", role: "user", parts: [{ type: "text", content: "fixture" }] }];
        await store.save(target);
        const { session } = await runtime.host.create({
          model: from.models[0],
          modelStyle: from.style,
          providerMode: from.type,
          modelBaseURL: from.baseURL,
          modelApiKey: from.apiKey,
          modelEntryId: from.entryId,
          modelEntryIndex: entries.indexOf(from),
          ...(via === "create" ? { resumeSessionId: target.id } : {}),
        });
        if (via === "dispatch")
          assert.equal((await session.dispatch({ type: "session.resume", sessionId: target.id })).ok, true);
        const snapshot = session.getSnapshot();
        assert.equal(snapshot.model, to.models[0]);
        const extension = snapshot.extensions.extensions.find(({ id }) => id === IMAGE_GENERATION_EXTENSION_ID);
        assert.deepEqual(
          extension.tools,
          to.type === "remote" ? [] : ["generate_image"],
          `${via} restores ${to.type} tool availability`
        );
      } finally {
        await runtime.dispose();
      }
    }
  }
  assert.equal(await env.validateGeneratedPng(png), true);
  assert.equal(await env.validateGeneratedPng(png.subarray(0, 40)), false);
  await fs.writeFile(join(outside, "reference.png"), png);
  await fs.symlink(outside, join(root, "escape"), "dir");
  await assert.rejects(env.fs.readWorkspaceFileBounded("escape/reference.png", png.length), {
    code: "permission_denied",
  });
  await assert.rejects(env.fs.writeWorkspaceFileExclusive("escape/new.png", png), { code: "permission_denied" });
  await assert.rejects(env.fs.checkWorkspaceFileTarget("../outside/new.png"), { code: "permission_denied" });
  const target = "assets/generated/example.png";
  const competing = await Promise.allSettled([
    env.fs.writeWorkspaceFileExclusive(target, png),
    env.fs.writeWorkspaceFileExclusive(target, png),
  ]);
  assert.equal(competing.filter(({ status }) => status === "fulfilled").length, 1);
  assert.deepEqual(await fs.readdir(join(root, "assets/generated")), ["example.png"]);
  assert.deepEqual(await fs.readFile(join(root, target)), png);
  await assert.rejects(env.fs.readWorkspaceFileBounded(target, png.length - 1), { code: "invalid" });
  const saved = await env.fs.readWorkspaceFileBounded(target, png.length);
  const preview = await env.imageToPng(saved, { maxWidth: 8, maxHeight: 2 });
  assert.ok(preview?.data.length > 0, "saved artifact opens through the workspace's native preview path");
  assert.equal(preview.imageWidth, 8);
  assert.equal(preview.imageHeight, 2);
} finally {
  await fs.rm(tmp, TEMP_RM_OPTIONS);
}
console.log("Local image artifacts: bounded reads, exclusive saves, and preview passed");
