/**
 * Usage appends are fire-and-forget; the drain is what makes a shutdown durable.
 *
 * `UsageHistoryService.record()` must never fail or block a run, so it queues the append on a
 * module-level write chain. A short-lived process that exits right after the last call could
 * therefore lose it — which is why `CodentAgent.dispose()` awaits `flushUsageHistory()` before the
 * env (and its fs) is released. This pins the drain itself:
 *
 *   1. after `record()` returns, `flushUsageHistory()` resolves only once the line is on disk;
 *   2. the drained file holds exactly the recorded call (no duplicate from the drain);
 *   3. a second flush with nothing pending is a no-op, not a hang or an error.
 *
 * Run: pnpm --filter @codent/core run validate:usage-flush
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { flushUsageHistory, registerCoreEnv, sharedUsageHistory } from "../dist/dev.mjs";

import { TEMP_RM_OPTIONS } from "./helpers/temp-cleanup.mjs";

const rootPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), "usage-flush-"));
const toAbs = (p) => (path.isAbsolute(p) ? p : path.join(rootPath, p));

registerCoreEnv({
  rootPath,
  getPlatform: async () => "linux",
  getArch: async () => "x64",
  getEnv: async () => ({}),
  homedir: async () => rootPath,
  path: {
    join: (...parts) => parts.join("/"),
    dirname: (p) => p.slice(0, p.lastIndexOf("/")) || "/",
  },
  fs: {
    exists: async (p) =>
      fs.promises.access(toAbs(p)).then(
        () => true,
        () => false
      ),
    mkdir: async (p) => fs.promises.mkdir(toAbs(p), { recursive: true }),
    writeFile: async (p, content) => fs.promises.writeFile(toAbs(p), content),
    appendFile: async (p, content) => fs.promises.appendFile(toAbs(p), content, "utf8"),
    readFile: async (p) => fs.promises.readFile(toAbs(p), "utf8"),
  },
  runCommand: async () => ({ stdout: "", stderr: "", code: 0 }),
  exec: async () => ({ stdout: "", stderr: "", code: 0 }),
  fetch: async () => new Response(),
});

const usageFile = path.join(rootPath, ".agents/usage", `usage-${new Date().getFullYear()}.jsonl`);

sharedUsageHistory.record({
  model: "flush-model",
  usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
  costUsd: 0.01,
  priced: true,
});

// `record()` is fire-and-forget: the drain is the only thing that proves durability.
await flushUsageHistory();

assert.ok(fs.existsSync(usageFile), "the flush drained the append to the usage log");
const lines = fs.readFileSync(usageFile, "utf8").trim().split("\n");
assert.equal(lines.length, 1, "one recorded call is one line");
assert.match(lines[0], /"model":"flush-model"/, "the drained line is the record that was queued");
assert.match(lines[0], /"inputTokens":10/);

// Nothing pending: the drain resolves without writing a second line.
await flushUsageHistory();
assert.equal(fs.readFileSync(usageFile, "utf8").trim().split("\n").length, 1, "an empty drain is a no-op");

await fs.promises.rm(rootPath, TEMP_RM_OPTIONS);
console.log("usage flush validation passed");
