import assert from "node:assert/strict";

import { clearNativeImagePreviewCache, loadNativeImagePreview } from "../dist/index.mjs";

const FILE_BYTES = new Uint8Array([137, 80, 78, 71]);
const RESULT = {
  data: new Uint8Array([137, 80, 78, 71]),
  imageWidth: 1000,
  imageHeight: 800,
  region: { x: 0, y: 0, width: 1000, height: 800 },
};

function makeEnv({ file = { size: 4, mtime: 1000 }, imageToPng } = {}) {
  const state = { reads: 0, stats: 0, decodes: 0, file };
  return {
    state,
    env: {
      rootPath: "/workspace",
      fs: {
        stat: async () => {
          state.stats++;
          return { isFile: true, isDirectory: false, size: state.file.size, mtime: new Date(state.file.mtime) };
        },
        readFile: async () => {
          state.reads++;
          return FILE_BYTES;
        },
      },
      imageToPng: async (bytes, options) => {
        state.decodes++;
        return imageToPng ? imageToPng(bytes, options) : RESULT;
      },
    },
  };
}

const request = (env, overrides = {}) => ({
  env,
  path: "/workspace/image.png",
  maxWidth: 900,
  maxHeight: 500,
  ...overrides,
});

clearNativeImagePreviewCache();
{
  const { env, state } = makeEnv();
  const first = await loadNativeImagePreview(request(env));
  const again = await loadNativeImagePreview(request(env));
  assert.equal(first, again, "the successful PNG result is cached");
  assert.equal(state.decodes, 1);
  assert.equal(state.reads, 1);
  assert.equal(state.stats, 2, "each selection checks current file identity");
}

clearNativeImagePreviewCache();
{
  let finish;
  const { env, state } = makeEnv({ imageToPng: () => new Promise((resolve) => (finish = resolve)) });
  const first = loadNativeImagePreview(request(env));
  const second = loadNativeImagePreview(request(env));
  await new Promise((resolve) => setImmediate(resolve));
  finish(RESULT);
  assert.equal(await first, RESULT);
  assert.equal(await second, RESULT);
  assert.equal(state.decodes, 1, "identical in-flight preparations are merged");
}

clearNativeImagePreviewCache();
{
  const { env, state } = makeEnv({ imageToPng: async () => null });
  assert.equal(await loadNativeImagePreview(request(env)), null);
  assert.equal(await loadNativeImagePreview(request(env)), null);
  assert.equal(state.decodes, 1, "failed preparation is cached");
}

clearNativeImagePreviewCache();
{
  const { env, state } = makeEnv();
  await loadNativeImagePreview(request(env));
  state.file = { size: 5, mtime: 1001 };
  await loadNativeImagePreview(request(env));
  await loadNativeImagePreview(request(env, { maxWidth: 901 }));
  await loadNativeImagePreview(request(env, { region: { x: 10, y: 20, width: 400, height: 300 } }));
  assert.equal(state.decodes, 4, "file identity, pixel budget and crop window are cache keys");
}

clearNativeImagePreviewCache();
{
  const { env: firstEnv, state: firstState } = makeEnv();
  const { env: secondEnv, state: secondState } = makeEnv({
    imageToPng: async () => ({ ...RESULT, data: new Uint8Array([1, 2, 3]) }),
  });
  const first = await loadNativeImagePreview(request(firstEnv));
  const second = await loadNativeImagePreview(request(secondEnv));
  assert.equal(first?.data[0], 137);
  assert.equal(second?.data[0], 1, "identical paths in separate hosts do not share PNG bytes");
  assert.equal(firstState.decodes, 1);
  assert.equal(secondState.decodes, 1);
}

clearNativeImagePreviewCache();
{
  const { env, state } = makeEnv({
    imageToPng: async () => ({ ...RESULT, data: new Uint8Array(16 * 1024 * 1024 + 1) }),
  });
  await loadNativeImagePreview(request(env));
  assert.equal(await loadNativeImagePreview(request(env)), null, "an oversized PNG is rejected, not only evicted");
  assert.equal(state.decodes, 2, "an oversized PNG does not remain in the byte-bounded cache");
}

clearNativeImagePreviewCache();
{
  let finish;
  let decodeCount = 0;
  const { env, state } = makeEnv({
    imageToPng: () => {
      decodeCount++;
      return decodeCount === 1 ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(RESULT);
    },
  });
  const late = loadNativeImagePreview(request(env));
  await new Promise((resolve) => setImmediate(resolve));
  clearNativeImagePreviewCache();
  finish(RESULT);
  assert.equal(await late, null, "a result in flight during clear is discarded for its caller");
  await loadNativeImagePreview(request(env));
  assert.equal(state.decodes, 2, "the same key is prepared again after its generation is cleared");
}

console.log("native-image-preview-cache — ok");
