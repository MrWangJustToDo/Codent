import assert from "node:assert/strict";

import {
  AgentManager,
  createImageGenerationExtension,
  ExtensionRunner,
  readSelectedImageEndpoint,
  requestImage,
} from "../dist/dev.mjs";
import { CodentAgent, IMAGE_GENERATION_EXTENSION_ID, imageGenerationHostReason } from "../dist/index.mjs";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==";
const endpoint = { model: "custom-image", baseURL: "https://example.test/v1", apiKey: "image-key" };
const args = { prompt: "An apple", count: 1, size: "1536x1024", quality: "low", threadId: "offline" };
let generatedImages = [{ b64_json: png }];
const requests = [];
const fetch = async (url, init) => {
  const headers = new globalThis.Headers(init.headers);
  assert.equal(init.redirect, "error");
  assert.equal(headers.get("x-ambient"), null);
  const body = init.body instanceof globalThis.FormData ? init.body : JSON.parse(init.body);
  requests.push({ url: String(url), headers, body });
  return Response.json({ data: generatedImages });
};
process.env.OPENAI_CUSTOM_HEADERS = "X-Ambient: ambient-secret";
assert.equal((await requestImage({ fetch }, endpoint, args)).images[0].b64Json, png);
assert.equal(requests[0].url, `${endpoint.baseURL}/images/generations`);
assert.equal(requests[0].body.model, endpoint.model);
assert.equal(requests[0].body.size, args.size);
assert.equal(requests[0].headers.get("authorization"), "Bearer image-key");
await requestImage(
  { fetch },
  { ...endpoint, apiKey: "" },
  {
    ...args,
    prompt: [
      { type: "text", content: args.prompt },
      { type: "image", source: { type: "data", value: png, mimeType: "image/png" } },
    ],
  }
);
assert.equal(requests[1].url, `${endpoint.baseURL}/images/edits`);
assert.equal(requests[1].headers.get("authorization"), null);
assert.equal(requests[1].body.get("model"), endpoint.model);
assert.equal(requests[1].body.get("size"), args.size);
assert.equal(requests[1].body.get("image").type, "image/png");
let failures = 0;
await assert.rejects(
  requestImage(
    {
      fetch: async () => {
        failures++;
        return Response.json({ error: { message: "private image-key" } }, { status: 429 });
      },
    },
    endpoint,
    args
  ),
  (error) => !error.message.includes("image-key") && /Image generation failed/.test(error.message)
);
assert.equal(failures, 1);
const controller = new AbortController();
const signalTest = requestImage(
  {
    fetch: async (_url, init) => {
      controller.abort();
      init.signal.throwIfAborted();
    },
  },
  endpoint,
  { ...args, signal: controller.signal }
);
await assert.rejects(signalTest, { name: "AbortError" });

