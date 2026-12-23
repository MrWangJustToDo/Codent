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

// ── an oversized PNG is a cached failure, not retried every render ───────────
{
  clearNativeImagePreviewCache();
  const { env, state } = makeEnv({
    imageToPng: async () => ({ ...RESULT, data: new Uint8Array(16 * 1024 * 1024 + 1) }),
  });
  await loadNativeImagePreview(request(env));
  assert.equal(await loadNativeImagePreview(request(env)), null, "an oversized PNG is rejected, not only evicted");
  assert.equal(state.decodes, 1, "the oversized failure is cached instead of repeating the upload");
}

clearNativeImagePreviewCache();
{
  const { env, state } = makeEnv({ imageToPng: async () => null });
  assert.equal(await loadNativeImagePreview(request(env)), null);
  assert.equal(await loadNativeImagePreview(request(env, { region: { x: 0, y: 0, width: 100, height: 100 } })), null);
  assert.equal(state.decodes, 1, "a decoder failure is remembered for the file across zoom windows");
  clearNativeImagePreviewCache();
  await loadNativeImagePreview(request(env));
  assert.equal(state.decodes, 2, "clearing the cache allows the file to be retried");
}

clearNativeImagePreviewCache();
{
  let releaseStat;
  const statGate = new Promise((resolve) => (releaseStat = resolve));
  let decodes = 0;
  const { env, state } = makeEnv({
    imageToPng: () => {
      decodes++;
      return Promise.resolve(RESULT);
    },
  });
  const stat = env.fs.stat;
  env.fs.stat = async () => {
    await statGate;
    return stat();
  };
  const early = loadNativeImagePreview(request(env));
  await new Promise((resolve) => setImmediate(resolve));
  clearNativeImagePreviewCache();
  releaseStat();
  assert.equal(await early, null, "a request whose stat straddled a clear is discarded");
  assert.ok(await loadNativeImagePreview(request(env)), "a later request prepares normally");
  assert.equal(decodes, 1, "the discarded request did not populate the cache");
  assert.equal(state.decodes >= 1, true);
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

// ── abort cancels the host request and is not cached as a failure ───────────
{
  clearNativeImagePreviewCache();
  let firstSignal;
  let calls = 0;
  const { env } = makeEnv({
    imageToPng: (_bytes, options) => {
      calls++;
      if (calls === 1) {
        firstSignal = options.signal;
        return new Promise((resolve) => options.signal?.addEventListener("abort", () => resolve(null)));
      }
      return Promise.resolve(RESULT);
    },
  });
  const controller = new AbortController();
  const pending = loadNativeImagePreview(request(env, { signal: controller.signal }));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal(await pending, null, "an aborted preview resolves its caller to null");
  assert.equal(firstSignal?.aborted, true, "the host preparation receives the shared abort signal");
  const retried = await loadNativeImagePreview(request(env));
  assert.equal(retried, RESULT, "the next request still prepares after an aborted one");
  assert.equal(calls, 2, "an aborted request is never cached as a failed preparation");
}

// ── concurrent distinct requests are limited, not stacked without bound ─────
{
  clearNativeImagePreviewCache();
  let active = 0;
  let maxActive = 0;
  let started = 0;
  const gates = [];
  const { env } = makeEnv({
    imageToPng: () =>
      new Promise((resolve) => {
        started++;
        active++;
        maxActive = Math.max(maxActive, active);
        gates.push(() => {
          active--;
          resolve(RESULT);
        });
      }),
  });
  const loads = Array.from({ length: 6 }, (_, i) =>
    loadNativeImagePreview(request(env, { path: `/workspace/concurrent-${i}.png` }))
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, 2, "only the configured number of preparations starts at once");
  for (let i = 0; i < 6; i++) {
    const release = gates.shift();
    assert.ok(release, `expected a queued preparation to release (${i})`);
    release();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(await Promise.all(loads), Array(6).fill(RESULT));
  assert.equal(maxActive, 2, "the concurrency cap held for every queued request");
}

// ── a queued request aborted by its caller never starts ─────────────────────
{
  clearNativeImagePreviewCache();
  let started = 0;
  const gates = [];
  const { env } = makeEnv({
    imageToPng: () =>
      new Promise((resolve) => {
        started++;
        gates.push(() => resolve(RESULT));
      }),
  });
  const first = loadNativeImagePreview(request(env, { path: "/workspace/q1.png" }));
  const second = loadNativeImagePreview(request(env, { path: "/workspace/q2.png" }));
  await new Promise((resolve) => setImmediate(resolve));
  const controller = new AbortController();
  const third = loadNativeImagePreview(request(env, { path: "/workspace/q3.png", signal: controller.signal }));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal(await third, null, "an aborted queued request resolves promptly");
  assert.equal(started, 2, "it never occupies a decode slot");
  for (const release of gates) release();
  await Promise.all([first, second]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, 2, "the aborted queued request was dropped instead of starting later");
}

console.log("native-image-preview-cache — ok");