const files = new Map();
const missing = () => Object.assign(new Error("Missing file"), { code: "ENOENT" });
const env = {
  rootPath: "/image-workspace",
  localImageGeneration: true,
  getEnv: async () => ({}),
  getPlatform: async () => "linux",
  getArch: async () => "arm64",
  homedir: async () => "/image-workspace",
  validateGeneratedPng: async () => true,
  runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  fetch,
  fs: {
    async readFile(path) {
      if (!files.has(path)) throw missing();
      return files.get(path);
    },
    async writeFile(path, data) {
      files.set(path, data);
    },
    async rename(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
    },
    async exists(path) {
      return files.has(path);
    },
    async remove(path) {
      files.delete(path);
    },
    async readdir() {
      return [];
    },
    async mkdir() {},
    async appendFile() {},
    async stat() {
      throw missing();
    },
    async readWorkspaceFileBounded() {
      return Buffer.from(png, "base64");
    },
    async checkWorkspaceFileTarget(path) {
      assert.ok(!files.has(path));
    },
    async writeWorkspaceFileExclusive(path, data) {
      assert.ok(!files.has(path));
      files.set(path, data);
    },
  },
};
const makeRunner = () => new ExtensionRunner({ getCoreEnv: () => env });
const manager = new AgentManager();
const runtime = await CodentAgent.create({ env, manager, ownsManager: true });
try {
  const { session } = await runtime.host.create({
    model: "chat-model",
    modelStyle: "openai",
    modelBaseURL: "https://chat.invalid/v1",
    modelApiKey: "chat-key",
  });
  const info = () => session.getSnapshot().extensions.extensions.find(({ id }) => id === IMAGE_GENERATION_EXTENSION_ID);
  const toggle = (enabled) =>
    session.dispatch({ type: "extension.toggle", id: IMAGE_GENERATION_EXTENSION_ID, enabled });
  const select = (selection) => session.dispatch({ type: "imageModels.select", selection });
  assert.match(info().inactiveReason, /No image endpoints/);
  assert.deepEqual(info().tools, []);
  assert.equal((await toggle(false)).ok, true);
  assert.match(info().inactiveReason, /disabled in the extensions panel/);
  files.set(
    "/image-workspace/.agents/config/models.json",
    JSON.stringify({
      models: [{ type: "direct" }],
      global: {
        imageModels: {
          entries: [
            { ...endpoint, id: "one", provider: "openai" },
            { ...endpoint, model: "another-custom-image", id: "two", provider: "openai" },
          ],
        },
      },
    })
  );
  const rootAgent = manager.getAgents().find((agent) => !agent.parentId);
  await manager.createManagedAgent({ model: "chat-model", modelStyle: "openai" }, rootAgent.id);
  const { session: peer } = await runtime.host.create({ model: "chat-model", modelStyle: "openai" });
  const peerInfo = () =>
    peer.getSnapshot().extensions.extensions.find(({ id }) => id === IMAGE_GENERATION_EXTENSION_ID);
  assert.equal((await select("one")).ok, true);
  assert.deepEqual(info().tools, []);
  assert.deepEqual(peerInfo().tools, []);
  const catalogPath = "/image-workspace/.agents/config/models.json";
  const catalogBeforeRefresh = files.get(catalogPath);
  assert.equal((await session.dispatch({ type: "imageModels.refresh" })).ok, true);
  assert.equal(files.get(catalogPath), catalogBeforeRefresh, "refresh must not rewrite the catalog");
  assert.deepEqual(info().tools, [], "refresh preserves manual disable intent");
  assert.equal((await toggle(true)).ok, true);
  assert.deepEqual(info().tools, ["generate_image"]);
  assert.deepEqual(peerInfo().tools, ["generate_image"]);
  assert.equal((await select("two")).ok, true);
  const editedCatalog = JSON.parse(files.get(catalogPath));
  editedCatalog.global.imageModels.active = null;
  files.set(catalogPath, JSON.stringify(editedCatalog));
  assert.equal((await session.dispatch({ type: "imageModels.refresh" })).ok, true);
  assert.deepEqual(info().tools, [], "refresh withdraws tool after an external Off save");
  editedCatalog.global.imageModels.active = "two";
  files.set(catalogPath, JSON.stringify(editedCatalog));
  assert.equal((await session.dispatch({ type: "imageModels.refresh" })).ok, true);
  assert.deepEqual(info().tools, ["generate_image"], "refresh restores the selected configured tool");
  const runner = makeRunner();
  try {
    await runner.loadExtension(
      createImageGenerationExtension({ blocked: imageGenerationHostReason, readEndpoint: readSelectedImageEndpoint })
    );
    const [tool] = runner.getTools();
    env.imageGenerationUnavailableReason = async () => "Missing decoder fixture";
    const callsBeforeDecoderFailure = requests.length;
    const unavailableResult = await tool.execute({ prompt: "No submission" }, { toolCallId: "decoder" });
    assert.match(unavailableResult.error, /Missing decoder/);
    assert.equal(unavailableResult.success, false, "runtime-unavailable reports an error to UI/ACP");
    assert.equal(requests.length, callsBeforeDecoderFailure);
    delete env.imageGenerationUnavailableReason;
    assert.equal(tool.needsApproval, true);
    assert.equal(tool.timeoutMs, 180_000);
    assert.equal(
      (await tool.execute({ prompt: "An apple", outputPath: "two.png" }, { toolCallId: "offline" })).model,
      "another-custom-image"
    );
    assert.equal(requests.at(-1).body.model, "another-custom-image");
    await assert.rejects(
      tool.execute({ prompt: "An apple", outputPath: "../outside.png" }, { toolCallId: "outside" }),
      { code: "invalid" }
    );
    const requestsBeforeCollision = requests.length;
    await assert.rejects(tool.execute({ prompt: "An apple", outputPath: "two.png" }, { toolCallId: "collision" }));
    assert.equal(requests.length, requestsBeforeCollision);
    generatedImages = [{ url: "https://example.test/picture.png" }];
    await assert.rejects(
      tool.execute({ prompt: "An apple", outputPath: "url.png" }, { toolCallId: "url" }),
      /inline PNG/
    );
    assert.equal(files.has("url.png"), false);
    generatedImages = [{ b64_json: png }, { b64_json: "AAAA" }];
    await assert.rejects(
      tool.execute({ prompt: "An apple", count: 2, outputPath: "bad.png" }, { toolCallId: "bad" }),
      /bounded PNG/
    );
    assert.equal(files.has("bad-1.png"), false, "validate the complete batch before writing");
    generatedImages = [{ b64_json: png }, { b64_json: png }];
    const originalWrite = env.fs.writeWorkspaceFileExclusive;
    env.fs.writeWorkspaceFileExclusive = async (path, data) => {
      if (path === "batch-2.png") throw new Error("Destination unavailable");
      await originalWrite(path, data);
    };
    const partial = await tool.execute(
      { prompt: "An apple", count: 2, outputPath: "batch.png" },
      { toolCallId: "batch" }
    );
    assert.deepEqual(
      partial.files.map(({ path }) => path),
      ["batch-1.png"]
    );
    assert.match(partial.error, /batch-2.png/);
    assert.equal(partial.success, false, "partial save is not presented as success");
    assert.ok(!JSON.stringify(partial).includes(png));
    env.fs.writeWorkspaceFileExclusive = originalWrite;
    generatedImages = [{ b64_json: png }];
    const stopped = AbortSignal.abort(new globalThis.DOMException("Deadline reached", "TimeoutError"));
    await assert.rejects(tool.execute({ prompt: "An apple" }, { toolCallId: "deadline", deadlineSignal: stopped }), {
      name: "TimeoutError",
    });
    assert.equal((await runner.setEnabled(IMAGE_GENERATION_EXTENSION_ID, false)).ok, true);
    await assert.rejects(tool.execute({ prompt: "An apple" }, { toolCallId: "revoked" }), { name: "AbortError" });
  } finally {
    await runner.destroyAll();
  }
  assert.equal((await session.dispatch({ type: "imageModels.status" })).data.active, "two");
  assert.equal(session.getSnapshot().model, "chat-model");
  assert.equal((await select("missing")).code, "invalid", "an unknown endpoint reports an invalid argument");
  assert.equal((await select(null)).ok, true);
  assert.match(info().inactiveReason, /off/);
  assert.deepEqual(peerInfo().tools, []);
  assert.deepEqual(info().tools, []);
  assert.equal((await select("one")).ok, true);
  assert.equal(info().enabled, true);
  assert.equal((await session.dispatch({ type: "model.set", model: "remote-chat", providerMode: "remote" })).ok, true);
  assert.match(info().inactiveReason, /remote-provider/);
  assert.deepEqual(info().tools, []);
  assert.equal((await select("two")).code, "unsupported");
  assert.equal((await session.dispatch({ type: "model.set", model: "chat-model", providerMode: "direct" })).ok, true);
  assert.equal(info().enabled, true);
  let releaseConfig;
  let signalRead;
  const configRead = new Promise((resolve) => {
    signalRead = resolve;
  });
  const configGate = new Promise((resolve) => {
    releaseConfig = resolve;
  });
  const readFile = env.fs.readFile;
  let pauseNextRead = true;
  env.fs.readFile = async (path) => {
    const value = await readFile(path);
    if (pauseNextRead && path.endsWith("/config/models.json")) {
      pauseNextRead = false;
      signalRead();
      await configGate;
    }
    return value;
  };
  const constructing = runtime.host.create({ model: "chat-model", modelStyle: "openai" });
  await configRead;
  assert.equal((await select(null)).ok, true);
  releaseConfig();
  const { session: constructed } = await constructing;
  env.fs.readFile = readFile;
  const constructedInfo = constructed
    .getSnapshot()
    .extensions.extensions.find(({ id }) => id === IMAGE_GENERATION_EXTENSION_ID);
  assert.deepEqual(constructedInfo.tools, [], "a concurrently constructed root reconciles after registration");
} finally {
  await runtime.dispose();
}

// An activation's async endpoint read cannot publish tools after provider mode changes.
let releaseEndpoint;
let endpointReadStarted;
const readStarted = new Promise((resolve) => {
  endpointReadStarted = resolve;
});
const readGate = new Promise((resolve) => {
  releaseEndpoint = resolve;
});
let remote = false;
const racingRunner = makeRunner();
try {
  const loading = racingRunner.loadExtension(
    createImageGenerationExtension({
      blocked: () => (remote ? "Remote provider fixture" : undefined),
      readEndpoint: async () => {
        endpointReadStarted();
        await readGate;
        return { endpoint };
      },
    })
  );
  await readStarted;
  remote = true;
  releaseEndpoint();
  await loading;
  assert.deepEqual(racingRunner.getTools(), []);
} finally {
  await racingRunner.destroyAll();
}
assert.match(imageGenerationHostReason({ ...env, remote: true }), /remote workspace/);
console.log("Image extension lifecycle and TanStack offline transport passed");
